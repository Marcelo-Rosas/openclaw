/**
 * Agent Office API — Cloudflare Worker
 * REST API que substitui o WebSocket backend local.
 */

import { listAgents, listCouncil, loadAgentDefinitions } from "./agent-registry";
import { runMeeting, type MeetingResult } from "./agent-runner";

export interface Env {
  LOGS: KVNamespace;
  // REPORTS: R2Bucket; // disabled until R2 is enabled
  SUPABASE_URL: string;
  SUPABASE_KEY: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  SUPABASE_ALLOW_ANON_QUEUE_WRITES?: string;
  GEMINI_API_KEY: string;
  CONTROLROOM_API_KEY?: string;
  OLLAMA_BASE_URL?: string;
  OLLAMA_API_KEY?: string;
}

// CORS headers for Pages → Worker communication (restricted allow-list)
const ALLOWED_ORIGIN_PATTERNS: RegExp[] = [
  /^https:\/\/agent-office-ui\.pages\.dev$/i,
  /^https:\/\/[a-z0-9-]+\.agent-office-ui\.pages\.dev$/i, // preview deploys
  /^https:\/\/app-control-room\.vectracargo\.com\.br$/i,
  // optional staging/preview custom domains (keep if you add them later)
  /^https:\/\/app-control-room-(preview|staging)\.vectracargo\.com\.br$/i,
];

function corsHeadersFor(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  const allowOrigin =
    !origin
      ? "" // non-browser clients (curl) won't send Origin
      : ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin))
        ? origin
        : "";

  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-API-Key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (allowOrigin) h["Access-Control-Allow-Origin"] = allowOrigin;
  return h;
}

function json(request: Request, data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeadersFor(request) },
  });
}

function error(request: Request, msg: string, status = 400): Response {
  return json(request, { error: msg }, status);
}

