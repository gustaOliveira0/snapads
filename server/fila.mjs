// Fila do SnapADS: o app envia anúncios, o script do Google Ads (na MCC) busca,
// cria na conta e devolve o resultado. Sem dependências, só Node.
//
//   SNAPADS_KEY   chave compartilhada entre o app e o script (obrigatória)
//   SNAPADS_DATA  arquivo da fila (padrão: $STATE_DIRECTORY/fila.json ou ./fila.json)
//   SNAPADS_PORT  porta local (padrão 7002)
//
// Rotas (o nginx repassa /api/ para cá):
//   GET    /api/jobs              lista os envios, mais novos primeiro
//   POST   /api/jobs              {items:[...]} entra na fila como "pending"
//   DELETE /api/jobs/:id          tira da lista
//   POST   /api/jobs/:id/retry    volta um envio com erro (ou travado) para a fila
//   POST   /api/script/claim      o script pega os pendentes (até 50 contas) e eles viram "sent"
//   POST   /api/script/report     {results:[{id, ok, error, details}]} fecha como "done" ou "error"
//
// Planilhas do usuário (guardadas para ver e baixar de novo em qualquer navegador):
//   GET    /api/sheets            {sheets:[...], deleted:[ids]}
//   PUT    /api/sheets/:id        grava a planilha inteira; 409 se a do servidor for mais nova
//   DELETE /api/sheets/:id        apaga e guarda o id, para outros navegadores apagarem também

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const KEY = process.env.SNAPADS_KEY || "";
const PORT = +process.env.SNAPADS_PORT || 7002;
const DATA = process.env.SNAPADS_DATA || path.join(process.env.STATE_DIRECTORY || ".", "fila.json");
const SHEETS = path.join(path.dirname(DATA), "planilhas.json");
const MAX_BODY = 1 << 20;
const MAX_SHEET_BODY = 3 << 20;
const MAX_SHEETS = 300, MAX_SHEET_ITEMS = 500;
const MAX_JOBS = 500;          // histórico guardado; os mais antigos já concluídos saem primeiro
const MAX_ACCOUNTS = 50;       // limite do executeInParallel da MCC

if(KEY.length < 24){ console.error("SNAPADS_KEY ausente ou curta demais (mínimo 24 caracteres)."); process.exit(1); }

/* ---------- Armazenamento ---------- */
let jobs = [];
try{ jobs = JSON.parse(fs.readFileSync(DATA, "utf8")).jobs || []; }catch(e){ if(e.code !== "ENOENT") throw e; }
let book = {sheets:[], deleted:[]};
try{ book = Object.assign(book, JSON.parse(fs.readFileSync(SHEETS, "utf8"))); }catch(e){ if(e.code !== "ENOENT") throw e; }
// grava num temporário e renomeia: uma queda no meio não corrompe o arquivo
function write(file, data){
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}
const save = () => write(DATA, {jobs});
const saveSheets = () => write(SHEETS, book);
function trim(){
  if(jobs.length <= MAX_JOBS) return;
  const drop = new Set(jobs.filter(j => j.status === "done" || j.status === "error")
    .sort((a,b) => a.updatedAt.localeCompare(b.updatedAt))
    .slice(0, jobs.length - MAX_JOBS).map(j => j.id));
  jobs = jobs.filter(j => !drop.has(j.id));
}
const now = () => new Date().toISOString();

/* ---------- Validação ----------
   O app já confere tudo, mas a fila não confia no que chega: o script cria anúncios
   de verdade a partir daqui. */
const BIDS = ["Maximize clicks", "Maximize Conversions", "Manual CPC"];
const LANGS = ["en","pt","es","fr","de","it","nl","sv","da","fi"];
const MATCH = ["BROAD","PHRASE","EXACT"];

