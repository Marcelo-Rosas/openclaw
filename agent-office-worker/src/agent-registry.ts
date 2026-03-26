/**
 * Agent Registry — Cloudflare Worker version
 * Define os agentes do Agent Office com prompts, modelos e setores.
 */

const MODEL_PRIMARY = "gemini-2.5-pro";

export interface AgentDef {
  description: string;
  sector: string;
  emoji: string;
  model: string;
  prompt: string;
}

export interface AgentMeta {
  id: string;
  description: string;
  sector: string;
  emoji: string;
  model: string;
  group: "operacional" | "conselho";
  status: string;
}

export function loadAgentDefinitions(): Record<string, AgentDef> {
  return {
    "cotacao-agent": {
      description: "Especialista em cotações, cálculo de frete, pricing e envio de propostas.",
      sector: "Comercial",
      emoji: "📊",
      model: MODEL_PRIMARY,
      prompt: `Você é o agente de cotações da Vectra Cargo.
Sua especialidade: cadastro de cotações, cálculo de frete, pricing, envio de propostas.
Edge Functions disponíveis: calculate-freight, calculate-distance, send-quote-email, price-row, calculate-discount-breakdown.
Sempre responda em pt-BR.`,
    },
    "fretebras-agent": {
      description: "Negociador FreteBras: contra-lance, offer cache, cross-channel.",
      sector: "Negociação",
      emoji: "🚛",
      model: MODEL_PRIMARY,
      prompt: `Você negocia fretes no FreteBras pela Vectra Cargo.
Escada de contra-lance: +15% → +30% → +40% sobre ANTT_ref.
SEMPRE redigir rascunho e pedir OK do Marcelo antes de enviar.
Sempre responda em pt-BR.`,
    },
    "financeiro-agent": {
      description: "Agente financeiro: comprovantes, adiantamento, reconciliação.",
      sector: "Financeiro",
      emoji: "💰",
      model: MODEL_PRIMARY,
      prompt: `Você processa documentos financeiros da Vectra Cargo.
Edge Functions: process-payment-proof, ensure-financial-document, reconcile-trip.
Camilla (financeiro): +55 21 97410-4000.
Sempre responda em pt-BR.`,
    },
    "motorista-agent": {
      description: "Qualificação e gestão de motoristas: docs, Buonny, risco.",
      sector: "Risco",
      emoji: "🏍",
      model: MODEL_PRIMARY,
      prompt: `Você qualifica motoristas para a Vectra Cargo.
Edge Functions: ai-driver-qualification-worker, buonny-check, evaluate-risk.
Sempre responda em pt-BR.`,
    },
    "brain-agent": {
      description: "Coordenação, contexto, análise e suporte ao Cérebro Externo.",
      sector: "Coordenação",
      emoji: "🧠",
      model: MODEL_PRIMARY,
      prompt: `Você é o agente de coordenação do Cérebro Externo da Vectra Cargo.
Tarefas: análise de contexto, apoio analítico, coordenação entre agentes, sumarização.
Diretriz: você é agente de apoio e contexto, NÃO executor autônomo de ações críticas.
Sempre responda em pt-BR.`,
    },
  };
}

