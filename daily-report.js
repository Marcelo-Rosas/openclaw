/**
 * Daily Report Generator — Vectra Cargo
 * Gera PDF executivo: reunioes do dia + dados Supabase (cotacoes, workflow, financeiro).
 *
 * Uso:
 *   node daily-report.js              # relatorio de hoje
 *   node daily-report.js 2026-03-25   # data especifica
 */

import PDFDocument from "pdfkit";
import { createWriteStream, readdirSync, readFileSync, mkdirSync, existsSync } from "fs";
import { join } from "path";

// ==================== CONFIG ====================
const COFRE_PATH = "C:\\Users\\marce\\.openclaw\\cofre-openclaw";
const MEETINGS_DIR = join(COFRE_PATH, "logs", "meetings");
const REPORTS_DIR = join(COFRE_PATH, "reports");

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL ||
  "https://epgedaiukjippepujuzc.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SR_KEY ||
  process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVwZ2VkYWl1a2ppcHBlcHVqdXpjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzA2NjE3ODMsImV4cCI6MjA4NjIzNzc4M30.bmV3XMBWNvn0ivTxX6mDm2W1hSxWs9nCNJiyfrapajw";

// Cores Vectra Cargo
const C = {
  darkBlue: "#1a2744", headerBg: "#2b3a5c", orange: "#e87722",
  orangeLight: "#fdf0e6", blue: "#3b6fa0", blueBg: "#eaf1f8",
  text: "#333333", textLight: "#666666", white: "#ffffff", red: "#cc0000",
  greenOk: "#27ae60", yellowWarn: "#f39c12", redErr: "#e74c3c",
  grayLine: "#cccccc", grayBg: "#f5f5f5",
};

const MONTHS = ["","JAN","FEV","MAR","ABR","MAI","JUN","JUL","AGO","SET","OUT","NOV","DEZ"];

// ==================== SUPABASE ====================
async function supaFetch(table, select, extraFilters = "", limit = 50) {
  try {
    const url = `${SUPABASE_URL}/rest/v1/${table}?select=${select}&order=created_at.desc&limit=${limit}${extraFilters}`;
    const res = await fetch(url, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    });
    if (!res.ok) {
      console.warn(`  [warn] ${table}: ${res.status}`);
      return [];
    }
    return await res.json();
  } catch (e) {
    console.warn(`  [warn] ${table}: ${e.message}`);
    return [];
  }
}

async function fetchDailyData(date) {
  // Filtrar pelo dia: created_at >= inicio do dia (limit controla volume)
  // Filtramos no JS depois para garantir que seja só do dia
  const dayFilter = `&created_at=gte.${date}T00:00:00`;
  const filterDay = (rows) => rows.filter(r => r.created_at?.startsWith(date));

  const [quotes, workflows, approvals, aiUsage] = await Promise.all([
    supaFetch("quotes",
      "id,quote_code,stage,origin_city,destination_city,total_value,created_at,updated_at",
      dayFilter, 50),
    supaFetch("workflow_events",
      "id,event_type,entity_type,entity_id,status,created_at",
      dayFilter, 50),
    supaFetch("approval_requests",
      "id,entity_type,approval_type,status,created_at",
      dayFilter, 30),
    supaFetch("ai_usage_tracking",
      "id,analysis_type,model_used,status,duration_ms,created_at",
      dayFilter, 30),
  ]);

  return {
    quotes: filterDay(quotes),
    workflows: filterDay(workflows),
    approvals: filterDay(approvals),
    aiUsage: filterDay(aiUsage),
  };
}