function str(v, max, name, {min = 0} = {}){
  if(typeof v !== "string") throw new Error(`${name}: precisa ser texto.`);
  v = v.trim();
  if(v.length < min) throw new Error(`${name}: obrigatório.`);
  if(v.length > max) throw new Error(`${name}: mais de ${max} caracteres.`);
  return v;
}
function list(v, max, name, each, {min = 0} = {}){
  if(v == null) v = [];
  if(!Array.isArray(v)) throw new Error(`${name}: precisa ser lista.`);
  if(v.length < min) throw new Error(`${name}: mínimo de ${min}.`);
  if(v.length > max) throw new Error(`${name}: máximo de ${max}.`);
  return v.map((x, i) => each(x, `${name} ${i+1}`));
}
function num(v, lo, hi, name){
  const n = typeof v === "number" ? v : parseFloat(v);
  if(!isFinite(n) || n < lo || n > hi) throw new Error(`${name}: valor inválido.`);
  return Math.round(n * 100) / 100;
}
function cleanItem(it){
  if(!it || typeof it !== "object") throw new Error("Anúncio inválido.");
  const account = str(it.account, 12, "Conta", {min:1}).replace(/-/g, "");
  if(!/^\d{10}$/.test(account)) throw new Error("Conta: use o ID de 10 dígitos, como 123-456-7890.");
  const url = str(it.url, 2048, "URL final", {min:1});
  if(!/^https?:\/\/[^\s/.]+\.[^\s]+$/i.test(url)) throw new Error("URL final inválida.");
  const out = {
    account: account.replace(/^(\d{3})(\d{3})(\d{4})$/, "$1-$2-$3"),
    sheet: str(it.sheet || "", 100, "Planilha"),      // só para exibir de onde veio
    campaign: str(it.campaign, 255, "Campanha", {min:1}),
    adgroup: str(it.adgroup, 255, "Grupo de anúncios", {min:1}),
    url,
    path1: str(it.path1 || "", 15, "Caminho 1"),
    path2: str(it.path2 || "", 15, "Caminho 2"),
    // inserção de local ({LOCATION(...)}) ocupa mais caracteres que o texto final, então a folga
    headlines: list(it.headlines, 15, "Título", (x,n) => str(x, 60, n, {min:1}), {min:3}),
    descs: list(it.descs, 4, "Descrição", (x,n) => str(x, 120, n, {min:1}), {min:2}),
    sitelinks: list(it.sitelinks, 20, "Sitelink", (g,n) => {
      if(!Array.isArray(g) || g.length !== 3) throw new Error(`${n}: formato inválido.`);
      return [str(g[0], 25, n, {min:1}), str(g[1], 35, n), str(g[2], 35, n)];
    }),
    callouts: list(it.callouts, 20, "Callout", (x,n) => str(x, 25, n, {min:1})),
    snippets: list(it.snippets, 10, "Snippet", (x,n) => str(x, 25, n, {min:1})),
    keywords: list(it.keywords, 200, "Palavra-chave", (k,n) => {
      if(!k || typeof k !== "object") throw new Error(`${n}: formato inválido.`);
      const match = MATCH.includes(k.match) ? k.match : null;
      if(!match) throw new Error(`${n}: correspondência inválida.`);
      return {text: str(k.text, 80, n, {min:1}), match};
    }),
    create: null
  };
  if(it.create){
    const c = it.create;
    if(!BIDS.includes(c.bid)) throw new Error("Lances: opção inválida.");
    if(!LANGS.includes(c.lang)) throw new Error("Idioma inválido.");
    if(!/^[A-Z]{2}$/.test(c.country || "")) throw new Error("País inválido.");
    out.create = {
      budget: num(c.budget, 0.01, 1e6, "Orçamento"),
      bid: c.bid, lang: c.lang, country: c.country,
      cpc: c.cpc === "" || c.cpc == null ? null : num(c.cpc, 0.01, 1e4, "CPC máximo")
    };
  }
  return out;
}

