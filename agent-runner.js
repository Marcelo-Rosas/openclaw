/**
 * Agent Runner
 * Executa agentes via Google Gemini API diretamente.
 * Usa GEMINI_API_KEY do ambiente.
 */

import { loadAgentDefinitions, loadCouncilDefinitions } from "./agent-registry.js";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = "gemini-2.5-pro";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

if (!GEMINI_API_KEY) {
  console.error("⚠ GEMINI_API_KEY não encontrada no ambiente!");
  console.error("  Defina com: $env:GEMINI_API_KEY = 'sua-key'");
} else {
  console.log(`Gemini: key OK (${GEMINI_API_KEY.slice(0, 6)}...${GEMINI_API_KEY.slice(-4)})`);
}

/**
 * Chama a Gemini API.
 */
async function callGemini(systemPrompt, userPrompt) {
  if (!GEMINI_API_KEY) throw new Error("GEMINI_API_KEY não configurada");

  // Evita "reunião presa" caso a Gemini demore ou não responda.
  const controller = new AbortController();
  const timeoutMs = 45_000; // 45s por chamada
  const t = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetch(GEMINI_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 4096,
        },
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(t);
  }

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Gemini API ${res.status}: ${err.slice(0, 200)}`);
  }

  const json = await res.json();
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text || "";
  return text;
}

/**
 * Executa uma reunião de agentes.
 */
export async function runMeeting({
  agentIds,
  prompt,
  mode = "chat",
  group = "operacional",
  onMessage,
  onAgentStatus,
  onComplete,
  onError,
}) {
  const allAgents = group === "conselho" ? loadCouncilDefinitions() : loadAgentDefinitions();

  const selectedAgents = {};
  for (const id of agentIds) {
    if (allAgents[id]) selectedAgents[id] = allAgents[id];
  }

  if (Object.keys(selectedAgents).length === 0) {
    onError?.({ error: "Nenhum agente válido selecionado" });
    return;
  }

  for (const id of agentIds) {
    onAgentStatus?.({ agentId: id, status: "running" });
  }

  const responses = [];

  const collectMessage = (data) => {
    responses.push({ agent: data.agent, content: data.content, type: data.type });
    onMessage?.(data);
  };

  try {
    if (mode === "chat") {
      await runChatMode({ agents: selectedAgents, prompt, onMessage: collectMessage, onAgentStatus });
    } else {
      await runParallelMode({ agents: selectedAgents, prompt, onMessage: collectMessage, onAgentStatus });
    }

    for (const id of agentIds) {
      onAgentStatus?.({ agentId: id, status: "done" });
    }
    onComplete?.({ agentIds, mode, prompt, group, responses });
  } catch (err) {
    console.error("Meeting error:", err.message);
    for (const id of agentIds) {
      onAgentStatus?.({ agentId: id, status: "error" });
    }
    onError?.({ error: err.message, agentIds });
  }
}

/**
 * Chat mode: cada agente contribui em sequência, acumulando contexto.
 */
async function runChatMode({ agents, prompt, onMessage, onAgentStatus }) {
  const agentEntries = Object.entries(agents);
  let context = `# Reunião de Agentes\n\n**Tarefa:** ${prompt}\n\n`;

  for (const [agentId, agentDef] of agentEntries) {
    onAgentStatus?.({ agentId, status: "running" });

    try {
      const systemPrompt = `${agentDef.prompt}\n\nVocê está em uma reunião com outros agentes. Considere o contexto já discutido e contribua com sua especialidade. Seja conciso e objetivo.`;
      const userPrompt = `${context}\n\nAgora é sua vez, ${agentDef.emoji} ${agentId}. Responda sobre: ${prompt}`;

      console.log(`  → ${agentId}: chamando Gemini...`);
      const result = await callGemini(systemPrompt, userPrompt);
      console.log(`  ✓ ${agentId}: ${result.length} chars`);

      context += `## ${agentId}\n${result}\n\n`;
      onMessage?.({ type: "result", agent: agentId, content: result });
      onAgentStatus?.({ agentId, status: "done" });
    } catch (err) {
      console.error(`  ✗ ${agentId}: ${err.message}`);
      onMessage?.({ type: "error", agent: agentId, content: `Erro: ${err.message}` });
      onAgentStatus?.({ agentId, status: "error" });
    }
  }
}

/**
 * Parallel mode: cada agente responde independentemente ao mesmo tempo.
 */
async function runParallelMode({ agents, prompt, onMessage, onAgentStatus }) {
  const promises = Object.entries(agents).map(async ([agentId, agentDef]) => {
    onAgentStatus?.({ agentId, status: "running" });

    try {
      const systemPrompt = `${agentDef.prompt}\n\nSeja conciso e objetivo.`;

      console.log(`  → ${agentId}: chamando Gemini (paralelo)...`);
      const result = await callGemini(systemPrompt, prompt);
      console.log(`  ✓ ${agentId}: ${result.length} chars`);

      onMessage?.({ type: "result", agent: agentId, content: result });
      onAgentStatus?.({ agentId, status: "done" });
    } catch (err) {
      console.error(`  ✗ ${agentId}: ${err.message}`);
      onMessage?.({ type: "error", agent: agentId, content: `Erro: ${err.message}` });
      onAgentStatus?.({ agentId, status: "error" });
    }
  });

  await Promise.all(promises);
}
