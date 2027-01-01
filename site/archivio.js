// Confronto annuale: legge data/archivio.json (vedi scripts/genera_archivio.py)
let D;
try { const r = await fetch("data/archivio.json"); if (!r.ok) throw new Error(r.status); D = await r.json(); }
catch (e) { document.getElementById("stato").textContent = "Dati dell'archivio non ancora disponibili."; throw e; }
const G=D.giorni;   // [data, scambi, tipo, festa]
const ANNI=[...new Set(G.map(g=>+g[0].slice(0,4)))].sort();
const TUTTI=[1,2,3,4,5,6,7,8,9,10,11,12];
let S=[],disponibili=[];
const M=["Gen","Feb","Mar","Apr","Mag","Giu","Lug","Ago","Set","Ott","Nov","Dic"],A=[0,0];
const C={};
const $=i=>document.getElementById(i),sel=new Set();
const n=v=>v==null?"–":Math.round(v).toLocaleString("it-IT",{useGrouping:"always"});
const pc=(a,b)=>a&&b!=null?`${b>=a?"+":"−"}${Math.abs(100*(b/a-1)).toLocaleString("it-IT",{maximumFractionDigits:1})}%`:"–";
const giorni=(a,mesi,tipo)=>G.filter(g=>+g[0].slice(0,4)===a&&mesi.includes(+g[0].slice(5,7))&&(!tipo||g[2]===tipo));
const somma=l=>l.length?l.reduce((s,g)=>s+g[1],0):null,media=l=>l.length?somma(l)/l.length:null;
function grafico(etichette,serie,barre,largo){
  const W=largo||420,H=largo?250:190,s=44,d=8,su=10,giu=22,max=Math.max(1,...serie.flatMap(x=>x.v).filter(v=>v!=null))*1.08;
  const passo=(W-s-d)/Math.max(1,etichette.length),x=i=>s+passo*(i+.5),y=v=>su+(H-su-giu)*(1-v/max);
  const breve=v=>v>=1e6?(v/1e6).toLocaleString("it-IT",{maximumFractionDigits:1})+" M":v>=1e3?(v/1e3).toLocaleString("it-IT",{maximumFractionDigits:1})+" k":n(v);
  let o=`<svg viewBox="0 0 ${W} ${H}" role="img">`;
  for(const f of [0,.5,1]){const v=max/1.08*f;o+=`<line x1="${s}" x2="${W-d}" y1="${y(v)}" y2="${y(v)}" stroke="var(--riga)"/><text x="${s-5}" y="${y(v)+3}" text-anchor="end">${breve(v)}</text>`}
  etichette.forEach((e,i)=>o+=`<text x="${x(i)}" y="${H-7}" text-anchor="middle">${e}</text>`);
  serie.forEach((sr,k)=>{
    if(barre){const w=Math.min(26,passo*.36);sr.v.forEach((v,i)=>{if(v!=null)o+=`<rect x="${x(i)+(k-1)*w}" y="${y(v)}" width="${w-2}" height="${y(0)-y(v)}" rx="2" fill="${C[sr.a]}"><title>${etichette[i]} ${sr.a}: ${n(v)}</title></rect>`});return}
    let p="",penna=false;sr.v.forEach((v,i)=>{if(v==null){penna=false;return}p+=`${penna?"L":"M"}${x(i)} ${y(v)}`;penna=true});
    o+=`<path d="${p}" fill="none" stroke="${C[sr.a]}" stroke-width="2.5"/>`;
    sr.v.forEach((v,i)=>{if(v!=null)o+=`<circle cx="${x(i)}" cy="${y(v)}" r="3.5" fill="${C[sr.a]}"><title>${etichette[i]} ${sr.a}: ${n(v)}</title></circle>`})});
  return o+"</svg>";
}
const FUORI=new Set();
function calendario(){
  const v=G.map(g=>g[1]).sort((a,b)=>a-b),soglie=[.2,.4,.6,.8].map(q=>v[Math.floor(q*v.length)]);
  const pos=d=>{const a=+d.slice(0,4),t=Date.parse(d+"T00:00:00Z"),g1=Date.UTC(a,0,1),off=(new Date(g1).getUTCDay()+6)%7,k=Math.round((t-g1)/864e5)+off;return[Math.floor(k/7),k%7]};
  const celle={};G.forEach(g=>{const [c,r]=pos(g[0]);(celle[c+"-"+r]??={})[+g[0].slice(0,4)]=g});
  const blocco=(titolo,contenuto)=>`<div class="muted" style="margin-top:8px">${titolo}</div><svg viewBox="0 0 ${14+53*7} ${10+7*7}">${M.map((m,i)=>`<text x="${14+i*7*4.42}" y="7" style="font-size:7px">${m}</text>`).join("")}${["L","M","M","G","V","S","D"].map((d,i)=>`<text x="2" y="${16+i*7}" style="font-size:6px">${d}</text>`).join("")}${contenuto}</svg>`;
  const quad=(c,r,fill,op,testo)=>`<rect x="${14+c*7}" y="${10+r*7}" width="6" height="6" rx="1" fill="${fill}" fill-opacity="${op}" data-t="${testo}"><title>${testo}</title></rect>`;
  const data=d=>`${+d.slice(8)} ${M[+d.slice(5,7)-1].toLowerCase()} ${d.slice(0,4)}`;
  let out="";
  for(const a of A)out+=blocco(`<b class="${a===A[0]?"la":"lb"}">${a}</b> · più intenso = più scambi`,G.filter(g=>+g[0].slice(0,4)===a).map(g=>{const [c,r]=pos(g[0]),liv=soglie.filter(s=>g[1]>s).length;return quad(c,r,C[a],(sel.has(+g[0].slice(5,7))?1:.25)*[.15,.35,.55,.77,1][liv],`${data(g[0])}: ${n(g[1])} scambi${g[3]?" · "+g[3]:""}`)}).join(""));
  out+=blocco(`Differenza, stessa settimana e giorno · <span style="color:var(--su)">■</span> ${A[1]} più alto <span style="color:var(--giu)">■</span> ${A[1]} più basso`,Object.entries(celle).filter(([,x])=>x[A[0]]&&x[A[1]]).map(([k,x])=>{const [c,r]=k.split("-").map(Number),d=100*(x[A[1]][1]/x[A[0]][1]-1);return quad(c,r,d>=0?"var(--su)":"var(--giu)",(sel.has(+x[A[1]][0].slice(5,7))?1:.25)*Math.min(1,.15+Math.abs(d)/50),`${data(x[A[1]][0])}: ${n(x[A[1]][1])} · ${data(x[A[0]][0])}: ${n(x[A[0]][1])} · ${pc(x[A[0]][1],x[A[1]][1])}`)}).join(""));
  $("cal").innerHTML=out;
}
$("cal").onclick=e=>{if(e.target.dataset.t)$("info").textContent=e.target.dataset.t};
let mappa,strato;
function stazioni(m){
  const righe=[];
  for(const s of S){
    if(!s.p)continue;
    const v=[0,1].map(a=>{let p=0,iv=0,att=0,vu=0;for(const i of m){p+=s.p[a][i-1];iv+=s.n[a][i-1];att+=s.att[a][i-1];vu+=s.v[a][i-1]}return{iv,g:iv?p*96/iv:0,vuota:att?100*vu/att:0}});
    if(s.spost||v.some(x=>x.iv<m.length*1500)||v[0].g<3)continue;
    righe.push({...s,a:v[0],b:v[1],d:100*(v[1].g/v[0].g-1)});
  }
  const su=righe.filter(r=>r.d>10).length,giu=righe.filter(r=>r.d<-10).length;
  $("sint").textContent=`${righe.length} stazioni confrontabili: ${su} in crescita, ${righe.length-su-giu} stabili, ${giu} in calo.${m.length<3?" Con meno di 3 mesi il dato è solo indicativo.":""}`;
  const riga=r=>`<tr><td>${esc(r.nome)}</td><td>${n(r.a.g)}</td><td>${n(r.b.g)}</td><td>${pc(r.a.g,r.b.g)}</td></tr>`;
  const o=[...righe].sort((a,b)=>b.d-a.d),tab=(t,l)=>`<div><h2>${t}</h2><table><tr><th>Stazione</th><th>${A[0]}</th><th>${A[1]}</th><th>Δ</th></tr>${l.map(riga).join("")}</table></div>`;
  $("classifiche").innerHTML=tab("Crescono di più",o.slice(0,8))+tab("Calano di più",o.slice(-8).reverse());
  if(!window.L){$("mappa").textContent="Mappa non disponibile (libreria non caricata).";return}
  if(!mappa){
    mappa=L.map("mappa",{scrollWheelZoom:false}).setView([45.472,9.188],12);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:"&copy; OpenStreetMap"}).addTo(mappa);
    L.circleMarker([45.4642,9.19],{radius:0,opacity:0,fillOpacity:0,interactive:false}).addTo(mappa).bindTooltip("Duomo",{permanent:true,direction:"top",opacity:.6});
    strato=L.layerGroup().addTo(mappa);
  }
  strato.clearLayers();
  for(const r of righe){
    const col=r.d>10?"#2ec4c9":r.d<-10?"#ff6b5e":"#8a94a6";
    L.circleMarker([r.lat,r.lon],{radius:2.5+Math.sqrt(r.b.g)*.8,color:col,weight:1,fillColor:col,fillOpacity:Math.abs(r.d)>10?.85:.45}).addTo(strato)
     .bindPopup(`<b>${esc(r.nome)}</b><br>Prelievi al giorno: ${n(r.a.g)} → ${n(r.b.g)} (${pc(r.a.g,r.b.g)})<br>Tempo senza bici: ${n(r.a.vuota)}% → ${n(r.b.vuota)}%`);
  }
}
const esc=t=>String(t).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"})[c]);
function disegna(){
  const m=[...sel].sort((a,b)=>a-b),et=m.map(i=>M[i-1]);
  [...$("mesi").querySelectorAll("[data-m]")].forEach(b=>b.setAttribute("aria-pressed",sel.has(+b.dataset.m)));
  const L=A.map(a=>giorni(a,m)),tot=L.map(somma),med=L.map(media),anno=A.map(a=>giorni(a,[1,2,3,4,5,6,7,8,9,10,11,12]));
  const ultimo=disponibili.at(-1),periodo=disponibili.length===12?"intero":`(${M[disponibili[0]-1].toLowerCase()}–${M[ultimo-1].toLowerCase()})`;
  $("kpi").innerHTML=`<div class="card">Scambi mesi scelti ${A[1]}<b class="n">${n(tot[1])}</b><span class="muted">${A[0]}: ${n(tot[0])} · ${pc(tot[0],tot[1])}</span></div>
  <div class="card">Media al giorno ${A[1]}<b class="n">${n(med[1])}</b><span class="muted">${A[0]}: ${n(med[0])} · ${pc(med[0],med[1])}</span></div>
  <div class="card">Anno ${A[0]} intero<b class="n">${n(somma(anno[0]))}</b><span class="muted">${anno[0].length} giorni</span></div>
  <div class="card">Anno ${A[1]} ${periodo}<b class="n">${n(somma(anno[1]))}</b><span class="muted">${anno[1].length} giorni</span></div>`;
  calendario();stazioni(m);
  const perMese=tipo=>A.map(a=>({a,v:m.map(i=>media(giorni(a,[i],tipo)))}));
  $("trend").innerHTML=grafico(et,perMese(),false,Math.max(360,$("trend").clientWidth));
  for(const t of ["feriale","weekend","festivo"])$(t).innerHTML=grafico(et,perMese(t));
  $("cum").innerHTML=grafico(et,A.map(a=>{let s=0;return{a,v:m.map(i=>s+=somma(giorni(a,[i]))||0)}}));
  const q=[0,1,2,3].map(k=>({k,m:m.filter(i=>Math.floor((i-1)/3)===k)})).filter(x=>x.m.length);
  $("trim").innerHTML=grafico(q.map(x=>`Q${x.k+1}${x.m.length<3?"*":""}`),A.map(a=>({a,v:q.map(x=>media(giorni(a,x.m)))})),true)+(q.some(x=>x.m.length<3)?'<div class="muted">* trimestre parziale</div>':"");
  const nomi=[...new Set(G.filter(g=>g[3]&&sel.has(+g[0].slice(5,7))).sort((a,b)=>a[0].slice(5).localeCompare(b[0].slice(5))).map(g=>g[3]))];
  $("feste").innerHTML=nomi.length?`<table><tr><th>Festa</th><th class="la">${A[0]}</th><th class="lb">${A[1]}</th><th>Δ</th></tr>${nomi.map(f=>{const v=A.map(a=>G.find(g=>g[3]===f&&+g[0].slice(0,4)===a)?.[1]??null);return`<tr><td>${f}</td><td>${n(v[0])}</td><td>${n(v[1])}</td><td>${pc(v[0],v[1])}</td></tr>`}).join("")}</table>`:'<div class="muted">Nessuna festività nei mesi scelti.</div>';
  const [p,s]=perMese();
  $("tab").innerHTML=`<table><tr><th>Mese</th><th class="la">${A[0]}</th><th class="lb">${A[1]}</th><th>Δ</th></tr>${et.map((e,i)=>`<tr><td>${e}</td><td>${n(p.v[i])}</td><td>${n(s.v[i])}</td><td>${pc(p.v[i],s.v[i])}</td></tr>`).join("")}</table><div class="muted">Scambi medi al giorno.</div>`;
}
const barra=$("mesi");
const bott=(t,f)=>{const b=document.createElement("button");b.textContent=t;b.onclick=f;barra.append(b);return b};
bott("Tutti",()=>{sel.clear();disponibili.forEach(i=>sel.add(i));disegna()});
const bMesi=M.map((x,i)=>{const b=bott(x,()=>{sel.has(i+1)?sel.size>1&&sel.delete(i+1):sel.add(i+1);disegna()});b.dataset.m=i+1;return b});
function scegliAnni(b){
  A[0]=b-1;A[1]=b;C[b-1]="var(--prima)";C[b]="var(--acc)";
  disponibili=TUTTI.filter(i=>giorni(b,[i]).length);
  sel.clear();disponibili.forEach(i=>sel.add(i));
  bMesi.forEach((x,i)=>x.disabled=!disponibili.includes(i+1));
  S=D.stazioni.filter(s=>s.anni[A[0]]&&s.anni[A[1]]).map(s=>{
    const a=s.anni[A[0]],z=s.anni[A[1]],coppia=k=>[a[k],z[k]];
    return{nome:s.nome,lat:z.lat,lon:z.lon,spost:Math.hypot((z.lat-a.lat)*111000,(z.lon-a.lon)*78000)>=100,p:coppia("p"),n:coppia("n"),att:coppia("att"),v:coppia("v")};
  });
  $("legenda-anni").innerHTML=`<b class="la">━ ${A[0]}</b> <b class="lb">━ ${A[1]}</b>`;
  disegna();
}
const coppie=ANNI.filter(a=>ANNI.includes(a-1));
$("coppia").innerHTML=coppie.map(a=>`<option value="${a}">${a-1} vs ${a}</option>`).join("");
$("coppia").value=coppie.at(-1);
$("coppia").onchange=e=>scegliAnni(+e.target.value);
$("tema").onclick=()=>{const h=document.documentElement,chiaro=h.dataset.tema!=="chiaro";h.dataset.tema=chiaro?"chiaro":"scuro";$("tema").textContent=chiaro?"Tema scuro":"Tema chiaro"};
$("stato").textContent="";
$("aggiornato").textContent=`Dati fino al ${D.fino_a.split("-").reverse().join("/")}.`;
scegliAnni(coppie.at(-1));
let largh=innerWidth;addEventListener("resize",()=>{if(innerWidth!==largh){largh=innerWidth;disegna()}});