function guessContentType(name: string): string {
  const n = String(name || "").toLowerCase();
  if (n.endsWith(".pdf")) return "application/pdf";
  if (n.endsWith(".json")) return "application/json";
  if (n.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function requireApiKey(request: Request, env: Env): Response | null {
  // If not configured, don't block (useful during bring-up), but strongly recommended to set in prod.
  if (!env.CONTROLROOM_API_KEY) return null;
  const provided = request.headers.get("x-api-key") || request.headers.get("X-API-Key") || "";
  if (!provided || provided !== env.CONTROLROOM_API_KEY) {
    return error(request, "Unauthorized", 401);
  }
  return null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = payload + "=".repeat((4 - (payload.length % 4 || 4)) % 4);
    const json = atob(padded);
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isServiceRoleKey(key: string | undefined): boolean {
  if (!key) return false;
  const payload = decodeJwtPayload(key);
  const role = String(payload?.role ?? "");
  return role === "service_role";
}

function getSupabaseReadKey(env: Env): string {
  return env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY || env.SUPABASE_ANON_KEY || "";
}

function getSupabaseWriteKey(env: Env): { key: string; mode: "service_role" | "non_service_role" | "missing" } {
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY || env.SUPABASE_ANON_KEY || "";
  if (!key) return { key: "", mode: "missing" };
  if (isServiceRoleKey(key)) return { key, mode: "service_role" };
  return { key, mode: "non_service_role" };
}

type WhatsAppQueueItem = {
  id: string;
  key: string;
  createdAt: string;
  updatedAt: string;
  status: "pending" | "sent" | "failed";
  source: "control-room";
  agentId: string;
  functionName: "send-whatsapp-message";
  payload: {
    target: string;
    message: string;
  };
  providerMessageId?: string | null;
  error?: string | null;
};

function rowToWhatsAppItem(row: Record<string, unknown>): WhatsAppQueueItem {
  const created = row.created_at != null ? String(row.created_at) : new Date().toISOString();
  const updated = row.updated_at != null ? String(row.updated_at) : created;
  return {
    id: String(row.id),
    key: String(row.queue_key),
    createdAt: created,
    updatedAt: updated,
    status: row.status as WhatsAppQueueItem["status"],
    source: "control-room",
    agentId: String(row.agent_id),
    functionName: "send-whatsapp-message",
    payload: {
      target: String(row.target),
      message: String(row.message),
    },
    providerMessageId: row.provider_message_id != null ? String(row.provider_message_id) : null,
    error: row.error_message != null ? String(row.error_message) : null,
  };
}

async function enqueueWhatsAppJob(env: Env, input: {
  agentId: string;
  target: string;
  message: string;
  campaignId?: string;
  campaignKey?: string;
  quoteId?: string | null;
  clientId?: string | null;
  clientName?: string | null;
}) {
  const id = crypto.randomUUID();
  const ts = Date.now();
  const key = `queue:whatsapp:${ts}:${id}`;
  if (!env.SUPABASE_URL) {
    throw new Error("SUPABASE_URL não configurado no Worker");
  }
  const writeAuth = getSupabaseWriteKey(env);
  const canWriteWithNonServiceRole = String(env.SUPABASE_ALLOW_ANON_QUEUE_WRITES || "").toLowerCase() === "true";
  if (writeAuth.mode === "missing") {
    throw new Error("Chave Supabase de escrita ausente (configure SUPABASE_SERVICE_ROLE_KEY ou SUPABASE_KEY).");
  }
  if (writeAuth.mode === "non_service_role" && !canWriteWithNonServiceRole) {
    throw new Error(
      "Chave Supabase sem role de escrita segura. Configure SUPABASE_SERVICE_ROLE_KEY no Worker " +
      "ou defina SUPABASE_ALLOW_ANON_QUEUE_WRITES=true explicitamente para ambientes controlados."
    );
  }
  const row = await supabaseInsert(env, "agent_office_whatsapp_queue", {
    id,
    queue_key: key,
    agent_id: input.agentId,
    target: input.target,
    message: input.message,
    status: "pending",
  });
  if (!row) {
    throw new Error(
      `Falha ao gravar fila WhatsApp no Supabase (table=agent_office_whatsapp_queue, ` +
      `mode=${writeAuth.mode}, target=${input.target}).`
    );
  }
  return rowToWhatsAppItem(row);
}

type FollowupRecipient = {
  phone: string;
  clientId: string | null;
  clientName: string;
  quoteIds: string[];
};

type FollowupCampaign = {
  id: string;
  key: string;
  createdAt: string;
  createdByAgent: string;
  status: "draft" | "approved" | "sent" | "failed";
  target: string;
  periodDays: number;
  recipients: FollowupRecipient[];
  messageTemplate: string;
  quoteIds: string[];
  clientIds: string[];
  queueKeys: string[];
  failures: Array<{ phone: string; error: string }>;
  approval: {
    required: boolean;
    approvedAt: string | null;
    approvedBy: string | null;
  };
};

function normalizePhone(raw: string | null | undefined): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  if (!digits) return "";
  // Keep brazilian numbers in E.164-like numeric format (without +).
  return digits.startsWith("55") ? digits : `55${digits}`;
}

function renderFollowupMessage(template: string, recipient: FollowupRecipient): string {
  return template
    .replace(/\{\{\s*client_name\s*\}\}/gi, recipient.clientName || "cliente")
    .replace(/\{\{\s*quote_count\s*\}\}/gi, String(recipient.quoteIds.length));
}

async function saveCampaign(env: Env, campaign: FollowupCampaign): Promise<void> {
  await env.LOGS.put(campaign.key, JSON.stringify(campaign), { expirationTtl: 60 * 60 * 24 * 30 });
}

async function loadCampaign(env: Env, campaignKey: string): Promise<FollowupCampaign | null> {
  const raw = await env.LOGS.get(campaignKey);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FollowupCampaign;
  } catch {
    return null;
  }
}

async function resolveNegotiationRecipients(
  env: Env,
  params: Record<string, unknown>
): Promise<{ recipients: FollowupRecipient[]; quoteIds: string[]; clientIds: string[]; periodDays: number }> {
  if (!env.SUPABASE_URL) {
    throw new Error("SUPABASE_URL não configurado no Worker");
  }
  const key = getSupabaseReadKey(env);
  if (!key) {
    throw new Error("Chave Supabase de leitura ausente (SUPABASE_SERVICE_ROLE_KEY/SUPABASE_KEY/SUPABASE_ANON_KEY).");
  }

  const periodRaw = Number(params?.period_days ?? 7);
  const periodDays = Number.isFinite(periodRaw) ? Math.max(1, Math.min(30, periodRaw)) : 7;
  const sinceIso = new Date(Date.now() - periodDays * 86400000).toISOString();
  const limitQuotesRaw = Number(params?.limit_quotes ?? 120);
  const limitQuotes = Number.isFinite(limitQuotesRaw) ? Math.max(10, Math.min(200, limitQuotesRaw)) : 120;

  const qQuotes = new URLSearchParams({
    select: "id,quote_code,client_id,client_name,stage,updated_at",
    stage: "eq.negociacao",
    updated_at: `gte.${sinceIso}`,
    order: "updated_at.desc",
    limit: String(limitQuotes),
  });
  const quotesUrl = `${env.SUPABASE_URL}/rest/v1/quotes?${qQuotes.toString()}`;
  const quotesRes = await fetch(quotesUrl, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
  });
  if (!quotesRes.ok) {
    const txt = await quotesRes.text().catch(() => "");
    throw new Error(`Erro ao buscar quotes em negociação: ${quotesRes.status} ${txt.slice(0, 300)}`);
  }

  const quotes = (await quotesRes.json()) as Array<{
    id: string;
    client_id?: string | null;
    client_name?: string | null;
  }>;
  if (!quotes.length) {
    return { recipients: [], quoteIds: [], clientIds: [], periodDays };
  }

  const quoteIds = quotes.map((q) => q.id);
  const clientIds = Array.from(new Set(quotes.map((q) => String(q.client_id || "")).filter(Boolean)));
  const clientsById: Record<string, { name: string; phone: string }> = {};
  if (clientIds.length) {
    const qClients = new URLSearchParams({
      select: "id,name,phone",
      id: `in.(${clientIds.join(",")})`,
      limit: String(Math.min(200, clientIds.length + 20)),
    });
    const clientsUrl = `${env.SUPABASE_URL}/rest/v1/clients?${qClients.toString()}`;
    const clientsRes = await fetch(clientsUrl, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
    });
    if (clientsRes.ok) {
      const clients = (await clientsRes.json()) as Array<{ id: string; name?: string | null; phone?: string | null }>;
      for (const c of clients) {
        clientsById[c.id] = {
          name: String(c.name || ""),
          phone: normalizePhone(c.phone),
        };
      }
    }
  }

  const byPhone: Record<string, FollowupRecipient> = {};
  for (const q of quotes) {
    const cid = q.client_id ? String(q.client_id) : null;
    const fallbackName = String(q.client_name || "Cliente");
    const client = cid ? clientsById[cid] : undefined;
    const phone = normalizePhone(client?.phone);
    if (!phone) continue;
    if (!byPhone[phone]) {
      byPhone[phone] = {
        phone,
        clientId: cid,
        clientName: client?.name || fallbackName,
        quoteIds: [],
      };
    }
    byPhone[phone].quoteIds.push(q.id);
  }

  const limitRecipientsRaw = Number(params?.limit_recipients ?? 25);
  const limitRecipients = Number.isFinite(limitRecipientsRaw)
    ? Math.max(1, Math.min(100, limitRecipientsRaw))
    : 25;

  const recipients = Object.values(byPhone)
    .sort((a, b) => b.quoteIds.length - a.quoteIds.length)
    .slice(0, limitRecipients);

  return {
    recipients,
    quoteIds,
    clientIds,
    periodDays,
  };
}

