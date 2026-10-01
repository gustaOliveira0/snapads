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
 *                     anúncios, sitelinks, callouts, snippets). Antes de seguir, confere
 *                     na conta que as campanhas e os grupos já existem, e no fim conta
 *                     os anúncios criados.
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
// o servidor só entrega envios a partir desta versão (SCRIPT_MIN em server/fila.mjs)
var VERSAO = 11;

// o upload em massa do Google processa cada arquivo em segundo plano e o Script não tem como
// perguntar o status dele. Então, depois das campanhas e dos grupos, o script consulta a conta
// até eles aparecerem, e só aí sobe o arquivo seguinte
var ESPERA_CONSULTA = 10;          // segundos entre uma consulta e outra
var ESPERA_MAXIMA = 6 * 60;        // segundos esperando campanhas ou grupos aparecerem
var ESPERA_ANUNCIOS = 4 * 60;      // segundos esperando os anúncios aparecerem, para contar
var FOLGA_FINAL = 3 * 60;          // segundos que sobram antes do limite do Google para fechar e responder

// os primeiros títulos (os com o nome do produto) ficam fixados na posição 1. O Google exige ao menos
// 2 títulos livres para as posições 2 e 3, então anúncio com poucos títulos fixa menos
var FIXAR_NA_POSICAO_1 = 7;
function pinCount(n){ return Math.max(0, Math.min(FIXAR_NA_POSICAO_1, n - 2)); }
function pinnedHeadlines(list){
  var k = pinCount(list.length);
  return list.map(function(t, i){ return i < k ? {text:t, pinnedField:'HEADLINE_1'} : {text:t}; });
}

var BIDS = {
  'Maximize clicks': function(c){ c.targetSpend = {}; },
  'Maximize Conversions': function(c){ c.maximizeConversions = {}; },
  'Target CPA': function(c, x){ c.maximizeConversions = {targetCpaMicros:micros(x.cpa)}; },
  'Maximize conversion value': function(c){ c.maximizeConversionValue = {}; },
  'Target ROAS': function(c, x){ c.maximizeConversionValue = {targetRoas:x.roas / 100}; },   // 400% → 4.0
  'Manual CPC': function(c){ c.manualCpc = {}; }
};

