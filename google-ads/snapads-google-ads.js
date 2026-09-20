/**
 * SnapADS › Google Ads (script de MCC)
 *
 * Busca na fila do SnapADS o que o app mandou e aplica na conta indicada. São dois modos:
 *
 *   Criação direta  — cria orçamento, campanha (pausada ou ativa, conforme você escolheu,
 *                     só Pesquisa Google, com país e idioma), grupo, palavras-chave,
 *                     anúncio responsivo, sitelinks, callouts e snippets.
 *   Planilha        — aplica os CSVs montados pelo SnapADS no upload em massa da conta,
 *                     um arquivo por tipo, na ordem (campanhas, localização, grupos,
 *                     anúncios, sitelinks, callouts, snippets).
 *
 * No fim, devolve o resultado para o app.
 *
 * Instalação: conta administradora (MCC) › Ferramentas › Ações em massa › Scripts ›
 * novo script › cole este arquivo › Autorizar › Executar. Depois, em Frequência,
 * escolha "A cada hora".
 *
 * Cada anúncio vai numa única operação: se qualquer parte falhar, nada daquele
 * anúncio é criado e o erro aparece no app.
 */
var SNAPADS = {
  url: '__SNAPADS_URL__',
  key: '__SNAPADS_KEY__'
};

// o upload em massa do Google processa cada arquivo em segundo plano; esperar um pouco entre
// eles reduz a chance de o grupo chegar antes da campanha
var ESPERA_ENTRE_ARQUIVOS = 15;   // segundos

var BIDS = {
  'Maximize clicks': function(c){ c.targetSpend = {}; },
  'Maximize Conversions': function(c){ c.maximizeConversions = {}; },
  'Manual CPC': function(c){ c.manualCpc = {}; }
};

function main(){
  var jobs = api('/script/claim', {}).jobs;
  if(!jobs.length){ Logger.log('Fila vazia.'); return; }
  Logger.log(jobs.length + ' anúncio(s) na fila.');

  var byAccount = {};
  jobs.forEach(function(j){ (byAccount[j.item.account] = byAccount[j.item.account] || []).push(j); });

  // contas que esta MCC enxerga; o resto volta como erro na hora
  var found = {}, it = AdsManagerApp.accounts().withIds(Object.keys(byAccount)).get();
  while(it.hasNext()) found[it.next().getCustomerId()] = true;
  var missing = [];
  Object.keys(byAccount).forEach(function(id){
    if(found[id]) return;
    byAccount[id].forEach(function(j){ missing.push({id:j.id, ok:false, error:'A conta ' + id + ' não está nesta MCC (ou o ID está errado).'}); });
    delete byAccount[id];
  });
  if(missing.length) api('/script/report', {results:missing});

  var ids = Object.keys(byAccount);
  if(!ids.length) return;
  AdsManagerApp.accounts().withIds(ids).executeInParallel('processAccount', 'finish', JSON.stringify(byAccount));
}

// roda dentro de cada conta, em paralelo
function processAccount(input){
  var cid = AdsApp.currentAccount().getCustomerId();
  var jobs = JSON.parse(input)[cid] || [];
  return JSON.stringify(jobs.map(function(j){
    try{ return {id:j.id, ok:true, details: j.item.kind === "upload" ? upload(j.item) : create(j.item)}; }
    catch(e){ return {id:j.id, ok:false, error:String(e && e.message || e)}; }
  }));
}

// volta para a MCC com o resultado de todas as contas
function finish(results){
  var out = [], failed = [];
  results.forEach(function(r){
    if(r.getStatus() === 'OK') out = out.concat(JSON.parse(r.getReturnValue() || '[]'));
    else{
      Logger.log('Conta ' + r.getCustomerId() + ': ' + r.getStatus() + ' ' + r.getError());
      failed.push({account:r.getCustomerId(), error:r.getError()});
    }
  });
  if(failed.length) out = out.concat(failedFromAccounts(failed));
  if(out.length) api('/script/report', {results:out});
  Logger.log(out.filter(function(x){ return x.ok; }).length + ' criado(s), ' + out.filter(function(x){ return !x.ok; }).length + ' com erro.');
}

// a conta caiu no meio (tempo esgotado, erro do Google): parte pode ter sido criada,
// então vira erro e não repete sozinho. Pergunta à fila o que estava com essas contas.
function failedFromAccounts(failed){
  var sent = api('/script/sent', null, 'get').jobs;
  var out = [];
  failed.forEach(function(f){
    sent.filter(function(j){ return j.item.account === f.account; }).forEach(function(j){
      out.push({id:j.id, ok:false, error:'A execução nessa conta falhou (' + (f.error || 'sem detalhe') + '). Confira na conta se algo foi criado antes de tentar de novo.'});
    });
  });
  return out;
}

