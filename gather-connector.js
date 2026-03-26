/**
 * Gather Connector
 * Cria objetos NPC no mapa do Gather usando game.addObject/setObject.
 * Mensagens via game.chat().
 */

import { Game } from "@gathertown/gather-game-client";
global.WebSocket = (await import("ws")).default;

const API_KEY = process.env.GATHER_API_KEY;
const SPACE_ID = process.env.GATHER_SPACE_ID || "aZrSF6DZH1wFblL4\\agent-office";

// Agent NPC definitions
const AGENT_NPCS = [
  { id: "cotacao-agent",    name: "Cotacao",    emoji: "📊", deskX: 8,  deskY: 7,  objKey: "npc-cotacao" },
  { id: "fretebras-agent",  name: "FreteBras",  emoji: "🚛", deskX: 10, deskY: 7,  objKey: "npc-fretebras" },
  { id: "financeiro-agent", name: "Financeiro", emoji: "💰", deskX: 12, deskY: 7,  objKey: "npc-financeiro" },
  { id: "motorista-agent",  name: "Motorista",  emoji: "🏍", deskX: 14, deskY: 7,  objKey: "npc-motorista" },
  { id: "brain-agent",      name: "Brain",      emoji: "🧠", deskX: 16, deskY: 7,  objKey: "npc-brain" },
];

const MEETING_CENTER = { x: 19, y: 13 };
const MEETING_RADIUS = 2;

export class GatherConnector {
  constructor() {
    this.game = null;
    this.connected = false;
    this.mapId = "office-main";
  }

  async connect() {
    if (!API_KEY) {
      console.error("GATHER_API_KEY not set");
      return false;
    }

    try {
      this.game = new Game(SPACE_ID, () => Promise.resolve({ apiKey: API_KEY }));
      this.game.connect();

      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("timeout")), 10000);
        this.game.subscribeToConnection((connected) => {
          if (connected) {
            clearTimeout(timeout);
            this.connected = true;
            console.log("Gather: Connected");
            resolve();
          }
        });
      });

      return true;
    } catch (err) {
      console.error("Gather: Connection failed -", err.message);
      return false;
    }
  }

  /**
   * Place all agent NPCs as objects on the map.
   */
  async spawnAllAgents() {
    if (!this.connected || !this.game) return;

    // Wait for map data
    await new Promise(r => setTimeout(r, 2000));

    for (const npc of AGENT_NPCS) {
      this.placeAgent(npc, "idle", npc.deskX, npc.deskY);
    }

    console.log(`Gather: ${AGENT_NPCS.length} NPC agents placed on map "${this.mapId}"`);
  }

  /**
   * Place or update an NPC object.
   */
  placeAgent(npc, status, x, y) {
    if (!this.connected || !this.game) return;

    const statusIcons = { idle: "🟢", running: "🟠", done: "✅", error: "🔴" };
    const icon = statusIcons[status] || "⚪";
    const label = `${icon} ${npc.name}`;

    try {
      const obj = {
        x,
        y,
        width: 1,
        height: 1,
        type: 0,
        previewMessage: `${label} [${status.toUpperCase()}]\n${npc.emoji} Agent: ${npc.id}`,
        _name: label,
        _tags: ["agent-office", "npc"],
        distThreshold: 2,
        normal: "https://cdn.gather.town/v0/b/gather-town.appspot.com/o/manually-uploaded%2Fnpc-default.png?alt=media",
      };

      // Try addObject first, then setObject for updates
      this.game.setObject(this.mapId, npc.objKey, obj);
      console.log(`Gather: ${npc.name} -> (${x}, ${y}) [${status}]`);
    } catch (err) {
      console.error(`Gather: Failed to place ${npc.name}:`, err.message);
    }
  }

  /**
   * Update agent status.
   */
  setAgentStatus(agentId, status) {
    if (!this.connected || !this.game) return;

    const npc = AGENT_NPCS.find(n => n.id === agentId);
    if (!npc) return;

    if (status === "running") {
      const idx = AGENT_NPCS.indexOf(npc);
      const angle = (idx / AGENT_NPCS.length) * Math.PI * 2 - Math.PI / 2;
      const mx = Math.round(MEETING_CENTER.x + Math.cos(angle) * MEETING_RADIUS);
      const my = Math.round(MEETING_CENTER.y + Math.sin(angle) * MEETING_RADIUS);
      this.placeAgent(npc, status, mx, my);
    } else {
      this.placeAgent(npc, status, npc.deskX, npc.deskY);
    }
  }

  /**
   * Send chat message.
   */
  sendChat(agentId, message) {
    if (!this.connected || !this.game || !message) return;

    const npc = AGENT_NPCS.find(n => n.id === agentId);
    const prefix = npc ? `[${npc.emoji} ${npc.name}]` : "[SYSTEM]";
    const text = `${prefix} ${message.slice(0, 200)}`;

    try {
      this.game.chat("", [], this.mapId, text);
    } catch (err) {
      console.error("Gather: Chat error -", err.message);
    }
  }

  announce(message) {
    this.sendChat(null, message);
  }

  disconnect() {
    if (this.game) {
      this.game.disconnect();
      this.connected = false;
      console.log("Gather: Disconnected");
    }
  }
}

export const gather = new GatherConnector();
