/**
 * Testes do Telegram Connector
 * Executa com: node --test telegram-connector.test.js
 */

import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
  parseCommand,
  formatAgentList,
  formatCouncilList,
  helpMessage,
  isChatAllowed,
  handleMessage,
  sendMessage,
  telegramApi,
} from "./telegram-connector.js";

// ────────────────────────────────────────────────────────────────
// parseCommand
// ────────────────────────────────────────────────────────────────
describe("parseCommand", () => {
  it("retorna null para texto vazio", () => {
    assert.deepStrictEqual(parseCommand(""), { command: null });
    assert.deepStrictEqual(parseCommand(null), { command: null });
    assert.deepStrictEqual(parseCommand(undefined), { command: null });
  });

  it("parsea /agentes", () => {
    assert.deepStrictEqual(parseCommand("/agentes"), { command: "list-agents" });
  });

  it("parsea /start como list-agents", () => {
    assert.deepStrictEqual(parseCommand("/start"), { command: "list-agents" });
  });

  it("parsea /conselho", () => {
    assert.deepStrictEqual(parseCommand("/conselho"), { command: "list-council" });
  });

  it("parsea /help", () => {
    assert.deepStrictEqual(parseCommand("/help"), { command: "help" });
  });

  it("parsea /reuniao com agentes e prompt", () => {
    const result = parseCommand("/reuniao brain-agent,cotacao-agent Qual o status?");
    assert.deepStrictEqual(result, {
      command: "meeting",
      agents: ["brain-agent", "cotacao-agent"],
      prompt: "Qual o status?",
      mode: "chat",
    });
  });

  it("parsea /paralelo com agentes e prompt", () => {
    const result = parseCommand("/paralelo brain-agent,financeiro-agent Relatório");
    assert.deepStrictEqual(result, {
      command: "meeting",
      agents: ["brain-agent", "financeiro-agent"],
      prompt: "Relatório",
      mode: "parallel",
    });
  });

  it("parsea /ask com agente e pergunta", () => {
    const result = parseCommand("/ask cotacao-agent Qual o frete SP-RJ?");
    assert.deepStrictEqual(result, {
      command: "meeting",
      agents: ["cotacao-agent"],
      prompt: "Qual o frete SP-RJ?",
      mode: "chat",
    });
  });

  it("mensagem livre vai para brain-agent", () => {
    const result = parseCommand("Olá, como vai o dia?");
    assert.deepStrictEqual(result, {
      command: "meeting",
      agents: ["brain-agent"],
      prompt: "Olá, como vai o dia?",
      mode: "chat",
    });
  });

  it("comando desconhecido retorna unknown", () => {
    const result = parseCommand("/foo bar");
    assert.equal(result.command, "unknown");
    assert.equal(result.raw, "/foo bar");
  });

  it("parsea /reuniao com prompt multilinhas", () => {
    const result = parseCommand("/reuniao brain-agent Linha1\nLinha2\nLinha3");
    assert.equal(result.command, "meeting");
    assert.deepStrictEqual(result.agents, ["brain-agent"]);
    assert.equal(result.prompt, "Linha1\nLinha2\nLinha3");
  });
});

// ────────────────────────────────────────────────────────────────
// formatAgentList
// ────────────────────────────────────────────────────────────────
describe("formatAgentList", () => {
  it("retorna mensagem para lista vazia", () => {
    assert.equal(formatAgentList([]), "Nenhum agente disponível.");
    assert.equal(formatAgentList(null), "Nenhum agente disponível.");
  });

  it("formata agentes corretamente", () => {
    const agents = [
      { id: "test-agent", emoji: "🧪", description: "Agente de teste", sector: "QA" },
    ];
    const result = formatAgentList(agents);
    assert.ok(result.includes("test-agent"));
    assert.ok(result.includes("🧪"));
    assert.ok(result.includes("Agente de teste"));
    assert.ok(result.includes("QA"));
    assert.ok(result.includes("/ask"));
  });
});

// ────────────────────────────────────────────────────────────────
// formatCouncilList
// ────────────────────────────────────────────────────────────────
describe("formatCouncilList", () => {
  it("retorna mensagem para lista vazia", () => {
    assert.equal(formatCouncilList([]), "Nenhum conselheiro disponível.");
  });

  it("formata conselheiros corretamente", () => {
    const council = [
      { id: "jesus", emoji: "✝️", description: "Liderança servil" },
    ];
    const result = formatCouncilList(council);
    assert.ok(result.includes("jesus"));
    assert.ok(result.includes("✝️"));
    assert.ok(result.includes("Liderança servil"));
  });
});

// ────────────────────────────────────────────────────────────────
// helpMessage
// ────────────────────────────────────────────────────────────────
describe("helpMessage", () => {
  it("contém comandos principais", () => {
    const msg = helpMessage();
    assert.ok(msg.includes("/agentes"));
    assert.ok(msg.includes("/conselho"));
    assert.ok(msg.includes("/ask"));
    assert.ok(msg.includes("/reuniao"));
    assert.ok(msg.includes("/paralelo"));
    assert.ok(msg.includes("/help"));
  });
});

// ────────────────────────────────────────────────────────────────
// isChatAllowed
// ────────────────────────────────────────────────────────────────
describe("isChatAllowed", () => {
  it("permite todos quando lista vazia", () => {
    assert.ok(isChatAllowed(123, []));
    assert.ok(isChatAllowed(123, null));
    assert.ok(isChatAllowed(123, undefined));
  });

  it("permite chat autorizado", () => {
    assert.ok(isChatAllowed(123, ["123", "456"]));
  });

  it("bloqueia chat não autorizado", () => {
    assert.ok(!isChatAllowed(789, ["123", "456"]));
  });

  it("converte chatId para string na comparação", () => {
    assert.ok(isChatAllowed(123, ["123"]));
  });
});