function main(){
  var jobs = api('/script/claim', {versao:VERSAO}).jobs;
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
    // sem tempo para começar outro: nada dele foi criado, então pode tentar de novo sem risco
    if(restante() < FOLGA_FINAL + 60)
      return {id:j.id, ok:false, error:'Não deu tempo nesta execução do script (limite do Google). Nada deste envio foi criado: clique em Tentar de novo.'};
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
  var feitos = [], porSlug = {};
  item.files.forEach(function(f){ porSlug[f.slug] = f; });
  // o que a planilha espera encontrar na conta: campanhas, pares campanha › grupo e anúncios por par
  var campanhas = unique(item.files.reduce(function(a, f){ return a.concat(colValues(f, 'Campaign')); }, []));
  var grupos = porSlug.grupos ? pairs(porSlug.grupos) : [];
  var anuncios = porSlug.anuncios ? countBy(pairs(porSlug.anuncios, true)) : {};
  var antes = item.apply && porSlug.anuncios ? adsNow(campanhas) : {};

  var ASSET_COL = {sitelinks:['SITELINK', 'Sitelink text'], callouts:['CALLOUT', 'Callout text'], snippets:['STRUCTURED_SNIPPET', 'Structured snippet header']};
  var temRecurso = null;
  for(var i = 0; i < item.files.length; i++){
    var f = item.files[i];
    if(ASSET_COL[f.slug] && item.apply){
      // recursos vão na campanha: o que ela já tem (de um envio anterior) não sobe de novo
      if(!temRecurso) temRecurso = campaignAssets(campanhas);
      var tipo = ASSET_COL[f.slug][0], cc = f.head.indexOf('Campaign'), tc = f.head.indexOf(ASSET_COL[f.slug][1]);
      var total = f.rows.length;
      f = {slug:f.slug, label:f.label, head:f.head, rows:f.rows.filter(function(r){ return !temRecurso[assetKey(tipo, r[cc], r[tc])]; })};
      if(f.slug === 'sitelinks'){
        // o #N continua depois dos sitelinks que a campanha já tem
        var uc = f.head.indexOf('Final URL'), seqs = {};
        f.rows = f.rows.map(function(r){
          var c = r[cc];
          if(seqs[c] == null) seqs[c] = sitelinkCount(temRecurso, c);
          r = r.slice(); r[uc] = r[uc].replace(/#.*$/, '') + '#' + (++seqs[c]);
          return r;
        });
      }
      if(f.rows.length < total) Logger.log('  ' + f.label + ': ' + (total - f.rows.length) + ' já estavam na campanha');
      if(!f.rows.length){ feitos.push(f.label + ': já estavam na campanha'); continue; }
    }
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
    if(!item.apply) continue;

    // o próximo arquivo depende deste: espera aparecer na conta antes de seguir
    if(f.slug === 'campanhas'){
      var nomes = colValues(f, 'Campaign');
      var faltam = waitFor('campanhas', function(){ return missingCampaigns(nomes); });
      if(faltam.length) throw new Error(parou(feitos, 'As campanhas ' + faltam.slice(0, 5).join(', ') + (faltam.length > 5 ? '…' : '') +
        ' não apareceram na conta depois do upload'));
      // falhar aqui não desfaz as campanhas: segue com o resto e avisa no resultado
      var presenca = setPresence(nomes);
      if(presenca) feitos.push('Opção de local "Presença" não foi aplicada (ajuste na campanha): ' + presenca);
    }else if(f.slug === 'grupos'){
      var falta = waitFor('grupos', function(){ return missingGroups(grupos); });
      if(falta.length) throw new Error(parou(feitos, 'Os grupos ' + falta.slice(0, 5).join(', ') + (falta.length > 5 ? '…' : '') +
        ' não apareceram na conta depois do upload'));
    }
  }

  var out = {account:AdsApp.currentAccount().getCustomerId(), mode:"upload", applied:!!item.apply,
    sheet:item.sheet || "", ads:item.ads || 0, files:feitos};
  if(item.promos && item.promos.length){
    if(!item.apply) out.promoError = 'na prévia a promoção não é criada; ela sobe quando a planilha é aplicada';
    else{
      var pr = uploadPromos(item.promos, unique(item.promos.map(function(x){ return x.campaign; })));
      out.promos = pr.promos; if(pr.promoError) out.promoError = pr.promoError;
      Logger.log('  promoções: ' + (pr.promoError || pr.promos + ' criada(s)'));
    }
  }
  if(item.apply && porSlug.anuncios){
    // conta os anúncios novos em cada grupo; o que não apareceu vai no resultado para conferir
    var esperado = Object.keys(anuncios).reduce(function(n, k){ return n + anuncios[k]; }, 0), sem = [];
    waitFor('anúncios', function(){
      var agora = adsNow(campanhas);
      sem = Object.keys(anuncios).filter(function(k){ return (agora[k] || 0) - (antes[k] || 0) < anuncios[k]; });
      return sem;
    }, ESPERA_ANUNCIOS);
    var agora = adsNow(campanhas), criados = 0;
    Object.keys(anuncios).forEach(function(k){ criados += Math.min(anuncios[k], Math.max(0, (agora[k] || 0) - (antes[k] || 0))); });
    out.adsExpected = esperado; out.adsCreated = criados;
    out.adsMissing = sem.slice(0, 20);
    var fx = pinUploaded(porSlug.anuncios, campanhas);
    out.pinned = fx.pinned; if(fx.pinError) out.pinError = fx.pinError;
    Logger.log('  títulos fixados: ' + (fx.pinError || fx.pinned + ' anúncio(s)'));
  }
  return out;
}

// modo planilha: a planilha não fixa títulos, então os anúncios recém-criados recebem a fixação pela API.
// Acha cada anúncio pelo grupo e pelos títulos, e só mexe no que ainda não tem nada fixado
function pinUploaded(f, camps){
  var H = [];
  for(var h = 1; h <= 15; h++) H.push(f.head.indexOf('Headline ' + h));
  var cc = f.head.indexOf('Campaign'), gc = f.head.indexOf('Ad group'), want = {};
  f.rows.forEach(function(r){
    var list = H.map(function(c){ return r[c]; }).filter(function(t){ return t; });
    var k = r[cc] + ' › ' + r[gc] + ' › ' + list.slice().sort().join('|');
    if(pinCount(list.length)) want[k] = {list:list, n:(want[k] ? want[k].n : 0) + 1};   // anúncios iguais no mesmo grupo contam cada um
  });
  var ops = [];
  chunks(camps).forEach(function(parte){
    var it = AdsApp.search("SELECT campaign.name, ad_group.name, ad_group_ad.ad.resource_name, ad_group_ad.ad.responsive_search_ad.headlines FROM ad_group_ad WHERE campaign.name IN (" +
      parte.map(q).join(",") + ") AND ad_group_ad.ad.type = 'RESPONSIVE_SEARCH_AD' AND ad_group_ad.status != 'REMOVED'");
    while(it.hasNext()){
      var r = it.next(), hs = ((r.adGroupAd.ad.responsiveSearchAd || {}).headlines) || [];
      if(hs.some(function(x){ return x.pinnedField && x.pinnedField !== 'UNSPECIFIED'; })) continue;
      var k = r.campaign.name + ' › ' + r.adGroup.name + ' › ' + hs.map(function(x){ return x.text; }).sort().join('|');
      if(!want[k] || !want[k].n) continue;
      ops.push({adOperation:{update:{resourceName:r.adGroupAd.ad.resourceName, responsiveSearchAd:{headlines:pinnedHeadlines(want[k].list)}},
        updateMask:'responsive_search_ad.headlines'}});
      want[k].n--;
    }
  });
  if(!ops.length) return {pinned:0};
  var errors = [];
  AdsApp.mutateAll(ops, {partialFailure:true}).forEach(function(r){ if(!r.isSuccessful()) errors = errors.concat(r.getErrorMessages()); });
  return {pinned:ops.length - (errors.length ? unique(errors).length : 0), pinError: errors.length ? unique(errors).join(' | ') : ''};
}

// consulta a conta até check() devolver lista vazia, ou o tempo acabar; devolve o que ainda falta
function waitFor(what, check, max){
  var fim = Date.now() + Math.min(max || ESPERA_MAXIMA, restante() - FOLGA_FINAL) * 1000;
  var falta = check();
  while(falta.length && Date.now() < fim){
    Utilities.sleep(ESPERA_CONSULTA * 1000);
    falta = check();
  }
  Logger.log('  ' + what + (falta.length ? ': ' + falta.length + ' ainda não apareceram' : ': todos na conta'));
  return falta;
}
function parou(feitos, motivo){
  return motivo + '. Parei aqui para os próximos arquivos não subirem soltos. Já aplicado: ' + feitos.join(' · ') +
    '. Confira em Ferramentas › Ações em massa › Uploads antes de tentar de novo.';
}
function missingCampaigns(nomes){
  var tem = {};
  chunks(nomes).forEach(function(parte){
    var it = AdsApp.search("SELECT campaign.name FROM campaign WHERE campaign.name IN (" + parte.map(q).join(",") + ") AND campaign.status != 'REMOVED'");
    while(it.hasNext()) tem[it.next().campaign.name] = true;
  });
  return nomes.filter(function(n){ return !tem[n]; });
}
function missingGroups(lista){
  var tem = {}, camps = unique(lista.map(function(k){ return k.split(' › ')[0]; }));
  chunks(camps).forEach(function(parte){
    var it = AdsApp.search("SELECT campaign.name, ad_group.name FROM ad_group WHERE campaign.name IN (" + parte.map(q).join(",") +
      ") AND campaign.status != 'REMOVED' AND ad_group.status != 'REMOVED'");
    while(it.hasNext()){ var r = it.next(); tem[r.campaign.name + ' › ' + r.adGroup.name] = true; }
  });
  return lista.filter(function(k){ return !tem[k]; });
}
// anúncios responsivos por "campanha › grupo" nas campanhas da planilha
function adsNow(camps){
  var n = {};
  chunks(camps).forEach(function(parte){
    var it = AdsApp.search("SELECT campaign.name, ad_group.name, ad_group_ad.ad.id FROM ad_group_ad WHERE campaign.name IN (" + parte.map(q).join(",") +
      ") AND ad_group_ad.ad.type = 'RESPONSIVE_SEARCH_AD' AND ad_group_ad.status != 'REMOVED'");
    while(it.hasNext()){ var r = it.next(), k = r.campaign.name + ' › ' + r.adGroup.name; n[k] = (n[k] || 0) + 1; }
  });
  return n;
}
function colValues(f, col){
  var c = f.head.indexOf(col);
  return c < 0 ? [] : unique(f.rows.map(function(r){ return r[c]; }).filter(function(x){ return x; }));
}
function pairs(f, all){
  var c = f.head.indexOf('Campaign'), g = f.head.indexOf('Ad group');
  var out = f.rows.map(function(r){ return r[c] + ' › ' + r[g]; });
  return all ? out : unique(out);
}
function countBy(a){ var n = {}; a.forEach(function(x){ n[x] = (n[x] || 0) + 1; }); return n; }
function chunks(a){ var out = []; for(var i = 0; i < a.length; i += 200) out.push(a.slice(i, i + 200)); return out; }
function restante(){ return AdsApp.getExecutionInfo().getRemainingTime(); }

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
      containsEuPoliticalAdvertising:'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
      // Opções de local › Presença: só quem está (ou costuma estar) nos locais incluídos
      geoTargetTypeSetting:{positiveGeoTargetType:'PRESENCE'}
    };
    if(!BIDS[c.bid]) throw new Error('Estratégia de lances "' + c.bid + '" não existe nesta versão do script. No SnapADS, copie o script de novo e substitua o da MCC.');
    BIDS[c.bid](camp, c);
    ops.push({campaignOperation:{create:camp}});
    // um critério por país; "WW" (mundo) fica sem critério, e a campanha vale para todos os países
    if(c.country !== 'WW') c.country.split(',').forEach(function(pais){
      ops.push({campaignCriterionOperation:{create:{campaign:campaign, location:{geoTargetConstant:geoTarget(pais)}}}});
    });
    // países excluídos: critério de local negativo (Locais › Excluir)
    if(c.exclude) c.exclude.split(',').forEach(function(pais){
      ops.push({campaignCriterionOperation:{create:{campaign:campaign, negative:true, location:{geoTargetConstant:geoTarget(pais)}}}});
    });
    // sem critério de idioma a campanha vale para todos os idiomas
    // um critério por idioma ("pt,es"); "all" fica sem critério
    if(c.lang && c.lang !== 'all') c.lang.split(',').forEach(function(lang){
      ops.push({campaignCriterionOperation:{create:{campaign:campaign, language:{languageConstant:language(lang)}}}});
    });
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

  var rsa = {headlines:pinnedHeadlines(item.headlines), descriptions:item.descs.map(text)};
  if(item.path1) rsa.path1 = item.path1;
  if(item.path1 && item.path2) rsa.path2 = item.path2;
  ops.push({adGroupAdOperation:{create:{adGroup:adGroup, status:'ENABLED', ad:{finalUrls:[item.url], responsiveSearchAd:rsa}}}});

  // sitelinks, callouts e snippets ficam na campanha, valendo para todos os grupos dela.
  // Outro anúncio da mesma campanha pode já ter levado os mesmos: esses não se repetem
  var tem = made.campaign ? {} : campaignAssets([item.campaign]), novos = {sitelinks:0, callouts:0, snippets:0};
  var falta = function(type, t){ var k = assetKey(type, item.campaign, t); if(tem[k]) return false; tem[k] = true; return true; };
  // cada sitelink leva a URL do anúncio com #1, #2… no fim, continuando a contagem da campanha
  var base = item.url.replace(/#.*$/, ''), seq = sitelinkCount(tem, item.campaign);
  item.sitelinks.forEach(function(g){
    if(!falta('SITELINK', g[0])) return;
    var sl = {linkText:g[0]};
    if(g[1] && g[2]){ sl.description1 = g[1]; sl.description2 = g[2]; }   // as duas linhas vão juntas ou nenhuma
    link(ops, rn('assets'), campaign, 'SITELINK', {finalUrls:[base + '#' + (++seq)], sitelinkAsset:sl});
    novos.sitelinks++;
  });
  item.callouts.forEach(function(t){
    if(!falta('CALLOUT', t)) return;
    link(ops, rn('assets'), campaign, 'CALLOUT', {calloutAsset:{calloutText:t}});
    novos.callouts++;
  });
  // o cabeçalho vem no idioma do anúncio ("Tipos", "Typen", "タイプ"…), sempre a categoria Tipos
  var header = item.snipHeader || 'Types';
  if(item.snippets.length >= 3 && falta('STRUCTURED_SNIPPET', header)){
    link(ops, rn('assets'), campaign, 'STRUCTURED_SNIPPET', {structuredSnippetAsset:{header:header, values:item.snippets.slice(0, 10)}});
    novos.snippets = Math.min(item.snippets.length, 10);
  }
  // várias promoções; a que a campanha já tem (mesmo item, ocasião e início) não se repete
  (item.promos || []).forEach(function(p){
    if(!falta('PROMOTION', promoKey(p.item, p.occasion, p.start))) return;
    link(ops, rn('assets'), campaign, 'PROMOTION', promotionAsset(p, item.url));
    novos.promos = (novos.promos || 0) + 1;
  });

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
    pinned:pinCount(item.headlines.length), keywords:(item.keywords || []).length, sitelinks:novos.sitelinks, callouts:novos.callouts, snippets:novos.snippets, promos:novos.promos || 0, assetsLevel:'campaign'
  };
}

