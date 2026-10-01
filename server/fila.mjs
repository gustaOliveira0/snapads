// Servidor do SnapADS: contas e sessões, planilhas guardadas e a fila de envios ao Google Ads.
// Sem dependências, só Node. O nginx repassa /api/ para cá e pergunta /api/auth/check antes de
// entregar o app (quem não tem sessão vai para /entrar).
//
// Autenticação
//   Site: token de sessão num cookie HttpOnly (o JavaScript da página não lê). Pedidos que mudam
//   algo também precisam do cabeçalho X-SnapADS: 1, que outro site não consegue mandar.
//   Script do Google Ads: a chave SnapADS da conta, em Authorization: Bearer.
//
// Rotas
//   POST   /api/auth/login        {email, password, remember}
//   POST   /api/auth/logout
//   GET    /api/auth/check        204 com sessão, 401 sem (usado pelo nginx)
//   POST   /api/auth/forgot-key   {email}  manda a chave para o email da conta
//   GET    /api/me                email, nome e chave da conta
//   POST   /api/me/send-key       manda a chave para o email da conta logada
//   GET    /api/jobs              envios da conta, mais novos primeiro
//   POST   /api/jobs              {items:[...]} entra na fila como "pending"; cada item é um anúncio
//                                 (criação direta) ou {kind:"upload"} com os CSVs da planilha
//   DELETE /api/jobs/:id
//   POST   /api/jobs/:id/retry
//   GET    /api/sheets            {sheets, deleted} da conta
//   PUT    /api/sheets/:id        grava a planilha inteira; 409 se a do servidor for mais nova
//   DELETE /api/sheets/:id
//   POST   /api/script/claim      (chave) pega os pendentes da conta, até 50 contas do Google Ads
//   POST   /api/script/report     (chave) {results:[{id, ok, error, details}]}
//   GET    /api/script/sent       (chave) envios que o script pegou e ainda não respondeu

import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import {FILES, readJson, writeJson, verifyPassword, newToken, sha256, sameSecret, normEmail,
  mailConfigured, sendMail, keyMail} from "./comum.mjs";

const PORT = +process.env.SNAPADS_PORT || 7002;
const SECURE_COOKIE = process.env.SNAPADS_INSECURE_COOKIE !== "1";   // só teste local em http desliga
const COOKIE = "snapads_sessao";
const MAX_BODY = 1 << 20, MAX_SHEET_BODY = 3 << 20;
const MAX_JOBS = 2000, MAX_SHEETS = 300, MAX_SHEET_ITEMS = 500, MAX_ACCOUNTS = 50;
const HOUR = 3600e3, DAY = 24 * HOUR;
// versão mínima do script da MCC; suba junto com VERSAO em google-ads/snapads-google-ads.js
// sempre que o script precisar entender algo novo que o app manda
const SCRIPT_MIN = 11;
const SESSION_SHORT = 12 * HOUR, SESSION_LONG = 30 * DAY;

/* ---------- Dados ---------- */
let jobs = readJson(FILES.jobs, {jobs:[]}).jobs || [];
let scripts = readJson(FILES.jobs, {}).scripts || {};   // por conta: versão e hora da última execução do script
let book = Object.assign({sheets:[], deleted:[]}, readJson(FILES.sheets, {}));
let sessions = readJson(FILES.sessions, {sessions:[]}).sessions || [];
const saveJobs = () => writeJson(FILES.jobs, {jobs, scripts});
const saveSheets = () => writeJson(FILES.sheets, book);
const saveSessions = () => writeJson(FILES.sessions, {sessions});
const now = () => new Date().toISOString();