async function dispatchCampaign(env: Env, agentId: string, campaign: FollowupCampaign): Promise<FollowupCampaign> {
  const queueKeys: string[] = [];
  const failures: Array<{ phone: string; error: string }> = [];
  for (const r of campaign.recipients) {
    try {
      const message = renderFollowupMessage(campaign.messageTemplate, r);
      const item = await enqueueWhatsAppJob(env, {
        agentId,
        target: r.phone,
        message,
        campaignId: campaign.id,
        campaignKey: campaign.key,
        quoteId: r.quoteIds[0] || null,
        clientId: r.clientId,
        clientName: r.clientName,
      });
      queueKeys.push(item.key);
    } catch (e: any) {
      failures.push({ phone: r.phone, error: String(e?.message || e) });
    }
  }
  const updated: FollowupCampaign = {
    ...campaign,
    status: failures.length ? (queueKeys.length ? "sent" : "failed") : "sent",
    queueKeys,
    failures,
    approval: {
      ...campaign.approval,
      approvedAt: campaign.approval.approvedAt || new Date().toISOString(),
    },
  };
  await saveCampaign(env, updated);
  return updated;
}

async function executeAgentFunction(env: Env, input: {
  agentId: string;
  functionName: string;
  params: Record<string, unknown>;
}): Promise<string> {
  const { functionName, params } = input;

  switch (functionName) {
    case "send-whatsapp-message": {
      const target = String(params?.target ?? "").trim();
      const message = String(params?.message ?? "").trim();
      if (!target || !message) {
        throw new Error("send-whatsapp-message requer params.target e params.message");
      }

      if (target === "clientes_em_negociacao") {
        const resolved = await resolveNegotiationRecipients(env, params);
        const campaignId = crypto.randomUUID();
        const campaignKey = `campaign:whatsapp:${Date.now()}:${campaignId}`;
        const approvalRequired = String(params?.approval_required ?? "true").toLowerCase() !== "false";
        const campaign: FollowupCampaign = {
          id: campaignId,
          key: campaignKey,
          createdAt: new Date().toISOString(),
          createdByAgent: input.agentId,
          status: approvalRequired ? "draft" : "approved",
          target,
          periodDays: resolved.periodDays,
          recipients: resolved.recipients,
          messageTemplate: message,
          quoteIds: resolved.quoteIds,
          clientIds: resolved.clientIds,
          queueKeys: [],
          failures: [],
          approval: {
            required: approvalRequired,
            approvedAt: approvalRequired ? null : new Date().toISOString(),
            approvedBy: approvalRequired ? null : "agent_auto_approved",
          },
        };
        await saveCampaign(env, campaign);

        if (approvalRequired) {
          return JSON.stringify({
            ok: true,
            mode: "campaign_draft",
            campaign_key: campaign.key,
            recipients_count: campaign.recipients.length,
            quote_ids_count: campaign.quoteIds.length,
            note:
              "Campanha criada em rascunho. Para disparar, execute approve-whatsapp-campaign com campaign_key e approved_by.",
          });
        }

        const dispatched = await dispatchCampaign(env, input.agentId, campaign);
        return JSON.stringify({
          ok: dispatched.status !== "failed",
          mode: "campaign_sent",
          campaign_key: dispatched.key,
          sent_count: dispatched.queueKeys.length,
          failed_count: dispatched.failures.length,
        });
      }

      const item = await enqueueWhatsAppJob(env, {
        agentId: input.agentId,
        target,
        message,
      });
      return `Fila WhatsApp criada com sucesso. key=${item.key} status=${item.status}`;
    }

    case "approve-whatsapp-campaign": {
      const campaignKey = String(params?.campaign_key ?? "").trim();
      const approvedBy = String(params?.approved_by ?? "manual_approval").trim();
      if (!campaignKey) {
        throw new Error("approve-whatsapp-campaign requer params.campaign_key");
      }
      const campaign = await loadCampaign(env, campaignKey);
      if (!campaign) {
        throw new Error(`Campanha não encontrada: ${campaignKey}`);
      }
      if (!campaign.approval.required) {
        return JSON.stringify({
          ok: true,
          mode: "already_non_approval_campaign",
          campaign_key: campaign.key,
        });
      }
      if (campaign.status === "sent") {
        return JSON.stringify({
          ok: true,
          mode: "already_sent",
          campaign_key: campaign.key,
          sent_count: campaign.queueKeys.length,
        });
      }
      const approved: FollowupCampaign = {
        ...campaign,
        status: "approved",
        approval: {
          ...campaign.approval,
          approvedAt: new Date().toISOString(),
          approvedBy,
        },
      };
      await saveCampaign(env, approved);
      const dispatched = await dispatchCampaign(env, campaign.createdByAgent || input.agentId, approved);
      return JSON.stringify({
        ok: dispatched.status !== "failed",
        mode: "campaign_sent",
        campaign_key: dispatched.key,
        sent_count: dispatched.queueKeys.length,
        failed_count: dispatched.failures.length,
      });
    }

    case "get-quote-metrics": {
      console.log("Executando get-quote-metrics no worker...");
      const key = getSupabaseReadKey(env);
      if (!env.SUPABASE_URL || !key) {
        return JSON.stringify({ error: "Supabase nao configurado" });
      }

      const rawPeriod = params?.period_days;
      const period_days =
        typeof rawPeriod === "number" && Number.isFinite(rawPeriod)
          ? rawPeriod
          : Math.max(1, Math.min(365, Number(rawPeriod) || 7));

      const since = new Date(Date.now() - period_days * 86400000).toISOString();
      const route_substring = String(params?.route_substring ?? "").trim().toLowerCase();
      const origin_contains = String(params?.origin_contains ?? "").trim().toLowerCase();
      const destination_contains = String(params?.destination_contains ?? "").trim().toLowerCase();
      const client_name_contains = String(params?.client_name_contains ?? "").trim();

      const qs = new URLSearchParams({
        select: "id,stage,value,origin,destination,client_name,created_at",
        created_at: `gte.${since}`,
        order: "created_at.desc",
        limit: "200",
      });
      if (client_name_contains) {
        qs.set("client_name", `ilike.*${client_name_contains}*`);
      }
      const url = `${env.SUPABASE_URL}/rest/v1/quotes?${qs.toString()}`;
      const res = await fetch(url, {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        return JSON.stringify({
          error: `Erro no Supabase: ${res.status} ${txt.slice(0, 300)}`,
        });
      }

      const quotes = (await res.json()) as Array<{
        id?: string | null;
        stage?: string | null;
        value?: number | null;
        origin?: string | null;
        destination?: string | null;
        client_name?: string | null;
      }>;

      const period_total_quotes = quotes.length;
      const scoped = quotes.filter((q) => {
        const origin = String(q.origin || "").toLowerCase();
        const destination = String(q.destination || "").toLowerCase();
        const route = `${origin} -> ${destination}`;
        if (route_substring && !route.includes(route_substring)) return false;
        if (origin_contains && !origin.includes(origin_contains)) return false;
        if (destination_contains && !destination.includes(destination_contains)) return false;
        return true;
      });

      const total = scoped.length;
      const converted = scoped.filter((q) => q.stage === "ganho").length;
      const conversion_rate = total > 0 ? Math.round((converted / total) * 1000) / 10 : 0;

      const values = scoped
        .map((q) => q.value)
        .filter((v): v is number => v != null && typeof v === "number" && v > 0);
      const avg_value =
        values.length > 0
          ? Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 100) / 100
          : 0;

      const stages_breakdown: Record<string, number> = {};
      for (const q of scoped) {
        const s = q.stage || "sem_stage";
        stages_breakdown[s] = (stages_breakdown[s] || 0) + 1;
      }

      const routeCount: Record<string, number> = {};
      for (const q of scoped) {
        if (q.origin && q.destination) {
          const route = `${q.origin} -> ${q.destination}`;
          routeCount[route] = (routeCount[route] || 0) + 1;
        }
      }
      const top_routes = Object.entries(routeCount)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([route, count]) => ({ route, count }));

      const quote_ids = scoped.map((q) => q.id).filter(Boolean) as string[];

      console.log(`[get-quote-metrics] ${total} quotes, ${converted} converted, period=${period_days}d, client=${client_name_contains || "all"}`);

      return JSON.stringify({
        period_days,
        period_total_quotes,
        total_quotes: total,
        converted_quotes: converted,
        conversion_rate,
        avg_value,
        stages_breakdown,
        top_routes,
        quote_ids,
        filters: {
          route_substring: route_substring || null,
          origin_contains: origin_contains || null,
          destination_contains: destination_contains || null,
          client_name_contains: client_name_contains || null,
        },
      });
    }

    case "analyze-load-composition": {
      console.log("Executando analyze-load-composition no worker...");
      const key = getSupabaseReadKey(env);
      if (!env.SUPABASE_URL || !key) {
        return JSON.stringify({ error: "Supabase nao configurado" });
      }
      const fnUrl = `${env.SUPABASE_URL}/functions/v1/analyze-load-composition`;
      const payload = {
        mode: params?.mode ?? "manual",
        quote_ids: Array.isArray(params?.quote_ids) ? params.quote_ids : undefined,
        quoteId: params?.quoteId ?? undefined,
        shipper_id: params?.shipper_id ?? undefined,
        shipperId: params?.shipperId ?? undefined,
        trigger: params?.trigger ?? "agent_office_worker",
        options: params?.options ?? undefined,
      };

      const res = await fetch(fnUrl, {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      const raw = await res.text().catch(() => "");
      if (!res.ok) {
        return JSON.stringify({
          error: `Erro ao executar analyze-load-composition: ${res.status}`,
          detail: raw.slice(0, 500),
        });
      }

      try {
        const parsed = raw ? JSON.parse(raw) : { ok: true };
        return JSON.stringify(parsed);
      } catch {
        return JSON.stringify({ ok: true, raw: raw.slice(0, 2000) });
      }
    }

    case "read-emails": {
      // TODO: Implementar conexão IMAP via serviço externo como Mail-Channels ou um proxy.
      console.warn("Função 'read-emails' ainda não implementada no worker.");
      const errorResult = {
        error: "A função 'read-emails' não está disponível no ambiente cloud worker no momento.",
        strategy: "placeholder",
        next_step: "Usar backend local com IMAP habilitado ou integrar proxy externo seguro (Mail-Channels/API própria).",
      };
      return JSON.stringify(errorResult);
    }

    case "get-followup-conversion-metrics": {
      const periodRaw = Number(params?.period_days ?? 7);
      const period_days = Number.isFinite(periodRaw) ? Math.max(1, Math.min(30, periodRaw)) : 7;
      const since = new Date(Date.now() - period_days * 86400000).toISOString();

      const queueRows = await supabaseSelect(env, "agent_office_whatsapp_queue", {
        select: "status,target,created_at,agent_id",
        created_at: `gte.${since}`,
        order: "created_at.desc",
        limit: "500",
      });
      const queueByStatus = groupCountsByStatus(queueRows, "status");
      const sentTargets = new Set(
        (queueRows || [])
          .filter((r: any) => String(r?.status) === "sent")
          .map((r: any) => String(r?.target || ""))
          .filter(Boolean)
      );

      const campaignList = await env.LOGS.list({ prefix: "campaign:whatsapp:", limit: 100 });
      let drafts = 0;
      let sentCampaigns = 0;
      let failedCampaigns = 0;
      let sentViaCampaign = 0;
      for (const key of campaignList.keys) {
        const raw = await env.LOGS.get(key.name);
        if (!raw) continue;
        try {
          const c = JSON.parse(raw) as FollowupCampaign;
          if (Date.parse(c.createdAt) < Date.parse(since)) continue;
          if (c.status === "draft") drafts++;
          if (c.status === "sent") sentCampaigns++;
          if (c.status === "failed") failedCampaigns++;
          sentViaCampaign += c.queueKeys?.length || 0;
        } catch {
          // ignore malformed campaign payloads
        }
      }

      return JSON.stringify({
        period_days,
        queue_status: queueByStatus,
        sent_targets_count: sentTargets.size,
        campaigns: {
          drafts,
          sent: sentCampaigns,
          failed: failedCampaigns,
          sent_queue_items: sentViaCampaign,
        },
      });
    }

    default:
      throw new Error(`Função não suportada no cloud worker: ${functionName}`);
  }
}

// ── Supabase helper ──
async function supabaseSelect(env: Env, table: string, params: Record<string, string>) {
  const qs = new URLSearchParams(params);
  const url = `${env.SUPABASE_URL}/rest/v1/${table}?${qs.toString()}`;
  const key = getSupabaseReadKey(env);
  if (!key) return [];
  const res = await fetch(url, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) return [];
  return (await res.json()) as any[];
}

async function supabaseCount(env: Env, table: string, params: Record<string, string>) {
  const qs = new URLSearchParams(params);
  const url = `${env.SUPABASE_URL}/rest/v1/${table}?${qs.toString()}`;
  const key = getSupabaseReadKey(env);
  if (!key) return { count: 0 };
  const res = await fetch(url, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Prefer: "count=exact",
    },
  });
  if (!res.ok) return { count: 0 };
  const range = res.headers.get("content-range") || "";
  const m = range.match(/\/(\d+)$/);
  return { count: m ? Number(m[1]) : 0 };
}

