// Contas do SnapADS. Não há cadastro pelo site: quem cria conta é quem administra o servidor.
//
//   snapads-conta adicionar email@exemplo.com "Nome"   cria a conta e manda senha e chave por email
//   snapads-conta senha email@exemplo.com               gera senha nova, manda por email e derruba as sessões abertas
//   snapads-conta chave email@exemplo.com               manda a chave de novo por email
//   snapads-conta listar
//   snapads-conta remover email@exemplo.com
//
// --mostrar imprime a senha no terminal (também acontece sozinho quando o email não está configurado).
// --senha-stdin usa a senha lida da entrada padrão em vez de gerar uma:
//   printf '%s' 'a senha' | snapads-conta adicionar email@exemplo.com --senha-stdin
// A senha nunca é gravada: fica só o hash scrypt, com sal próprio por conta.
import fs from "node:fs";
import crypto from "node:crypto";
import {FILES, DATA_DIR, readJson, writeJson, hashPassword, newKey, newPassword, normEmail, validEmail,
  mailConfigured, sendMail, keyMail, welcomeMail} from "./comum.mjs";

const args = process.argv.slice(2);
const show = args.includes("--mostrar"), fromStdin = args.includes("--senha-stdin");
const [cmd, emailArg, ...rest] = args.filter(a => !a.startsWith("--"));
function givenPassword(){
  if(!fromStdin) return null;
  const pw = fs.readFileSync(0, "utf8").replace(/\r?\n$/, "");
  if(pw.length < 10) die("A senha precisa de pelo menos 10 caracteres.");
  return pw;
}
const say = s => console.log(s);
const die = s => { console.error(s); process.exit(1); };

const db = readJson(FILES.users, {users:[]});
function save(){
  writeJson(FILES.users, db, 0o600);
  // o serviço roda com usuário próprio do systemd: o arquivo precisa ser dele para ele ler
  try{ const st = fs.statSync(DATA_DIR); fs.chownSync(FILES.users, st.uid, st.gid); }catch(e){}
}
const find = email => db.users.find(u => u.email === normEmail(email));

async function deliver(mail, password, what){
  if(fromStdin) password = null;   // quem definiu a senha já sabe qual é: não imprime
  if(mailConfigured()){
    try{ await sendMail(mail); say(`✓ ${what} enviado para ${mail.to}.`); }
    catch(e){ say(`! Não consegui mandar o email: ${e.message}`); if(password) say(`  Senha: ${password}`); return; }
  }else say("! Email ainda não configurado (SMTP_* em /etc/snapads/fila.env).");
  if(password && (show || !mailConfigured())) say(`  Senha: ${password}`);
}

switch(cmd){
  case "adicionar": {
    const email = normEmail(emailArg);
    if(!validEmail(email)) die("Uso: snapads-conta adicionar email@exemplo.com \"Nome\"");
    if(find(email)) die(`Já existe conta para ${email}.`);
    const password = givenPassword() || newPassword();
    // a primeira conta herda a chave que já estava em uso, para o script instalado continuar funcionando
    const inherited = !db.users.length && process.env.SNAPADS_KEY && process.env.SNAPADS_KEY.length >= 24;
    const user = {id:crypto.randomUUID(), email, name:rest.join(" ").trim(), password:hashPassword(password),
      key: inherited ? process.env.SNAPADS_KEY : newKey(), createdAt:new Date().toISOString(), sessionsValidAfter:null};
    db.users.push(user); save();
    say(`✓ Conta criada: ${email}${inherited ? " (com a chave que já estava em uso)" : ""}.`);
    if(db.users.length === 1) say("  É a primeira conta: planilhas e envios que já existiam passam a ser dela.");
    await deliver(welcomeMail(user, fromStdin ? null : password), password, "Acesso");
    break;
  }
  case "senha": {
    const user = find(emailArg) || die(`Não existe conta para ${emailArg}.`);
    const password = givenPassword() || newPassword();
    user.password = hashPassword(password);
    user.sessionsValidAfter = new Date().toISOString();   // quem estava logado precisa entrar de novo
    save();
    say(`✓ Senha nova para ${user.email}. Sessões abertas foram encerradas.`);
    await deliver(welcomeMail(user, fromStdin ? null : password), password, "Acesso");
    break;
  }
  case "chave": {
    const user = find(emailArg) || die(`Não existe conta para ${emailArg}.`);
    if(!mailConfigured()){ say("! Email ainda não configurado."); if(show) say(`  Chave: ${user.key}`); break; }
    await sendMail(keyMail(user)); say(`✓ Chave enviada para ${user.email}.`);
    break;
  }
  case "listar":
    if(!db.users.length) say("Nenhuma conta.");
    db.users.forEach(u => say(`${u.email}${u.name ? "  (" + u.name + ")" : ""}  criada ${u.createdAt.slice(0, 10)}`));
    break;
  case "remover": {
    const user = find(emailArg) || die(`Não existe conta para ${emailArg}.`);
    db.users = db.users.filter(u => u !== user); save();
    say(`✓ Conta ${user.email} removida. As planilhas dela continuam guardadas no servidor, sem acesso.`);
    break;
  }
  default:
    say(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").filter(l => l.startsWith("//")).map(l => l.slice(3)).join("\n"));
}
