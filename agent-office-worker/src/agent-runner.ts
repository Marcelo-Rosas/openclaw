/**
 * Agent Runner — Cloudflare Worker version
 * Executa agentes via Google Gemini API.
 */

import { loadAgentDefinitions, loadCouncilDefinitions, type AgentDef } from "./agent-registry";

function isGeminiModel(model: string): boolean {
  return model.startsWith("gemini");
}

async function callOllama(
  baseUrl: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  apiKey?: string,
  opts?: { temperature?: number }
): Promise<string> {
  // Ollama chat API: POST /api/chat { model, messages: [{role,content}], stream:false }
  const url = `${baseUrl.replace(/\/+$/, "")}/api/chat`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "ngrok-skip-browser-warning": "true",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      stream: false,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      options: {
        temperature: opts?.temperature ?? 0.4,
      },
    }),
  });
  if (!res.ok) {
    const err = await res.text().catch(() => "");
    throw new Error(`Ollama API ${res.status}: ${err.slice(0, 200)}`);
  }
  const json = (await res.json()) as any;
  return json?.message?.content || json?.response || "";
}

async function callGemini(
  model: string,
  apiKey: string,
  systemPrompt: string,
  userPrompt: string,
  opts?: { temperature?: number }
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const temperature = opts?.temperature ?? 0.7;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: { temperature, maxOutputTokens: 4096 },
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Gemini API ${res.status}: ${err.slice(0, 200)}`);
  }

  const json = (await res.json()) as any;
  return json.candidates?.[0]?.content?.parts?.[0]?.text || "";
}

export interface MeetingRequest {
  agentIds: string[];
  prompt: string;
  history?: Array<{ role: "user" | "assistant"; content: string; agentId?: string }>;
  mode: "chat" | "parallel";
  group: "operacional" | "conselho";
  geminiApiKey: string;
  ollamaBaseUrl?: string;
  ollamaApiKey?: string;
  functionExecutor?: (input: {
    agentId: string;
    functionName: string;
    params: Record<string, unknown>;
  }) => Promise<string>;
}

export interface MeetingResponse {
  agent: string;
  status: "ok" | "error";
  content: string;
}

export interface MeetingResult {
  agentIds: string[];
  mode: string;
  group: string;
  prompt: string;
  historyCount?: number;
  responses: MeetingResponse[];
}

function extractFunctionCalls(text: string): Array<{ functionName: string; params: Record<string, unknown> }> {
  const calls: Array<{ functionName: string; params: Record<string, unknown> }> = [];
  const re = /<function_call>([\s\S]*?)<\/function_call>/g;
  let m: RegExpExecArray | null = null;
  while ((m = re.exec(text)) !== null) {
    const raw = (m[1] || "").trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as any;
      const functionName = String(parsed?.function || "").trim();
      const params = (parsed?.params && typeof parsed.params === "object") ? parsed.params : {};
      if (functionName) calls.push({ functionName, params });
    } catch {
      // Ignore malformed JSON function_call blocks.
    }
  }
  if (calls.length) return calls;

  // Fallback: accept inline JSON object like:
  // {"function":"send-whatsapp-message","params":{...}}
  const marker = '{"function"';
  const idx = text.indexOf(marker);
  if (idx === -1) return calls;

  let depth = 0;
  let start = -1;
  let end = -1;
  for (let i = idx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      if (start === -1) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        end = i;
        break;
      }
    }
  }
  if (start !== -1 && end !== -1 && end > start) {
    const raw = text.slice(start, end + 1);
    try {
      const parsed = JSON.parse(raw) as any;
      const functionName = String(parsed?.function || "").trim();
      const params = (parsed?.params && typeof parsed.params === "object") ? parsed.params : {};
      if (functionName) calls.push({ functionName, params });
    } catch {
      // Ignore malformed inline JSON.
    }
  }
  return calls;
}

/** Segunda passagem após funções de dados: evita números inventados na primeira resposta do modelo. */
const GROUND_TOOL_METRICS_SYSTEM = `Você formata a resposta final em pt-BR.
Regras obrigatórias:
- NÃO invente números, percentuais, volumes, rotas, estágios, score ou economia. Use exclusivamente os valores do JSON que aparece dentro de <function_result> (ex.: total_quotes, converted_quotes, conversion_rate, stages_breakdown, top_routes, avg_value, consolidation_score, estimated_savings_brl, is_feasible, validation_warnings).
- Ignore qualquer estatística ou texto numérico que apareça ANTES do bloco <function_result> na entrada — considere-o não confiável.
- Não cole o JSON bruto inteiro no final; integre os dados em texto claro (listas ou parágrafos), citando apenas o que o JSON contém.`;

async function appendFunctionResults(
  agentId: string,
  content: string,
  executor?: MeetingRequest["functionExecutor"]
): Promise<string> {
  if (!executor) return content;
  const calls = extractFunctionCalls(content);
  if (!calls.length) return content;

  let out = content;
  for (const c of calls) {
    try {
      const result = await executor({
        agentId,
        functionName: c.functionName,
        params: c.params,
      });
      out += `\n\n<function_result>\n${result}\n</function_result>`;
    } catch (e: any) {
      out += `\n\n<function_result>\nERRO: ${e?.message || String(e)}\n</function_result>`;
    }
  }
  return out;
}

function buildHistoryContext(
  history: MeetingRequest["history"],
  maxItems = 14
): string {
  if (!history?.length) return "";
  const slice = history.slice(-maxItems);
  const lines = slice.map((m) => {
    const who =
      m.role === "user"
        ? "Usuário"
        : m.agentId
          ? `Agente (${m.agentId})`
          : "Assistente";
    return `- ${who}: ${String(m.content || "").replace(/\s+/g, " ").slice(0, 700)}`;
  });
  return `\n\n# Histórico recente da conversa\n${lines.join("\n")}\n`;
}