async function supabaseInsert(
  env: Env,
  table: string,
  row: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  if (!env.SUPABASE_URL) return null;
  const url = `${env.SUPABASE_URL}/rest/v1/${table}`;
  const key = getSupabaseWriteKey(env).key;
  if (!key) return null;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(row),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error("supabaseInsert", res.status, text);
    return null;
  }
  try {
    const data = JSON.parse(text) as unknown;
    if (Array.isArray(data) && data[0]) return data[0] as Record<string, unknown>;
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
    return null;
  } catch {
    return null;
  }
}

/** PATCH rows matching queue_key; returns number of rows updated (PostgREST representation). */
async function supabasePatchByQueueKey(
  env: Env,
  table: string,
  queueKey: string,
  patch: Record<string, unknown>
): Promise<number> {
  if (!env.SUPABASE_URL) return 0;
  const qs = new URLSearchParams();
  qs.set("queue_key", `eq.${queueKey}`);
  const url = `${env.SUPABASE_URL}/rest/v1/${table}?${qs.toString()}`;
  const key = getSupabaseWriteKey(env).key;
  if (!key) return 0;
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(patch),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error("supabasePatchByQueueKey", res.status, text);
    return 0;
  }
  try {
    const data = JSON.parse(text) as unknown;
    return Array.isArray(data) ? data.length : 0;
  } catch {
    return res.ok ? 1 : 0;
  }
}

