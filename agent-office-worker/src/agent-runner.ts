/**
 * Agent Runner — Cloudflare Worker version
 * Executa agentes via Google Gemini API.
 */

import { loadAgentDefinitions, loadCouncilDefinitions, type AgentDef } from "./agent-registry";

const GEMINI_MODEL = "gemini-2.5-pro";

async function callGemini(apiKey: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: { temperature: 0.7, maxOutputTokens: 4096 },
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
  mode: "chat" | "parallel";
  group: "operacional" | "conselho";
  geminiApiKey: string;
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
  responses: MeetingResponse[];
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

  if (req.mode === "chat") {
    let context = `# Reunião de Agentes\n\n**Tarefa:** ${req.prompt}\n\n`;

    for (const [agentId, agentDef] of Object.entries(selected)) {
      try {
        const sys = `${agentDef.prompt}\n\nVocê está em uma reunião com outros agentes. Considere o contexto já discutido e contribua com sua especialidade. Seja conciso e objetivo.`;
        const user = `${context}\n\nAgora é sua vez, ${agentDef.emoji} ${agentId}. Responda sobre: ${req.prompt}`;
        const result = await callGemini(req.geminiApiKey, sys, user);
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
          const sys = `${agentDef.prompt}\n\nSeja conciso e objetivo.`;
          const result = await callGemini(req.geminiApiKey, sys, req.prompt);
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
    responses,
  };
}