const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
function cleanSheet(id, b){
  if(!b || typeof b !== "object") throw new Error("Planilha inválida.");
  if(!ISO.test(b.createdAt || "") || !ISO.test(b.updatedAt || "")) throw new Error("Planilha sem data válida.");
  if(!Array.isArray(b.items) || b.items.length > MAX_SHEET_ITEMS) throw new Error(`Uma planilha guarda até ${MAX_SHEET_ITEMS} anúncios.`);
  if(b.items.some(i => !i || typeof i !== "object" || Array.isArray(i) || !Array.isArray(i.headlines) || typeof i.campaign !== "string"))
    throw new Error("Anúncio da planilha em formato inválido.");
  return {id, name:str(b.name, 80, "Nome da planilha", {min:1}), createdAt:b.createdAt, updatedAt:b.updatedAt, items:b.items};
}

/* ---------- HTTP ---------- */
function authorized(req){
  const got = Buffer.from((req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(KEY);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function send(res, code, body){
  const s = JSON.stringify(body);
  res.writeHead(code, {"Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store", "Content-Length":Buffer.byteLength(s)});
  res.end(s);
}
function readBody(req, limit = MAX_BODY){
  return new Promise((ok, fail) => {
    // passou do limite: descarta o resto e só responde no fim, para o cliente receber o 413
    let size = 0; const parts = [];
    req.on("data", c => { size += c.length; if(size <= limit) parts.push(c); });
    req.on("end", () => {
      if(size > limit) return fail(Object.assign(new Error("Envio grande demais."), {code:413}));
      if(!parts.length) return ok({});
      try{ ok(JSON.parse(Buffer.concat(parts).toString("utf8"))); }
      catch(e){ fail(Object.assign(new Error("JSON inválido."), {code:400})); }
    });
    req.on("error", fail);
  });
}
const pub = j => ({id:j.id, status:j.status, createdAt:j.createdAt, updatedAt:j.updatedAt, sentAt:j.sentAt || null,
  error:j.error || null, details:j.details || null, item:j.item});

async function route(req, res){
  const url = new URL(req.url, "http://x");
  const p = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "");
  const m = req.method;
  if(!authorized(req)) return send(res, 401, {error:"Chave inválida."});

  if(m === "GET" && p === "/jobs")
    return send(res, 200, {jobs: jobs.slice().sort((a,b) => b.createdAt.localeCompare(a.createdAt)).map(pub)});

  if(m === "POST" && p === "/jobs"){
    const body = await readBody(req);
    const items = Array.isArray(body.items) ? body.items : [];
    if(!items.length) return send(res, 400, {error:"Nenhum anúncio enviado."});
    if(items.length > 100) return send(res, 400, {error:"Máximo de 100 anúncios por envio."});
    let clean;
    try{ clean = items.map((it, i) => { try{ return cleanItem(it); }catch(e){ throw new Error(`Anúncio ${i+1}: ${e.message}`); } }); }
    catch(e){ return send(res, 400, {error:e.message}); }
    const t = now();
    const added = clean.map(item => ({id:crypto.randomUUID(), status:"pending", createdAt:t, updatedAt:t, item}));
    jobs.push(...added); trim(); save();
    return send(res, 201, {jobs: added.map(pub)});
  }

  let mm;
  if(m === "GET" && p === "/sheets")
    return send(res, 200, {sheets: book.sheets, deleted: book.deleted.map(d => d.id)});

  if(m === "PUT" && (mm = p.match(/^\/sheets\/([\w-]{1,40})$/))){
    let sheet;
    try{ sheet = cleanSheet(mm[1], await readBody(req, MAX_SHEET_BODY)); }
    catch(e){ if(e.code) throw e; return send(res, 400, {error:e.message}); }
    if(book.deleted.some(d => d.id === sheet.id)) return send(res, 410, {error:"Essa planilha foi excluída."});
    const i = book.sheets.findIndex(x => x.id === sheet.id);
    // dois navegadores mexendo na mesma planilha: vale a mudança mais recente
    if(i >= 0 && book.sheets[i].updatedAt > sheet.updatedAt) return send(res, 409, {error:"Há uma versão mais nova no servidor.", sheet:book.sheets[i]});
    if(i < 0 && book.sheets.length >= MAX_SHEETS) return send(res, 400, {error:`Limite de ${MAX_SHEETS} planilhas. Exclua alguma antiga.`});
    if(i >= 0) book.sheets[i] = sheet; else book.sheets.push(sheet);
    saveSheets(); return send(res, 200, {ok:true, updatedAt:sheet.updatedAt});
  }

  if(m === "DELETE" && (mm = p.match(/^\/sheets\/([\w-]{1,40})$/))){
    book.sheets = book.sheets.filter(x => x.id !== mm[1]);
    if(!book.deleted.some(d => d.id === mm[1])) book.deleted.push({id:mm[1], at:now()});
    book.deleted = book.deleted.slice(-2000);
    saveSheets(); return send(res, 200, {ok:true});
  }

  if(m === "DELETE" && (mm = p.match(/^\/jobs\/([\w-]+)$/))){
    const n = jobs.length;
    jobs = jobs.filter(j => j.id !== mm[1]);
    if(jobs.length === n) return send(res, 404, {error:"Envio não encontrado."});
    save(); return send(res, 200, {ok:true});
  }
  if(m === "POST" && (mm = p.match(/^\/jobs\/([\w-]+)\/retry$/))){
    const j = jobs.find(j => j.id === mm[1]);
    if(!j) return send(res, 404, {error:"Envio não encontrado."});
    if(j.status === "pending" || j.status === "done") return send(res, 409, {error:"Esse envio não precisa de nova tentativa."});
    Object.assign(j, {status:"pending", error:null, details:null, sentAt:null, updatedAt:now()});
    save(); return send(res, 200, {job:pub(j)});
  }

  if(m === "POST" && p === "/script/claim"){
    // pega pendentes na ordem de chegada, sem passar de 50 contas por execução
    const accounts = new Set(), picked = [];
    for(const j of jobs.filter(j => j.status === "pending").sort((a,b) => a.createdAt.localeCompare(b.createdAt))){
      if(!accounts.has(j.item.account) && accounts.size >= MAX_ACCOUNTS) continue;
      accounts.add(j.item.account); picked.push(j);
    }
    const t = now();
    picked.forEach(j => Object.assign(j, {status:"sent", sentAt:t, updatedAt:t}));
    if(picked.length) save();
    return send(res, 200, {jobs: picked.map(j => ({id:j.id, item:j.item}))});
  }

  if(m === "POST" && p === "/script/report"){
    const body = await readBody(req);
    const results = Array.isArray(body.results) ? body.results : [];
    let n = 0; const t = now();
    for(const r of results){
      const j = jobs.find(j => j.id === r?.id);
      if(!j || j.status !== "sent") continue;
      Object.assign(j, r.ok
        ? {status:"done", error:null, details: r.details && typeof r.details === "object" ? r.details : null, updatedAt:t}
        : {status:"error", error:String(r.error || "Erro sem detalhe.").slice(0, 2000), details:null, updatedAt:t});
      n++;
    }
    if(n) save();
    return send(res, 200, {updated:n});
  }

  return send(res, 404, {error:"Rota não encontrada."});
}

http.createServer((req, res) => {
  route(req, res).catch(e => {
    const known = typeof e.code === "number" && e.code >= 400 && e.code < 500;
    if(!known) console.error(e);
    send(res, known ? e.code : 500, {error: known ? e.message : "Erro interno."});
  });
}).listen(PORT, "127.0.0.1", () => console.log(`fila do SnapADS em 127.0.0.1:${PORT}, dados em ${DATA} e ${SHEETS}`));
