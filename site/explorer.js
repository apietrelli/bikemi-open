const $ = id => document.getElementById(id);
const num = (v, d = 1) => v == null || Number.isNaN(v) ? "–" : v.toLocaleString("it-IT", { maximumFractionDigits: d });
const esc = t => String(t ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const STEP = 900;
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" });

/* ---------- copia nel browser dei dati già elaborati: se il file non è cambiato si saltano i calcoli ---------- */
const VERSIONE = 1;   // da aumentare se cambia ciò che elabora() restituisce
const richiesta = r => new Promise((ok, ko) => { r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
async function archivio(modo, azione) {
  const apri = indexedDB.open("bikemi", 1);
  apri.onupgradeneeded = () => apri.result.createObjectStore("dati");
  const db = await richiesta(apri);
  try { return await richiesta(azione(db.transaction("dati", modo).objectStore("dati"))); }
  finally { db.close(); }
}
async function caricaDati() {
  const r = await fetch("data/last_30d.parquet", { cache: "no-cache" });
  if (!r.ok) throw new Error(`dati non trovati (${r.status})`);
  const firma = r.headers.get("etag") || r.headers.get("last-modified");
  const chiave = firma && `${VERSIONE} ${firma}`;
  // se l'archivio non è disponibile (navigazione privata, spazio finito) si elabora come sempre
  const salvati = await archivio("readonly", a => a.get("ultimi")).catch(() => null);
  if (chiave && salvati?.chiave === chiave) return salvati.dati;
  const dati = await elabora(new Uint8Array(await r.arrayBuffer()));
  if (chiave) archivio("readwrite", a => a.put({ chiave, dati }, "ultimi")).catch(e => console.warn("copia locale non salvata", e));
  return dati;
}

/* ---------- dati: una matrice istanti x stazioni, -1 = rilevazione mancante ---------- */
async function elabora(file) {
  const duckdb = await import("https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm");   // serve solo se il file è nuovo
  const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
  const url = URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }));
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(url));
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  await db.registerFileBuffer("d.parquet", file);
  const conn = await db.connect();
  const q = async sql => (await conn.query(sql)).toArray().map(x => x.toJSON());
  await conn.query("INSTALL icu; LOAD icu;");   // serve per i timestamp con fuso orario
  const DA = "FROM 'd.parquet' WHERE station_id::VARCHAR <> '1942'";
  const staz = await q(`SELECT station_id::VARCHAR id, arg_max(name::VARCHAR, timestamp) nome,
      arg_max(address::VARCHAR, timestamp) indirizzo, arg_max(lat::DOUBLE, timestamp) lat, arg_max(lon::DOUBLE, timestamp) lon
      ${DA} GROUP BY 1 ORDER BY 1`);
  const t = await conn.query(`SELECT station_id::VARCHAR id, floor(epoch(timestamp) / ${STEP})::INTEGER slot,
      coalesce(capacity, -1)::INTEGER cap, coalesce(bikes_available, -1)::INTEGER bici, coalesce(docks_available, -1)::INTEGER posti,
      coalesce(bike, 0)::INTEGER mecc, coalesce(ebike, 0)::INTEGER ele, coalesce(ebike_childseat, 0)::INTEGER bimbo,
      (coalesce(is_installed, true) AND coalesce(is_renting, true) AND coalesce(is_returning, true))::INTEGER attiva ${DA}`);
  const col = n => t.getChild(n).toArray();
  const ids = t.getChild("id"), slot = col("slot");
  const slots = [...new Set(slot)].sort((a, b) => a - b);
  const is = new Map(slots.map((s, i) => [s, i])), ks = new Map(staz.map((s, i) => [s.id, i]));
  const N = staz.length, T = slots.length;
  const M = {};
  for (const n of ["cap", "bici", "posti", "mecc", "ele", "bimbo", "attiva"]) M[n] = new Int16Array(N * T).fill(-1);
  const colonne = Object.keys(M).map(n => [M[n], col(n)]);
  let duplicati = 0, incoerenti = 0, negativi = 0;
  for (let r = 0; r < t.numRows; r++) {
    const p = is.get(slot[r]) * N + ks.get(ids.get(r));
    if (M.attiva[p] !== -1) duplicati++;
    for (const [dest, src] of colonne) dest[p] = src[r];
    if (M.bici[p] >= 0 && M.mecc[p] + M.ele[p] + M.bimbo[p] !== M.bici[p]) incoerenti++;
    if (M.bici[p] < -1 || M.posti[p] < -1) negativi++;
  }
  await conn.close(); await db.terminate();
  const tempi = Array.from(slots, s => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(s * STEP * 1000)).map(x => [x.type, x.value]));
    const data = `${p.year}-${p.month}-${p.day}`, dow = new Date(data + "T12:00:00Z").getUTCDay();
    return { s, data, ora: +p.hour, hm: `${p.hour}:${p.minute}`, zona: p.timeZoneName, we: dow === 0 || dow === 6 };
  });
  const attese = slots[T - 1] - slots[0] + 1;
  return { staz, tempi, M, N, T, q: { righe: t.numRows, duplicati, incoerenti, negativi, buchi: attese - T, attese,
    mancanti: N * T - (t.numRows - duplicati) } };
}

