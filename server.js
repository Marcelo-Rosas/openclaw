/**
 * Agent Office Backend Server
 * WebSocket server que conecta o plugin Obsidian ao Claude Agent SDK.
 *
 * Protocolo:
 *   Client → Server:
 *     { action: "list-agents" }
 *     { action: "meeting", agents: ["cotacao-agent", "fretebras-agent"], prompt: "...", mode: "chat"|"parallel" }
 *     { action: "ping" }
 *
 *   Server → Client:
 *     { type: "agents", data: [...] }
 *     { type: "message", agent: "...", content: "..." }
 *     { type: "status", agentId: "...", status: "idle"|"running"|"done"|"error" }
 *     { type: "complete", data: {...} }
 *     { type: "error", error: "..." }
 *     { type: "pong" }
 */

import { WebSocketServer } from "ws";
import { listAgents, listCouncil } from "./agent-registry.js";
import { runMeeting } from "./agent-runner.js";
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { join, extname, normalize } from "path";
import { createServer } from "http";

const PORT = 18801;
const UI_PORT = 18802;
const COFRE_PATH = "C:\\Users\\marce\\.openclaw\\cofre-openclaw";
const UI_ROOT = normalize(join(process.cwd(), "..", "agent-office-ui"));

// ────────────────────────────────────────────────────────────────
// Supabase (dados reais)
//   - SUPABASE_URL
//   - SUPABASE_SERVICE_ROLE_KEY (preferred) OR SUPABASE_ANON_KEY
//
// Se não estiverem definidos, o backend cai para o modo demo.
// ────────────────────────────────────────────────────────────────
// Carrega .env do CFN para simplificar o setup local do Control Room.
function loadDotEnvFile(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return;
    const raw = readFileSync(filePath, "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;

      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();

      // remove optional "export "
      const normalizedKey = key.startsWith("export ") ? key.slice("export ".length) : key;

      // strip wrapping quotes
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }

      if (!normalizedKey) continue;
      if (process.env[normalizedKey] === undefined) process.env[normalizedKey] = val;
    }
  } catch {
    // ignore .env load errors; fallback to demo
  }
}

const CFN_ROOT = "C:\\Users\\marce\\cargo-flow-navigator";
loadDotEnvFile(join(CFN_ROOT, ".env.local"));
loadDotEnvFile(join(CFN_ROOT, ".env"));
loadDotEnvFile(join(CFN_ROOT, ".env.production"));

// Alguns valores podem estar com nomes diferentes (frontend usa VITE_*, scripts usam SERVICE_ROLE_KEY etc).
const SUPABASE_URL =
  process.env.SUPABASE_URL ??
  process.env.VITE_SUPABASE_URL ??
  "";

const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ??
  process.env.SUPABASE_SR_KEY ??
  process.env.SERVICE_ROLE_KEY ??
  "";

const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ??
  process.env.VITE_SUPABASE_ANON_KEY ??
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY ??
  "";

const SUPABASE_KEY = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
const SUPABASE_ENABLED = Boolean(SUPABASE_URL && SUPABASE_KEY);

console.log(
  `[ControlRoom] Supabase enabled=${SUPABASE_ENABLED} ` +
    `url=${SUPABASE_URL ? SUPABASE_URL.slice(0, 28) + "..." : "EMPTY"} ` +
    `serviceKey=${SUPABASE_SERVICE_ROLE_KEY ? "SET" : "EMPTY"} ` +
    `anonKey=${SUPABASE_ANON_KEY ? "SET" : "EMPTY"}`
);