// contas: o arquivo é escrito pelo comando snapads-conta; relê quando muda
let users = [], usersStamp = -1;
function loadUsers(){
  let st; try{ st = fs.statSync(FILES.users); }catch(e){ users = []; usersStamp = -1; return; }
  if(st.mtimeMs === usersStamp) return;
  users = readJson(FILES.users, {users:[]}).users || []; usersStamp = st.mtimeMs;
  adoptOrphans();
}
// o que existia antes das contas passa a ser da primeira conta criada
function adoptOrphans(){
  const first = users.slice().sort((a,b) => a.createdAt.localeCompare(b.createdAt))[0];
  if(!first) return;
  let changedJobs = false, changedSheets = false;
  jobs.forEach(j => { if(!j.owner){ j.owner = first.id; changedJobs = true; } });
  book.sheets.forEach(s => { if(!s.owner){ s.owner = first.id; changedSheets = true; } });
  book.deleted.forEach(d => { if(!d.owner){ d.owner = first.id; changedSheets = true; } });
  if(changedJobs) saveJobs();
  if(changedSheets) saveSheets();
}
loadUsers();
const userById = id => users.find(u => u.id === id);

/* ---------- Limite de tentativas ---------- */
const hits = new Map();
function limited(key, max, windowMs){
  const t = Date.now(), list = (hits.get(key) || []).filter(x => t - x < windowMs);
  hits.set(key, list);
  return list.length >= max;
}
const hit = key => hits.set(key, [...(hits.get(key) || []), Date.now()]);
setInterval(() => { const t = Date.now(); for(const [k, v] of hits){ if(!v.some(x => t - x < DAY)) hits.delete(k); } }, HOUR).unref();

/* ---------- Validação ---------- */
const BIDS = ["Maximize clicks", "Maximize Conversions", "Target CPA", "Maximize conversion value", "Target ROAS", "Manual CPC"];
// idiomas de segmentação de campanha do Google Ads (developers.google.com/google-ads/api/data/codes-formats#languages)
const CAMP_LANGS = ["ar","bn","bg","ca","zh_CN","zh_TW","hr","cs","da","nl","en","et","tl","fi","fr","de","el","gu","iw","hi","hu","is","id","it","ja","kn","ko",
  "lv","lt","ms","ml","mr","no","fa","pl","pt","pa","ro","ru","sr","sk","sl","es","sv","ta","te","th","tr","uk","ur","vi"];