/* ---------- Planilha: upload em massa ---------- */
function upload(item){
  var feitos = [];
  for(var i = 0; i < item.files.length; i++){
    var f = item.files[i];
    if(i && item.apply) Utilities.sleep(ESPERA_ENTRE_ARQUIVOS * 1000);
    var up = AdsApp.bulkUploads().newCsvUpload(f.head, {moneyInMicros:false});
    up.forCampaignManagement();
    for(var k = 0; k < f.rows.length; k++){
      var linha = {}, r = f.rows[k];
      for(var c = 0; c < f.head.length; c++) if(r[c] !== "") linha[f.head[c]] = r[c];
      up.append(linha);
    }
    if(item.apply) up.apply(); else up.preview();
    feitos.push(f.label + ": " + f.rows.length + (f.rows.length === 1 ? " linha" : " linhas"));
    Logger.log("  " + (item.apply ? "aplicado" : "prévia") + " " + f.label + " (" + f.rows.length + ")");
  }
  return {account:AdsApp.currentAccount().getCustomerId(), mode:"upload", applied:!!item.apply,
    sheet:item.sheet || "", ads:item.ads || 0, files:feitos};
}

/* ---------- Criação direta ---------- */
function create(item){
  var cid = AdsApp.currentAccount().getCustomerId().replace(/-/g, '');
  var tmp = 0;
  var rn = function(kind){ return 'customers/' + cid + '/' + kind + '/' + (--tmp); };
  var ops = [], made = {};

  var campaign = findOne("SELECT campaign.resource_name FROM campaign WHERE campaign.name = " + q(item.campaign) + " AND campaign.status != 'REMOVED'", 'campaign');
  if(!campaign){
    if(!item.create) throw new Error('A campanha "' + item.campaign + '" não existe nessa conta. Marque "Criar a campanha e o grupo" no SnapADS ou corrija o nome.');
    var c = item.create;
    var budget = rn('campaignBudgets');
    ops.push({campaignBudgetOperation:{create:{
      resourceName:budget, name:item.campaign + ' · SnapADS ' + new Date().toISOString(),
      amountMicros:micros(c.budget), deliveryMethod:'STANDARD', explicitlyShared:false
    }}});
    campaign = rn('campaigns');
    var camp = {
      resourceName:campaign, name:item.campaign, status: c.status === 'ENABLED' ? 'ENABLED' : 'PAUSED',
      advertisingChannelType:'SEARCH', campaignBudget:budget,
      networkSettings:{targetGoogleSearch:true, targetSearchNetwork:false, targetContentNetwork:false, targetPartnerSearchNetwork:false},
      containsEuPoliticalAdvertising:'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING'
    };
    BIDS[c.bid](camp);
    ops.push({campaignOperation:{create:camp}});
    ops.push({campaignCriterionOperation:{create:{campaign:campaign, location:{geoTargetConstant:geoTarget(c.country)}}}});
    ops.push({campaignCriterionOperation:{create:{campaign:campaign, language:{languageConstant:language(c.lang)}}}});
    made.campaign = true;
  }

  var adGroup = made.campaign ? null : findOne("SELECT ad_group.resource_name FROM ad_group WHERE ad_group.campaign = " + q(campaign) +
    " AND ad_group.name = " + q(item.adgroup) + " AND ad_group.status != 'REMOVED'", 'adGroup');
  if(!adGroup){
    if(!item.create) throw new Error('O grupo "' + item.adgroup + '" não existe na campanha "' + item.campaign + '". Marque "Criar a campanha e o grupo" no SnapADS ou corrija o nome.');
    adGroup = rn('adGroups');
    var ag = {resourceName:adGroup, campaign:campaign, name:item.adgroup, status:'ENABLED', type:'SEARCH_STANDARD'};
    if(item.create.cpc) ag.cpcBidMicros = micros(item.create.cpc);
    ops.push({adGroupOperation:{create:ag}});
    made.adGroup = true;
  }

  (item.keywords || []).forEach(function(k){
    ops.push({adGroupCriterionOperation:{create:{adGroup:adGroup, status:'ENABLED', keyword:{text:k.text, matchType:k.match}}}});
  });

  var rsa = {headlines:item.headlines.map(text), descriptions:item.descs.map(text)};
  if(item.path1) rsa.path1 = item.path1;
  if(item.path1 && item.path2) rsa.path2 = item.path2;
  ops.push({adGroupAdOperation:{create:{adGroup:adGroup, status:'ENABLED', ad:{finalUrls:[item.url], responsiveSearchAd:rsa}}}});

  item.sitelinks.forEach(function(g){
    var sl = {linkText:g[0]};
    if(g[1] && g[2]){ sl.description1 = g[1]; sl.description2 = g[2]; }   // as duas linhas vão juntas ou nenhuma
    link(ops, rn('assets'), adGroup, 'SITELINK', {finalUrls:[item.url], sitelinkAsset:sl});
  });
  item.callouts.forEach(function(t){ link(ops, rn('assets'), adGroup, 'CALLOUT', {calloutAsset:{calloutText:t}}); });
  if(item.snippets.length >= 3)
    link(ops, rn('assets'), adGroup, 'STRUCTURED_SNIPPET', {structuredSnippetAsset:{header:'Types', values:item.snippets.slice(0, 10)}});

  var results = AdsApp.mutateAll(ops, {partialFailure:false});
  var errors = [];
  results.forEach(function(r){ if(!r.isSuccessful()) errors = errors.concat(r.getErrorMessages()); });
  if(errors.length) throw new Error(unique(errors).join(' | '));

  var names = results.map(function(r){ return r.getResourceName(); });
  return {
    account:AdsApp.currentAccount().getCustomerId(),
    campaignId:idOf(made.campaign ? pick(names, 'campaigns') : campaign),
    adGroupId:idOf(made.adGroup ? pick(names, 'adGroups') : adGroup),
    createdCampaign:!!made.campaign, createdAdGroup:!!made.adGroup,
    status: item.create ? (item.create.status === 'ENABLED' ? 'ENABLED' : 'PAUSED') : null, mode:"direct",
    keywords:(item.keywords || []).length, sitelinks:item.sitelinks.length, callouts:item.callouts.length,
    snippets:item.snippets.length >= 3 ? item.snippets.length : 0
  };
}

