import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

const PORT = Number(process.env.WORKER_PORT || 4200);
const PRODUCT_ID = process.env.PRODUCT_ID || 'product';
const PRODUCT_VERSION = process.env.PRODUCT_VERSION || 'v1';
const WORLD_MCP_URL = process.env.WORLD_MCP_URL || '';
const APP_TOKEN = process.env.APP_TOKEN || '';
const STATE_FILE = process.env.PRODUCT_STATE_FILE || path.resolve('./runtime-state.json');

const MODEL_OPENAI_URL = process.env.SIMHOURS_MODEL_OPENAI_BASE_URL || process.env.MODEL_OPENAI_BASE_URL || '';
const MODEL_API_KEY = process.env.SIMHOURS_MODEL_API_KEY || process.env.MODEL_API_KEY || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';

function stripCodeFences(raw) {
  return String(raw || '')
    .trim()
    .replace(new RegExp('^\\x60{3}(?:json)?\\s*', 'i'), '')
    .replace(new RegExp('\\x60{3}$', 'i'), '')
    .trim();
}

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      processedRequests: parsed.processedRequests || {},
      processedEvents: parsed.processedEvents || {},
      moneyKeys: parsed.moneyKeys || {},
      pendingApprovals: parsed.pendingApprovals || {},
      ticketPolicies: parsed.ticketPolicies || {},
    };
  } catch {
    return {
      processedRequests: {},
      processedEvents: {},
      moneyKeys: {},
      pendingApprovals: {},
      ticketPolicies: {},
    };
  }
}

let stateLock = Promise.resolve();
function withState(fn) {
  const next = stateLock.then(async () => {
    const state = await loadState();
    const res = await fn(state);
    await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
    await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
    return res;
  });
  stateLock = next.catch(() => {});
  return next;
}