function safeJsonParse(v) {
  if (v && typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v ?? null;
}

function taskFromWorkflowEvent(ev) {
  const payload = safeJsonParse(ev.payload);
  const type = ev.event_type || "";

  if (type === "quote.stage_changed" && payload?.new_stage) return `quote:${payload.new_stage}`;
  if (type === "order.stage_changed" && payload?.new_stage) return `order:${payload.new_stage}`;
  if (type === "driver.qualified" && payload?.status) return `driver:${payload.status}`;
  if (type === "financial.status_changed" && payload?.new_status)
    return `financial:${payload.new_status}`;
  if (type === "compliance.violation") {
    const check = payload?.check_type || payload?.checkType || "";
    return check ? `compliance:${check}` : "compliance:violation";
  }

  return type || "workflow";
}

function agentFromWorkflowEvent(ev) {
  const type = ev.event_type || "";
  const entityType = ev.entity_type || "";

  if (entityType === "quote" || type.startsWith("quote.")) return "cotacao-agent";
  if (entityType === "financial_document" || type.startsWith("financial.")) return "financeiro-agent";

  // Order events are used for several operational agents.
  if (entityType === "order" || type.startsWith("order.")) {
    const payload = safeJsonParse(ev.payload);
    const newStage = payload?.new_stage || payload?.stage || "";
    // Heuristic: stages related to driver search/documentation map to Motorista.
    if (newStage === "busca_motorista" || newStage === "documentacao") return "motorista-agent";
    return "fretebras-agent";
  }

  if (type.startsWith("driver.") || type === "driver.qualified") return "motorista-agent";
  if (type.startsWith("compliance.") || type === "compliance.violation") return "motorista-agent";

  return null;
}

function agentFromApprovalRequest(ar) {
  const entityType = ar.entity_type || "";
  const approvalType = (ar.approval_type || "").toLowerCase();

  if (entityType === "quote") return "cotacao-agent";
  if (entityType === "financial_document") return "financeiro-agent";
  if (entityType === "order") {
    if (approvalType.includes("compliance")) return "motorista-agent";
    return "fretebras-agent";
  }

  return null;
}

/** Mapeia linhas de ai_usage_tracking (CFN) para os IDs do Control Room. */
function agentFromAiUsage(row) {
  const t = (row.analysis_type || "").toLowerCase();
  if (t.includes("quote") || t === "stage_gate_validation") return "cotacao-agent";
  if (t.includes("financial") || t === "approval_summary") return "financeiro-agent";
  if (t.includes("driver") || t.includes("compliance")) return "motorista-agent";
  if (t.includes("operational") || t.includes("report")) return "fretebras-agent";
  if (t.includes("dashboard") || t.includes("regulatory")) return "brain-agent";
  return "brain-agent";
}

function taskFromAiUsage(row) {
  const parts = [row.analysis_type, row.model_used].filter(Boolean);
  if (row.status && row.status !== "success") parts.push(`status:${row.status}`);
  return parts.join(" · ") || "ai_usage";
}

async function supabaseSelect(table, params) {
  const qs = new URLSearchParams(params);
  const url = `${SUPABASE_URL}/rest/v1/${table}?${qs.toString()}`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Supabase GET ${table} failed: ${res.status} ${text.slice(0, 200)}`);
  }
  return await res.json();
}

async function safeSelect(table, params) {
  try {
    return await supabaseSelect(table, params);
  } catch (e) {
    console.warn(`[ControlRoom] skip ${table}:`, e?.message || String(e));
    return [];
  }
}

async function buildAgentsSnapshot() {
  const base = listAgents(); // ids/metadata from local registry

  // If supabase isn't configured, keep it as demo but still provide consistent shape.
  if (!SUPABASE_ENABLED) {
    return base.map((a) => ({ ...a, status: "idle", caseId: null, task: null, startedAt: null, error: null }));
  }

  // Nota: o código do Navi referencia `quote_events`, mas essa tabela NÃO existe no schema CFN atual.
  // Fontes reais no schema: workflow_events, approval_requests, ai_usage_tracking, quotes, etc.

  const recentAiMs = 5 * 60 * 1000;
  const recentQuoteMs = 15 * 60 * 1000;
  const now = Date.now();

  const [workflowEvents, approvalRequests, aiUsage, quotesRecent] = await Promise.all([
    safeSelect("workflow_events", {
      select: "id,event_type,entity_type,entity_id,payload,status,error_message,created_at",
      order: "created_at.desc",
      limit: "50",
    }),
    safeSelect("approval_requests", {
      select: "id,entity_type,entity_id,approval_type,status,created_at",
      order: "created_at.desc",
      limit: "40",
    }),
    safeSelect("ai_usage_tracking", {
      select: "id,analysis_type,model_used,status,entity_type,entity_id,error_message,created_at,duration_ms",
      order: "created_at.desc",
      limit: "40",
    }),
    safeSelect("quotes", {
      select: "id,quote_code,stage,updated_at",
      order: "updated_at.desc",
      limit: "15",
    }),
  ]);

  const wfRelevant = (workflowEvents ?? []).filter((e) =>
    ["pending", "processing", "failed"].includes(e?.status)
  );
  const approvalsPending = (approvalRequests ?? []).filter((a) => a?.status === "pending");

  const aiRecent = (aiUsage ?? []).filter((r) => {
    const t = r?.created_at ? Date.parse(r.created_at) : 0;
    return t && now - t < recentAiMs;
  });

  const quotesHot = (quotesRecent ?? []).filter((q) => {
    const t = q?.updated_at ? Date.parse(q.updated_at) : 0;
    return t && now - t < recentQuoteMs;
  });

  const metricsLine =
    `[ControlRoom] rows workflow_events=${workflowEvents?.length ?? 0} relevant=${wfRelevant.length} ` +
    `approvals=${approvalRequests?.length ?? 0} pending=${approvalsPending.length} ` +
    `ai_usage=${aiUsage?.length ?? 0} recentAi=${aiRecent.length} quotesRecent=${quotesRecent?.length ?? 0} hotQuotes=${quotesHot.length}`;
  // Evita "spam" no terminal: só loga quando muda ou a cada ~60s.
  if (!globalThis.__cr_lastMetrics) globalThis.__cr_lastMetrics = "";
  if (!globalThis.__cr_lastMetricsAt) globalThis.__cr_lastMetricsAt = 0;
  const shouldLog =
    metricsLine !== globalThis.__cr_lastMetrics || now - globalThis.__cr_lastMetricsAt > 60_000;
  if (shouldLog) {
    globalThis.__cr_lastMetrics = metricsLine;
    globalThis.__cr_lastMetricsAt = now;
    console.log(metricsLine);
  }

  /** @type {Record<string, { rank: number, status: string, caseId: string | null, task: string | null, startedAt: string | null, error: string | null }>} */
  const best = {};

  function consider(id, rank, payload) {
    if (!id) return;
    if (!best[id]) {
      best[id] = { rank: 999, status: "idle", caseId: null, task: null, startedAt: null, error: null };
    }
    // rank menor = prioridade maior (1 erro > 2 espera > 3 em curso)
    if (rank > best[id].rank) return;
    if (rank < best[id].rank) {
      best[id] = { rank, ...payload };
      return;
    }
    // mesmo rank: mantém o primeiro
  }

  for (const ev of wfRelevant) {
    const aid = agentFromWorkflowEvent(ev);
    if (!aid) continue;
    const isErr = ev.status === "failed";
    const rank = isErr ? 1 : 3;
    consider(aid, rank, {
      status: isErr ? "error" : "running",
      caseId: ev.entity_id ?? null,
      task: taskFromWorkflowEvent(ev),
      startedAt: ev.created_at ?? null,
      error: isErr ? ev.error_message || "workflow failed" : null,
    });
  }

  for (const ar of approvalsPending) {
    const aid = agentFromApprovalRequest(ar);
    if (!aid) continue;
    consider(aid, 2, {
      status: "waiting",
      caseId: ar.entity_id ?? null,
      task: ar.approval_type || "approval",
      startedAt: ar.created_at ?? null,
      error: null,
    });
  }

  for (const row of aiRecent) {
    const aid = agentFromAiUsage(row);
    if (!aid) continue;
    const isErr = row.status && row.status !== "success";
    const rank = isErr ? 1 : 3;
    consider(aid, rank, {
      status: isErr ? "error" : "running",
      caseId: row.entity_id ?? null,
      task: taskFromAiUsage(row),
      startedAt: row.created_at ?? null,
      error: isErr ? row.error_message || String(row.status) : null,
    });
  }

  for (const q of quotesHot) {
    consider("cotacao-agent", 3, {
      status: "running",
      caseId: q.id ?? null,
      task: `quote:${q.stage || "?"}` + (q.quote_code ? ` (${q.quote_code})` : ""),
      startedAt: q.updated_at ?? null,
      error: null,
    });
  }

  // Se não houver nada "quente", pelo menos mostramos o último quote para dar contexto no UI.
  const latestQuote = (quotesRecent ?? [])[0] ?? null;
  if (latestQuote) {
    consider("cotacao-agent", 10, {
      status: "idle",
      caseId: latestQuote.id ?? null,
      task: `quote:${latestQuote.stage || "?"}` + (latestQuote.quote_code ? ` (${latestQuote.quote_code})` : ""),
      startedAt: latestQuote.updated_at ?? null,
      error: null,
    });
  }

  return base.map((a) => {
    const b = best[a.id];
    if (!b || b.rank === 0) {
      return { ...a, status: "idle", caseId: null, task: null, startedAt: null, error: null };
    }
    return {
      ...a,
      status: b.status,
      caseId: b.caseId,
      task: b.task,
      startedAt: b.startedAt,
      error: b.error,
    };
  });
}

// Garantir pasta de logs
const logsDir = join(COFRE_PATH, "logs", "meetings");
if (!existsSync(logsDir)) {
  mkdirSync(logsDir, { recursive: true });
}

const wss = new WebSocketServer({ port: PORT });
const clients = new Set();
let lastStatusByAgent = new Map();

async function broadcastAgentsAndStatus() {
  const snapshot = await buildAgentsSnapshot();

  for (const ws of clients) {
    if (ws.readyState !== 1) continue;
    ws.send(JSON.stringify({ type: "agents", data: snapshot }));
  }

  // Send per-agent status transitions so the UI can animate movement.
  for (const a of snapshot) {
    const prev = lastStatusByAgent.get(a.id);
    if (prev !== a.status) {
      lastStatusByAgent.set(a.id, a.status);
      for (const ws of clients) {
        if (ws.readyState !== 1) continue;
        ws.send(JSON.stringify({ type: "status", agentId: a.id, status: a.status }));
      }
    }
  }
}

console.log(`Agent Office Backend running on ws://localhost:${PORT}`);
console.log(`Control Room UI: http://localhost:${UI_PORT}/`);
console.log(`Cofre: ${COFRE_PATH}`);
console.log(`Agents: ${listAgents().map((a) => a.id).join(", ")}`);
console.log(`Council: ${listCouncil().map((a) => a.id).join(", ")}`);

// ────────────────────────────────────────────────────────────────
// Static UI server (evita `file://` origin issues no browser)
// ────────────────────────────────────────────────────────────────
function contentTypeFor(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js") return "application/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".ico") return "image/x-icon";
  return "application/octet-stream";
}

const uiServer = createServer((req, res) => {
  try {
    const rawUrl = req.url || "/";
    const urlPath = rawUrl.split("?")[0] || "/";
    const rel = urlPath === "/" ? "/index.html" : urlPath;

    // path traversal protection
    const requested = normalize(join(UI_ROOT, rel));
    if (!requested.startsWith(UI_ROOT)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    if (!existsSync(requested)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    const body = readFileSync(requested);
    res.writeHead(200, {
      "Content-Type": contentTypeFor(requested),
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch (e) {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`Server error: ${e?.message || String(e)}`);
  }
});

uiServer.listen(UI_PORT, "127.0.0.1");

wss.on("connection", (ws) => {
  console.log("Client connected");
  clients.add(ws);

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      ws.send(JSON.stringify({ type: "error", error: "Invalid JSON" }));
      return;
    }

    switch (msg.action) {
      case "ping":
        ws.send(JSON.stringify({ type: "pong" }));
        break;

      case "list-agents":
        try {
          ws.send(JSON.stringify({ type: "agents", data: await buildAgentsSnapshot() }));
        } catch (e) {
          ws.send(JSON.stringify({ type: "error", error: e?.message || String(e) }));
        }
        break;

      case "list-council":
        ws.send(JSON.stringify({ type: "council", data: listCouncil() }));
        break;

      case "meeting": {
        const { agents: agentIds, prompt, mode, group } = msg;

        if (!agentIds?.length || !prompt) {
          ws.send(
            JSON.stringify({
              type: "error",
              error: "Falta agents[] ou prompt",
            })
          );
          break;
        }

        console.log(
          `Meeting: ${mode || "chat"} | agents: ${agentIds.join(", ")} | prompt: ${prompt.slice(0, 80)}...`
        );

        await runMeeting({
          agentIds,
          prompt,
          mode: mode || "chat",
          group: group || "operacional",

          onMessage: (data) => {
            ws.send(JSON.stringify({ type: "message", agent: data.agent, content: data.content }));
          },

          onAgentStatus: (data) => {
            ws.send(JSON.stringify({ type: "status", ...data }));
          },

          onComplete: (data) => {
            ws.send(JSON.stringify({ type: "complete", data }));
            logMeeting(data, prompt);
          },

          onError: (data) => {
            ws.send(JSON.stringify({ type: "error", ...data }));
          },
        });
        break;
      }

      default:
        ws.send(
          JSON.stringify({ type: "error", error: `Unknown action: ${msg.action}` })
        );
    }
  });

  ws.on("close", () => {
    console.log("Client disconnected");
    clients.delete(ws);
  });
});

// Polling loop: keep the Control Room synced with real operational state.
// (Since we don't yet have Supabase realtime here, polling is the safe first step.)
const POLL_INTERVAL_MS = Number(process.env.CONTROLROOM_POLL_MS || 10_000);
let pollInFlight = false;

async function pollLoop() {
  // Só faz polling quando houver UI conectada.
  if (clients.size === 0) {
    setTimeout(pollLoop, POLL_INTERVAL_MS);
    return;
  }

  // Evita sobreposição se um ciclo demorar mais que o intervalo.
  if (!pollInFlight) {
    pollInFlight = true;
    try {
      await broadcastAgentsAndStatus();
    } catch (e) {
      console.error("Supabase polling error:", e?.message || String(e));
    } finally {
      pollInFlight = false;
    }
  }

  setTimeout(pollLoop, POLL_INTERVAL_MS);
}

setTimeout(pollLoop, 1_000);

/**
 * Salva log da reuniao no cofre.
 */
function logMeeting(data, prompt) {
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 16).replace(":", "-");
  const ts = now.toISOString();
  const base = `meeting-${date}-${time}`;
  const group = data.group || "operacional";
  const responses = data.responses || [];

  // --- Relatório MD estruturado ---
  let md = `---
tags: [log, meeting, ${group}]
date: ${date}
timestamp: ${ts}
group: ${group}
agents: [${data.agentIds?.join(", ")}]
mode: ${data.mode}
responses_count: ${responses.length}
---

# Reunião ${date} ${time.replace("-", ":")} — ${group === "conselho" ? "Conselho de Pensadores" : "Operacional"}

## Prompt
${prompt}

## Participantes
${data.agentIds?.map((id) => `- ${id}`).join("\n")}

## Modo
${data.mode}

## Respostas
`;

  for (const r of responses) {
    if (r.type === "error") {
      md += `\n### ❌ ${r.agent}\n> ERRO: ${r.content}\n`;
    } else {
      md += `\n### ${r.agent}\n${r.content}\n`;
    }
  }

  md += `\n---\n_Gerado automaticamente pelo Agent Office em ${ts}_\n`;

  // --- JSON para consumo por agentes ---
  const jsonData = {
    id: base,
    timestamp: ts,
    date,
    group,
    mode: data.mode,
    prompt,
    agents: data.agentIds,
    responses: responses.map((r) => ({
      agent: r.agent,
      status: r.type === "error" ? "error" : "ok",
      content: r.content,
    })),
  };

  try {
    writeFileSync(join(logsDir, `${base}.md`), md, "utf-8");
    writeFileSync(join(logsDir, `${base}.json`), JSON.stringify(jsonData, null, 2), "utf-8");
    console.log(`Meeting logged: ${base}.md + .json`);
  } catch (err) {
    console.error(`Failed to log meeting: ${err.message}`);
  }
}