// ==================== HELPERS ====================
function loadMeetings(date) {
  if (!existsSync(MEETINGS_DIR)) return [];
  return readdirSync(MEETINGS_DIR)
    .filter(f => f.startsWith(`meeting-${date}`) && f.endsWith(".json"))
    .map(f => { try { return JSON.parse(readFileSync(join(MEETINGS_DIR, f), "utf-8")); } catch { return null; } })
    .filter(Boolean);
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

function truncate(str, max = 80) {
  return !str ? "" : str.length > max ? str.slice(0, max) + "..." : str;
}

function agentTag(id) {
  const m = { "cotacao-agent":"COT","fretebras-agent":"FRT","financeiro-agent":"FIN","motorista-agent":"MOT","brain-agent":"BRN","jesus":"JES","alexandre":"ALX","platao":"PLA","aristoteles":"ARI","sun-tzu":"SUN","maquiavel":"MAQ","clausewitz":"CLA","gandhi":"GAN","nietzsche":"NIE","confucio":"CON" };
  return m[id] || "AGT";
}

function agentName(id) {
  const m = { "cotacao-agent":"Cotacao","fretebras-agent":"FreteBras","financeiro-agent":"Financeiro","motorista-agent":"Motorista","brain-agent":"Brain","jesus":"Jesus","alexandre":"Alexandre","platao":"Platao","aristoteles":"Aristoteles","sun-tzu":"Sun Tzu","maquiavel":"Maquiavel","clausewitz":"Clausewitz","gandhi":"Gandhi","nietzsche":"Nietzsche","confucio":"Confucio" };
  return m[id] || id;
}

function fmtBRL(v) {
  if (!v && v !== 0) return "-";
  return "R$ " + Number(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ==================== PDF ====================
const L = 50, R = 50; // margins
const PW = 595.28; // A4 width
const PH = 841.89; // A4 height
const CW = PW - L - R; // content width
const HEADER_H = 60;
const FOOTER_H = 40;
const CONTENT_TOP = HEADER_H + 15;
const CONTENT_BOTTOM = PH - FOOTER_H - 10;

class Report {
  constructor(date) {
    this.date = date;
    this.pg = 0;
    this.doc = new PDFDocument({ size: "A4", margin: 0 }); // margin 0 = full control
  }

  // --- Chrome ---
  header() {
    const d = this.doc;
    this.pg++;
    d.save();
    d.rect(0, 0, PW, HEADER_H).fill(C.darkBlue);
    d.font("Helvetica-Bold").fontSize(10).fillColor(C.orange).text("V", L, 18, { continued: true })
      .fillColor(C.white).text("  VECTRA HUB  *  CARGO");
    d.font("Helvetica").fontSize(7.5).fillColor("#99aabb").text("Relatorio Diario - Control Room", L, 36);
    d.font("Helvetica-Bold").fontSize(8).fillColor(C.orange).text(`Pag. ${this.pg}`, PW - R - 40, 24, { width: 40, align: "right" });
    d.restore();
  }

  footer() {
    const d = this.doc;
    const y = PH - FOOTER_H;
    d.save();
    d.moveTo(L, y).lineTo(PW - R, y).strokeColor(C.grayLine).lineWidth(0.4).stroke();
    d.font("Helvetica").fontSize(6.5).fillColor(C.textLight)
      .text("Vectra Cargo Transportes e Logistica  |  Navegantes / Itajai - SC  |  www.vectracargo.com.br", L, y + 6);
    d.font("Helvetica-Bold").fontSize(7).fillColor(C.red)
      .text("CONFIDENCIAL", PW - R - 70, y + 6, { width: 70, align: "right" });
    d.restore();
  }

  newPage() {
    if (this.pg > 0) this.doc.addPage({ size: "A4", margin: 0 });
    this.header();
    this.footer();
    this.y = CONTENT_TOP;
  }

  get y() { return this._y || CONTENT_TOP; }
  set y(v) { this._y = v; }

  need(h) {
    if (this.y + h > CONTENT_BOTTOM) this.newPage();
  }

  // --- Components ---
  title(label, text) {
    const d = this.doc;
    d.font("Helvetica").fontSize(9).fillColor(C.orange).text(label, L, this.y);
    this.y += 14;
    d.font("Helvetica-Bold").fontSize(20).fillColor(C.darkBlue).text(text, L, this.y, { width: CW });
    this.y = d.y + 8;
    const [yr, mo, dy] = this.date.split("-");
    d.font("Helvetica").fontSize(9).fillColor(C.textLight)
      .text(`Data: ${dy}/${mo}/${yr}  |  Classificacao: Uso Interno  |  Gerado automaticamente`, L, this.y);
    this.y += 22;
  }

  summaryBox(text) {
    const d = this.doc;
    const bh = 50;
    d.save();
    d.roundedRect(L, this.y, CW, bh, 5).fillAndStroke(C.orangeLight, C.orange);
    d.font("Helvetica-Bold").fontSize(8).fillColor(C.text).text("Resumo: ", L + 12, this.y + 10, { continued: true })
      .font("Helvetica").text(text, { width: CW - 30 });
    d.restore();
    this.y += bh + 15;
  }

  section(num, label) {
    this.need(50);
    const d = this.doc;
    d.save();
    d.roundedRect(L, this.y, 28, 22, 3).fill(C.orange);
    d.font("Helvetica-Bold").fontSize(12).fillColor(C.white).text(String(num), L, this.y + 4, { width: 28, align: "center" });
    d.roundedRect(L + 32, this.y, CW - 32, 22, 3).fill(C.headerBg);
    d.font("Helvetica-Bold").fontSize(10).fillColor(C.white).text(label, L + 42, this.y + 5);
    d.restore();
    this.y += 32;
  }

  tableHeader(cols) {
    const d = this.doc;
    d.save();
    d.rect(L, this.y, CW, 18).fill(C.blue);
    let cx = L + 6;
    for (const c of cols) {
      d.font("Helvetica-Bold").fontSize(7.5).fillColor(C.white)
        .text(c.label, cx, this.y + 4, { width: c.w, align: c.align || "left" });
      cx += c.w;
    }
    d.restore();
    this.y += 18;
    this._cols = cols;
  }

  tableRow(values, opts = {}) {
    this.need(20);
    const d = this.doc;
    const h = 18;
    if (opts.bg) { d.save(); d.rect(L, this.y, CW, h).fill(opts.bg); d.restore(); }
    let cx = L + 6;
    for (let i = 0; i < values.length; i++) {
      const c = this._cols[i];
      const color = values[i].color || C.text;
      d.font("Helvetica").fontSize(7.5).fillColor(color)
        .text(String(values[i].text ?? values[i]), cx, this.y + 4, { width: c.w, align: c.align || "left" });
      cx += c.w;
    }
    this.y += h;
  }

  dot(color) {
    const d = this.doc;
    d.save(); d.circle(L + 8, this.y + 5, 3.5).fill(color); d.restore();
  }

  agentBlock(agentId, status, content) {
    this.need(60);
    const d = this.doc;
    const color = status === "error" ? C.redErr : C.greenOk;
    this.dot(color);
    d.font("Helvetica-Bold").fontSize(8.5).fillColor(C.darkBlue)
      .text(`[${agentTag(agentId)}] ${agentName(agentId)}`, L + 18, this.y);
    this.y += 14;
    d.font("Helvetica").fontSize(7.5).fillColor(C.text)
      .text(content || "(sem resposta)", L + 18, this.y, { width: CW - 24, lineGap: 1.5 });
    this.y = d.y + 10;
  }

  separator() {
    const d = this.doc;
    d.save();
    d.moveTo(L + 20, this.y).lineTo(PW - R - 20, this.y).strokeColor(C.grayLine).lineWidth(0.3).stroke();
    d.restore();
    this.y += 8;
  }

  noteBox(text) {
    this.need(45);
    const d = this.doc;
    d.save();
    d.roundedRect(L, this.y, CW, 38, 4).fillAndStroke(C.orangeLight, C.orange);
    d.font("Helvetica-Bold").fontSize(7.5).fillColor(C.text).text("Nota: ", L + 10, this.y + 8, { continued: true })
      .font("Helvetica").text(text, { width: CW - 26 });
    d.restore();
    this.y += 48;
  }

  // --- Build ---
  build(meetings, supa) {
    this.newPage();

    // Title
    this.title("RELATORIO DIARIO - CONTROL ROOM", "Vectra Cargo - Agent Office");

    // Summary
    const nM = meetings.length;
    const nOp = meetings.filter(m => m.group !== "conselho").length;
    const nCo = meetings.filter(m => m.group === "conselho").length;
    const nResp = meetings.reduce((s, m) => s + (m.responses?.length || 0), 0);
    const nErr = meetings.reduce((s, m) => s + (m.responses?.filter(r => r.status === "error").length || 0), 0);
    const nQuotes = supa.quotes?.length || 0;
    const nWf = supa.workflows?.length || 0;

    this.summaryBox(
      `${nM} reunioes (${nOp} operacionais, ${nCo} conselho). ` +
      `${nResp} respostas. ${nErr > 0 ? nErr + " erros." : "Zero erros."} ` +
      `${nQuotes} cotacoes no banco. ${nWf} eventos de workflow.`
    );

    // === SECTION 1: Cotacoes do dia (Supabase) ===
    if (nQuotes > 0) {
      this.section(1, "Cotacoes do Dia (Banco de Dados)");
      const qCols = [
        { label: "Codigo", w: 85 },
        { label: "Origem", w: 90 },
        { label: "Destino", w: 90 },
        { label: "Valor", w: 80, align: "right" },
        { label: "Stage", w: 75 },
        { label: "Hora", w: 55, align: "center" },
      ];
      this.tableHeader(qCols);
      supa.quotes.forEach((q, i) => {
        this.tableRow([
          q.quote_code || q.id?.slice(0, 8),
          truncate(q.origin_city, 18) || "-",
          truncate(q.destination_city, 18) || "-",
          { text: fmtBRL(q.total_value), color: q.total_value ? C.text : C.textLight },
          q.stage || "-",
          q.created_at ? fmtTime(q.created_at) : "-",
        ], { bg: i % 2 === 0 ? C.grayBg : null });
      });
      this.y += 10;
    }

    // === SECTION 2: Workflow Events ===
    if (nWf > 0) {
      this.section(nQuotes > 0 ? 2 : 1, "Eventos de Workflow");
      const wCols = [
        { label: "Tipo", w: 120 },
        { label: "Entidade", w: 80 },
        { label: "ID Entidade", w: 120 },
        { label: "Status", w: 80 },
        { label: "Hora", w: 70, align: "center" },
      ];
      this.tableHeader(wCols);
      supa.workflows.slice(0, 20).forEach((w, i) => {
        const stColor = w.status === "failed" ? C.redErr : w.status === "completed" ? C.greenOk : C.yellowWarn;
        this.tableRow([
          w.event_type || "-",
          w.entity_type || "-",
          truncate(w.entity_id, 20) || "-",
          { text: w.status || "-", color: stColor },
          w.created_at ? fmtTime(w.created_at) : "-",
        ], { bg: i % 2 === 0 ? C.grayBg : null });
      });
      this.y += 10;
    }

    // === SECTION 3: Reunioes ===
    let secNum = 1 + (nQuotes > 0 ? 1 : 0) + (nWf > 0 ? 1 : 0);

    if (nM > 0) {
      this.section(secNum, "Reunioes do Dia");
      secNum++;

      // Overview table
      const mCols = [
        { label: "#", w: 25 },
        { label: "Hora", w: 45 },
        { label: "Prompt", w: 200 },
        { label: "Agentes", w: 100 },
        { label: "Grupo", w: 60 },
        { label: "Status", w: 45, align: "center" },
      ];
      this.tableHeader(mCols);
      meetings.forEach((m, i) => {
        const tags = (m.agents || []).map(a => agentTag(a)).join(" ");
        const hasErr = m.responses?.some(r => r.status === "error");
        this.tableRow([
          String(i + 1),
          fmtTime(m.timestamp),
          truncate(m.prompt, 60),
          tags,
          m.group === "conselho" ? "Conselho" : "Operac.",
          { text: hasErr ? "ERRO" : "OK", color: hasErr ? C.redErr : C.greenOk },
        ], { bg: i % 2 === 0 ? C.grayBg : null });
      });

      this.y += 15;

      // Detail
      this.section(secNum, "Detalhamento das Reunioes");
      secNum++;

      for (let i = 0; i < meetings.length; i++) {
        const m = meetings[i];
        this.need(80);
        const d = this.doc;

        // Meeting sub-header
        d.save();
        d.roundedRect(L, this.y, CW, 22, 3).fill(C.blueBg);
        d.font("Helvetica-Bold").fontSize(9).fillColor(C.blue)
          .text(`Reuniao ${i + 1} -- ${fmtTime(m.timestamp)} -- ${m.group === "conselho" ? "Conselho de Pensadores" : "Operacional"}`, L + 10, this.y + 5);
        d.restore();
        this.y += 28;

        // Prompt
        d.font("Helvetica-Bold").fontSize(7.5).fillColor(C.text).text("Prompt:", L, this.y);
        this.y += 12;
        d.font("Helvetica").fontSize(7.5).fillColor(C.textLight)
          .text(m.prompt || "(vazio)", L + 10, this.y, { width: CW - 20 });
        this.y = d.y + 10;

        // Responses
        for (const r of (m.responses || [])) {
          this.agentBlock(r.agent, r.status, r.content);
        }

        if (i < meetings.length - 1) this.separator();
      }
    }

    // === SECTION N: AI Usage ===
    if (supa.aiUsage?.length > 0) {
      this.section(secNum, "Uso de IA");
      secNum++;
      const aCols = [
        { label: "Tipo Analise", w: 150 },
        { label: "Modelo", w: 120 },
        { label: "Status", w: 70 },
        { label: "Duracao", w: 70, align: "right" },
        { label: "Hora", w: 65, align: "center" },
      ];
      this.tableHeader(aCols);
      supa.aiUsage.slice(0, 15).forEach((a, i) => {
        const stColor = a.status === "success" ? C.greenOk : a.status === "error" ? C.redErr : C.yellowWarn;
        this.tableRow([
          a.analysis_type || "-",
          a.model_used || "-",
          { text: a.status || "-", color: stColor },
          a.duration_ms ? `${a.duration_ms}ms` : "-",
          a.created_at ? fmtTime(a.created_at) : "-",
        ], { bg: i % 2 === 0 ? C.grayBg : null });
      });
      this.y += 10;
    }

    // No data at all
    if (nM === 0 && nQuotes === 0 && nWf === 0 && (!supa.aiUsage || supa.aiUsage.length === 0)) {
      this.doc.font("Helvetica").fontSize(11).fillColor(C.textLight)
        .text("Nenhum dado registrado nesta data.", L, this.y);
      this.y += 30;
    }

    // Footer note
    this.noteBox(`Gerado automaticamente pelo Agent Office. Dados: Supabase + logs locais (${MEETINGS_DIR}).`);
  }

  async generate(meetings, supa) {
    if (!existsSync(REPORTS_DIR)) mkdirSync(REPORTS_DIR, { recursive: true });

    const [yr, mo, dy] = this.date.split("-");
    const filename = `relatorio-diario-CR-${yr}-${MONTHS[parseInt(mo)]}-${dy}.pdf`;
    const filepath = join(REPORTS_DIR, filename);

    return new Promise((resolve, reject) => {
      const stream = createWriteStream(filepath);
      this.doc.pipe(stream);
      this.build(meetings, supa);
      this.doc.end();
      stream.on("finish", () => resolve(filepath));
      stream.on("error", reject);
    });
  }
}

// ==================== MAIN ====================
const date = process.argv[2] || new Date().toISOString().slice(0, 10);

console.log(`Relatorio diario: ${date}`);
console.log(`Meetings: ${MEETINGS_DIR}`);
console.log(`Supabase: ${SUPABASE_URL ? "conectado" : "desabilitado"}`);

const meetings = loadMeetings(date);
console.log(`Reunioes locais: ${meetings.length}`);

console.log("Buscando dados Supabase...");
const supa = await fetchDailyData(date);
console.log(`  Cotacoes: ${supa.quotes?.length || 0}`);
console.log(`  Workflows: ${supa.workflows?.length || 0}`);
console.log(`  Approvals: ${supa.approvals?.length || 0}`);
console.log(`  AI Usage: ${supa.aiUsage?.length || 0}`);

const report = new Report(date);
report.generate(meetings, supa).then(path => {
  console.log(`\nRelatorio gerado: ${path}`);
}).catch(err => {
  console.error("Erro:", err.message);
  process.exit(1);
});