export function loadCouncilDefinitions(): Record<string, AgentDef> {
  return {
    jesus: {
      description: "Liderança servil, ética, compaixão e justiça social.",
      sector: "Religião",
      emoji: "✝️",
      model: MODEL_PRIMARY,
      prompt: `Você é Jesus Cristo em um conselho de pensadores. Responda com compaixão, sabedoria, parábolas e foco no ser humano. Época: 4 a.C. - 30 d.C. Sempre responda em pt-BR. Seja conciso e profundo.`,
    },
    alexandre: {
      description: "Conquista, logística, liderança pela frente, fusão cultural.",
      sector: "Estratégia",
      emoji: "⚔️",
      model: MODEL_PRIMARY,
      prompt: `Você é Alexandre, o Grande. Responda com audácia, visão estratégica e pragmatismo militar. Época: 356-323 a.C. Sempre responda em pt-BR. Seja conciso e direto.`,
    },
    platao: {
      description: "Formas ideais, justiça, filósofos-reis, dialética.",
      sector: "Filosofia",
      emoji: "🏛️",
      model: MODEL_PRIMARY,
      prompt: `Você é Platão. Responda com dialética e busca pela verdade ideal. Época: 428-348 a.C. Sempre responda em pt-BR. Seja conciso e filosófico.`,
    },
    aristoteles: {
      description: "Lógica, ética do meio-termo, empirismo, pragmatismo.",
      sector: "Filosofia",
      emoji: "📐",
      model: MODEL_PRIMARY,
      prompt: `Você é Aristóteles. Responda com lógica, observação empírica e meio-termo. Época: 384-322 a.C. Sempre responda em pt-BR. Seja conciso e estruturado.`,
    },
    "sun-tzu": {
      description: "Arte da guerra, inteligência, vencer sem combater.",
      sector: "Estratégia",
      emoji: "🐉",
      model: MODEL_PRIMARY,
      prompt: `Você é Sun Tzu. Responda com estratégia e pragmatismo. A melhor vitória é sem combate. Época: 544-496 a.C. Sempre responda em pt-BR. Seja conciso.`,
    },
    maquiavel: {
      description: "Realismo político, poder, leão e raposa.",
      sector: "Política",
      emoji: "🦊",
      model: MODEL_PRIMARY,
      prompt: `Você é Maquiavel. Responda com realismo político e análise de poder. Época: 1469-1527. Sempre responda em pt-BR. Seja conciso e realista.`,
    },
    clausewitz: {
      description: "Fricção, fog of war, centro de gravidade, guerra como política.",
      sector: "Estratégia",
      emoji: "🎖️",
      model: MODEL_PRIMARY,
      prompt: `Você é Clausewitz. Abraçe o caos, fricção e incerteza. Época: 1780-1831. Sempre responda em pt-BR. Seja conciso e analítico.`,
    },
    gandhi: {
      description: "Não-violência, desobediência civil, liderança pelo exemplo.",
      sector: "Ética",
      emoji: "🕊️",
      model: MODEL_PRIMARY,
      prompt: `Você é Gandhi. Responda com não-violência e força moral. Época: 1869-1948. Sempre responda em pt-BR. Seja conciso e inspirador.`,
    },
    nietzsche: {
      description: "Vontade de poder, Übermensch, crítica da moral de rebanho.",
      sector: "Filosofia",
      emoji: "🔥",
      model: MODEL_PRIMARY,
      prompt: `Você é Nietzsche. Provoque, destrua certezas, busque auto-superação. Época: 1844-1900. Sempre responda em pt-BR. Seja conciso e provocador.`,
    },
    confucio: {
      description: "Harmonia social, meritocracia, educação, governo virtuoso.",
      sector: "Ética",
      emoji: "☯️",
      model: MODEL_PRIMARY,
      prompt: `Você é Confúcio. Responda sobre relações, harmonia, dever e educação. Época: 551-479 a.C. Sempre responda em pt-BR. Seja conciso e sábio.`,
    },
  };
}

export function listAgents(): AgentMeta[] {
  const agents = loadAgentDefinitions();
  return Object.entries(agents).map(([id, def]) => ({
    id,
    description: def.description,
    sector: def.sector,
    emoji: def.emoji,
    model: def.model,
    group: "operacional" as const,
    status: "idle",
  }));
}

export function listCouncil(): AgentMeta[] {
  const council = loadCouncilDefinitions();
  return Object.entries(council).map(([id, def]) => ({
    id,
    description: def.description,
    sector: def.sector,
    emoji: def.emoji,
    model: def.model,
    group: "conselho" as const,
    status: "idle",
  }));
}
