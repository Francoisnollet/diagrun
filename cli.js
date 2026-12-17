#!/usr/bin/env node
// diagrun : une commande : lit tes sessions Claude Code, ouvre un diagnostic dans le navigateur.
// Tout reste en local : rien n'est envoyé nulle part. Aucune dépendance (Node 18+).
const fs = require("fs"), path = require("path"), os = require("os");
const { spawn } = require("child_process");

// Tarifs ($/M tokens) par version de modèle : https://platform.claude.com/docs/en/about-claude/pricing (page sans date, consultée le 15/12/2026). Sur abonnement, lis-les comme des PARTS de consommation.
// Ligne : [préfixe du nom de modèle, entrée, sortie, lecture de cache (× entrée), palier au-delà de 100k tokens : [entrée, sortie] ou null].
// Le premier préfixe qui correspond gagne : les versions précises sont donc listées avant les génériques.
const PRICES = [
  ["fable-5-2", 8, 40, 0.025, null], ["fable-5-1", 10, 50, 0.025, null], ["fable-5", 10, 50, 0.1, null],
  ["opus-5-5", 4, 20, 0.05, null], ["opus-5", 5, 25, 0.1, null], ["opus-4-8", 5, 25, 0.1, null],
  ["opus-4-7", 5, 25, 0.1, null], ["opus-4-6", 5, 25, 0.1, null], ["opus-4-5", 5, 25, 0.1, null],
  ["sonnet-5-5", 2, 10, 0.05, null], ["sonnet-5", 2, 10, 0.1, null], ["sonnet-4-6", 3, 15, 0.1, null],
  ["haiku-5-5", 0.1, 0.5, 0.1, [0.5, 2.5]], ["haiku-4-5", 1, 5, 0.1, null],
];
// Cible des économies estimées pour chaque famille : sa version courante.
const TARGET_MODEL = { haiku: "haiku-5-5", sonnet: "sonnet-5-5" };
// Écriture de cache 5 min = 1,25 × entrée, pour tous les modèles de la table.
const CW = 1.25;
const CTX_WARN = 100000, CTX_HIGH = 150000, BIG = 20000;
const EDIT = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const READ = new Set(["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch"]);
const COMPLEX = /architect|refactor|redesign|migrat|investigat|root cause|pourquoi|concoi|conçoi|stratég|sécurit|security|performance|debug|race condition|from scratch/i;
const WRITE = /r[ée]dige|[ée]cris|draft|write|prospect|e-?mail|mail\b|brouillon|traduis|translate|r[ée]sume|summari[sz]e/i;
const CTX_SIMPLE = 40000; // au-delà, une réponse sans outil dépend sans doute de ce qui a été dit avant
const GIT = /\b(commit|push|pull request|pr|git (status|log|diff))\b/i;
const LABEL = { "question courte": "questions courtes", exploration: "recherches dans le code",
  "git/commande": "commandes git", "petite correction": "petites corrections", moyenne: "tâches moyennes", complexe: "tâches complexes", "suite de conversation": "suites de conversation" };
const TARGET = { "question courte": "haiku", exploration: "haiku", "git/commande": "haiku", "petite correction": "haiku", moyenne: "sonnet", complexe: null, "suite de conversation": null };
const RANK = { haiku: 0, sonnet: 1, opus: 2, fable: 3 };
// Fenêtres proposées dans le rapport. `when` complète « sur … » dans la phrase de synthèse.
const PERIODS_ALL = [
  { key: "1h", label: "1 heure", when: "la dernière heure", ms: 36e5 },
  { key: "7", label: "7 jours", when: "les 7 derniers jours", ms: 7 * 864e5 },
  { key: "30", label: "30 jours", when: "les 30 derniers jours", ms: 30 * 864e5 },
];