export async function runMeeting(req: MeetingRequest): Promise<MeetingResult> {
  const allAgents =
    req.group === "conselho" ? loadCouncilDefinitions() : loadAgentDefinitions();

  const selected: Record<string, AgentDef> = {};
  for (const id of req.agentIds) {
    if (allAgents[id]) selected[id] = allAgents[id];
  }

  if (Object.keys(selected).length === 0) {
    throw new Error("Nenhum agente válido selecionado");
  }

  const responses: MeetingResponse[] = [];

  const ollamaEnabled = Boolean(req.ollamaBaseUrl);

  async function callLLM(
    agentDef: AgentDef,
    systemPrompt: string,
    userPrompt: string,
    gen?: { temperature?: number }
  ) {
    const model = agentDef.model;
    try {
      if (isGeminiModel(model)) {
        return await callGemini(model, req.geminiApiKey, systemPrompt, userPrompt, gen);
      } else if (ollamaEnabled) {
        return await callOllama(req.ollamaBaseUrl!, model, systemPrompt, userPrompt, req.ollamaApiKey, gen);
      } else {
        throw new Error(`Ollama não configurado para modelo ${model}`);
      }
    } catch (e: any) {
      // Tenta fallback
      if (agentDef.fallbackModel) {
        const fb = agentDef.fallbackModel;
        if (isGeminiModel(fb)) {
          return await callGemini(fb, req.geminiApiKey, systemPrompt, userPrompt, gen);
        } else if (ollamaEnabled) {
          return await callOllama(req.ollamaBaseUrl!, fb, systemPrompt, userPrompt, req.ollamaApiKey, gen);
        }
      }
      throw e;
    }
  }

  /** Após funções de dados, reescreve a resposta usando só o JSON em `<function_result>`. */
  async function finalizeAfterQuoteMetricsIfNeeded(
    agentDef: AgentDef,
    llmFirst: string,
    contentWithResults: string,
    taskPrompt: string
  ): Promise<string> {
    if (!req.functionExecutor) return contentWithResults;
    const calls = extractFunctionCalls(llmFirst);
    if (!calls.some((c) =>
      c.functionName === "get-quote-metrics" || c.functionName === "analyze-load-composition"
    )) return contentWithResults;
    if (!contentWithResults.includes("<function_result>")) return contentWithResults;
    const user = `Pedido original:\n${taskPrompt}\n\n---\nConteúdo da rodada (o JSON dentro de <function_result> é a fonte de verdade para KPIs):\n${contentWithResults}`;
    return await callLLM(agentDef, GROUND_TOOL_METRICS_SYSTEM, user, { temperature: 0.25 });
  }

  if (req.mode === "chat") {
    const historyContext = buildHistoryContext(req.history);
    let context = `# Reunião de Agentes\n\n**Tarefa:** ${req.prompt}${historyContext}\n`;

    for (const [agentId, agentDef] of Object.entries(selected)) {
      try {
        const sys = `${agentDef.prompt}\n\nVocê está em uma reunião com outros agentes. Considere o contexto já discutido e contribua com sua especialidade. Seja conciso e objetivo.\nPara usar uma ferramenta, inclua um bloco <function_call> na resposta no formato JSON: {"function":"send-whatsapp-message","params":{"target":"clientes","message":"texto"}}`;
        const user = `${context}\n\nAgora é sua vez, ${agentDef.emoji} ${agentId}. Responda sobre: ${req.prompt}`;
        const llmResult = await callLLM(agentDef, sys, user);
        let result = await appendFunctionResults(agentId, llmResult, req.functionExecutor);
        result = await finalizeAfterQuoteMetricsIfNeeded(agentDef, llmResult, result, req.prompt);
        context += `## ${agentId}\n${result}\n\n`;
        responses.push({ agent: agentId, status: "ok", content: result });
      } catch (err: any) {
        responses.push({ agent: agentId, status: "error", content: `Erro: ${err.message}` });
      }
    }
  } else {
    const results = await Promise.all(
      Object.entries(selected).map(async ([agentId, agentDef]) => {
        try {
          const sys = `${agentDef.prompt}\n\nSeja conciso e objetivo.\nPara usar uma ferramenta, inclua um bloco <function_call> na resposta no formato JSON: {"function":"send-whatsapp-message","params":{"target":"clientes","message":"texto"}}`;
          const historyContext = buildHistoryContext(req.history);
          const promptWithHistory = `${req.prompt}${historyContext}`;
          const llmResult = await callLLM(agentDef, sys, promptWithHistory);
          let result = await appendFunctionResults(agentId, llmResult, req.functionExecutor);
          result = await finalizeAfterQuoteMetricsIfNeeded(agentDef, llmResult, result, req.prompt);
          return { agent: agentId, status: "ok" as const, content: result };
        } catch (err: any) {
          return { agent: agentId, status: "error" as const, content: `Erro: ${err.message}` };
        }
      })
    );
    responses.push(...results);
  }

  return {
    agentIds: req.agentIds,
    mode: req.mode,
    group: req.group,
    prompt: req.prompt,
    historyCount: req.history?.length || 0,
    responses,
  };
}