function groupCountsByStatus(rows: any[], field = "status") {
  const out: Record<string, number> = {};
  for (const r of rows || []) {
    const s = String(r?.[field] ?? "unknown");
    out[s] = (out[s] || 0) + 1;
  }
  return out;
}

async function buildMetrics(env: Env) {
  const [dieselLatest] = await Promise.all([
    supabaseSelect(env, "petrobras_diesel_prices", {
      select: "fetched_at,periodo_coleta,uf,preco_medio",
      order: "fetched_at.desc",
      limit: "1",
    }),
  ]);
  const row = (dieselLatest ?? [])[0] ?? null;
  const now = Date.now();
  const fetchedAtMs = row?.fetched_at ? Date.parse(row.fetched_at) : 0;
  const ageMs = fetchedAtMs ? now - fetchedAtMs : Number.POSITIVE_INFINITY;
  const ageHours = Number.isFinite(ageMs) ? Math.round((ageMs / 36e5) * 10) / 10 : null;
  const status = row?.fetched_at && Number.isFinite(ageMs) && ageMs < 26 * 60 * 60 * 1000 ? "live" : row ? "stale" : "empty";
  return {
    petrobrasDiesel: {
      status,
      fetchedAt: row?.fetched_at ?? null,
      ageHours,
      note: row?.periodo_coleta ? `${row.uf ?? ""} · ${row.periodo_coleta}`.trim() : null,
    },
  };
}