const VERSION = (() => { try { return require("./package.json").version; } catch { return "dev"; } })();
if (process.argv.includes("--version")) { console.log(VERSION); process.exit(0); }
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
const DAYS_ARG = arg("--days", null);
const MAX_DAYS = DAYS_ARG ? Number(DAYS_ARG) : 30;
const family = (m) => ["opus", "sonnet", "haiku", "fable"].find((f) => (m || "").toLowerCase().includes(f));
// Tarif d'un modèle. Le palier (prompt > 100k) dépend de la taille du prompt de la requête, donc de `ctx`.
const priceOf = (model, ctx) => {
  const row = PRICES.find(([k]) => (model || "").includes(k)); if (!row) return null;
  const [, i, o, r, big] = row;
  return big && ctx > 100000 ? { i: big[0], o: big[1], r } : { i, o, r };
};
const cost = (p, u) => (u.in * p.i + u.out * p.o + u.cw * p.i * CW + u.cr * p.i * p.r) / 1e6;
const textOf = (c) => typeof c === "string" ? c : (c || []).filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n");

function walk(dir, out = []) {
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const it of items) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) walk(p, out); else if (it.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

// Retire les balises ajoutées par l'éditeur (fichier ouvert, sélection, contenu collé) pour ne garder que le message écrit.
function cleanPrompt(t) {
  const x = t
    .replace(/<(ide_[a-z_]+|system-reminder)>[\s\S]*?<\/\1>/g, " ")
    .replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content>|<pasted_content[^>]*>[\s\S]*$/g, " [contenu collé] ")
    .replace(/\s+/g, " ").trim();
  return x || "(message sans texte)";
}

function realPrompt(e) {
  if (e.type !== "user" || e.isSidechain || e.isMeta) return null;
  const c = e.message && e.message.content;
  if (Array.isArray(c) && c.some((b) => b && b.type === "tool_result")) return null;
  const raw = textOf(c).trim();
  if (!raw || /^(<local-command|Caveat:|<system-reminder)/.test(raw)) return null;
  return cleanPrompt(raw);
}
const resultSize = (b) => typeof b.size === "number" ? b.size : typeof b.content === "string" ? b.content.length
  : Array.isArray(b.content) ? b.content.reduce((n, x) => n + ((x && x.text) || "").length, 0) : 0;

// Lit un fichier ligne par ligne, par morceaux : on ne charge jamais le fichier entier en mémoire.
function eachLine(file, fn) {
  const { StringDecoder } = require("string_decoder");
  let fd; try { fd = fs.openSync(file, "r"); } catch { return; }
  const buf = Buffer.allocUnsafe(1 << 20), dec = new StringDecoder("utf8"); let rest = "";
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null); if (n <= 0) break;
      const parts = (rest + dec.write(buf.subarray(0, n))).split("\n"); rest = parts.pop();
      for (const l of parts) if (l) fn(l);
    }
    rest += dec.end(); if (rest) fn(rest);
  } catch {} finally { try { fs.closeSync(fd); } catch {} }
}

// Ne garde de chaque entrée que ce dont l'analyse a besoin (jamais le contenu des résultats d'outils).
function slim(e, t, proj) {
  const out = { type: e.type, uuid: e.uuid, sessionId: e.sessionId, isSidechain: e.isSidechain, isMeta: e.isMeta, _t: t, proj };
  const m = e.message; if (!m) return out;
  const msg = out.message = { id: m.id, model: m.model, usage: m.usage };
  if (typeof m.content === "string") { msg.content = m.content.slice(0, 20000); return out; }
  if (!Array.isArray(m.content)) return out;
  msg.content = [];
  for (const b of m.content) {
    if (!b) continue;
    if (b.type === "tool_use") {
      const i = b.input || {};
      msg.content.push({ type: "tool_use", id: b.id, name: b.name,
        input: { file_path: i.file_path, notebook_path: i.notebook_path, command: typeof i.command === "string" ? i.command.slice(0, 1000) : undefined } });
    } else if (b.type === "tool_result") {
      msg.content.push({ type: "tool_result", tool_use_id: b.tool_use_id, size: resultSize(b) });
    } else if (b.type === "text" && e.type === "user") {
      msg.content.push({ type: "text", text: String(b.text || "").slice(0, 20000) });
    }
  }
  return out;
}