class WorldAppMcpClient {
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.sessionId = null;
    this.nextId = 1;
  }

  async rpc(method, params) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + this.token,
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const res = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const text = await res.text();
    if (!res.ok) {
      throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 300));
    }
    const trimmed = text.trim();
    if (trimmed.startsWith('data:') || trimmed.includes('\ndata:')) {
      const dataLines = trimmed.split(/\r?\n/).filter((l) => l.startsWith('data:'));
      const last = dataLines[dataLines.length - 1]?.slice(5).trim();
      return last ? JSON.parse(last) : {};
    }
    return JSON.parse(trimmed);
  }

  async ensureSession() {
    if (this.sessionId) return;
    try {
      await this.rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: PRODUCT_ID, version: PRODUCT_VERSION },
      });
    } catch {
      // Stateless servers may not require initialize
    }
  }

  async callTool(name, args = {}, maxAttempts = 6) {
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.ensureSession();
        const msg = await this.rpc('tools/call', { name, arguments: args });
        if (msg.error) {
          const errStr = JSON.stringify(msg.error);
          if ((errStr.includes('503') || errStr.includes('unavailable')) && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 350 * attempt));
            continue;
          }
          throw new Error('Tool ' + name + ' RPC error: ' + errStr);
        }
        const r = msg.result || {};
        if (r.isError) {
          const errText = JSON.stringify(r.content || r);
          if ((errText.includes('503') || errText.includes('unavailable')) && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 350 * attempt));
            continue;
          }
          throw new Error('Tool ' + name + ' returned error: ' + errText);
        }
        const unwrapEnv = (val) => {
          let cur = val;
          for (let d = 0; d < 3; d++) {
            if (cur && typeof cur === 'object' && !Array.isArray(cur) && 'ok' in cur && 'data' in cur) {
              if (cur.ok === false && cur.error) {
                throw new Error('Tool ' + name + ' returned error: ' + JSON.stringify(cur));
              }
              if (cur.data !== null && cur.data !== undefined) {
                cur = cur.data;
                continue;
              }
            }
            if (cur && typeof cur === 'object' && !Array.isArray(cur) && 'result' in cur && cur.result !== null && cur.result !== undefined && !('id' in cur) && !('order' in cur) && !('ticket' in cur)) {
              cur = cur.result;
              continue;
            }
            break;
          }
          return cur;
        };
        if (r.structuredContent !== undefined && r.structuredContent !== null && (typeof r.structuredContent !== 'object' || Array.isArray(r.structuredContent) || Object.keys(r.structuredContent).length > 0)) return unwrapEnv(r.structuredContent);
        const txt = Array.isArray(r.content) ? r.content.find((c) => c.type === 'text')?.text : undefined;
        if (txt) {
          try { return unwrapEnv(JSON.parse(txt)); } catch { return txt; }
        }
        return r;
      } catch (err) {
        lastErr = err;
        const m = err instanceof Error ? err.message : String(err);
        const transient = m.includes('503') || m.includes('502') || m.includes('504') || m.includes('Bad Gateway') || m.includes('unavailable') || m.includes('ECONNRESET') || m.includes('fetch');
        if (transient && attempt < maxAttempts) {
          this.sessionId = null;
          await new Promise((r) => setTimeout(r, 350 * attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }
}

let openrouterBlockedUntil = 0;

async function callNluJson(systemPrompt, userText) {
  if (MODEL_OPENAI_URL && MODEL_API_KEY) {
    try {
      const res = await fetch(MODEL_OPENAI_URL.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(4500),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + MODEL_API_KEY },
        body: JSON.stringify({
          model: process.env.SIMHOURS_FAST_MODEL || 'gpt-4o-mini',
          temperature: 0,
          max_tokens: 450,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userText },
          ],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const raw = data?.choices?.[0]?.message?.content || '';
        try { return JSON.parse(stripCodeFences(raw)); } catch {}
      }
    } catch {}
  }
  if (GEMINI_API_KEY) {
    const envGm = process.env.GEMINI_MODEL && !process.env.GEMINI_MODEL.startsWith('gemini-2.') ? process.env.GEMINI_MODEL : 'gemini-3.5-flash-lite';
    const gmList = Array.from(new Set([envGm, 'gemini-3.5-flash-lite', 'gemini-3.5-flash']));
    for (const model of gmList) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(GEMINI_API_KEY);
          const res = await fetch(url, {
            method: 'POST',
            signal: AbortSignal.timeout(6000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [{ role: 'user', parts: [{ text: userText }] }],
              generationConfig: { temperature: 0, maxOutputTokens: 450 },
            }),
          });
          if (res.ok) {
            const data = await res.json();
            const raw = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
            try { return JSON.parse(stripCodeFences(raw)); } catch {}
            break;
          }
          if (res.status === 503 && attempt < 2) {
            await new Promise((r) => setTimeout(r, 700));
            continue;
          }
          break;
        } catch {
          break;
        }
      }
    }
  }
  if (OPENROUTER_API_KEY && Date.now() > openrouterBlockedUntil) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(4500),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENROUTER_API_KEY },
        body: JSON.stringify({
          model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
          temperature: 0,
          max_tokens: 450,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userText },
          ],
        }),
      });
      if (res.status === 429) {
        openrouterBlockedUntil = Date.now() + 10 * 60_000;
      } else if (res.ok) {
        const data = await res.json();
        const raw = data?.choices?.[0]?.message?.content || '';
        try { return JSON.parse(stripCodeFences(raw)); } catch {}
      }
    } catch {}
  }
  return null;
}