async function buildQueues(env: Env) {
  const [workflowEvents, approvals, notifQueue, proofs, quals] = await Promise.all([
    supabaseSelect(env, "workflow_events", { select: "status", order: "created_at.desc", limit: "200" }),
    supabaseSelect(env, "approval_requests", { select: "status", order: "created_at.desc", limit: "200" }),
    supabaseSelect(env, "notification_queue", { select: "status", order: "created_at.desc", limit: "200" }),
    supabaseSelect(env, "payment_proofs", { select: "status", order: "created_at.desc", limit: "200" }),
    supabaseSelect(env, "driver_qualifications", { select: "status", order: "created_at.desc", limit: "200" }),
  ]);

  return {
    workflow_events: groupCountsByStatus(workflowEvents, "status"),
    approval_requests: groupCountsByStatus(approvals, "status"),
    notification_queue: groupCountsByStatus(notifQueue, "status"),
    payment_proofs: groupCountsByStatus(proofs, "status"),
    driver_qualifications: groupCountsByStatus(quals, "status"),
  };
}

async function buildErrors(env: Env) {
  const [wfFailed, aiBad, insBad] = await Promise.all([
    supabaseSelect(env, "workflow_events", {
      select: "id,event_type,entity_type,entity_id,status,error_message,created_at,retry_count",
      eq: "status.failed",
      order: "created_at.desc",
      limit: "30",
    } as any),
    supabaseSelect(env, "ai_usage_tracking", {
      select: "id,analysis_type,model_used,status,error_message,created_at,entity_type,entity_id",
      order: "created_at.desc",
      limit: "50",
    }),
    supabaseSelect(env, "insurance_logs", {
      select: "id,status,error_code,error_message,created_at,function_name,request_id",
      order: "created_at.desc",
      limit: "50",
    }),
  ]);

  const aiErrors = (aiBad || []).filter((r: any) => r?.status && r.status !== "success").slice(0, 30);
  const insErrors = (insBad || []).filter((r: any) => ["error", "timeout", "rate_limit"].includes(String(r?.status))).slice(0, 30);

  return { workflow_failed: wfFailed ?? [], ai_errors: aiErrors, insurance_errors: insErrors };
}

async function buildEvents(env: Env) {
  const logs = await supabaseSelect(env, "workflow_event_logs", {
    select: "id,event_id,action,agent,details,created_at",
    order: "created_at.desc",
    limit: "50",
  });
  return { workflow_event_logs: logs ?? [] };
}

async function buildSla(env: Env) {
  // Simplified SLA: age buckets for pending/processing workflow events
  const rows = await supabaseSelect(env, "workflow_events", {
    select: "id,status,created_at,event_type,entity_type",
    order: "created_at.desc",
    limit: "200",
  });
  const now = Date.now();
  const pending = (rows || []).filter((r: any) => ["pending", "processing"].includes(String(r?.status)));
  const ages = pending.map((r: any) => now - Date.parse(r.created_at));
  const maxMs = ages.length ? Math.max(...ages) : 0;
  const avgMs = ages.length ? Math.round(ages.reduce((a, b) => a + b, 0) / ages.length) : 0;
  const toMin = (ms: number) => Math.round((ms / 60000) * 10) / 10;
  return {
    workflow_events: {
      pending_count: pending.length,
      avg_age_min: toMin(avgMs),
      max_age_min: toMin(maxMs),
    },
  };
}