function load() {
  const root = path.join(os.homedir(), ".claude", "projects");
  const cutoff = Date.now() - MAX_DAYS * 864e5;
  const sessions = new Map();
  for (const file of walk(root)) {
    // Un fichier pas modifié depuis la date de coupure ne peut contenir aucune entrée plus récente.
    try { if (fs.statSync(file).mtimeMs < cutoff) continue; } catch { continue; }
    eachLine(file, (line) => {
      let e; try { e = JSON.parse(line); } catch { return; }
      if (!e.timestamp) return;
      const t = Date.parse(e.timestamp);
      if (!(t >= cutoff)) return;
      const sid = e.sessionId || file;
      if (!sessions.has(sid)) sessions.set(sid, []);
      // Le projet : dernier segment du dossier de travail (cwd) ; à défaut, le dossier du fichier.
      const proj = e.cwd ? path.basename(e.cwd) : path.basename(path.dirname(file));
      sessions.get(sid).push(slim(e, t, proj));
    });
  }
  return sessions;
}

function buildTurns(sessions) {
  const turns = [], clears = {};
  for (const [sid, events] of sessions) {
    events.sort((a, b) => a._t - b._t);
    const toolNames = {}; let cur = null; clears[sid] = 0;
    for (const e of events) {
      const p = realPrompt(e);
      if (p !== null) {
        // /clear et /compact remettent la conversation à zéro : une conversation « marathon » n'en a pas eu.
        if (/<command-name>\/(clear|compact)/.test(p)) { clears[sid]++; cur = null; continue; }
        if (p.startsWith("<command-name>")) continue;
        cur = { sid, proj: e.proj, ts: e._t, prompt: p, msgs: new Map(), tools: [], ops: [], edited: new Set(), big: [] };
        turns.push(cur); continue;
      }
      if (!cur) continue;
      const msg = e.message || {};
      if (e.type === "assistant" && msg.usage) {
        const id = msg.id || e.uuid;
        const r = cur.msgs.get(id) || { model: msg.model, in: 0, out: 0, cw: 0, cr: 0 };
        const u = msg.usage;
        r.in = Math.max(r.in, u.input_tokens || 0); r.out = Math.max(r.out, u.output_tokens || 0);
        r.cw = Math.max(r.cw, u.cache_creation_input_tokens || 0); r.cr = Math.max(r.cr, u.cache_read_input_tokens || 0);
        cur.msgs.set(id, r);
        for (const b of msg.content || []) {
          if (b && b.type === "tool_use" && !(b.id in toolNames)) {
            toolNames[b.id] = b.name; const inp = b.input || {};
            cur.tools.push(b.name);
            const fp = inp.file_path || inp.notebook_path || "?";
            // `ops` garde l'ordre des actions : sert à savoir si une relecture ou une commande a été précédée d'une modification.
            if (b.name === "Read" && inp.file_path) cur.ops.push(["r", inp.file_path]);
            if (EDIT.has(b.name)) { cur.edited.add(fp); cur.ops.push(["e", fp]); }
            if (b.name === "Bash") cur.ops.push(["b", (inp.command || "").trim()]);
          }
        }
      } else if (e.type === "user" && Array.isArray(msg.content)) {
        // Une lecture de gros fichier est un choix voulu : on ne signale que les sorties de commandes et de recherches.
        for (const b of msg.content)
          if (b && b.type === "tool_result" && resultSize(b) >= BIG && toolNames[b.tool_use_id] !== "Read") cur.big.push(toolNames[b.tool_use_id] || "?");
      }
    }
  }
  const out = [];
  for (const t of turns) {
    const agg = { in: 0, out: 0, cw: 0, cr: 0 }; let total = 0, peak = 0, ex100 = 0, ex150 = 0, crCost = 0; const fams = {};
    // Coût du tour si chaque requête était passée à la cible (haiku, sonnet) : sert à estimer les économies.
    const alt = { haiku: 0, sonnet: 0 };
    for (const m of t.msgs.values()) {
      const f = family(m.model), ctx = m.in + m.cw + m.cr, p = priceOf(m.model, ctx); if (!f || !p) continue;
      const c = cost(p, m); total += c; fams[f] = (fams[f] || 0) + c;
      for (const k of Object.keys(agg)) agg[k] += m[k];
      peak = Math.max(peak, ctx);
      const unit = p.i * p.r / 1e6;   // l'excès est supposé relu depuis le cache
      ex100 += Math.max(0, ctx - 100000) * unit; ex150 += Math.max(0, ctx - 150000) * unit;
      crCost += m.cr * p.i * p.r / 1e6;
      for (const g in alt) alt[g] += cost(priceOf(TARGET_MODEL[g], ctx), m);
    }
    const main = Object.keys(fams).sort((a, b) => fams[b] - fams[a])[0];
    if (!main) continue;
    Object.assign(t, { usage: agg, cost: total, peak, main, fams, ex100, ex150, crCost, alt });
    out.push(t);
  }
  return { turns: out, clears };
}

