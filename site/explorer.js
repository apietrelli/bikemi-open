import * as duckdb from "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm";

const $ = id => document.getElementById(id);
const num = (v, d = 1) => v == null || Number.isNaN(v) ? "–" : v.toLocaleString("it-IT", { maximumFractionDigits: d });
const esc = t => String(t ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const STEP = 900;
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" });

/* ---------- dati: una matrice istanti x stazioni, -1 = rilevazione mancante ---------- */
async function caricaDati() {
  const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
  const url = URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }));
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(url));
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  const r = await fetch("data/last_30d.parquet", { cache: "no-cache" });
  if (!r.ok) throw new Error(`dati non trovati (${r.status})`);
  await db.registerFileBuffer("d.parquet", new Uint8Array(await r.arrayBuffer()));
  const conn = await db.connect();
  const q = async sql => (await conn.query(sql)).toArray().map(x => x.toJSON());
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
  const slots = Int32Array.from(new Set(slot)).sort();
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
  media:   { nome: "Saturazione media (30 giorni)", max: 100, k: "media" },
  variab:  { nome: "Variabilità della saturazione (punti)", k: "variab" },
  basso:   { nome: "% del tempo con poche bici", max: 100, k: "basso" },
  alto:    { nome: "% del tempo quasi piena", max: 100, k: "alto" }
};
let D, mappa, storico, sel = null, i = 0, timer = null;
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
    for (let t = 0; t < D.T; t++) {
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
const SCALA = ["#440154", "#3b528b", "#21918c", "#5ec962", "#fde725"];   // viridis, leggibile anche con daltonismo
function massimo(m) {
  if (METRICHE[m].max) return METRICHE[m].max;
  if (m === "variab") return Math.max(5, ...storico.map(s => s.variab ?? 0));
  const a = D.M[m]; let x = 1; for (const v of a) if (v > x) x = v; return x;
}
function colore(v, max) {
  if (v == null) return "#8a94a6";
  const t = Math.max(0, Math.min(v / max, 1)) * 4, a = Math.min(Math.floor(t), 3), f = t - a;
  const hex = c => [1, 3, 5].map(j => parseInt(c.slice(j, j + 2), 16));
  const da = hex(SCALA[a]), al = hex(SCALA[a + 1]);
  return `rgb(${da.map((c, j) => Math.round(c + (al[j] - c) * f)).join(",")})`;
}
function punti() {
  const m = $("metrica").value, max = massimo(m), stato = $("f-stato").value;
  const min = +$("occ-min").value, mx = +$("occ-max").value, basso = +$("s-basso").value, alto = +$("s-alto").value;
  const features = [];
  D.staz.forEach((s, k) => {
    const attiva = val("attiva", k, i), o = perc("bici", k, i);
    if (stato === "on" && attiva !== 1) return;
    if (stato === "off" && attiva !== 0) return;
    if ((min > 0 || mx < 100) && (o == null || o < min || o > mx)) return;
    const v = valore(m, k);
    // simbolo, per non affidare lo stato al solo colore
    const simbolo = attiva === -1 ? "?" : attiva === 0 ? "×" : val("bici", k, i) === 0 ? "0" : val("posti", k, i) === 0 ? "P"
      : o != null && o < basso ? "↓" : o != null && o > alto ? "↑" : "";
    features.push({ type: "Feature", geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      properties: { k, simbolo, colore: attiva === 1 || METRICHE[m].k ? colore(v, max) : "#8a94a6", v: v ?? 0, ha: v == null ? 0 : 1,
        cap: Math.max(val("cap", k, i), 0), sel: sel === k ? 1 : 0 } });
  });
  return { type: "FeatureCollection", features };
}
function disegnaLegenda() {
  const m = $("metrica").value;
  $("legenda").hidden = false;
  $("legenda").innerHTML = `<b>${METRICHE[m].nome}</b><i style="background:linear-gradient(90deg,${SCALA})"></i>0 – ${num(massimo(m), 0)}
    <br>0 senza bici · P senza posti<br>↓ poche bici · ↑ quasi piena<br>× non operativa · ? dato mancante`;
}
function creaStrati() {
  if (mappa.getSource("st")) for (const l of ["gruppi", "gruppi-n", "st", "st-s"]) mappa.removeLayer(l);
  if (mappa.getSource("st")) mappa.removeSource("st");
  mappa.addSource("st", { type: "geojson", data: punti(), cluster: $("f-cluster").checked, clusterMaxZoom: 10, clusterRadius: 40,
    clusterProperties: { somma: ["+", ["get", "v"]], conta: ["+", ["get", "ha"]] } });
  mappa.addLayer({ id: "gruppi", type: "circle", source: "st", filter: ["has", "point_count"],
    paint: { "circle-color": "#2a3f63", "circle-radius": 20, "circle-stroke-width": 2, "circle-stroke-color": "#2ec4c9" } });
  mappa.addLayer({ id: "gruppi-n", type: "symbol", source: "st", filter: ["has", "point_count"],
    layout: { "text-field": ["concat", ["get", "point_count"], " st."], "text-font": ["Open Sans Semibold"], "text-size": 11 },
    paint: { "text-color": "#fff" } });
  mappa.addLayer({ id: "st", type: "circle", source: "st", filter: ["!", ["has", "point_count"]],
    paint: { "circle-color": ["get", "colore"], "circle-stroke-color": ["case", ["==", ["get", "sel"], 1], "#2ec4c9", "#fff"],
      "circle-stroke-width": ["case", ["==", ["get", "sel"], 1], 4, 1.2],
      "circle-radius": raggio(), "circle-color-transition": { duration: 200 } } });
  mappa.addLayer({ id: "st-s", type: "symbol", source: "st", filter: ["!", ["has", "point_count"]], minzoom: 11,
    layout: { "text-field": ["get", "simbolo"], "text-font": ["Open Sans Semibold"], "text-size": 12, "text-allow-overlap": true },
    paint: { "text-color": "#fff", "text-halo-color": "#000", "text-halo-width": 1 } });
}
const raggio = () => $("f-capacita").checked ? ["interpolate", ["linear"], ["get", "cap"], 0, 4, 60, 16] : 8;
function inquadra() {
  const b = new maplibregl.LngLatBounds();
  D.staz.forEach(s => b.extend([s.lon, s.lat]));
  mappa.fitBounds(b, { padding: 40 });
}

/* ---------- viste ---------- */
function linea(serie, max, H, corrente) {
  // serie: valori o null; i null spezzano la linea (nessuna interpolazione)
  const x = j => 4 + j * 952 / Math.max(serie.length - 1, 1), y = v => H - 3 - (v / max) * (H - 6);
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
    <svg id="g-giorno" viewBox="0 0 960 180" role="img" aria-label="Saturazione nel giorno; clic per spostare l'istante">${linea(g.v, 100, 180, g.qui)}</svg>
    <div class="muted">Scala 0–100%. Clicca per spostarti a quell'ora.</div>
    <h3>Profilo tipico per ora</h3>
    <svg viewBox="0 0 960 180" role="img" aria-label="Saturazione media per ora">${linea(h.ore, 100, 180, x.ora)}</svg>
    <div class="muted">Media per ora 0–23${$("f-giorni").value ? " nei giorni filtrati" : ""}.</div>
    <h3>Affidabilità (30 giorni)</h3>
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
  const gr = griglia(tot), max = Math.max(1, ...gr.v.filter(v => v != null));
  $("rete").innerHTML = linea(gr.v, max, 44, gr.qui);
  $("rete").onclick = e => {
    const r = e.currentTarget.getBoundingClientRect(), j = Math.round((e.clientX - r.left) / r.width * (gr.idx.length - 1));
    if (gr.idx[j] != null) { i = gr.idx[j]; aggiorna(); }
  };
  const mancano = gr.v.length - g.length;
  $("nota-rete").textContent = `Bici disponibili in rete il ${x.data} (asse da 0 a ${num(max, 0)})${mancano ? ` · ${mancano} rilevazioni mancanti, mostrate come interruzioni` : ""}`;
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
  mappa.getSource("st").setData(punti());
  disegnaLegenda(); istante(); piede(); scheda();
  const x = D.tempi[i];
  history.replaceState(null, "", "#" + new URLSearchParams({ t: x.s, m: $("metrica").value, ...(sel != null && { s: D.staz[sel].id }) }));
}
function seleziona(k) {
  sel = k;
  if (innerWidth <= 900) mostraFiltri(false);
  mappa.easeTo({ center: [D.staz[k].lon, D.staz[k].lat], zoom: Math.max(mappa.getZoom(), 14) });
  aggiorna();
}
function mostraFiltri(si) {
  $("filtri").hidden = !si; $("centro").classList.toggle("senza-sx", !si);
  $("b-filtri").setAttribute("aria-pressed", si);
  mappa?.resize();
}

/* ---------- riproduzione: scorre solo rilevazioni esistenti ---------- */
const inFascia = t => { const [a, b] = $("preset").value.split(",").map(Number); return D.tempi[t].ora >= a && D.tempi[t].ora < b; };
function ferma() { clearInterval(timer); timer = null; $("b-play").textContent = "▶ Play"; }
function avvia() {
  ferma();
  timer = setInterval(() => {
    let t = i + 1; while (t < D.T && !inFascia(t)) t++;
    if (t >= D.T) return ferma();
    i = t; aggiorna();
  }, 800 / +$("velocita").value);
  $("b-play").textContent = "⏸ Pausa";
}
const vai = t => { ferma(); i = Math.max(0, Math.min(D.T - 1, t)); aggiorna(); };
function inizioGiorno() { const g = delGiorno(); vai(g.find(inFascia) ?? g[0]); }

async function main() {
  if (innerWidth <= 900) mostraFiltri(false);
  $("metrica").innerHTML = Object.entries(METRICHE).map(([k, m]) => `<option value="${k}">${m.nome}</option>`).join("");
  mappa = new maplibregl.Map({ container: "mappa", center: [9.19, 45.467], zoom: 12,
    style: { version: 8, glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
      sources: { osm: { type: "raster", tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], tileSize: 256, maxzoom: 19, attribution: "&copy; OpenStreetMap" } },
      layers: [{ id: "osm", type: "raster", source: "osm", paint: { "raster-saturation": -0.7, "raster-brightness-max": 0.6 } }] } });
  mappa.addControl(new maplibregl.NavigationControl(), "top-right");
  const inizio = performance.now();
  [D] = await Promise.all([caricaDati(), new Promise(ok => mappa.once("load", ok))]);
  const hash = new URLSearchParams(location.hash.slice(1));
  i = D.T - 1;
  const chiesto = D.tempi.findIndex(x => x.s === +hash.get("t"));
  if (chiesto >= 0) i = chiesto;
  if (hash.get("m") in METRICHE) $("metrica").value = hash.get("m");
  const k = D.staz.findIndex(s => s.id === hash.get("s"));
  if (k >= 0) sel = k;
  storico = calcolaStorico();
  $("cursore").max = D.T - 1;
  $("giorno").min = D.tempi[0].data; $("giorno").max = D.tempi.at(-1).data;
  $("elenco").innerHTML = D.staz.map(s => `<option value="${esc(s.nome)}">`).join("");
  creaStrati(); inquadra(); aggiorna();
  const ult = D.tempi.at(-1);
  $("stato").textContent = `Dal ${D.tempi[0].data} al ${ult.data} ${ult.hm} · ${D.N} stazioni · pronto in ${num((performance.now() - inizio) / 1000)} s`;
  $("qualita").innerHTML = `${num(D.q.righe, 0)} righe<br>${D.q.buchi} istanti mancanti su ${num(D.q.attese, 0)}<br>
    ${num(D.q.mancanti, 0)} coppie stazione-istante assenti<br>${D.q.duplicati} duplicati · ${D.q.negativi} valori negativi<br>
    ${num(D.q.incoerenti, 0)} righe in cui la somma dei tre tipi è diversa dal totale bici (valori lasciati come sono)`;

  const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false });
  mappa.on("mousemove", "st", e => {
    const p = e.features[0].properties, v = valore($("metrica").value, p.k);
    mappa.getCanvas().style.cursor = "pointer";
    popup.setLngLat(e.features[0].geometry.coordinates).setText(`${D.staz[p.k].nome}: ${num(v)}`).addTo(mappa);
  });
  mappa.on("mouseleave", "st", () => { mappa.getCanvas().style.cursor = ""; popup.remove(); });
  mappa.on("click", "st", e => seleziona(e.features[0].properties.k));
  mappa.on("click", "gruppi", async e => {
    const f = e.features[0], z = await mappa.getSource("st").getClusterExpansionZoom(f.properties.cluster_id);
    mappa.easeTo({ center: f.geometry.coordinates, zoom: z });
  });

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
  $("f-capacita").onchange = () => mappa.setPaintProperty("st", "circle-radius", raggio());
  $("f-cluster").onchange = creaStrati;
  $("b-tutte").onclick = inquadra;
  $("b-reset").onclick = () => { history.replaceState(null, "", location.pathname); location.reload(); };
  $("b-filtri").onclick = () => mostraFiltri($("filtri").hidden);
  $("b-tema").onclick = () => {
    const chiaro = document.documentElement.dataset.tema !== "chiaro";
    document.documentElement.dataset.tema = chiaro ? "chiaro" : "scuro";
    $("b-tema").textContent = chiaro ? "Tema scuro" : "Tema chiaro";
    mappa.setPaintProperty("osm", "raster-brightness-max", chiaro ? 1 : 0.6);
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
    const ora = D.tempi[i].hm, g = D.tempi.map((x, t) => t).filter(t => D.tempi[t].data === e.target.value);
    if (g.length) vai(g.find(t => D.tempi[t].hm >= ora) ?? g.at(-1));
  };
}
main().catch(e => { $("stato").textContent = "Errore: " + e.message; console.error(e); });