async function buildTaskboard(env: Env) {
  // Combine queues + latest per-agent meeting result from KV
  const [queues, list] = await Promise.all([
    buildQueues(env),
    env.LOGS.list({ prefix: "meeting-", limit: 20 }),
  ]);
  const keys = list.keys.map((k) => k.name);
  const items = await Promise.all(keys.map(async (k) => ({ key: k, value: await env.LOGS.get(k) })));
  const parsed = items
    .map((it) => {
      try { return it.value ? JSON.parse(it.value) : null; } catch { return null; }
    })
    .filter(Boolean) as any[];

  const lastByAgent: Record<string, any> = {};
  for (const m of parsed) {
    for (const r of m.responses || []) {
      const agent = r.agent;
      if (!lastByAgent[agent]) lastByAgent[agent] = { at: m.timestamp, prompt: m.prompt, status: r.status, content: r.content };
    }
  }

  return { queues, lastByAgent };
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

  if (!env.SUPABASE_URL || !getSupabaseReadKey(env)) {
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
      return new Response(null, { headers: corsHeadersFor(request) });
    }

    // GET /api/agents — snapshot with Supabase status
    if (path === "/api/agents" && request.method === "GET") {
      const snapshot = await buildAgentsSnapshot(env);
      return json(request, snapshot);
    }

    // GET /api/council — list council members
    if (path === "/api/council" && request.method === "GET") {
      return json(request, listCouncil());
    }

    // POST /api/meeting — run an agent meeting
    if (path === "/api/meeting" && request.method === "POST") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;

      const body = (await request.json()) as any;
      const { agents: agentIds, prompt, mode, group } = body;
      const history = Array.isArray(body?.history)
        ? body.history
            .filter((m: any) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
            .slice(-30)
            .map((m: any) => ({
              role: m.role as "user" | "assistant",
              content: String(m.content).slice(0, 4000),
              agentId: m.agentId ? String(m.agentId).slice(0, 80) : undefined,
            }))
        : [];

      if (!agentIds?.length || !prompt) {
        return error(request, "Falta agents[] ou prompt");
      }

      if (!env.GEMINI_API_KEY) {
        return error(request, "GEMINI_API_KEY not configured", 500);
      }

      // Grounding: if prompt mentions Petrobras diesel report, inject live CFN metrics.
      let groundedPrompt = prompt;
      const p = String(prompt || "").toLowerCase();
      const wantsDiesel = p.includes("petrobras") && p.includes("diesel");
      if (wantsDiesel) {
        const metrics = await buildMetrics(env);
        groundedPrompt =
          `Use APENAS os dados do bloco CONTEXTO_CFN abaixo. Se faltar informação, responda "SEM_DADOS_CFN".\n\n` +
          `CONTEXTO_CFN (petrobras_diesel_prices):\n` +
          `${JSON.stringify(metrics, null, 2)}\n\n` +
          `PEDIDO:\n${prompt}`;
      }

      const result = await runMeeting({
        agentIds,
        prompt: groundedPrompt,
        history,
        mode: mode || "chat",
        group: group || "operacional",
        geminiApiKey: env.GEMINI_API_KEY,
        ollamaBaseUrl: env.OLLAMA_BASE_URL,
        ollamaApiKey: env.OLLAMA_API_KEY,
        functionExecutor: (fnInput) => executeAgentFunction(env, fnInput),
      });

      // Log to KV in background
      const ctx = (globalThis as any).ctx;
      if (ctx?.waitUntil) {
        ctx.waitUntil(logMeeting(env, result));
      } else {
        await logMeeting(env, result);
      }

      return json(request, result);
    }

    // GET /api/metrics — operational metrics (diesel LIVE/FALLBACK etc)
    if (path === "/api/metrics" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      return json(request, await buildMetrics(env));
    }

    // GET /api/queues — queue counters
    if (path === "/api/queues" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      return json(request, await buildQueues(env));
    }

    // GET /api/errors — recent errors
    if (path === "/api/errors" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      return json(request, await buildErrors(env));
    }

    // GET /api/events — recent workflow_event_logs
    if (path === "/api/events" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      return json(request, await buildEvents(env));
    }

    // GET /api/sla — SLA summary
    if (path === "/api/sla" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      return json(request, await buildSla(env));
    }

    // GET /api/taskboard — tasks by agent + latest execution
    if (path === "/api/taskboard" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      return json(request, await buildTaskboard(env));
    }

    // GET /api/logs — list meeting logs
    if (path === "/api/logs" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;

      const list = await env.LOGS.list({ prefix: "meeting-", limit: 50 });
      const keys = list.keys.map((k) => k.name);
      return json(request, keys);
    }

    // GET /api/logs/:id — get specific log
    if (path.startsWith("/api/logs/") && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;

      const id = path.slice("/api/logs/".length);
      const data = await env.LOGS.get(id);
      if (!data) return error(request, "Log not found", 404);
      return new Response(data, {
        headers: { "Content-Type": "application/json", ...corsHeadersFor(request) },
      });
    }

    // GET /api/delivery/whatsapp/health — queue diagnostics
    if (path === "/api/delivery/whatsapp/health" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      const readKey = getSupabaseReadKey(env);
      const write = getSupabaseWriteKey(env);
      const canWriteWithNonServiceRole = String(env.SUPABASE_ALLOW_ANON_QUEUE_WRITES || "").toLowerCase() === "true";
      const diag: Record<string, unknown> = {
        supabaseUrlConfigured: Boolean(env.SUPABASE_URL),
        readKeyConfigured: Boolean(readKey),
        writeKeyMode: write.mode,
        allowAnonQueueWrites: canWriteWithNonServiceRole,
      };
      if (env.SUPABASE_URL && readKey) {
        const rows = await supabaseSelect(env, "agent_office_whatsapp_queue", {
          select: "id,status,created_at",
          order: "created_at.desc",
          limit: "3",
        });
        diag.sampleRows = rows;
      }
      return json(request, diag);
    }

    // GET /api/delivery/whatsapp/pending — list pending WhatsApp jobs (Supabase)
    if (path === "/api/delivery/whatsapp/pending" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      try {
        if (!env.SUPABASE_URL) {
          return error(request, "SUPABASE_URL not configured", 500);
        }
        const rows = await supabaseSelect(env, "agent_office_whatsapp_queue", {
          select: "*",
          status: "eq.pending",
          order: "created_at.desc",
          limit: "50",
        });
        const pending = (rows || []).map((r) => rowToWhatsAppItem(r as Record<string, unknown>));
        return json(request, pending);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[whatsapp/pending]", msg);
        return json(request, { error: "whatsapp_pending_failed", detail: msg }, 500);
      }
    }

    // GET /api/delivery/whatsapp/campaigns — list recent WhatsApp campaigns from KV
    if (path === "/api/delivery/whatsapp/campaigns" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      const list = await env.LOGS.list({ prefix: "campaign:whatsapp:", limit: 50 });
      const items = await Promise.all(
        list.keys.map(async (k) => {
          const raw = await env.LOGS.get(k.name);
          if (!raw) return null;
          try {
            const c = JSON.parse(raw) as FollowupCampaign;
            return {
              key: c.key,
              status: c.status,
              createdAt: c.createdAt,
              createdByAgent: c.createdByAgent,
              recipients: c.recipients.length,
              sent: c.queueKeys.length,
              failed: c.failures.length,
              approvalRequired: c.approval.required,
            };
          } catch {
            return null;
          }
        })
      );
      return json(request, items.filter(Boolean));
    }

    // POST /api/delivery/whatsapp/campaigns/approve — manually approve + dispatch draft
    if (path === "/api/delivery/whatsapp/campaigns/approve" && request.method === "POST") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      const body = (await request.json().catch(() => ({}))) as any;
      const campaignKey = String(body?.campaign_key || "").trim();
      const approvedBy = String(body?.approved_by || "manual_api").trim();
      if (!campaignKey) return error(request, "campaign_key is required", 400);
      const campaign = await loadCampaign(env, campaignKey);
      if (!campaign) return error(request, "Campaign not found", 404);
      if (campaign.status === "sent") {
        return json(request, { ok: true, mode: "already_sent", campaign_key: campaign.key, sent_count: campaign.queueKeys.length });
      }
      const approved: FollowupCampaign = {
        ...campaign,
        status: "approved",
        approval: {
          ...campaign.approval,
          approvedAt: new Date().toISOString(),
          approvedBy,
        },
      };
      await saveCampaign(env, approved);
      const dispatched = await dispatchCampaign(env, approved.createdByAgent, approved);
      return json(request, {
        ok: dispatched.status !== "failed",
        campaign_key: dispatched.key,
        sent_count: dispatched.queueKeys.length,
        failed_count: dispatched.failures.length,
      });
    }

    // POST /api/delivery/whatsapp/ack — ack delivery status for a queue item (Supabase)
    if (path === "/api/delivery/whatsapp/ack" && request.method === "POST") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      if (!env.SUPABASE_URL) {
        return error(request, "SUPABASE_URL not configured", 500);
      }
      const body = (await request.json().catch(() => ({}))) as any;
      const key = String(body?.key || "").trim();
      const status = String(body?.status || "").trim().toLowerCase();
      const providerMessageId = body?.providerMessageId ? String(body.providerMessageId) : null;
      const errorMsg = body?.error ? String(body.error) : null;

      if (!key || !key.startsWith("queue:whatsapp:")) {
        return error(request, "Invalid key", 400);
      }
      if (status !== "sent" && status !== "failed") {
        return error(request, "Invalid status (use sent|failed)", 400);
      }

      const n = await supabasePatchByQueueKey(env, "agent_office_whatsapp_queue", key, {
        status,
        provider_message_id: providerMessageId,
        error_message: errorMsg,
      });
      if (n === 0) return error(request, "Queue item not found", 404);
      return json(request, { ok: true, key, status });
    }

    // GET /api/reports — list report objects (PDFs) — requires R2 enabled
    if (path === "/api/reports" && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      if (!(env as any).REPORTS) return error(request, "R2 not configured", 503);
      const list = await (env as any).REPORTS.list({ prefix: "" });
      const items = (list.objects || []).map((o: any) => ({
        key: o.key,
        size: o.size,
        uploadedAt: o.uploaded ? new Date(o.uploaded).toISOString() : null,
      }));
      return json(request, items);
    }

    // GET /api/reports/:name — fetch a report from R2 (proxy, requires API key)
    if (path.startsWith("/api/reports/") && request.method === "GET") {
      const denied = requireApiKey(request, env);
      if (denied) return denied;
      if (!(env as any).REPORTS) return error(request, "R2 not configured", 503);

      const name = decodeURIComponent(path.slice("/api/reports/".length));
      if (!name || name.includes("..") || name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
        return error(request, "Invalid report name", 400);
      }

      const obj = await (env as any).REPORTS.get(name);
      if (!obj) return error(request, "Report not found", 404);

      const headers = new Headers(corsHeadersFor(request));
      headers.set("Content-Type", guessContentType(name));
      headers.set("Cache-Control", "no-store");
      headers.set("Content-Disposition", `inline; filename="${name.replace(/"/g, "")}"`);
      if (obj.httpEtag) headers.set("ETag", obj.httpEtag);

      return new Response(obj.body, { headers });
    }

    // Health check
    if (path === "/" || path === "/api/health") {
      return json(request, {
        status: "ok",
        service: "agent-office-api",
        supabase: Boolean(env.SUPABASE_URL),
        auth: { apiKeyRequired: Boolean(env.CONTROLROOM_API_KEY) },
        fallback: { ollamaConfigured: Boolean(env.OLLAMA_BASE_URL) },
        reports: { r2Bound: Boolean((env as any).REPORTS) },
      });
    }

    return error(request, "Not found", 404);
  },
} satisfies ExportedHandler<Env>;