function classify(t) {
  const nt = t.tools.length, ed = t.edited.size, o = t.usage.out, tools = new Set(t.tools);
  if (COMPLEX.test(t.prompt) || ed >= 5 || tools.has("Task") || o > 8000) return "complexe";
  if (nt === 0 && t.peak >= CTX_SIMPLE) return "suite de conversation";
  if (nt === 0 && WRITE.test(t.prompt)) return "moyenne";
  if (nt === 0 && o < 1500) return "question courte";
  if (ed === 0 && [...tools].every((x) => READ.has(x)) && nt <= 10) return "exploration";
  if (GIT.test(t.prompt) && ed === 0) return "git/commande";
  if (ed <= 2 && o < 3000 && nt <= 8) return "petite correction";
  return "moyenne";
}

function analyse(turns, clears) {
  const total = turns.reduce((s, t) => s + t.cost, 0) || 1e-9;
  const byModel = {}; turns.forEach((t) => { for (const f in t.fams) byModel[f] = (byModel[f] || 0) + t.fams[f]; });
  const fit = {}, examples = []; let save = 0;
  for (const t of turns) {
    t.kind = classify(t); const tgt = TARGET[t.kind];
    if (tgt && RANK[t.main] > RANK[tgt]) {
      const s = t.cost - t.alt[tgt]; save += s;
      const k = `${t.kind}|${t.main}|${tgt}`; fit[k] = fit[k] || { n: 0, save: 0, kind: t.kind, from: t.main, to: tgt };
      fit[k].n++; fit[k].save += s; if (t.prompt.replace(/\[contenu collé\]|\(message sans texte\)/g, "").trim().length > 3) examples.push({ s, t });
    }
  }
  let afterLo = 0, afterHi = 0, exSum = 0;
  for (const t of turns) {
    const tgt = TARGET[t.kind];
    const ratio = tgt && RANK[t.main] > RANK[tgt] && t.cost > 0 ? t.alt[tgt] / t.cost : 1;
    afterLo += Math.max(0, t.cost - t.ex150) * ratio;   // prudent : conversation plafonnée à 150k
    afterHi += Math.max(0, t.cost - t.ex100) * ratio;   // standard : plafonnée à 100k
    exSum += t.ex100;
  }
  const proj = { lo: 1 - afterLo / total, hi: 1 - afterHi / total, ctx: exSum / total };
  const longTurns = turns.filter((t) => t.peak >= CTX_WARN);
  const ctxCost = longTurns.reduce((s, t) => s + t.cost, 0);
  const crShare = turns.reduce((s, t) => s + t.crCost, 0) / total;
  const bySess = {}; turns.forEach((t) => (bySess[t.sid] = bySess[t.sid] || []).push(t));
  const marathons = Object.entries(bySess).filter(([sid, ts]) => ts.length >= 25 && !clears[sid] && Math.max(...ts.map((x) => x.peak)) >= CTX_HIGH);
  // Faux positifs : une relecture ou une commande relancée ne compte que si rien n'a été modifié entre-temps
  // (relire un fichier après l'avoir édité, ou relancer les tests après une correction, est normal).
  const rereadMax = {}, repeatMax = {}, big = {};
  for (const ts of Object.values(bySess)) {
    const rc = {}, cc = {};
    const flushR = (f) => { if (rc[f] >= 3) rereadMax[f] = Math.max(rereadMax[f] || 0, rc[f]); delete rc[f]; };
    const flushC = () => { for (const c in cc) { if (cc[c] >= 3) repeatMax[c] = Math.max(repeatMax[c] || 0, cc[c]); delete cc[c]; } };
    for (const t of ts) for (const [k, v] of t.ops) {
      if (k === "r") rc[v] = (rc[v] || 0) + 1;
      else if (k === "e") { flushR(v); flushC(); }
      else if (k === "b" && v.length > 8) cc[v] = (cc[v] || 0) + 1;
    }
    for (const f in rc) flushR(f);
    flushC();
    ts.forEach((t) => t.big.forEach((n) => (big[n] = (big[n] || 0) + 1)));
  }
  const reread = Object.entries(rereadMax).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const repeat = Object.entries(repeatMax).sort((a, b) => b[1] - a[1]).slice(0, 5);
  examples.sort((a, b) => b.s - a.s);
  return { proj, total, byModel, fit: Object.values(fit).sort((a, b) => b.save - a.save), save, examples: examples.slice(0, 5),
    longTurns: longTurns.length, ctxPct: ctxCost / total, crShare, marathons, reread, repeat, big };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const pct = (x) => Math.round(x * 100);

// Une vue = une fenêtre × un projet (ou tous). `v` : { a, n, key, when, proj }.
function view(v) {
  const { a, n, key, when, proj } = v;
  const attrs = `class="view" data-days="${key}" data-proj="${esc(proj || "")}"`;
  const scope = proj ? ` (projet ${esc(proj)})` : "";
  if (!n) return `<div ${attrs}><p class="sub">Aucune demande sur ${when}${scope}.</p></div>`;
  const savePct = pct(a.save / a.total);
  const models = Object.entries(a.byModel).sort((x, y) => y[1] - x[1])
    .map(([f, c]) => `<div class="bar"><span>${f}</span><i style="width:${(100 * c / a.total).toFixed(1)}%"></i><b>${pct(c / a.total)} %</b></div>`).join("");
  const fitRows = a.fit.filter((f) => f.save / a.total >= 0.01).map((f) => `<li><b>${f.n}</b> ${f.n > 1 ? LABEL[f.kind] : LABEL[f.kind].replace(/s$/, "").replace("questions courtes", "question courte")} ${f.n > 1 ? "faites" : "faite"} avec <b>${f.from}</b> : <b>${f.to}</b> aurait probablement suffi <em>(−${pct(f.save / a.total)} %)</em></li>`).join("");
  const ex = a.examples.map((x) => `<li>« ${esc(x.t.prompt.slice(0, 90).replace(/\n/g, " "))} » <em>${x.t.main} → ${x.t.target || TARGET[x.t.kind]}</em></li>`).join("");
  const ctxItems = [];
  if (a.longTurns) ctxItems.push(`<li><b>${a.longTurns}</b> demandes lancées avec une conversation très longue = <b>${pct(a.ctxPct)} %</b> de ta consommation</li>`);
  ctxItems.push(`<li>Claude relit tout l'historique à chaque message : <b>${pct(a.crShare)} %</b> de la consommation</li>`);
  a.marathons.slice(0, 3).forEach(([sid, ts]) => ctxItems.push(`<li>Une conversation de <b>${ts.length}</b> demandes sans jamais repartir de zéro</li>`));
  // Une piste par signal, adaptée à ce qui a été repéré.
  const waste = [];
  a.reread.forEach(([f, k]) => waste.push(`<li>Même fichier relu <b>${k}</b> fois sans être modifié : <code>${esc(path.basename(f))}</code><br><em>Piste : demande un passage précis (fonction, lignes) plutôt qu'une relecture complète.</em></li>`));
  a.repeat.forEach(([c, k]) => waste.push(`<li>Même commande lancée <b>${k}</b> fois sans rien changer : <code>${esc(c.slice(0, 60))}</code><br><em>Piste : si elle revient souvent, un script ou un alias évite de la redemander à Claude.</em></li>`));
  Object.entries(a.big).forEach(([nm, k]) => waste.push(`<li><b>${k}</b> résultats « ${esc(nm)} » de plus de 20 000 caractères<br><em>Piste : demande une sortie filtrée (<code>grep</code>, <code>head</code>, recherche ciblée) plutôt que le résultat complet.</em></li>`));
  const det = (label, inner) => `<details><summary>${label}</summary>${inner}</details>`;
  const card = (title, big, bigLabel, body, tip) => `<section><h2>${title}</h2><div class="big">${big}<small>${bigLabel}</small></div>${body}${tip ? `<p class="tip">${tip}</p>` : ""}</section>`;
  const rng = (lo, hi, f) => f(lo) === f(hi) ? f(lo) : `${f(lo)} à ${f(hi)}`;
  const mult = (x) => (1 / Math.max(0.05, 1 - x)).toFixed(1).replace(".", ",");
  // Piste modèle : la tâche qui rapporte le plus, avec la commande à lancer.
  const topFit = a.fit.find((f) => f.save / a.total >= 0.01);
  const fitTip = topFit ? `Pour ${LABEL[topFit.kind]}, ouvre la session avec <code>/model ${topFit.to}</code> au départ, ou juste après <code>/clear</code>. Changer en pleine conversation oblige Claude à tout relire : un message cher, qui ne se rentabilise que si la conversation continue longtemps.${["question courte", "exploration", "git/commande"].includes(topFit.kind) ? " Pour ces tâches, baisse aussi l'effort (<code>/effort</code>) : moins Claude réfléchit, moins ça coûte." : ""}` : "";
  const projCard = a.proj.hi >= 0.05
    ? card("Si tu avais suivi ces conseils", (pct(a.proj.lo) === pct(a.proj.hi) ? `−${pct(a.proj.lo)} %` : `−${pct(a.proj.lo)} à −${pct(a.proj.hi)} %`), "de consommation",
        `<p>Soit environ <b>×${rng(a.proj.lo, a.proj.hi, mult)}</b> de travail avant d'atteindre ta limite.</p>
<details><summary>Comment on l'estime</summary><ul><li>Le bon modèle pour les tâches simples : environ <b>−${pct(a.save / a.total)} %</b></li>
${pct(a.proj.ctx) > 0 ? `<li>Repartir de zéro avant que la conversation gonfle : environ <b>−${pct(a.proj.ctx)} %</b></li>` : `<li>Repartir de zéro : rien à gagner, tes conversations restent courtes</li>`}</ul>
<p><em>Les deux effets se recoupent, ils ne s'additionnent pas. C'est une estimation : Haiku peut faire un peu moins bien qu'Opus, repartir de zéro oblige à réexpliquer, et le lien avec ta limite d'abonnement reste approximatif.</em></p></details>`, "")
    : card("Si tu avais suivi ces conseils", "≈ 0 %", "d'écart", "<p class='ok'>Tu utilises déjà bien ton forfait : il n'y a presque rien à gagner.</p>", "");
  return `<div ${attrs}><p class="sub">${n} demandes analysées sur ${when}${scope}. Tout est resté sur ton ordinateur.</p>
<section><h2>Où part ta consommation</h2>${models}<details><summary>Vérifier ces chiffres dans Claude Code</summary><p>Tape <code>/usage</code> (tokens par modèle) et <code>/context</code> (ce qui remplit ta conversation).</p></details></section>
${card("Le bon modèle pour la bonne tâche", a.fit.length ? `${savePct} %` : "✓", a.fit.length ? "de ta consommation aurait pu être évitée" : "rien à signaler",
  a.fit.length ? det("Voir le détail", `<ul>${fitRows}</ul><p><em>Exemples :</em></p><ul>${ex}</ul>`) : "<p class='ok'>Tes tâches simples ne tournent pas sur un modèle trop gros.</p>",
  fitTip)}
${card("Conversation trop longue", `${pct(a.crShare)} %`, "de la consommation sert à relire l'historique (normal)", (a.proj.ctx >= 0.005 ? `<p>Ce qui se gaspille, c'est la relecture au-delà de 100 000 tokens de contexte : environ <b>${pct(a.proj.ctx)} %</b> de ta consommation.</p>` : `<p class='ok'>Aucune conversation n'a dépassé 100 000 tokens : rien à corriger de ce côté.</p>`) + det("Voir le détail", `<ul>${ctxItems.join("")}</ul><p><b>Ce qui dure</b> (comment lancer le projet, les conventions, ce qu'il ne faut pas toucher) va dans <code>CLAUDE.md</code>. <b>L'état d'une tâche en cours</b> se range plutôt dans un petit fichier de notes à part : <code>CLAUDE.md</code> est relu à chaque message, donc chaque ligne qu'on y met coûte à chaque fois.</p>`),
  "Quand tu changes de sujet, tape <code>/clear</code> : Claude oublie la conversation (il faudra tout réexpliquer) mais ne la relit plus à chaque message. Pour continuer la même tâche, <code>/compact</code> la résume : on perd du détail, alors fais-le entre deux étapes plutôt qu'en plein milieu. Avant de nettoyer, demande à Claude : « note en dix lignes maximum ce qu'il faut retenir de ce projet dans CLAUDE.md ».")}
${card("Actions inutiles", String(waste.length || "0"), "signaux repérés", waste.length ? det("Voir le détail", `<ul>${waste.join("")}</ul>`) : "<p class='ok'>Rien de flagrant.</p>")}
${projCard}
</div>`;
}

const CSS = `
:root{color-scheme:dark;--marine:#0B2E4A;--deep:#082238;--sable:#FFE3A6;--ciel:#5E9BA6;--rouge:#E0262B;--muted:#A9C1D1;
--sans:"Space Grotesk",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:"Space Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace}
body{margin:0;background:var(--marine);color:#fff;font:16px/1.55 var(--sans)}
main{max-width:760px;margin:0 auto;padding:36px 20px 72px}
.logo{font:700 30px var(--sans);letter-spacing:-.5px;margin:0 0 6px}.pill{display:inline-block;margin-left:2px;padding:0 12px;background:var(--rouge);border-radius:999px}
.sub{color:var(--muted);margin:0 0 28px}
section{background:var(--deep);border:2px solid var(--deep);border-radius:12px;padding:22px 24px;margin:22px 0;box-shadow:8px 8px 0 var(--ciel)}
h2{margin:0 0 10px;font:700 12px var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--sable)}
.big{font-size:52px;font-weight:700;line-height:1.1;color:var(--sable)}.big small{display:block;font-size:16px;font-weight:400;color:var(--muted);margin-top:4px}
ul{padding-left:20px}li{margin:7px 0}em{color:var(--muted);font-style:normal}
code{font-family:var(--mono);font-size:.9em;background:var(--marine);padding:1px 6px;border-radius:4px}
.tip{background:var(--ciel);color:#fff;border-radius:8px;padding:12px 14px;margin:14px 0 0}.tip code{background:var(--marine)}
.bar{display:flex;align-items:center;gap:10px;margin:8px 0}.bar span{width:70px;font-family:var(--mono);font-size:14px}
.bar i{display:block;height:12px;background:var(--sable);border-radius:6px}.bar b{font-weight:700;white-space:nowrap;min-width:52px;text-align:right}
.ok{color:var(--sable)}
details{margin:14px 0 0}summary{cursor:pointer;color:var(--ciel);font:700 13px var(--mono);letter-spacing:.04em}summary::marker{color:var(--ciel)}details[open] summary{margin-bottom:6px}footer{color:var(--muted);font-size:13px;margin-top:34px;line-height:1.6}footer a{color:var(--sable)}
[hidden]{display:none!important}
.tabs{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:14px 0 6px}
.tabs button{font:700 13px var(--mono);letter-spacing:.04em;background:var(--deep);color:var(--muted);border:2px solid var(--ciel);border-radius:999px;padding:6px 16px;cursor:pointer}
.tabs button.on{background:var(--sable);color:var(--marine);border-color:var(--sable)}
.proj{margin-left:auto;font:700 13px var(--mono);background:var(--deep);color:#fff;border:2px solid var(--ciel);border-radius:999px;padding:5px 12px;max-width:260px}
`;
// Affiche la vue qui correspond à la fenêtre active et au projet choisi.
const TABS_JS = `(function(){var sel=document.querySelector(".proj"),views=[].slice.call(document.querySelectorAll(".view"));
function show(){var on=document.querySelector(".tabs button.on"),d=on?on.dataset.d:null,p=sel?sel.value:"";
views.forEach(function(v){v.hidden=!((d===null||v.dataset.days===d)&&v.dataset.proj===p)})}
document.querySelectorAll(".tabs button").forEach(function(b){b.onclick=function(){document.querySelectorAll(".tabs button").forEach(function(x){x.classList.toggle("on",x===b)});show()}});
if(sel)sel.onchange=show;show()})();`;

function page(views, periods, projects) {
  const def = periods.some((p) => p.key === "7") ? "7" : periods[0].key;
  const controls = [];
  if (periods.length > 1) controls.push(periods.map((p) => `<button type="button" data-d="${p.key}"${p.key === def ? ' class="on"' : ""}>${p.label}</button>`).join(""));
  if (projects.length > 1) controls.push(`<select class="proj" aria-label="Projet"><option value="">Tous les projets</option>${projects.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("")}</select>`);
  const tabs = controls.length ? `<div class="tabs">${controls.join("")}</div>` : "";
  const body = views.map(view).join("\n");
  return `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>diagrun</title><style>${CSS}</style>
<main><h1 class="logo">diag<span class="pill">run</span></h1>${tabs}
${body}
<footer>diagrun v${VERSION} · Les montants sont des estimations basées sur les tarifs publics (modifiables dans cli.js). L'analyse de la tâche est approximative : c'est une indication, pas un verdict. Ce rapport peut montrer le début de tes demandes et des chemins de fichiers : relis-le avant d'en partager une capture.<br>Ça t'a servi ? Une étoile sur GitHub aide à faire connaître diagrun : <a href="https://github.com/Francoisnollet/diagrun" target="_blank" rel="noopener">github.com/Francoisnollet/diagrun</a></footer></main>
<script>${TABS_JS}</script></html>`;
}

function openBrowser(file) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [file]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", file]] : ["xdg-open", [file]];
  try { spawn(cmd, args, { detached: true, stdio: "ignore" }).unref(); } catch {}
}

const { turns, clears } = buildTurns(load());
if (!turns.length) {
  console.log(`Aucune session Claude Code trouvée dans ${path.join(os.homedir(), ".claude", "projects")} sur les ${MAX_DAYS} derniers jours.`);
  process.exit(0);
}
const now = Date.now();
const periods = (DAYS_ARG
  ? [{ key: String(MAX_DAYS), label: `${MAX_DAYS} jours`, when: MAX_DAYS > 1 ? `les ${MAX_DAYS} derniers jours` : "le dernier jour", ms: MAX_DAYS * 864e5 }]
  : PERIODS_ALL).filter((p) => turns.some((t) => t.ts >= now - p.ms));
// Projets triés par consommation décroissante, limités à ceux qui pèsent ≥ 1 % (15 au plus) : sinon le menu devient illisible.
const projCost = {}; turns.forEach((t) => (projCost[t.proj] = (projCost[t.proj] || 0) + t.cost));
const grandTotal = turns.reduce((s, t) => s + t.cost, 0) || 1e-9;
const projects = Object.keys(projCost).sort((a, b) => projCost[b] - projCost[a])
  .filter((p) => projCost[p] / grandTotal >= 0.01).slice(0, 15);
const scopes = projects.length > 1 ? [null, ...projects] : [null];
const views = [];
for (const p of periods) for (const proj of scopes) {
  const sub = turns.filter((t) => t.ts >= now - p.ms && (proj === null || t.proj === proj));
  views.push({ key: p.key, when: p.when, proj, n: sub.length, a: sub.length ? analyse(sub, clears) : null });
}
const out = arg("--out", path.join(process.env.DIAGRUN_HOME || path.join(os.homedir(), ".diagrun"), "rapport.html"));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, page(views, periods, projects));
console.log(`Diagnostic prêt (diagrun v${VERSION}) : ${out}`);
if (!process.argv.includes("--no-open")) openBrowser(out);