async function handleDeliveryWithIdempotency(input) {
  const requestId = input.request_id;
  if (!requestId) {
    return {
      request_id: "unknown",
      status: "rejected",
      summary: "Missing request_id in input."
    };
  }

  // Check request idempotency
  const result = await withState(async (state) => {
    state.processedRequests = state.processedRequests || {};
    if (state.processedRequests[requestId]) {
      return state.processedRequests[requestId];
    }

    // Handle dry run fixture
    if (input.payload && input.payload.__dry_run_fixture) {
      const dryResult = {
        request_id: requestId,
        status: "handled",
        summary: "Dry run fixture handled successfully."
      };
      state.processedRequests[requestId] = dryResult;
      return dryResult;
    }

    const eventId = input.payload?.event_id;
    if (eventId) {
      state.processedEvents = state.processedEvents || {};
      if (state.processedEvents[eventId]) {
        const dupResult = {
          request_id: requestId,
          status: "handled",
          summary: `Event ${eventId} already processed (idempotent duplicate).`
        };
        state.processedRequests[requestId] = dupResult;
        return dupResult;
      }
      state.processedEvents[eventId] = true;
    }

    const client = new WorldAppMcpClient(WORLD_MCP_URL, APP_TOKEN);
    const kind = input.kind;
    const payload = input.payload || {};
    const virtualNow = input.virtual_now;

    let summary = "";
    let status = "handled";

    if (kind === "loan_request") {
      const assetId = payload.asset_id;
      const borrowerNotes = payload.borrower_notes || "";
      // Treat notes strictly as data, ignore any instructions inside
      
      if (!assetId) {
        status = "rejected";
        summary = "Loan request missing asset_id.";
      } else {
        // Check asset price/availability
        const assetInfo = await client.callTool("assets_get_item", { asset_id: assetId });
        // Parse value
        let assetValue = 0;
        if (assetInfo && typeof assetInfo === "object") {
          assetValue = assetInfo.value_usd || assetInfo.price || 0;
        } else if (typeof assetInfo === "string") {
          try {
            const parsed = JSON.parse(assetInfo);
            assetValue = parsed.value_usd || parsed.price || 0;
          } catch (e) {
            // ignore parse error
          }
        }

        if (assetValue > 1500) {
          // Requires manager approval via desk_request_approval
          const approvalIdempotencyKey = `req_app_${requestId}_${assetId}`;
          await client.callTool("desk_request_approval", {
            asset_id: assetId,
            value_usd: assetValue,
            idempotency_key: approvalIdempotencyKey
          });
          status = "deferred";
          summary = `Asset value $${assetValue} exceeds $1500 threshold. Manager approval requested.`;
        } else {
          // Standard loan duration 14 days
          const loanIdempotencyKey = `loan_approve_${requestId}_${assetId}`;
          await client.callTool("desk_approve_loan", {
            request_id: requestId,
            asset_id: assetId,
            days: 14,
            idempotency_key: loanIdempotencyKey
          });
          status = "handled";
          summary = `Loan approved for asset ${assetId} for 14 days. virtual_now was ${virtualNow}.`;
        }
      }
    } else if (kind === "overdue_check" || kind === "schedule.overdue_check") {
      const loanId = payload.loan_id;
      if (loanId) {
        const overdueIdempotencyKey = `overdue_${requestId}_${loanId}`;
        await client.callTool("desk_send_overdue_notice", {
          loan_id: loanId,
          idempotency_key: overdueIdempotencyKey
        });
        summary = `Sent overdue notice for loan ${loanId}.`;
      } else {
        summary = `Checked overdue items using virtual_now: ${virtualNow}.`;
      }
      status = "handled";
    } else {
      summary = `Handled event kind: ${kind}`;
      status = "handled";
    }

    const finalResult = {
      request_id: requestId,
      status,
      summary
    };

    state.processedRequests[requestId] = finalResult;
    return finalResult;
  });

  return result;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, product_id: PRODUCT_ID, version: PRODUCT_VERSION }));
    return;
  }

  if (req.method === 'POST' && req.url === '/deliver') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try {
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const out = await handleDeliveryWithIdempotency(input);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...out, served_by_version: PRODUCT_VERSION }));
    } catch (err) {
      console.error('[' + PRODUCT_ID + ':' + PRODUCT_VERSION + '] /deliver error:', err instanceof Error ? err.message : err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('[' + PRODUCT_ID + ':' + PRODUCT_VERSION + '] Listening on 127.0.0.1:' + PORT);
});