function link(ops, asset, adGroup, fieldType, body){
  body.resourceName = asset;
  ops.push({assetOperation:{create:body}});
  ops.push({adGroupAssetOperation:{create:{adGroup:adGroup, asset:asset, fieldType:fieldType}}});
}

/* ---------- Consultas ---------- */
var cache = {};
function geoTarget(country){
  var k = 'geo:' + country;
  if(!cache[k]) cache[k] = findOne("SELECT geo_target_constant.resource_name FROM geo_target_constant WHERE geo_target_constant.country_code = " +
    q(country === 'UK' ? 'GB' : country) + " AND geo_target_constant.target_type = 'Country' AND geo_target_constant.status = 'ENABLED'", 'geoTargetConstant');
  if(!cache[k]) throw new Error('País ' + country + ' não encontrado no Google Ads.');
  return cache[k];
}
function language(code){
  var k = 'lang:' + code;
  if(!cache[k]) cache[k] = findOne("SELECT language_constant.resource_name FROM language_constant WHERE language_constant.code = " + q(code), 'languageConstant');
  if(!cache[k]) throw new Error('Idioma ' + code + ' não encontrado no Google Ads.');
  return cache[k];
}
function findOne(query, field){
  var rows = AdsApp.search(query + ' LIMIT 1');
  return rows.hasNext() ? rows.next()[field].resourceName : null;
}
// texto dentro de consulta GAQL
function q(s){ return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }

/* ---------- Utilidades ---------- */
function text(t){ return {text:t}; }
function micros(n){ return String(Math.round(n * 1e6)); }
function unique(a){ return a.filter(function(x, i){ return a.indexOf(x) === i; }); }
function pick(names, kind){ for(var i = 0; i < names.length; i++) if(names[i] && names[i].indexOf('/' + kind + '/') > 0) return names[i]; return null; }
function idOf(resourceName){ return resourceName ? resourceName.split('/').pop() : null; }

function api(path, body, method){
  var res = UrlFetchApp.fetch(SNAPADS.url + path, {
    method:method || 'post',
    contentType:'application/json',
    payload:body ? JSON.stringify(body) : undefined,
    headers:{Authorization:'Bearer ' + SNAPADS.key},
    muteHttpExceptions:true
  });
  var code = res.getResponseCode(), data = {};
  try{ data = JSON.parse(res.getContentText()); }catch(e){}
  if(code >= 300) throw new Error('Fila do SnapADS respondeu ' + code + ': ' + (data.error || res.getContentText()));
  return data;
}
