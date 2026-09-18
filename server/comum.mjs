// Partes usadas pelo servidor (fila.mjs) e pelo comando de contas (contas.mjs).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import os from "node:os";

export const DATA_DIR = process.env.SNAPADS_DATA_DIR || process.env.STATE_DIRECTORY || ".";
export const FILES = {
  jobs: path.join(DATA_DIR, "fila.json"),
  sheets: path.join(DATA_DIR, "planilhas.json"),
  users: path.join(DATA_DIR, "contas.json"),      // escrito só pelo comando snapads-conta
  sessions: path.join(DATA_DIR, "sessoes.json")   // escrito só pelo servidor
};

export function readJson(file, fallback){
  try{ return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch(e){ if(e.code === "ENOENT") return fallback; throw e; }
}
// grava num temporário e renomeia: uma queda no meio não corrompe o arquivo
export function writeJson(file, data, mode = 0o600){
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data), {mode});
  fs.renameSync(tmp, file);
}

/* ---------- Senhas e chaves ---------- */
const SCRYPT = {N:16384, r:8, p:1, maxmem:64 * 1024 * 1024};
export function hashPassword(password){
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, SCRYPT);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}
export function verifyPassword(password, stored){
  return new Promise(ok => {
    const [kind, salt, hash] = String(stored || "").split("$");
    // conta inexistente também gasta o tempo de um scrypt, para não revelar quais emails existem
    const saltBuf = kind === "scrypt" ? Buffer.from(salt, "base64") : crypto.randomBytes(16);
    const want = kind === "scrypt" ? Buffer.from(hash, "base64") : crypto.randomBytes(64);
    crypto.scrypt(String(password), saltBuf, 64, SCRYPT, (err, got) => ok(!err && kind === "scrypt" && got.length === want.length && crypto.timingSafeEqual(got, want)));
  });
}
export const newKey = () => crypto.randomBytes(24).toString("hex");
export const newToken = () => crypto.randomBytes(32).toString("base64url");
export const sha256 = s => crypto.createHash("sha256").update(String(s)).digest("hex");
// compara textos sem vazar pelo tempo quanto deles bate
export function sameSecret(a, b){
  const x = Buffer.from(sha256(a)), y = Buffer.from(sha256(b));
  return crypto.timingSafeEqual(x, y);
}
// senha legível: sem 0/O, 1/l/I
export function newPassword(len = 14){
  const abc = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(len);
  return Array.from(bytes, b => abc[b % abc.length]).join("");
}
export const normEmail = e => String(e || "").trim().toLowerCase();
export const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;

/* ---------- Email (SMTP, sem dependências) ----------
   SMTP_HOST, SMTP_PORT (465 = TLS direto, 587 = STARTTLS), SMTP_USER, SMTP_PASS, SMTP_FROM.
   SMTP_TLS=off só para teste local. */
export const mailConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_FROM);

export function sendMail({to, subject, text}){
  const host = process.env.SMTP_HOST, port = +process.env.SMTP_PORT || 587;
  const user = process.env.SMTP_USER || "", pass = process.env.SMTP_PASS || "";
  const from = process.env.SMTP_FROM, fromAddr = (from.match(/<([^>]+)>/) || [, from])[1];
  const plain = process.env.SMTP_TLS === "off";
  if(!mailConfigured()) return Promise.reject(new Error("Envio de email não configurado."));

  const b64 = s => Buffer.from(s, "utf8").toString("base64");
  const body = b64(text).replace(/.{1,76}/g, "$&\r\n");
  const message = [
    `From: ${from}`, `To: ${to}`, `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${new Date().toUTCString()}`, `Message-ID: <${crypto.randomUUID()}@${fromAddr.split("@")[1] || "snapads"}>`,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", body
  ].join("\r\n");

  return new Promise((resolve, reject) => {
    let sock, buf = "", waiting = null;
    const fail = e => { try{ sock && sock.destroy(); }catch(_){ } reject(e instanceof Error ? e : new Error(String(e))); };
    const timer = setTimeout(() => fail(new Error("O servidor de email não respondeu.")), 20000);
    // uma resposta termina na primeira linha "123 texto" (as anteriores vêm como "123-texto")
    const deliver = () => {
      if(!waiting) return;
      const m = buf.match(/(?:^|\r\n)\d{3} [^\r\n]*\r\n/);
      if(!m) return;
      const end = m.index + m[0].length, reply = buf.slice(0, end);
      buf = buf.slice(end);
      const w = waiting; waiting = null; w(reply);
    };
    const onData = d => { buf += d.toString("utf8"); deliver(); };
    const read = () => new Promise(r => { waiting = r; deliver(); });
    const cmd = async (line, ok = /^[23]/) => {
      if(line != null) sock.write(line + "\r\n");
      const r = await read();
      if(!ok.test(r)) throw new Error(`SMTP recusou "${String(line || "conexão").split(" ")[0]}": ${r.trim().split("\r\n").pop()}`);
      return r;
    };
    const attach = s => { sock = s; sock.on("data", onData); sock.on("error", fail); };
    const run = async () => {
      const name = os.hostname() || "snapads";
      await cmd(null);
      let ehlo = await cmd(`EHLO ${name}`);
      if(!plain && port !== 465){
        await cmd("STARTTLS");
        sock.removeListener("data", onData);
        await new Promise((ok, no) => { const t = tls.connect({socket:sock, servername:host}, ok); t.on("error", no); attach(t); });
        ehlo = await cmd(`EHLO ${name}`);
      }
      if(user){
        if(/AUTH[^\r\n]*PLAIN/i.test(ehlo)) await cmd(`AUTH PLAIN ${b64("\0" + user + "\0" + pass)}`);
        else { await cmd("AUTH LOGIN"); await cmd(b64(user)); await cmd(b64(pass)); }
      }
      await cmd(`MAIL FROM:<${fromAddr}>`);
      await cmd(`RCPT TO:<${to}>`);
      await cmd("DATA", /^354/);
      await cmd(message + "\r\n.");
      sock.write("QUIT\r\n"); sock.end();
      clearTimeout(timer); resolve();
    };
    const onConnect = () => run().catch(e => { clearTimeout(timer); fail(e); });
    if(!plain && port === 465){ attach(tls.connect({host, port, servername:host}, onConnect)); }
    else attach(net.connect({host, port}, onConnect));
  });
}

export const SITE = process.env.SNAPADS_SITE || "https://snapads.108-174-151-220.sslip.io";
export function keyMail(user){
  return {to:user.email, subject:"Sua chave do SnapADS",
    text:`Olá${user.name ? ", " + user.name : ""}.\n\nSua chave do SnapADS é:\n\n${user.key}\n\nEla liga o SnapADS ao script instalado na sua MCC do Google Ads. No app, a chave já fica salva na sua conta: você só precisa dela se for instalar o script à mão.\n\nSe você não pediu este email, pode ignorar.\n\n${SITE}\n`};
}
export function welcomeMail(user, password){
  return {to:user.email, subject:"Seu acesso ao SnapADS",
    text:`Olá${user.name ? ", " + user.name : ""}.\n\nSua conta no SnapADS foi criada.\n\nEndereço: ${SITE}/entrar\nEmail: ${user.email}\nSenha: ${password || "a que foi combinada com você"}\n\nSua chave do SnapADS (para o script do Google Ads): ${user.key}\n\nGuarde este email. Se esquecer a chave, use "Esqueci minha chave" na tela de login.\n`};
}
