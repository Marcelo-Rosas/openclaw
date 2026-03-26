/**
 * Agent Office API — Cloudflare Worker
 * REST API que substitui o WebSocket backend local.
 */

import { listAgents, listCouncil, loadAgentDefinitions } from "./agent-registry";
import { runMeeting, type MeetingResult } from "./agent-runner";

export interface Env {
  LOGS: KVNamespace;
  SUPABASE_URL: string;
  SUPABASE_KEY: string;
  GEMINI_API_KEY: string;
}

// CORS headers for Pages → Worker communication
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

function error(msg: string, status = 400): Response {
  return json({ error: msg }, status);
}

// ── Supabase helper ──
async function supabaseSelect(env: Env, table: string, params: Record<string, string>) {
  const qs = new URLSearchParams(params);
  const url = `${env.SUPABASE_URL}/rest/v1/${table}?${qs.toString()}`;
  const res = await fetch(url, {
    headers: {
      apikey: env.SUPABASE_KEY,
      Authorization: `Bearer ${env.SUPABASE_KEY}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) return [];
  return (await res.json()) as any[];
}

// ── Agent snapshot (same logic as local backend) ──
function safeJsonParse(v: any) {
  if (v && typeof v === "string") {
    try { return JSON.parse(v); } catch { return null; }
  }
  return v ?? null;
}

function taskFromWorkflowEvent(ev: any): string {
  const payload = safeJsonParse(ev.payload);
  const type = ev.event_type || "";
  if (type === "quote.stage_changed" && payload?.new_stage) return `quote:${payload.new_stage}`;
  if (type === "order.stage_changed" && payload?.new_stage) return `order:${payload.new_stage}`;
  if (type === "driver.qualified" && payload?.status) return `driver:${payload.status}`;
  if (type === "financial.status_changed" && payload?.new_status) return `financial:${payload.new_status}`;
  if (type === "compliance.violation") return `compliance:${safeJsonParse(ev.payload)?.check_type || "violation"}`;
  return type || "workflow";
}

function agentFromWorkflowEvent(ev: any): string | null {
  const type = ev.event_type || "";
  const entityType = ev.entity_type || "";
  if (entityType === "quote" || type.startsWith("quote.")) return "cotacao-agent";
  if (entityType === "financial_document" || type.startsWith("financial.")) return "financeiro-agent";
  if (entityType === "order" || type.startsWith("order.")) {
    const payload = safeJsonParse(ev.payload);
    const stage = payload?.new_stage || payload?.stage || "";
    if (stage === "busca_motorista" || stage === "documentacao") return "motorista-agent";
    return "fretebras-agent";
  }
  if (type.startsWith("driver.") || type.startsWith("compliance.")) return "motorista-agent";
  return null;
}

function agentFromApprovalRequest(ar: any): string | null {
  const entityType = ar.entity_type || "";
  if (entityType === "quote") return "cotacao-agent";
  if (entityType === "financial_document") return "financeiro-agent";
  if (entityType === "order") return "fretebras-agent";
  return null;
}

function agentFromAiUsage(row: any): string {
  const t = (row.analysis_type || "").toLowerCase();
  if (t.includes("quote") || t === "stage_gate_validation") return "cotacao-agent";
  if (t.includes("financial") || t === "approval_summary") return "financeiro-agent";
  if (t.includes("driver") || t.includes("compliance")) return "motorista-agent";
  if (t.includes("operational") || t.includes("report")) return "fretebras-agent";
  return "brain-agent";
}

async function buildAgentsSnapshot(env: Env) {
  const base = listAgents();

  if (!env.SUPABASE_URL || !env.SUPABASE_KEY) {
    return base.map((a) => ({ ...a, status: "idle", caseId: null, task: null, startedAt: null, error: null }));
  }

  const [workflowEvents, approvalRequests, aiUsage, quotesRecent] = await Promise.all([
    supabaseSelect(env, "workflow_events", {
      select: "id,event_type,entity_type,entity_id,payload,status,error_message,created_at",
      order: "created_at.desc", limit: "50",
    }),
    supabaseSelect(env, "approval_requests", {
      select: "id,entity_type,entity_id,approval_type,status,created_at",
      order: "created_at.desc", limit: "40",
    }),
    supabaseSelect(env, "ai_usage_tracking", {
      select: "id,analysis_type,model_used,status,entity_type,entity_id,error_message,created_at,duration_ms",
      order: "created_at.desc", limit: "40",
    }),
    supabaseSelect(env, "quotes", {
      select: "id,quote_code,stage,updated_at",
      order: "updated_at.desc", limit: "15",
    }),
  ]);

  const now = Date.now();
  const recentAiMs = 5 * 60 * 1000;
  const recentQuoteMs = 15 * 60 * 1000;

  const wfRelevant = workflowEvents.filter((e) => ["pending", "processing", "failed"].includes(e?.status));
  const approvalsPending = approvalRequests.filter((a) => a?.status === "pending");
  const aiRecent = aiUsage.filter((r) => r?.created_at && now - Date.parse(r.created_at) < recentAiMs);
  const quotesHot = quotesRecent.filter((q) => q?.updated_at && now - Date.parse(q.updated_at) < recentQuoteMs);

  type BestEntry = { rank: number; status: string; caseId: string | null; task: string | null; startedAt: string | null; error: string | null };
  const best: Record<string, BestEntry> = {};

  function consider(id: string | null, rank: number, payload: Omit<BestEntry, "rank">) {
    if (!id) return;
    if (!best[id]) best[id] = { rank: 999, status: "idle", caseId: null, task: null, startedAt: null, error: null };
    if (rank >= best[id].rank) return;
    best[id] = { rank, ...payload };
  }

  for (const ev of wfRelevant) {
    const aid = agentFromWorkflowEvent(ev);
    const isErr = ev.status === "failed";
    consider(aid, isErr ? 1 : 3, {
      status: isErr ? "error" : "running",
      caseId: ev.entity_id ?? null,
      task: taskFromWorkflowEvent(ev),
      startedAt: ev.created_at ?? null,
      error: isErr ? ev.error_message || "workflow failed" : null,
    });
  }

  for (const ar of approvalsPending) {
    consider(agentFromApprovalRequest(ar), 2, {
      status: "waiting", caseId: ar.entity_id ?? null,
      task: ar.approval_type || "approval", startedAt: ar.created_at ?? null, error: null,
    });
  }

  for (const row of aiRecent) {
    const isErr = row.status && row.status !== "success";
    consider(agentFromAiUsage(row), isErr ? 1 : 3, {
      status: isErr ? "error" : "running",
      caseId: row.entity_id ?? null,
      task: [row.analysis_type, row.model_used].filter(Boolean).join(" · ") || "ai_usage",
      startedAt: row.created_at ?? null,
      error: isErr ? row.error_message || String(row.status) : null,
    });
  }

  for (const q of quotesHot) {
    consider("cotacao-agent", 3, {
      status: "running", caseId: q.id ?? null,
      task: `quote:${q.stage || "?"}` + (q.quote_code ? ` (${q.quote_code})` : ""),
      startedAt: q.updated_at ?? null, error: null,
    });
  }

  const latestQuote = quotesRecent[0] ?? null;
  if (latestQuote) {
    consider("cotacao-agent", 10, {
      status: "idle", caseId: latestQuote.id ?? null,
      task: `quote:${latestQuote.stage || "?"}` + (latestQuote.quote_code ? ` (${latestQuote.quote_code})` : ""),
      startedAt: latestQuote.updated_at ?? null, error: null,
    });
  }

  return base.map((a) => {
    const b = best[a.id];
    if (!b || b.rank >= 999) return { ...a, status: "idle", caseId: null, task: null, startedAt: null, error: null };
    return { ...a, status: b.status, caseId: b.caseId, task: b.task, startedAt: b.startedAt, error: b.error };
  });
}

// ── Log meeting to KV ──
async function logMeeting(env: Env, result: MeetingResult) {
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 16).replace(":", "-");
  const key = `meeting-${date}-${time}`;

  await env.LOGS.put(key, JSON.stringify({
    id: key,
    timestamp: now.toISOString(),
    date,
    group: result.group,
    mode: result.mode,
    prompt: result.prompt,
    agents: result.agentIds,
    responses: result.responses,
  }), { expirationTtl: 60 * 60 * 24 * 90 }); // 90 days
}

// ── Router ──
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // GET /api/agents — snapshot with Supabase status
    if (path === "/api/agents" && request.method === "GET") {
      const snapshot = await buildAgentsSnapshot(env);
      return json(snapshot);
    }

    // GET /api/council — list council members
    if (path === "/api/council" && request.method === "GET") {
      return json(listCouncil());
    }

    // POST /api/meeting — run an agent meeting
    if (path === "/api/meeting" && request.method === "POST") {
      const body = (await request.json()) as any;
      const { agents: agentIds, prompt, mode, group } = body;

      if (!agentIds?.length || !prompt) {
        return error("Falta agents[] ou prompt");
      }

      if (!env.GEMINI_API_KEY) {
        return error("GEMINI_API_KEY not configured", 500);
      }

      const result = await runMeeting({
        agentIds,
        prompt,
        mode: mode || "chat",
        group: group || "operacional",
        geminiApiKey: env.GEMINI_API_KEY,
      });

      // Log to KV in background
      const ctx = (globalThis as any).ctx;
      if (ctx?.waitUntil) {
        ctx.waitUntil(logMeeting(env, result));
      } else {
        await logMeeting(env, result);
      }

      return json(result);
    }

    // GET /api/logs — list meeting logs
    if (path === "/api/logs" && request.method === "GET") {
      const list = await env.LOGS.list({ prefix: "meeting-", limit: 50 });
      const keys = list.keys.map((k) => k.name);
      return json(keys);
    }

    // GET /api/logs/:id — get specific log
    if (path.startsWith("/api/logs/") && request.method === "GET") {
      const id = path.slice("/api/logs/".length);
      const data = await env.LOGS.get(id);
      if (!data) return error("Log not found", 404);
      return new Response(data, { headers: { "Content-Type": "application/json", ...corsHeaders } });
    }

    // Health check
    if (path === "/" || path === "/api/health") {
      return json({ status: "ok", service: "agent-office-api", supabase: Boolean(env.SUPABASE_URL) });
    }

    return error("Not found", 404);
  },
} satisfies ExportedHandler<Env>;
