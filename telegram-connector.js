/**
 * Telegram Connector
 * Bot que conecta o Telegram ao Agent Office, permitindo
 * interagir com os agentes operacionais e conselheiros via chat.
 *
 * Variáveis de ambiente:
 *   TELEGRAM_BOT_TOKEN  - Token do bot (obtenha via @BotFather)
 *   TELEGRAM_ALLOWED_CHAT_IDS - (opcional) IDs de chat permitidos, separados por vírgula
 *
 * Uso:
 *   node telegram-connector.js
 *   ou importe { createTelegramBot } para integrar ao server.js
 */

import { loadAgentDefinitions, loadCouncilDefinitions, listAgents, listCouncil } from "./agent-registry.js";

const TELEGRAM_API = "https://api.telegram.org/bot";
const POLL_TIMEOUT = 30; // long-polling timeout in seconds

/**
 * Envia uma requisição à API do Telegram.
 */
export async function telegramApi(token, method, body = {}) {
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN não configurado");

  const res = await fetch(`${TELEGRAM_API}${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const json = await res.json();
  if (!json.ok) {
    throw new Error(`Telegram API ${method} failed: ${json.description || JSON.stringify(json)}`);
  }
  return json.result;
}

/**
 * Envia uma mensagem de texto ao Telegram.
 */
export async function sendMessage(token, chatId, text, options = {}) {
  // Telegram limita mensagens a 4096 caracteres
  const MAX_LEN = 4096;
  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= MAX_LEN) {
      chunks.push(remaining);
      break;
    }
    // Tenta quebrar em uma linha próxima do limite
    let cutAt = remaining.lastIndexOf("\n", MAX_LEN);
    if (cutAt < MAX_LEN * 0.5) cutAt = MAX_LEN;
    chunks.push(remaining.slice(0, cutAt));
    remaining = remaining.slice(cutAt);
  }

  const results = [];
  for (const chunk of chunks) {
    const result = await telegramApi(token, "sendMessage", {
      chat_id: chatId,
      text: chunk,
      parse_mode: options.parseMode || "Markdown",
      ...options,
    });
    results.push(result);
  }
  return results.length === 1 ? results[0] : results;
}

/**
 * Parsea o comando do usuário.
 * Formatos suportados:
 *   /agentes                         - lista agentes
 *   /conselho                        - lista conselheiros
 *   /reuniao <agent1,agent2> <prompt> - inicia reunião
 *   /ask <agent> <pergunta>          - pergunta a um agente específico
 *   /help                            - ajuda
 */
export function parseCommand(text) {
  if (!text) return { command: null };

  const trimmed = text.trim();

  if (trimmed === "/agentes" || trimmed === "/start") {
    return { command: "list-agents" };
  }

  if (trimmed === "/conselho") {
    return { command: "list-council" };
  }

  if (trimmed === "/help") {
    return { command: "help" };
  }

  // /reuniao agent1,agent2 prompt aqui
  const reuniaoMatch = trimmed.match(/^\/reuniao\s+([\w,-]+)\s+(.+)$/s);
  if (reuniaoMatch) {
    const agents = reuniaoMatch[1].split(",").map((a) => a.trim()).filter(Boolean);
    return { command: "meeting", agents, prompt: reuniaoMatch[2].trim(), mode: "chat" };
  }

  // /paralelo agent1,agent2 prompt aqui
  const paraleloMatch = trimmed.match(/^\/paralelo\s+([\w,-]+)\s+(.+)$/s);
  if (paraleloMatch) {
    const agents = paraleloMatch[1].split(",").map((a) => a.trim()).filter(Boolean);
    return { command: "meeting", agents, prompt: paraleloMatch[2].trim(), mode: "parallel" };
  }

  // /ask agent pergunta
  const askMatch = trimmed.match(/^\/ask\s+([\w-]+)\s+(.+)$/s);
  if (askMatch) {
    return { command: "meeting", agents: [askMatch[1].trim()], prompt: askMatch[2].trim(), mode: "chat" };
  }

  // Mensagem livre -> envia ao brain-agent
  if (!trimmed.startsWith("/")) {
    return { command: "meeting", agents: ["brain-agent"], prompt: trimmed, mode: "chat" };
  }

  return { command: "unknown", raw: trimmed };
}

/**
 * Formata a lista de agentes para exibição no Telegram.
 */
export function formatAgentList(agents) {
  if (!agents || agents.length === 0) return "Nenhum agente disponível.";

  let msg = "*Agentes Operacionais*\n\n";
  for (const a of agents) {
    msg += `${a.emoji} *${a.id}*\n`;
    msg += `  _${a.description}_\n`;
    msg += `  Setor: ${a.sector}\n\n`;
  }
  msg += "Use `/ask <agente> <pergunta>` para consultar um agente.\n";
  msg += "Use `/reuniao <a1,a2> <prompt>` para reunião.";
  return msg;
}

/**
 * Formata a lista de conselheiros para exibição no Telegram.
 */
export function formatCouncilList(council) {
  if (!council || council.length === 0) return "Nenhum conselheiro disponível.";

  let msg = "*Conselho de Pensadores*\n\n";
  for (const c of council) {
    msg += `${c.emoji} *${c.id}*\n`;
    msg += `  _${c.description}_\n\n`;
  }
  msg += "Use `/reuniao <c1,c2> <prompt>` para consultar conselheiros.";
  return msg;
}

/**
 * Gera a mensagem de ajuda.
 */
export function helpMessage() {
  return `*Agent Office - Telegram Bot*

Comandos disponíveis:

/agentes - Lista agentes operacionais
/conselho - Lista conselheiros (pensadores)
/ask <agente> <pergunta> - Consulta um agente
/reuniao <a1,a2> <prompt> - Reunião em modo chat
/paralelo <a1,a2> <prompt> - Reunião em modo paralelo
/help - Esta mensagem

Mensagens sem comando vão para o brain-agent.

Exemplos:
\`/ask cotacao-agent Qual o frete SP-RJ?\`
\`/reuniao brain-agent,financeiro-agent Relatório do dia\``;
}

/**
 * Verifica se um chat está autorizado.
 */
export function isChatAllowed(chatId, allowedIds) {
  if (!allowedIds || allowedIds.length === 0) return true;
  return allowedIds.includes(String(chatId));
}

/**
 * Handler principal de mensagens do Telegram.
 * Processa a mensagem e retorna a resposta (sem enviar ao Telegram diretamente).
 */
export async function handleMessage(message, { runMeetingFn, allowedChatIds } = {}) {
  const chatId = message?.chat?.id;
  const text = message?.text;

  if (!chatId || !text) return null;

  if (!isChatAllowed(chatId, allowedChatIds)) {
    return { chatId, text: "Acesso negado. Seu chat ID não está autorizado." };
  }

  const parsed = parseCommand(text);

  switch (parsed.command) {
    case "list-agents": {
      const agents = listAgents();
      return { chatId, text: formatAgentList(agents) };
    }

    case "list-council": {
      const council = listCouncil();
      return { chatId, text: formatCouncilList(council) };
    }

    case "help": {
      return { chatId, text: helpMessage() };
    }

    case "meeting": {
      if (!runMeetingFn) {
        return { chatId, text: "Sistema de reuniões não disponível." };
      }

      const responses = [];
      try {
        await runMeetingFn({
          agentIds: parsed.agents,
          prompt: parsed.prompt,
          mode: parsed.mode,
          group: "operacional",
          onMessage: (data) => responses.push(data),
          onAgentStatus: () => {},
          onComplete: () => {},
          onError: (data) => responses.push({ type: "error", agent: "system", content: data.error }),
        });
      } catch (err) {
        return { chatId, text: `Erro na reunião: ${err.message}` };
      }

      if (responses.length === 0) {
        return { chatId, text: "Nenhuma resposta dos agentes." };
      }

      let reply = "";
      for (const r of responses) {
        const icon = r.type === "error" ? "X" : "";
        reply += `*${r.agent}*${icon ? " (ERRO)" : ""}\n${r.content}\n\n`;
      }
      return { chatId, text: reply.trim() };
    }

    case "unknown":
      return { chatId, text: `Comando desconhecido. Use /help para ver os comandos disponíveis.` };

    default:
      return null;
  }
}

/**
 * Cria o bot do Telegram com long-polling.
 */
export function createTelegramBot({ token, runMeetingFn, allowedChatIds } = {}) {
  const botToken = token || process.env.TELEGRAM_BOT_TOKEN;

  if (!botToken) {
    console.error("[Telegram] TELEGRAM_BOT_TOKEN não configurado!");
    return null;
  }

  const allowedIds = allowedChatIds ||
    (process.env.TELEGRAM_ALLOWED_CHAT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);

  let offset = 0;
  let running = false;

  async function poll() {
    if (!running) return;

    try {
      const updates = await telegramApi(botToken, "getUpdates", {
        offset,
        timeout: POLL_TIMEOUT,
        allowed_updates: ["message"],
      });

      for (const update of updates) {
        offset = update.update_id + 1;

        if (update.message?.text) {
          try {
            const response = await handleMessage(update.message, { runMeetingFn, allowedChatIds: allowedIds });
            if (response) {
              await sendMessage(botToken, response.chatId, response.text);
            }
          } catch (err) {
            console.error("[Telegram] Error handling message:", err.message);
            try {
              await sendMessage(botToken, update.message.chat.id, `Erro interno: ${err.message}`);
            } catch {
              // ignore send error
            }
          }
        }
      }
    } catch (err) {
      console.error("[Telegram] Polling error:", err.message);
      // Espera antes de reconectar
      await new Promise((r) => setTimeout(r, 5000));
    }

    if (running) {
      // Agenda próximo poll sem recursão
      setImmediate(poll);
    }
  }

  return {
    start() {
      running = true;
      console.log("[Telegram] Bot started (long-polling)");
      poll();
    },

    stop() {
      running = false;
      console.log("[Telegram] Bot stopped");
    },

    get isRunning() {
      return running;
    },
  };
}

// ────────────────────────────────────────────────────────────────
// Execução direta: node telegram-connector.js
// ────────────────────────────────────────────────────────────────
const isMain = process.argv[1]?.endsWith("telegram-connector.js");
if (isMain) {
  const { runMeeting } = await import("./agent-runner.js");
  const bot = createTelegramBot({ runMeetingFn: runMeeting });
  if (bot) {
    bot.start();
    console.log("[Telegram] Bot ativo. Pressione Ctrl+C para parar.");
  }
}