function link(ops, asset, campaign, fieldType, body){
  body.resourceName = asset;
  ops.push({assetOperation:{create:body}});
  ops.push({campaignAssetOperation:{create:{campaign:campaign, asset:asset, fieldType:fieldType}}});
}

// sitelinks (pelo título), callouts (pelo texto) e snippets (pelo cabeçalho) já ligados às campanhas
function campaignAssets(camps){
  var tem = {};
  chunks(camps).forEach(function(parte){
    var it = AdsApp.search("SELECT campaign.name, campaign_asset.field_type, asset.sitelink_asset.link_text, asset.callout_asset.callout_text, " +
      "asset.structured_snippet_asset.header, asset.promotion_asset.promotion_target, asset.promotion_asset.occasion, asset.promotion_asset.start_date FROM campaign_asset WHERE campaign.name IN (" + parte.map(q).join(",") +
      ") AND campaign_asset.status != 'REMOVED' AND campaign_asset.field_type IN ('SITELINK', 'CALLOUT', 'STRUCTURED_SNIPPET', 'PROMOTION')");
    while(it.hasNext()){
      var r = it.next(), a = r.asset || {}, type = r.campaignAsset.fieldType;
      var t = type === 'SITELINK' ? (a.sitelinkAsset || {}).linkText : type === 'CALLOUT' ? (a.calloutAsset || {}).calloutText :
        type === 'PROMOTION' ? promoKey((a.promotionAsset || {}).promotionTarget, (a.promotionAsset || {}).occasion, (a.promotionAsset || {}).startDate) :
        (a.structuredSnippetAsset || {}).header;
      if(t) tem[assetKey(type, r.campaign.name, t)] = true;
    }
  });
  return tem;
}
// recurso de promoção do Google Ads; percentOff: 1.000.000 = 100%
function promotionAsset(p, url){
  // códigos do Google Ads → BCP 47 que a promoção espera
  var pa = {promotionTarget:p.item, languageCode:({zh_TW:'zh-TW', iw:'he'})[p.lang] || p.lang};
  if(p.type === 'UPTO_PERCENT' || p.type === 'UPTO_MONEY') pa.discountModifier = 'UP_TO';
  if(p.type === 'MONEY' || p.type === 'UPTO_MONEY') pa.moneyAmountOff = {currencyCode:p.currency, amountMicros:micros(p.value)};
  else pa.percentOff = String(Math.round(p.value * 10000));
  if(p.details === 'ORDERS_OVER') pa.ordersOverAmount = {currencyCode:p.currency, amountMicros:micros(p.over)};
  if(p.details === 'CODE') pa.promotionCode = p.code;
  if(p.occasion) pa.occasion = p.occasion;
  if(p.start) pa.startDate = p.start;
  if(p.end) pa.endDate = p.end;
  return {finalUrls:[url], promotionAsset:pa};
}
// modo planilha: as promoções vão pela API, uma por item em cada campanha, sem repetir o que ela já tem
function uploadPromos(list, campanhas){
  var rnByName = {};
  chunks(campanhas).forEach(function(parte){
    var it = AdsApp.search("SELECT campaign.name, campaign.resource_name FROM campaign WHERE campaign.name IN (" + parte.map(q).join(",") + ") AND campaign.status != 'REMOVED'");
    while(it.hasNext()){ var r = it.next(); rnByName[r.campaign.name] = r.campaign.resourceName; }
  });
  var tem = campaignAssets(campanhas), cid = AdsApp.currentAccount().getCustomerId().replace(/-/g, ''), tmp = 0, ops = [], n = 0, faltou = [];
  list.forEach(function(x){
    var k = assetKey('PROMOTION', x.campaign, promoKey(x.promo.item, x.promo.occasion, x.promo.start));
    if(tem[k]) return;
    if(!rnByName[x.campaign]){ faltou.push(x.campaign); return; }
    tem[k] = true; n++;
    link(ops, 'customers/' + cid + '/assets/' + (--tmp), rnByName[x.campaign], 'PROMOTION', promotionAsset(x.promo, x.url));
  });
  if(faltou.length) return {promos:0, promoError:'campanha não encontrada: ' + unique(faltou).join(', ')};
  if(!ops.length) return {promos:0};
  var errors = [];
  AdsApp.mutateAll(ops, {partialFailure:false}).forEach(function(r){ if(!r.isSuccessful()) errors = errors.concat(r.getErrorMessages()); });
  return errors.length ? {promos:0, promoError:unique(errors).join(' | ')} : {promos:n};
}
// o modelo de campanha da planilha não tem as opções de local: depois do upload,
// passa as campanhas novas para "Presença" pela API. Devolve o erro, ou null
function setPresence(nomes){
  var ops = [];
  chunks(unique(nomes)).forEach(function(parte){
    var it = AdsApp.search("SELECT campaign.resource_name, campaign.geo_target_type_setting.positive_geo_target_type FROM campaign WHERE campaign.name IN (" +
      parte.map(q).join(",") + ") AND campaign.status != 'REMOVED'");
    while(it.hasNext()){
      var c = it.next().campaign, atual = (c.geoTargetTypeSetting || {}).positiveGeoTargetType;
      if(atual === 'PRESENCE') continue;
      ops.push({campaignOperation:{update:{resourceName:c.resourceName, geoTargetTypeSetting:{positiveGeoTargetType:'PRESENCE'}},
        updateMask:'geoTargetTypeSetting.positiveGeoTargetType'}});
    }
  });
  if(!ops.length) return null;
  var errors = [];
  AdsApp.mutateAll(ops, {partialFailure:false}).forEach(function(r){ if(!r.isSuccessful()) errors = errors.concat(r.getErrorMessages()); });
  Logger.log('  opção de local Presença: ' + (errors.length ? unique(errors).join(' | ') : ops.length + ' campanha(s)'));
  return errors.length ? unique(errors).join(' | ') : null;
}
function sitelinkCount(tem, campaign){
  var pre = 'SITELINK|' + campaign + '|';
  return Object.keys(tem).filter(function(k){ return k.indexOf(pre) === 0; }).length;
}
function assetKey(type, campaign, t){ return type + '|' + campaign + '|' + String(t).toLowerCase(); }
// promoção igual = mesmo item, ocasião e início (como no SnapADS)
function promoKey(item, occasion, start){
  if(!item) return '';
  return [item, occasion && occasion !== 'UNSPECIFIED' && occasion !== 'UNKNOWN' ? occasion : '', start || ''].join('|');
}

/* ---------- Consultas ---------- */
var cache = {};
function geoTarget(country){
  var k = 'geo:' + country;
  // o Google cadastra alguns como "Region", não "Country" (Hong Kong, Taiwan, Porto Rico, Palestina…):
  // vale o local do topo, cujo nome canônico não tem vírgula ("Hong Kong", não "Lombardy,Italy")
  if(!cache[k]){
    var rows = AdsApp.search("SELECT geo_target_constant.resource_name, geo_target_constant.target_type, geo_target_constant.canonical_name FROM geo_target_constant" +
      " WHERE geo_target_constant.country_code = " + q(country === 'UK' ? 'GB' : country) +
      " AND geo_target_constant.target_type IN ('Country', 'Region') AND geo_target_constant.status = 'ENABLED'");
    var regiao = null;
    while(rows.hasNext()){
      var g = rows.next().geoTargetConstant;
      if(g.targetType === 'Country'){ cache[k] = g.resourceName; break; }
      if(!regiao && g.canonicalName.indexOf(',') < 0) regiao = g.resourceName;
    }
    if(!cache[k]) cache[k] = regiao;
  }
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