const LANGS = ["en","pt","es","fr","de","it","nl","sv","da","fi","no","ja","zh_TW","iw","pl","sr","bs","hu","sl","sk","el","hr","cs","lt","ro","tr","tl","bg","ar"];
// cabeçalho "Tipos" do snippet estruturado, no idioma do anúncio (lista oficial do Google)
const SNIP_HEADERS = ["Types","Tipos","Typen","Tipi","Typer","Tyypit","タイプ","類型","סוגים"];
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
    snipHeader: SNIP_HEADERS.includes(it.snipHeader) ? it.snipHeader : "Types",
    keywords: list(it.keywords, 200, "Palavra-chave", (k,n) => {
      if(!k || typeof k !== "object") throw new Error(`${n}: formato inválido.`);
      if(!MATCH.includes(k.match)) throw new Error(`${n}: correspondência inválida.`);
      return {text: str(k.text, 80, n, {min:1}), match:k.match};
    }),
    create: null,
    // várias promoções por campanha; envios antigos mandavam uma só, em "promo"
    promos: list(it.promos != null ? it.promos : (it.promo ? [it.promo] : []), 10, "Promoção", x => cleanPromo(x)).filter(Boolean)
  };
  if(it.create){
    const c = it.create;
    if(!BIDS.includes(c.bid)) throw new Error("Lances: opção inválida.");
    // idiomas de quem vê: "all" (todos) ou vários, "pt,es", da lista de segmentação do Google Ads
    if(c.lang !== "all" && !(String(c.lang || "").split(",").every(x => CAMP_LANGS.includes(x)) && new Set(String(c.lang).split(",")).size === String(c.lang).split(",").length))
      throw new Error("Idioma da campanha inválido.");
    // "US", vários "US,UK" ou "WW" = mundo todo
    if(!/^(WW|[A-Z]{2}(,[A-Z]{2}){0,49})$/.test(c.country || "")) throw new Error("País inválido.");
    // países excluídos (exclusão de local do Google Ads): vazio ou "AR,BR", nunca um país incluído
    const exclude = String(c.exclude || "");
    if(!/^([A-Z]{2}(,[A-Z]{2}){0,199})?$/.test(exclude)) throw new Error("Países excluídos: valor inválido.");
    if(exclude && exclude.split(",").some(x => c.country.split(",").includes(x))) throw new Error("Um país não pode ser incluído e excluído ao mesmo tempo.");
    out.create = {budget: num(c.budget, 0.01, 1e6, "Orçamento"), bid: c.bid, lang: c.lang, country: c.country, exclude,
      cpc: c.cpc === "" || c.cpc == null ? null : num(c.cpc, 0.01, 1e4, "CPC máximo"),
      cpa: c.bid === "Target CPA" ? num(c.cpa, 0.01, 1e6, "CPA desejado") : null,
      roas: c.bid === "Target ROAS" ? num(c.roas, 1, 1e6, "ROAS desejado (%)") : null,
      status: c.status === "ENABLED" ? "ENABLED" : "PAUSED"};
  }
  return out;
}
// envio da planilha pronta: o app monta os CSVs e o script aplica no upload em massa da conta
const FILE_SLUGS = ["campanhas","localizacao","exclusoes","grupos","anuncios","sitelinks","callouts","snippets"];
function cleanUpload(it){
  const account = str(it.account, 12, "Conta", {min:1}).replace(/-/g, "");
  if(!/^\d{10}$/.test(account)) throw new Error("Conta: use o ID de 10 dígitos, como 123-456-7890.");
  const files = list(it.files, 10, "Arquivo", (f, n) => {
    if(!f || typeof f !== "object") throw new Error(`${n}: formato inválido.`);
    if(!FILE_SLUGS.includes(f.slug)) throw new Error(`${n}: tipo desconhecido.`);
    const head = list(f.head, 60, `${n} (colunas)`, (x, c) => str(x, 100, c, {min:1}), {min:1});
    const rows = list(f.rows, 3000, `${n} (linhas)`, (r, c) => {
      if(!Array.isArray(r) || r.length !== head.length) throw new Error(`${c}: número de colunas diferente do cabeçalho.`);
      return r.map(x => str(String(x ?? ""), 2048, c));
    }, {min:1});
    return {slug:f.slug, label:str(f.label || f.slug, 40, `${n} (nome)`), head, rows};
  }, {min:1});
  return {kind:"upload", account: account.replace(/^(\d{3})(\d{3})(\d{4})$/, "$1-$2-$3"),
    sheet: str(it.sheet || "", 100, "Planilha"), apply: it.apply !== false, files,
    // "Enviar tudo" junta várias planilhas num envio; cada uma mostra o envio no histórico dela
    sheets: list(it.sheets, MAX_SHEETS, "Planilhas", (x, n) => str(x, 80, n, {min:1})),
    promos: list(it.promos, 1000, "Promoção", (x, n) => {
      if(!x || typeof x !== "object") throw new Error(`${n}: formato inválido.`);
      if(!/^https?:\/\//i.test(x.url || "")) throw new Error(`${n}: URL inválida.`);
      return {campaign: str(x.campaign, 255, `${n} (campanha)`, {min:1}), url: str(x.url, 2048, `${n} (URL)`), promo: cleanPromo(x.promo)};
    }),
    ads: Math.max(0, Math.min(1000, parseInt(it.ads, 10) || 0))};
}
// promoção da campanha (recurso de promoção do Google Ads)
const PROMO_TYPES = ["PERCENT","UPTO_PERCENT","MONEY","UPTO_MONEY"], PROMO_DETAILS = ["NONE","ORDERS_OVER","CODE"];
const OCCASIONS = ["NEW_YEARS","VALENTINES_DAY","CARNIVAL","WOMENS_DAY","EASTER","MOTHERS_DAY","FATHERS_DAY","BACK_TO_SCHOOL","INDEPENDENCE_DAY",
  "HALLOWEEN","BLACK_FRIDAY","CYBER_MONDAY","CHRISTMAS","BOXING_DAY","END_OF_SEASON","SPRING_SALE","SUMMER_SALE","FALL_SALE","WINTER_SALE"];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function cleanPromo(p){
  if(p == null) return null;
  if(typeof p !== "object") throw new Error("Promoção: formato inválido.");
  if(!PROMO_TYPES.includes(p.type)) throw new Error("Promoção: tipo inválido.");
  if(!PROMO_DETAILS.includes(p.details)) throw new Error("Promoção: detalhes inválidos.");
  if(p.occasion && !OCCASIONS.includes(p.occasion)) throw new Error("Promoção: ocasião inválida.");
  const money = p.type === "MONEY" || p.type === "UPTO_MONEY", needCur = money || p.details === "ORDERS_OVER";
  if(needCur && !/^[A-Z]{3}$/.test(p.currency || "")) throw new Error("Promoção: moeda inválida.");
  if(!LANGS.includes(p.lang)) throw new Error("Promoção: idioma inválido.");
  for(const k of ["start","end"]) if(p[k] && !DAY_RE.test(p[k])) throw new Error("Promoção: data inválida.");
  return {type:p.type, details:p.details, occasion:p.occasion || "", lang:p.lang,
    value: num(p.value, 0.01, money ? 1e7 : 100, "Desconto da promoção"),
    currency: needCur ? p.currency : "", item: str(p.item, 20, "Item da promoção", {min:1}),
    over: p.details === "ORDERS_OVER" ? num(p.over, 0.01, 1e7, "Pedidos acima de") : null,
    code: p.details === "CODE" ? str(p.code, 15, "Código promocional", {min:1}) : "",
    start: p.start || "", end: p.end || ""};
}
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
function cleanSheet(id, b, owner){
  if(!b || typeof b !== "object") throw new Error("Planilha inválida.");
  if(!ISO.test(b.createdAt || "") || !ISO.test(b.updatedAt || "")) throw new Error("Planilha sem data válida.");
  if(!Array.isArray(b.items) || b.items.length > MAX_SHEET_ITEMS) throw new Error(`Uma planilha guarda até ${MAX_SHEET_ITEMS} anúncios.`);
  if(b.items.some(i => !i || typeof i !== "object" || Array.isArray(i) || !Array.isArray(i.headlines) || typeof i.campaign !== "string"))
    throw new Error("Anúncio da planilha em formato inválido.");
  return {id, owner, name:str(b.name, 80, "Nome da planilha", {min:1}), createdAt:b.createdAt, updatedAt:b.updatedAt, items:b.items};
}

/* ---------- HTTP ---------- */
function send(res, code, body, headers = {}){
  const s = body == null ? "" : JSON.stringify(body);
  res.writeHead(code, {"Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store", "Content-Length":Buffer.byteLength(s), ...headers});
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
const clientIp = req => String(req.headers["x-real-ip"] || req.socket.remoteAddress || "");
function cookieToken(req){
  const m = String(req.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`));
  return m ? m[1] : null;
}
function sessionCookie(token, remember){
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${SECURE_COOKIE ? "; Secure" : ""}${remember ? `; Max-Age=${SESSION_LONG / 1000}` : ""}`;
}
const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax${SECURE_COOKIE ? "; Secure" : ""}; Max-Age=0`;

let sessionsDirty = false;
setInterval(() => { if(sessionsDirty){ sessionsDirty = false; saveSessions(); } }, 60e3).unref();
function currentSession(req){
  loadUsers();
  const token = cookieToken(req);
  if(!token) return null;
  const hash = sha256(token), t = Date.now();
  const s = sessions.find(x => x.hash === hash);
  if(!s) return null;
  const user = userById(s.userId);
  if(!user || Date.parse(s.expiresAt) < t || (user.sessionsValidAfter && s.createdAt < user.sessionsValidAfter)){
    sessions = sessions.filter(x => x !== s); saveSessions();
    return null;
  }
  // a sessão se renova enquanto a pessoa usa; grava no disco no máximo de minuto em minuto
  const next = new Date(t + (s.remember ? SESSION_LONG : SESSION_SHORT)).toISOString();
  if(Date.parse(next) - Date.parse(s.expiresAt) > 60e3){ s.expiresAt = next; sessionsDirty = true; }
  return {session:s, user};
}
function keyOwner(req){
  loadUsers();
  const key = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if(key.length < 24) return null;
  let found = null;
  for(const u of users) if(sameSecret(key, u.key || "")) found = u;   // percorre todas: o tempo não revela a posição
  return found;
}
const me = u => ({id:u.id, email:u.email, name:u.name || "", key:u.key, mail:mailConfigured(),
  script: scripts[u.id] ? {...scripts[u.id], min:SCRIPT_MIN} : {versao:null, at:null, min:SCRIPT_MIN}});
const pub = j => ({id:j.id, status:j.status, createdAt:j.createdAt, updatedAt:j.updatedAt, sentAt:j.sentAt || null,
  error:j.error || null, details:j.details || null, item:j.item});

async function route(req, res){
  const url = new URL(req.url, "http://x");
  const p = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "");
  const m = req.method, ip = clientIp(req);
  let mm;

  /* --- sem login --- */
  if(m === "POST" && p === "/auth/login"){
    const body = await readBody(req);
    const email = normEmail(body.email);
    if(limited("login-ip:" + ip, 20, 15 * 60e3) || limited("login-mail:" + email, 8, 15 * 60e3))
      return send(res, 429, {error:"Muitas tentativas. Espere 15 minutos e tente de novo."});
    loadUsers();
    const user = users.find(u => u.email === email);
    const ok = await verifyPassword(String(body.password || ""), user && user.password);
    if(!user || !ok){
      hit("login-ip:" + ip); hit("login-mail:" + email);
      return send(res, 401, {error:"Email ou senha incorretos."});
    }
    const token = newToken(), remember = !!body.remember, t = Date.now();
    sessions = sessions.filter(s => Date.parse(s.expiresAt) > t);
    sessions.push({hash:sha256(token), userId:user.id, remember, createdAt:new Date(t).toISOString(),
      expiresAt:new Date(t + (remember ? SESSION_LONG : SESSION_SHORT)).toISOString(), ip, agent:String(req.headers["user-agent"] || "").slice(0, 200)});
    saveSessions();
    return send(res, 200, {user:me(user)}, {"Set-Cookie":sessionCookie(token, remember)});
  }
  if(m === "POST" && p === "/auth/logout"){
    const token = cookieToken(req);
    if(token){ const h = sha256(token); sessions = sessions.filter(s => s.hash !== h); saveSessions(); }
    return send(res, 200, {ok:true}, {"Set-Cookie":clearCookie()});
  }
  if(m === "GET" && p === "/auth/check"){
    return currentSession(req) ? send(res, 204, null) : send(res, 401, null);
  }
  if(m === "POST" && p === "/auth/forgot-key"){
    const body = await readBody(req);
    const email = normEmail(body.email);
    if(!mailConfigured()) return send(res, 503, {error:"O envio de email ainda não foi configurado. Fale com quem administra o SnapADS."});
    if(limited("forgot-ip:" + ip, 10, HOUR) || limited("forgot-mail:" + email, 3, HOUR))
      return send(res, 429, {error:"Muitos pedidos. Tente de novo em 1 hora."});
    hit("forgot-ip:" + ip); hit("forgot-mail:" + email);
    loadUsers();
    const user = users.find(u => u.email === email);
    // a resposta é a mesma com ou sem conta: não dá para descobrir quais emails existem
    if(user) sendMail(keyMail(user)).catch(e => console.error("email da chave:", e.message));
    return send(res, 200, {ok:true, message:"Se esse email tem conta no SnapADS, a chave chega em alguns minutos. Confira também o spam."});
  }

  /* --- script do Google Ads (chave da conta) --- */
  if(p.startsWith("/script/")){
    const owner = keyOwner(req);
    if(!owner) return send(res, 401, {error:"Chave inválida."});
    if(m === "POST" && p === "/script/claim"){
      // script antigo não entende tudo o que o app manda: não pega nada e o log da MCC diz o que fazer
      const versao = parseInt((await readBody(req)).versao, 10) || 0;
      scripts[owner.id] = {versao, at:now()};
      if(versao < SCRIPT_MIN){
        saveJobs();
        return send(res, 426, {error:"O script instalado na MCC está desatualizado. No SnapADS, aba Planilhas › Sua conta, clique em Copiar script do Google Ads e substitua o código deste script. Os envios continuam na fila e saem na próxima execução."});
      }
      // pega pendentes na ordem de chegada, sem passar de 50 contas por execução
      const accounts = new Set(), picked = [];
      for(const j of jobs.filter(j => j.owner === owner.id && j.status === "pending").sort((a,b) => a.createdAt.localeCompare(b.createdAt))){
        if(!accounts.has(j.item.account) && accounts.size >= MAX_ACCOUNTS) continue;
        accounts.add(j.item.account); picked.push(j);
      }
      const t = now();
      picked.forEach(j => Object.assign(j, {status:"sent", sentAt:t, updatedAt:t}));
      if(picked.length) saveJobs();
      return send(res, 200, {jobs: picked.map(j => ({id:j.id, item:j.item}))});
    }
    if(m === "POST" && p === "/script/report"){
      const body = await readBody(req);
      const results = Array.isArray(body.results) ? body.results : [];
      let n = 0; const t = now();
      for(const r of results){
        const j = jobs.find(j => j.id === r?.id && j.owner === owner.id);
        if(!j || j.status !== "sent") continue;
        Object.assign(j, r.ok
          ? {status:"done", error:null, details: r.details && typeof r.details === "object" ? r.details : null, updatedAt:t}
          : {status:"error", error:String(r.error || "Erro sem detalhe.").slice(0, 2000), details:null, updatedAt:t});
        n++;
      }
      if(n) saveJobs();
      return send(res, 200, {updated:n});
    }
    if(m === "GET" && p === "/script/sent")
      return send(res, 200, {jobs: jobs.filter(j => j.owner === owner.id && j.status === "sent").map(pub)});
    return send(res, 404, {error:"Rota não encontrada."});
  }

  /* --- site (sessão) --- */
  const auth = currentSession(req);
  if(!auth){
    // script antigo, instalado antes das contas, lê GET /api/jobs com a chave
    const owner = m === "GET" && p === "/jobs" ? keyOwner(req) : null;
    if(owner) return send(res, 200, {jobs: jobs.filter(j => j.owner === owner.id).map(pub)});
    return send(res, 401, {error:"Sua sessão acabou. Entre de novo."});
  }
  // só o próprio site manda esse cabeçalho: bloqueia pedidos forjados por outras páginas
  if(m !== "GET" && req.headers["x-snapads"] !== "1") return send(res, 403, {error:"Pedido recusado."});
  const user = auth.user;

  if(m === "GET" && p === "/me") return send(res, 200, {user:me(user)});
  if(m === "POST" && p === "/me/send-key"){
    if(!mailConfigured()) return send(res, 503, {error:"O envio de email ainda não foi configurado."});
    if(limited("sendkey:" + user.id, 3, HOUR)) return send(res, 429, {error:"Você já pediu a chave algumas vezes. Tente de novo em 1 hora."});
    hit("sendkey:" + user.id);
    try{ await sendMail(keyMail(user)); }catch(e){ console.error("email da chave:", e.message); return send(res, 502, {error:"Não consegui mandar o email agora. Tente de novo mais tarde."}); }
    return send(res, 200, {ok:true, message:`Chave enviada para ${user.email}.`});
  }

  const mine = jobs.filter(j => j.owner === user.id);
  if(m === "GET" && p === "/jobs")
    return send(res, 200, {jobs: mine.slice().sort((a,b) => b.createdAt.localeCompare(a.createdAt)).map(pub)});
  if(m === "POST" && p === "/jobs"){
    const body = await readBody(req, MAX_SHEET_BODY);
    const items = Array.isArray(body.items) ? body.items : [];
    if(!items.length) return send(res, 400, {error:"Nenhum anúncio enviado."});
    if(items.length > 100) return send(res, 400, {error:"Máximo de 100 anúncios por envio."});
    let clean;
    try{ clean = items.map((it, i) => { try{ return it && it.kind === "upload" ? cleanUpload(it) : cleanItem(it); }catch(e){ throw new Error(`${it && it.kind === "upload" ? "Planilha" : "Anúncio"} ${i+1}: ${e.message}`); } }); }
    catch(e){ return send(res, 400, {error:e.message}); }
    const t = now();
    const added = clean.map(item => ({id:crypto.randomUUID(), owner:user.id, status:"pending", createdAt:t, updatedAt:t, item}));
    jobs.push(...added);
    if(jobs.length > MAX_JOBS){
      // histórico: saem primeiro os mais antigos já concluídos
      const done = jobs.filter(j => j.status === "done" || j.status === "error").sort((a,b) => a.updatedAt.localeCompare(b.updatedAt));
      const drop = new Set(done.slice(0, jobs.length - MAX_JOBS).map(j => j.id));
      jobs = jobs.filter(j => !drop.has(j.id));
    }
    saveJobs();
    return send(res, 201, {jobs: added.map(pub)});
  }
  if(m === "DELETE" && (mm = p.match(/^\/jobs\/([\w-]+)$/))){
    const j = mine.find(j => j.id === mm[1]);
    if(!j) return send(res, 404, {error:"Envio não encontrado."});
    jobs = jobs.filter(x => x !== j); saveJobs();
    return send(res, 200, {ok:true});
  }
  if(m === "POST" && (mm = p.match(/^\/jobs\/([\w-]+)\/retry$/))){
    const j = mine.find(j => j.id === mm[1]);
    if(!j) return send(res, 404, {error:"Envio não encontrado."});
    if(j.status === "pending" || j.status === "done") return send(res, 409, {error:"Esse envio não precisa de nova tentativa."});
    Object.assign(j, {status:"pending", error:null, details:null, sentAt:null, updatedAt:now()});
    saveJobs(); return send(res, 200, {job:pub(j)});
  }

  if(m === "GET" && p === "/sheets")
    return send(res, 200, {sheets: book.sheets.filter(s => s.owner === user.id).map(({owner, ...s}) => s),
      deleted: book.deleted.filter(d => d.owner === user.id).map(d => d.id)});
  if(m === "PUT" && (mm = p.match(/^\/sheets\/([\w-]{1,40})$/))){
    let sheet;
    try{ sheet = cleanSheet(mm[1], await readBody(req, MAX_SHEET_BODY), user.id); }
    catch(e){ if(e.code) throw e; return send(res, 400, {error:e.message}); }
    if(book.deleted.some(d => d.id === sheet.id)) return send(res, 410, {error:"Essa planilha foi excluída."});
    const i = book.sheets.findIndex(x => x.id === sheet.id);
    if(i >= 0 && book.sheets[i].owner !== user.id) return send(res, 409, {error:"Esse identificador de planilha já está em uso."});
    // dois navegadores mexendo na mesma planilha: vale a mudança mais recente
    if(i >= 0 && book.sheets[i].updatedAt > sheet.updatedAt){ const {owner, ...s} = book.sheets[i]; return send(res, 409, {error:"Há uma versão mais nova no servidor.", sheet:s}); }
    if(i < 0 && book.sheets.filter(s => s.owner === user.id).length >= MAX_SHEETS) return send(res, 400, {error:`Limite de ${MAX_SHEETS} planilhas. Exclua alguma antiga.`});
    if(i >= 0) book.sheets[i] = sheet; else book.sheets.push(sheet);
    saveSheets(); return send(res, 200, {ok:true, updatedAt:sheet.updatedAt});
  }
  if(m === "DELETE" && (mm = p.match(/^\/sheets\/([\w-]{1,40})$/))){
    const s = book.sheets.find(x => x.id === mm[1]);
    if(s && s.owner !== user.id) return send(res, 404, {error:"Planilha não encontrada."});
    book.sheets = book.sheets.filter(x => x !== s);
    if(!book.deleted.some(d => d.id === mm[1])) book.deleted.push({id:mm[1], owner:user.id, at:now()});
    book.deleted = book.deleted.slice(-5000);
    saveSheets(); return send(res, 200, {ok:true});
  }

  return send(res, 404, {error:"Rota não encontrada."});
}

http.createServer((req, res) => {
  route(req, res).catch(e => {
    const known = typeof e.code === "number" && e.code >= 400 && e.code < 500;
    if(!known) console.error(e);
    send(res, known ? e.code : 500, {error: known ? e.message : "Erro interno."});
  });
}).listen(PORT, "127.0.0.1", () => console.log(`SnapADS em 127.0.0.1:${PORT} · ${users.length} conta(s) · email ${mailConfigured() ? "configurado" : "não configurado"}`));