/* ---------- metriche ---------- */
const METRICHE = {
  liberi:  { nome: "Stalli liberi %", max: 100, ora: true },
  occ:     { nome: "Saturazione % (bici / capacità)", max: 100, ora: true },
  bici:    { nome: "Bici disponibili", ora: true },
  posti:   { nome: "Posti liberi", ora: true },
  ele:     { nome: "E-bike disponibili", ora: true },
  bimbo:   { nome: "E-bike con seggiolino", ora: true },
  media:   { nome: "Saturazione media nel periodo", max: 100, k: "media" },
  variab:  { nome: "Variabilità della saturazione (punti)", k: "variab" },
  basso:   { nome: "% del tempo con poche bici", max: 100, k: "basso" },
  alto:    { nome: "% del tempo quasi piena", max: 100, k: "alto" }
};
let D, mappa, storico, sel = null, i = 0, timer = null, periodo = "30", primo = 0, ultimo = 0;
const NOMI = { ieri: "ieri", 7: "ultimi 7 giorni", 30: "ultimi 30 giorni" };
const SALTO = 5;   // variazioni di 5+ bici in 15 minuti: trattate come spostamenti del gestore

/* ---------- periodo: "ieri" e "7" usano solo giorni completi ---------- */
const piuGiorni = (data, n) => new Date(Date.parse(data + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
function intervallo(p, precedente = false) {
  if (p === "30") return precedente ? null : [0, D.T - 1];
  const n = p === "ieri" ? 1 : 7;
  let fine = piuGiorni(D.tempi[D.T - 1].data, -1), inizio = piuGiorni(fine, 1 - n);
  if (precedente) { inizio = piuGiorni(inizio, -7); fine = piuGiorni(fine, -7); }
  const a = D.tempi.findIndex(x => x.data >= inizio), b = D.tempi.findLastIndex(x => x.data <= fine);
  return a >= 0 && b >= a ? [a, b] : null;
}

/* ---------- uso della rete: stime dalle variazioni di bici tra rilevazioni consecutive ---------- */
function usoRete([a, b]) {
  const prel = Array(24).fill(0), quanti = Array(24).fill(0), staz = Array(D.N).fill(0);
  let tolti = 0, ele = 0, mecc = 0, intervalli = 0, bici = 0, cap = 0;
  for (let t = a; t <= b; t++) {
    const consecutivo = t > 0 && D.tempi[t - 1].s === D.tempi[t].s - 1, ora = D.tempi[t].ora;
    if (consecutivo) { intervalli++; quanti[ora]++; }
    for (let k = 0; k < D.N; k++) {
      const ora_ = val("bici", k, t);
      if (val("attiva", k, t) !== 1 || ora_ < 0) continue;
      if (val("cap", k, t) > 0) { bici += ora_; cap += val("cap", k, t); }
      if (!consecutivo || val("attiva", k, t - 1) !== 1 || val("bici", k, t - 1) < 0) continue;
      const d = ora_ - val("bici", k, t - 1);
      if (Math.abs(d) >= SALTO) continue;
      if (d < 0) { tolti -= d; prel[ora] -= d; }
      staz[k] += Math.abs(d);
      const de = val("ele", k, t) + val("bimbo", k, t) - val("ele", k, t - 1) - val("bimbo", k, t - 1);
      const dm = val("mecc", k, t) - val("mecc", k, t - 1);
      if (de < 0) ele -= de;
      if (dm < 0) mecc -= dm;
    }
  }
  const giorni = intervalli / 96, alGiorno = giorni ? tolti / giorni : null;
  const perOra = prel.map((v, h) => quanti[h] ? v / (quanti[h] / 4) : null);
  return { alGiorno, perOra,
    ele: ele + mecc ? 100 * ele / (ele + mecc) : null,
    saturazione: cap ? 100 * bici / cap : null,
    top: staz.map((v, k) => [giorni ? v / giorni : 0, k]).sort((x, y) => y[0] - x[0]).slice(0, 3) };
}
function disegnaKpi() {
  const u = usoRete([primo, ultimo]), prima = intervallo(periodo, true), p = prima && usoRete(prima);
  const contro = (n, punti) => {
    if (!p || u[n] == null || !p[n]) return "";
    const d = punti ? u[n] - p[n] : 100 * (u[n] - p[n]) / p[n];
    return `<br>${d > 0 ? "▲ +" : d < 0 ? "▼ " : ""}${num(d)}${punti ? " punti" : "%"}`;
  };
  $("kpi").innerHTML = `<div>Quota e-bike<b>${num(u.ele)}%</b><span class="sub">dei prelievi</span>${contro("ele", true)}</div>
    <div>Saturazione media<b>${num(u.saturazione)}%</b><span class="sub">bici ÷ capacità</span>${contro("saturazione", true)}</div>
    <div>Top 3 stazioni (movimenti al giorno)<ol>${u.top.map(([v, k]) => `<li><button data-k="${k}">${esc(D.staz[k].nome)}</button> · ${num(v, 0)}</li>`).join("")}</ol></div>`;
  for (const b of $("kpi").querySelectorAll("[data-k]")) b.onclick = () => seleziona(+b.dataset.k);
  const g = D.tempi[primo].data.split("-").reverse().join("/"), h = D.tempi[ultimo].data.split("-").reverse().join("/");
  $("sel-periodo").textContent = `Periodo: ${NOMI[periodo]}${periodo === "30" ? "" : g === h ? `, ${g}` : `, dal ${g} al ${h}`}`;
  $("kpi-nota").textContent = "Stime, non noleggi ufficiali."
    + (p ? ` ▲▼ rispetto ${periodo === "ieri" ? "allo stesso giorno della settimana prima" : "ai 7 giorni precedenti"}.` : "");
}
/* ---------- grafici dei prelievi: per giorno e per ora ---------- */
let giornate = null, giornoScelto = null;
const nomeGiorno = d => new Date(d + "T12:00:00Z").toLocaleDateString("it-IT", { weekday: "short", day: "numeric", month: "numeric", timeZone: "UTC" });
function calcolaGiornate() {
  const limiti = new Map();
  D.tempi.forEach((x, t) => limiti.has(x.data) ? limiti.get(x.data)[1] = t : limiti.set(x.data, [t, t]));
  return [...limiti].map(([data, [a, b]]) => {
    const n = b - a + 1, u = usoRete([a, b]), tot = u.alGiorno == null ? null : u.alGiorno * (n - (a === 0)) / 96;
    return { data, a, b, completo: n >= 90, we: D.tempi[a].we, tot, perOra: u.perOra };
  });
}
// colonne: { v, etichetta, testo, classe, chiave }; con chiave la colonna è cliccabile
function barre(colonne) {
  const max = Math.max(1, ...colonne.map(c => c.v ?? 0));
  return `<div class="assi"><div class="scala"><span>${num(max, 0)}</span><span>${num(max / 2, 0)}</span><span>0</span></div>
    <div class="barre">${colonne.map(c => {
      const tag = c.chiave ? "button" : "div";
      return `<${tag} class="${c.classe ?? ""}" ${c.chiave ? `data-g="${c.chiave}"` : ""} title="${c.testo}" aria-label="${c.testo}"><i style="--h:${100 * (c.v ?? 0) / max}%"></i><small>${c.etichetta}</small></${tag}>`;
    }).join("")}</div></div>`;
}
function disegnaGrafici() {
  giornate ??= calcolaGiornate();
  const pieni = giornate.filter(g => g.completo && g.tot != null);
  if (!pieni.length) return;
  const max = pieni.reduce((m, g) => g.tot > m.tot ? g : m), min = pieni.reduce((m, g) => g.tot < m.tot ? g : m);
  const scelto = pieni.find(g => g.data === giornoScelto);
  const breve = d => `${d.slice(8)}/${d.slice(5, 7)}`;
  const nelPeriodo = g => g.a >= primo && g.b <= ultimo;
  const perGiorno = pieni.map((g, j) => ({ v: g.tot, chiave: g.data, etichetta: (pieni.length - 1 - j) % 7 ? "" : breve(g.data),
    testo: `${nomeGiorno(g.data)}: ${num(g.tot, 0)} prelievi stimati`,
    classe: [g.we && "we", !nelPeriodo(g) && "fuori", g === scelto && "scelto"].filter(Boolean).join(" ") }));
  const ore = scelto ? scelto.perOra : usoRete([primo, ultimo]).perOra;
  const perOra = ore.map((v, h) => ({ v, etichetta: h % 3 ? "" : h,
    testo: `ore ${String(h).padStart(2, "0")}: ${num(v, 0)} prelievi stimati` }));
  const media = periodo === "ieri" ? "ieri" : `media ${NOMI[periodo]}`;
  $("grafici").innerHTML = `<div class="grafico"><div>Prelievi per giorno · max ${breve(max.data)} <b>${num(max.tot, 0)}</b> · min ${breve(min.data)} <b>${num(min.tot, 0)}</b></div>${barre(perGiorno)}</div>
    <div class="grafico"><div>Prelievi per ora · ${scelto
      ? `${nomeGiorno(scelto.data)} <b>${num(scelto.tot, 0)}</b> · <button class="testo" id="b-media">torna alla media</button>`
      : `${media} · tocca un giorno per vederlo`}</div>${barre(perOra)}</div>`;
  for (const b of $("grafici").querySelectorAll("[data-g]")) b.onclick = () => {
    const g = pieni.find(x => x.data === b.dataset.g);
    giornoScelto = g.data;
    if (!nelPeriodo(g)) scegliPeriodo("30");
    disegnaGrafici();
    vai(g.a + Math.min(72, g.b - g.a));   // porta la mappa a quel giorno, nel pomeriggio
  };
  if (scelto) $("b-media").onclick = () => { giornoScelto = null; disegnaGrafici(); };
}
function scegliPeriodo(p) {
  const r = intervallo(p);
  if (!r) return;
  ferma();
  periodo = p; [primo, ultimo] = r;
  if (giornoScelto && (giornoScelto < D.tempi[primo].data || giornoScelto > D.tempi[ultimo].data)) giornoScelto = null;
  if (i < primo || i > ultimo) i = ultimo;
  for (const b of document.querySelectorAll("[data-periodo]")) b.setAttribute("aria-pressed", b.dataset.periodo === p);
  $("cursore").min = primo; $("cursore").max = ultimo;
  $("giorno").min = D.tempi[primo].data; $("giorno").max = D.tempi[ultimo].data;
  storico = calcolaStorico();
  disegnaKpi(); disegnaGrafici(); aggiorna();
  mappa.invalidateSize();
}
const P = (k, t = i) => t * D.N + k;
const val = (n, k, t) => D.M[n][P(k, t)];
const perc = (n, k, t) => { const v = val(n, k, t), c = val("cap", k, t); return v >= 0 && c > 0 ? 100 * v / c : null; };
function valore(m, k, t = i) {
  if (METRICHE[m].k) return storico[k][METRICHE[m].k];
  if (val("attiva", k, t) === -1) return null;
  if (m === "occ") return perc("bici", k, t);
  if (m === "liberi") return perc("posti", k, t);
  const v = val(m, k, t); return v < 0 ? null : v;
}

/* statistiche storiche per stazione: solo rilevazioni operative; un buco interrompe i periodi */
function calcolaStorico() {
  const basso = +$("s-basso").value, alto = +$("s-alto").value, giorni = $("f-giorni").value;
  return D.staz.map((_, k) => {
    let n = 0, somma = 0, q = 0, lo = 0, hi = 0, vuota = 0, piena = 0, serie = 0, max = 0, prec = null, presenti = 0, tot = 0;
    const ore = Array.from({ length: 24 }, () => [0, 0]);
    for (let t = primo; t <= ultimo; t++) {
      const x = D.tempi[t];
      if (giorni && (giorni === "we") !== x.we) continue;
      tot++;
      if (val("attiva", k, t) !== -1) presenti++;
      const o = val("attiva", k, t) === 1 ? perc("bici", k, t) : null;
      if (o == null) { serie = 0; continue; }
      n++; somma += o; q += o * o;
      if (val("bici", k, t) === 0) vuota++;
      if (val("posti", k, t) === 0) piena++;
      if (o > alto) hi++;
      if (o < basso) { lo++; serie = prec === x.s - 1 && serie ? serie + 1 : 1; prec = x.s; max = Math.max(max, serie); }
      else serie = 0;
      ore[x.ora][0] += o; ore[x.ora][1]++;
    }
    const media = n ? somma / n : null;
    return { media, variab: n ? Math.sqrt(Math.max(q / n - media * media, 0)) : null,
      basso: n ? 100 * lo / n : null, alto: n ? 100 * hi / n : null,
      vuota: n ? 100 * vuota / n : null, piena: n ? 100 * piena / n : null,
      lungo: max / 4, copertura: tot ? 100 * presenti / tot : null,
      ore: ore.map(([s, c]) => c ? s / c : null) };
  });
}

/* ---------- mappa ---------- */
const VIRIDIS = ["#440154", "#3b528b", "#21918c", "#5ec962", "#fde725"];   // metriche senza due estremi opposti
// palette per la saturazione: colori da stazione vuota a stazione piena
const PALETTE = {
  rossoblu: { nome: "Rosso / blu", scala: ["#d7191c", "#f98e52", "#f4efd8", "#64a9d3", "#1f4fb4"] },
  arancioviola: { nome: "Arancio / viola (daltonici)", scala: ["#e66101", "#fdb863", "#f4f4f4", "#a293c4", "#4b1f8a"] },
  semaforo: { nome: "Rosso / verde / blu", scala: ["#e3201b", "#ffb000", "#1faa4a", "#00a6c8", "#2438c9"] },
  critiche: { nome: "Solo le critiche", fasce: ["#e3201b", "#d5d9e0", "#1f4fd8"] },
  viridis: { nome: "Viridis (precedente)", scala: [...VIRIDIS].reverse() }
};
const SPENTA = "#4b5563";   // non operativa o dato mancante
// quanto è piena la stazione (0-100) a partire dal valore mostrato; null se la metrica non è una saturazione
const PIENEZZA = { liberi: v => 100 - v, occ: v => v, media: v => v };
function sfumatura(scala, x) {
  const t = Math.max(0, Math.min(x, 1)) * (scala.length - 1), a = Math.min(Math.floor(t), scala.length - 2), f = t - a;
  const hex = c => [1, 3, 5].map(j => parseInt(c.slice(j, j + 2), 16));
  const da = hex(scala[a]), al = hex(scala[a + 1]);
  return `rgb(${da.map((c, j) => Math.round(c + (al[j] - c) * f)).join(",")})`;
}
function massimo(m) {
  if (METRICHE[m].max) return METRICHE[m].max;
  if (m === "variab") return Math.max(5, ...storico.map(s => s.variab ?? 0));
  const a = D.M[m]; let x = 1; for (const v of a) if (v > x) x = v; return x;
}
function colore(m, v, max) {
  if (v == null) return SPENTA;
  const pienezza = PIENEZZA[m];
  if (!pienezza) return sfumatura(VIRIDIS, v / max);
  const p = PALETTE[$("palette").value], x = pienezza(v);
  if (p.fasce) return p.fasce[x < +$("s-basso").value ? 0 : x > +$("s-alto").value ? 2 : 1];
  return sfumatura(p.scala, x / 100);
}
function punti() {
  const m = $("metrica").value, max = massimo(m), stato = $("f-stato").value;
  const min = +$("occ-min").value, mx = +$("occ-max").value, basso = +$("s-basso").value, alto = +$("s-alto").value;
  const out = [];
  D.staz.forEach((s, k) => {
    const attiva = val("attiva", k, i), o = perc("bici", k, i);
    if (stato === "on" && attiva !== 1) return;
    if (stato === "off" && attiva !== 0) return;
    if ((min > 0 || mx < 100) && (o == null || o < min || o > mx)) return;
    const v = valore(m, k);
    // simbolo, per non affidare lo stato al solo colore
    const simbolo = attiva === -1 ? "?" : attiva === 0 ? "×" : val("bici", k, i) === 0 ? "0" : val("posti", k, i) === 0 ? "P"
      : o != null && o < basso ? "↓" : o != null && o > alto ? "↑" : "";
    out.push({ k, simbolo, colore: attiva === 1 || METRICHE[m].k ? colore(m, v, max) : SPENTA, cap: Math.max(val("cap", k, i), 0) });
  });
  return out;
}
function disegnaLegenda() {
  const m = $("metrica").value;
  $("legenda").hidden = false;
  const piena = !!PIENEZZA[m], p = PALETTE[$("palette").value];
  $("palette").hidden = !piena;
  const striscia = c => `<i style="background:linear-gradient(90deg,${c})"></i>`;
  let scala;
  if (!piena) scala = `${striscia(VIRIDIS)}0 – ${num(massimo(m), 0)}`;
  else if (p.fasce) scala = [["quasi vuota", 0], ["intermedia", 1], ["quasi piena", 2]]
    .map(([n, j]) => `<span class="voce"><em style="background:${p.fasce[j]}"></em>${n}</span>`).join("");
  else scala = `${striscia(p.scala)}<span class="estremi"><span>vuota</span><span>piena</span></span>`;
  $("legenda-testo").innerHTML = `<b>${METRICHE[m].nome}</b><br>${scala}
    <br>0 senza bici · P senza posti<br>↓ poche bici · ↑ quasi piena<br>× non operativa · ? dato mancante`;
}
// un marcatore per stazione, aggiornato sul posto: la mappa non viene ridisegnata da zero
let strato, marcatori = [];
function creaMarcatori() {
  strato = L.layerGroup().addTo(mappa);
  marcatori = D.staz.map((s, k) => L.marker([s.lat, s.lon], { icon: L.divIcon({ className: "", html: '<div class="st"></div>', iconSize: [0, 0] }), keyboard: true, title: s.nome })
    .bindTooltip(() => `${esc(s.nome)}: ${num(valore($("metrica").value, k))}`)
    .on("click", () => seleziona(k)));
}
let gruppi = [];
function disegnaMappa() {
  const vis = punti(), raggruppa = $("f-cluster").checked && mappa.getZoom() <= 11, per = $("f-capacita").checked;
  gruppi.forEach(g => strato.removeLayer(g)); gruppi = [];
  const mostra = new Set();
  if (raggruppa) {
    const celle = new Map();
    for (const p of vis) {
      const s = D.staz[p.k], q = mappa.project([s.lat, s.lon]), c = `${Math.floor(q.x / 60)},${Math.floor(q.y / 60)}`;
      if (!celle.has(c)) celle.set(c, []);
      celle.get(c).push(s);
    }
    for (const g of celle.values()) {
      const centro = [g.reduce((a, s) => a + s.lat, 0) / g.length, g.reduce((a, s) => a + s.lon, 0) / g.length];
      gruppi.push(L.marker(centro, { title: `${g.length} stazioni`, icon: L.divIcon({ className: "", iconSize: [0, 0],
        html: `<div class="gr" style="width:36px;height:36px;margin:-18px 0 0 -18px">${g.length}</div>` }) })
        .on("click", () => mappa.setView(centro, 13)).addTo(strato));
    }
  } else {
    for (const p of vis) {
      mostra.add(p.k);
      const m = marcatori[p.k];
      if (!strato.hasLayer(m)) strato.addLayer(m);
      const el = m.getElement().firstChild, d = per ? 10 + Math.min(p.cap, 60) / 2.5 : 18;
      el.style.cssText = `width:${d}px;height:${d}px;margin:${-d / 2}px 0 0 ${-d / 2}px;background:${p.colore}`;
      el.classList.toggle("sel", sel === p.k);
      el.textContent = p.simbolo;
    }
  }
  marcatori.forEach((m, k) => { if (!mostra.has(k)) strato.removeLayer(m); });
}
const inquadra = () => mappa.fitBounds(D.staz.map(s => [s.lat, s.lon]), { padding: [30, 30], animate: false });

/* ---------- viste ---------- */
function linea(serie, max, H, corrente, min = 0) {
  // serie: valori o null; i null spezzano la linea (nessuna interpolazione)
  const x = j => 4 + j * 952 / Math.max(serie.length - 1, 1), y = v => H - 3 - ((v - min) / (max - min || 1)) * (H - 6);
  let d = "", penna = false;
  serie.forEach((v, j) => { if (v == null) { penna = false; return; } d += `${penna ? "L" : "M"}${x(j)},${y(v)}`; penna = true; });
  return `<path d="${d}" fill="none" stroke="var(--acc)" stroke-width="2" vector-effect="non-scaling-stroke"/>`
    + (corrente >= 0 ? `<line x1="${x(corrente)}" x2="${x(corrente)}" y1="0" y2="${H}" stroke="var(--av)" stroke-width="2" vector-effect="non-scaling-stroke"/>` : "");
}
const delGiorno = () => { const g = D.tempi[i].data, out = []; for (let t = 0; t < D.T; t++) if (D.tempi[t].data === g) out.push(t); return out; };
// quarti d'ora dall'inizio alla fine del giorno osservato, con null dove manca la rilevazione
function griglia(f) {
  const g = delGiorno(), primo = D.tempi[g[0]].s, out = Array(D.tempi[g.at(-1)].s - primo + 1).fill(null), idx = [...out];
  for (const t of g) { out[D.tempi[t].s - primo] = f(t); idx[D.tempi[t].s - primo] = t; }
  return { v: out, idx, qui: D.tempi[i].s - primo };
}
function scheda() {
  const el = $("scheda");
  if (sel == null) { el.hidden = true; return; }
  el.hidden = false;
  const s = D.staz[sel], h = storico[sel], a = val("attiva", sel, i), x = D.tempi[i];
  const v = n => a === -1 || val(n, sel, i) < 0 ? "–" : val(n, sel, i);
  const tipi = [["mecc", "Meccaniche", "#21918c"], ["ele", "Elettriche", "#f2b134"], ["bimbo", "Con seggiolino", "#c06bd6"]];
  const tot = tipi.reduce((n, [c]) => n + Math.max(val(c, sel, i), 0), 0);
  const g = griglia(t => val("attiva", sel, t) === 1 ? perc("bici", sel, t) : null);
  el.innerHTML = `<button id="b-chiudi" style="float:right" aria-label="Chiudi">✕</button>
    <h2>${esc(s.nome)}</h2>
    <div class="muted">ID ${esc(s.id)} · ${esc(s.indirizzo || "indirizzo non disponibile")}<br>${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}<br>
    ${x.data} ${x.hm} ${x.zona} · <b>${a === 1 ? "operativa" : a === 0 ? "non operativa" : "rilevazione mancante"}</b></div>
    <div class="stat">
      <div>Bici<b>${v("bici")}</b></div><div>Posti liberi<b>${v("posti")}</b></div>
      <div>Capacità<b>${v("cap")}</b></div><div>Saturazione<b>${a === -1 ? "–" : num(perc("bici", sel, i), 0) + "%"}</b></div></div>
    <div class="barra" role="img" aria-label="Composizione della flotta">${tipi.map(([c, , col]) => `<span style="width:${tot ? 100 * Math.max(val(c, sel, i), 0) / tot : 0}%;background:${col}"></span>`).join("")}</div>
    <div class="muted">${tipi.map(([c, n, col]) => `<span style="color:${col}">■</span> ${n} ${v(c)}`).join(" · ")}</div>
    <h3>Saturazione nel giorno scelto</h3>
    <svg id="g-giorno" viewBox="0 0 960 100" preserveAspectRatio="none" style="height:100px;border-bottom:1px solid var(--riga);border-top:1px dashed var(--riga);cursor:pointer" role="img" aria-label="Saturazione nel giorno; clic per spostare l'istante">${linea(g.v, 100, 100, g.qui)}</svg>
    <div class="muted">Scala 0–100%. Clicca per spostarti a quell'ora.</div>
    <h3>Profilo tipico per ora</h3>
    <svg viewBox="0 0 960 100" preserveAspectRatio="none" style="height:100px;border-bottom:1px solid var(--riga);border-top:1px dashed var(--riga)" role="img" aria-label="Saturazione media per ora">${linea(h.ore, 100, 100, x.ora)}</svg>
    <div class="muted">Media per ora 0–23${$("f-giorni").value ? " nei giorni filtrati" : ""}.</div>
    <h3>Affidabilità (${NOMI[periodo]})</h3>
    <div class="stat">
      <div>Senza bici<b>${num(h.vuota)}%</b></div><div>Senza posti<b>${num(h.piena)}%</b></div>
      <div>Poche bici<b>${num(h.basso)}%</b></div><div>Quasi piena<b>${num(h.alto)}%</b></div>
      <div>Periodo più lungo con poche bici<b>${num(h.lungo)} h</b></div><div>Copertura dati<b>${num(h.copertura)}%</b></div></div>`;
  $("b-chiudi").onclick = () => { sel = null; aggiorna(); };
  $("g-giorno").onclick = e => {
    const r = e.currentTarget.getBoundingClientRect(), j = Math.round((e.clientX - r.left) / r.width * (g.idx.length - 1));
    if (g.idx[j] != null) { i = g.idx[j]; aggiorna(); }
  };
}
function piede() {
  const x = D.tempi[i], g = delGiorno();
  $("giorno").value = x.data;
  $("ora").innerHTML = g.map(t => `<option value="${t}">${D.tempi[t].hm} ${D.tempi[t].zona}</option>`).join("");
  $("ora").value = i;
  $("cursore").value = i;
  const tot = t => { let n = 0, c = 0; for (let k = 0; k < D.N; k++) if (val("bici", k, t) >= 0) { n += val("bici", k, t); c++; } return c >= 0.98 * D.N ? n : null; };
  const gr = griglia(tot), noti = gr.v.filter(v => v != null), max = Math.max(1, ...noti), min = noti.length ? Math.min(...noti) : 0;
  $("rete").innerHTML = linea(gr.v, max, 44, gr.qui, min);
  $("rete").onclick = e => {
    const r = e.currentTarget.getBoundingClientRect(), j = Math.round((e.clientX - r.left) / r.width * (gr.idx.length - 1));
    if (gr.idx[j] != null) { i = gr.idx[j]; aggiorna(); }
  };
  const mancano = gr.v.length - g.length;
  $("nota-rete").textContent = `Bici disponibili in rete il ${x.data} (minimo ${num(min, 0)}, massimo ${num(max, 0)}; la linea va dal minimo al massimo)${mancano ? ` · ${mancano} rilevazioni mancanti, mostrate come interruzioni` : ""}`;
}
function istante() {
  let bici = 0, posti = 0, vuote = 0, piene = 0, off = 0;
  for (let k = 0; k < D.N; k++) {
    const a = val("attiva", k, i);
    if (a === -1) continue;
    bici += Math.max(val("bici", k, i), 0); posti += Math.max(val("posti", k, i), 0);
    if (a === 0) { off++; continue; }
    if (val("bici", k, i) === 0) vuote++;
    if (val("posti", k, i) === 0) piene++;
  }
  $("rete-ora").innerHTML = [["Bici", bici], ["Posti liberi", posti], ["Senza bici", vuote], ["Senza posti", piene], ["Non operative", off]]
    .map(([n, v]) => `<div>${n}<b>${num(v, 0)}</b></div>`).join("");
}
function aggiorna() {
  $("v-min").textContent = $("occ-min").value + "%";
  $("v-max").textContent = $("occ-max").value + "%";
  disegnaMappa();
  disegnaLegenda(); istante(); piede(); scheda();
  const x = D.tempi[i];
  history.replaceState(null, "", "#" + new URLSearchParams({ t: x.s, m: $("metrica").value, ...(periodo !== "30" && { p: periodo }), ...(sel != null && { s: D.staz[sel].id }) }));
}
function seleziona(k) {
  sel = k;
  if (innerWidth <= 900) mostraFiltri(false);
  mappa.setView([D.staz[k].lat, D.staz[k].lon], Math.max(mappa.getZoom(), 14), { animate: false });
  aggiorna();
}
function mostraFiltri(si) {
  $("filtri").hidden = !si; $("centro").classList.toggle("senza-sx", !si);
  $("b-filtri").setAttribute("aria-pressed", si);
  mappa?.invalidateSize();
}

/* ---------- riproduzione: scorre solo rilevazioni esistenti ---------- */
const inFascia = t => { const [a, b] = $("preset").value.split(",").map(Number); return D.tempi[t].ora >= a && D.tempi[t].ora < b; };
function ferma() { clearInterval(timer); timer = null; $("b-play").textContent = "▶ Play"; }
function avvia() {
  ferma();
  timer = setInterval(() => {
    let t = i + 1; while (t <= ultimo && !inFascia(t)) t++;
    if (t > ultimo) return ferma();
    i = t; aggiorna();
  }, 800 / +$("velocita").value);
  $("b-play").textContent = "⏸ Pausa";
}
const vai = t => { ferma(); i = Math.max(primo, Math.min(ultimo, t)); aggiorna(); };
function inizioGiorno() { const g = delGiorno(); vai(g.find(inFascia) ?? g[0]); }

async function main() {
  if (innerWidth <= 900) mostraFiltri(false);
  $("metrica").innerHTML = Object.entries(METRICHE).map(([k, m]) => `<option value="${k}">${m.nome}</option>`).join("");
  $("palette").innerHTML = Object.entries(PALETTE).map(([k, p]) => `<option value="${k}">${p.nome}</option>`).join("");
  try { const s = localStorage.getItem("palette"); if (s in PALETTE) $("palette").value = s; } catch { /* archivio non disponibile */ }
  $("palette").onchange = () => { try { localStorage.setItem("palette", $("palette").value); } catch { /* come sopra */ } aggiorna(); };
  mappa = L.map("mappa", { zoomControl: false }).setView([45.467, 9.19], 13);
  L.control.zoom({ position: "topright" }).addTo(mappa);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "&copy; OpenStreetMap" }).addTo(mappa);
  const inizio = performance.now();
  D = await caricaDati();
  const hash = new URLSearchParams(location.hash.slice(1));
  i = D.T - 1;
  const chiesto = D.tempi.findIndex(x => x.s === +hash.get("t"));
  if (chiesto >= 0) i = chiesto;
  if (hash.get("m") in METRICHE) $("metrica").value = hash.get("m");
  const k = D.staz.findIndex(s => s.id === hash.get("s"));
  if (k >= 0) sel = k;
  ultimo = D.T - 1;
  storico = calcolaStorico();
  $("elenco").innerHTML = D.staz.map(s => `<option value="${esc(s.nome)}">`).join("");
  creaMarcatori(); inquadra(); scegliPeriodo(hash.get("p") in NOMI ? hash.get("p") : "30");
  for (const b of document.querySelectorAll("[data-periodo]")) b.onclick = () => scegliPeriodo(b.dataset.periodo);
  inquadra();
  mappa.on("zoomend", disegnaMappa);
  if (sel != null) seleziona(sel);   // link condiviso: centra la stazione
  const ult = D.tempi.at(-1);
  $("stato").textContent = `${D.N} stazioni · pronto in ${num((performance.now() - inizio) / 1000)} s`;
  const quando = x => `${x.data.split("-").reverse().join("/")} alle ${x.hm}`;
  const giorni = (ult.s - D.tempi[0].s) * STEP / 86400, ore = (Date.now() / 1000 - ult.s * STEP) / 3600;
  $("periodo").innerHTML = `<span class="lungo">· Dati disponibili: ${num(giorni, 0)} giorni, dal ${quando(D.tempi[0])} al ${quando(ult)} (ora di Milano)</span>
    · <b>Ultimo dato: ${quando(ult)}</b>`
    + (ore > 36 ? ` · <b style="color:var(--av)">⚠ Aggiornamento in ritardo: l'ultimo dato ha ${num(ore, 0)} ore</b>` : "");
  $("qualita").innerHTML = `${num(D.q.righe, 0)} righe<br>${D.q.buchi} istanti mancanti su ${num(D.q.attese, 0)}<br>
    ${num(D.q.mancanti, 0)} coppie stazione-istante assenti<br>${D.q.duplicati} duplicati · ${D.q.negativi} valori negativi<br>
    ${num(D.q.incoerenti, 0)} righe in cui la somma dei tre tipi è diversa dal totale bici (valori lasciati come sono)`;

  $("cerca").addEventListener("change", e => {
    const t = e.target.value.trim().toLowerCase();
    if (!t) return;
    let k = D.staz.findIndex(s => s.id === t || s.nome.toLowerCase() === t);
    if (k < 0) k = D.staz.findIndex(s => s.nome.toLowerCase().includes(t));
    if (k >= 0) seleziona(k); else e.target.setCustomValidity("Nessuna stazione trovata"), e.target.reportValidity();
  });
  $("cerca").addEventListener("input", e => e.target.setCustomValidity(""));
  for (const id of ["metrica", "f-stato", "occ-min", "occ-max"]) $(id).addEventListener("input", aggiorna);
  for (const id of ["s-basso", "s-alto", "f-giorni"]) $(id).addEventListener("change", () => { storico = calcolaStorico(); aggiorna(); });
  $("f-capacita").onchange = $("f-cluster").onchange = disegnaMappa;
  $("b-tutte").onclick = inquadra;
  $("b-reset").onclick = () => { history.replaceState(null, "", location.pathname); location.reload(); };
  $("b-filtri").onclick = () => mostraFiltri($("filtri").hidden);
  $("b-tema").onclick = () => {
    const chiaro = document.documentElement.dataset.tema !== "chiaro";
    document.documentElement.dataset.tema = chiaro ? "chiaro" : "scuro";
    $("b-tema").textContent = chiaro ? "Tema scuro" : "Tema chiaro";
  };
  $("b-play").onclick = () => timer ? ferma() : avvia();
  $("velocita").onchange = () => timer && avvia();
  $("b-prec").onclick = () => vai(i - 1);
  $("b-succ").onclick = () => vai(i + 1);
  $("b-inizio").onclick = inizioGiorno;
  $("preset").onchange = inizioGiorno;
  $("cursore").oninput = e => vai(+e.target.value);
  $("ora").onchange = e => vai(+e.target.value);
  $("giorno").onchange = e => {
    const ora = D.tempi[i].hm, g = D.tempi.map((x, t) => t).filter(t => t >= primo && t <= ultimo && D.tempi[t].data === e.target.value);
    if (g.length) vai(g.find(t => D.tempi[t].hm >= ora) ?? g.at(-1));
  };
}
main().catch(e => { $("stato").textContent = "Errore: " + e.message; console.error(e); });