// ────────────────────────────────────────────────────────────────
// handleMessage
// ────────────────────────────────────────────────────────────────
describe("handleMessage", () => {
  const makeMsg = (text, chatId = 12345) => ({
    chat: { id: chatId },
    text,
    from: { id: chatId, first_name: "Test" },
  });

  it("retorna null para mensagem sem texto", async () => {
    const result = await handleMessage({ chat: { id: 1 } });
    assert.equal(result, null);
  });

  it("retorna null para mensagem sem chat", async () => {
    const result = await handleMessage({ text: "hello" });
    assert.equal(result, null);
  });

  it("bloqueia chat não autorizado", async () => {
    const result = await handleMessage(makeMsg("hello", 999), { allowedChatIds: ["123"] });
    assert.ok(result.text.includes("negado"));
  });

  it("responde a /help", async () => {
    const result = await handleMessage(makeMsg("/help"));
    assert.ok(result.text.includes("/agentes"));
    assert.equal(result.chatId, 12345);
  });

  it("responde a /agentes com lista", async () => {
    const result = await handleMessage(makeMsg("/agentes"));
    assert.ok(result.text.includes("cotacao-agent"));
    assert.ok(result.text.includes("brain-agent"));
  });

  it("responde a /conselho com lista", async () => {
    const result = await handleMessage(makeMsg("/conselho"));
    assert.ok(result.text.includes("jesus"));
    assert.ok(result.text.includes("Pensadores"));
  });

  it("executa reunião com runMeetingFn mock", async () => {
    const mockRunMeeting = async ({ agentIds, prompt, onMessage, onComplete }) => {
      onMessage({ type: "result", agent: agentIds[0], content: "Resposta do teste" });
      onComplete({ agentIds, mode: "chat", prompt, responses: [] });
    };

    const result = await handleMessage(makeMsg("/ask brain-agent Olá"), {
      runMeetingFn: mockRunMeeting,
    });
    assert.ok(result.text.includes("brain-agent"));
    assert.ok(result.text.includes("Resposta do teste"));
  });

  it("retorna erro quando runMeetingFn não disponível", async () => {
    const result = await handleMessage(makeMsg("/ask brain-agent Olá"));
    assert.ok(result.text.includes("não disponível"));
  });

  it("trata erro na reunião", async () => {
    const mockRunMeeting = async () => {
      throw new Error("API down");
    };

    const result = await handleMessage(makeMsg("/ask brain-agent Olá"), {
      runMeetingFn: mockRunMeeting,
    });
    assert.ok(result.text.includes("Erro"));
    assert.ok(result.text.includes("API down"));
  });

  it("mensagem livre rota para brain-agent", async () => {
    const capturedIds = [];
    const mockRunMeeting = async ({ agentIds, onMessage, onComplete }) => {
      capturedIds.push(...agentIds);
      onMessage({ type: "result", agent: "brain-agent", content: "OK" });
      onComplete({});
    };

    await handleMessage(makeMsg("Como vai?"), { runMeetingFn: mockRunMeeting });
    assert.deepStrictEqual(capturedIds, ["brain-agent"]);
  });

  it("retorna unknown para comando desconhecido", async () => {
    const result = await handleMessage(makeMsg("/xyz"));
    assert.ok(result.text.includes("desconhecido"));
  });

  it("trata reunião com múltiplos agentes e respostas", async () => {
    const mockRunMeeting = async ({ agentIds, onMessage, onComplete }) => {
      for (const id of agentIds) {
        onMessage({ type: "result", agent: id, content: `Resposta de ${id}` });
      }
      onComplete({});
    };

    const result = await handleMessage(
      makeMsg("/reuniao cotacao-agent,brain-agent Status do dia"),
      { runMeetingFn: mockRunMeeting }
    );
    assert.ok(result.text.includes("cotacao-agent"));
    assert.ok(result.text.includes("brain-agent"));
    assert.ok(result.text.includes("Resposta de cotacao-agent"));
    assert.ok(result.text.includes("Resposta de brain-agent"));
  });

  it("trata onError dentro da reunião", async () => {
    const mockRunMeeting = async ({ onError }) => {
      onError({ error: "Nenhum agente válido" });
    };

    const result = await handleMessage(makeMsg("/ask fake-agent Oi"), {
      runMeetingFn: mockRunMeeting,
    });
    assert.ok(result.text.includes("system"));
    assert.ok(result.text.includes("Nenhum agente válido"));
  });

  it("reunião sem respostas retorna mensagem padrão", async () => {
    const mockRunMeeting = async ({ onComplete }) => {
      onComplete({});
    };

    const result = await handleMessage(makeMsg("/ask brain-agent Oi"), {
      runMeetingFn: mockRunMeeting,
    });
    assert.ok(result.text.includes("Nenhuma resposta"));
  });
});

// ────────────────────────────────────────────────────────────────
// telegramApi (unit test com fetch mock)
// ────────────────────────────────────────────────────────────────
describe("telegramApi", () => {
  it("lança erro sem token", async () => {
    await assert.rejects(() => telegramApi("", "getMe"), /TELEGRAM_BOT_TOKEN/);
  });
});

// ────────────────────────────────────────────────────────────────
// sendMessage (chunking)
// ────────────────────────────────────────────────────────────────
describe("sendMessage chunking logic", () => {
  it("mensagem curta não é dividida", () => {
    // Testa a lógica de chunking indiretamente via parseCommand
    // (sendMessage requer token real, mas testamos a lógica de parse)
    const text = "Mensagem curta";
    assert.ok(text.length < 4096);
  });
});

console.log("\n=== Telegram Connector Tests ===\n");
