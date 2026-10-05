# SnapADS

Gerador de anúncios de pesquisa (RSA) para o Google Ads. Você preenche os dados do produto e ele devolve títulos, descrições, sitelinks, callouts, snippets estruturados e extensões de promoção, cada linha já dentro do limite de caracteres e com botão de copiar.

É um arquivo HTML único, sem backend e sem dependências. Abrir `index.html` no navegador já funciona, inclusive offline.

## O que ele gera

| Seção | Quantidade | Limite |
| --- | --- | --- |
| Títulos com o nome do produto | 10 | 30 caracteres |
| Títulos sem o nome do produto | 15 | 30 caracteres |
| Descrições | 4 | 90 caracteres |
| Sitelinks | 2 a 8 | título 25, linhas 35 |
| Callouts | 8 | 25 caracteres |
| Snippets estruturados | 8 | 25 caracteres |
| Extensões de promoção | até 2 | item 20 caracteres |

## Como funciona

O formulário separa os campos que mudam a cada campanha (produto, país, moeda, preço, garantia, frete grátis) dos que são padrão (desconto, tipo de produto, idioma, quantidade de sitelinks).

A geração é por modelos de texto, um conjunto por idioma, guardados no objeto `L` dentro de `index.html`:

- `{p}` produto, `{t}`/`{tl}` tipo, `{c}` país, `{d}` desconto %, `{m}` desconto em valor, `{pr}` preço, `{g}` garantia em dias, `{u}`/`{us}` unidade do tipo no singular/plural ("Bottle"/"Bottles"; `{ul}`/`{usl}` em minúsculas)
- `{LC}` país e `{LS}` estado viram `{LOCATION(Country)}` e `{LOCATION(State)}` quando a inserção de local está ligada
- prefixo `!` marca o modelo que usa "site oficial" (há uma caixa para desligar)
- prefixo `^` marca o modelo que só aparece com frete grátis

Modelos sem dado preenchido ou acima do limite de caracteres são descartados antes da seleção. Callouts e snippets saem sempre 8: se os modelos da seção acabam (por dado vazio ou por repetirem o anúncio), completam os da outra seção e os textos de sitelink não usados, sem repetir texto entre seções.

Na escolha dos títulos, uma palavra relevante aparece no máximo 2 vezes no conjunto (números e preço, 3 vezes) e frases com quase as mesmas palavras de uma já escolhida são descartadas. Se faltar texto para preencher as vagas, esses limites afrouxam em passes seguintes.

Cada idioma tem modelos que não dependem de desconto, preço ou garantia, então os 10 títulos com o nome do produto e as 4 descrições saem completos mesmo com o formulário quase vazio.

**Nova variação** embaralha todas as seções de uma vez: títulos, descrições, sitelinks, callouts, snippets e promoção. Cada seção usa uma semente derivada do contador de variação, então um clique troca todo o conjunto.

Idiomas: inglês, português, espanhol, francês, alemão, italiano, holandês, sueco, dinamarquês, finlandês, norueguês, japonês, chinês tradicional e hebraico (as chaves são os códigos de idioma do Google Ads: `no`, `ja`, `zh_TW`, `iw`). Mercados: 239 países e territórios (todos os da lista oficial de locais do Google Ads, menos os desabitados), com a moeda e o idioma preenchidos automaticamente; onde o gerador ainda não escreve o idioma local (armênio, russo, coreano…), o anúncio sai em inglês ou no idioma mais usado ali; dá para escolher vários ou **Mundo**. O campo de país é um select: cada país escolhido vira uma tag embaixo, com **×** para tirar e **Limpar tudo** (que volta para Mundo). Logo abaixo, **Países excluídos** funciona igual à exclusão de locais do Google Ads (por exemplo, Mundo menos Brasil e Índia); só vale para a campanha nova, e um país incluído não pode estar excluído. **Idiomas da campanha** (na parte da planilha e no editor) usa o mesmo tipo de campo, com os 51 idiomas de segmentação do Google Ads: um ou vários, × para tirar e **Limpar tudo** (volta para Todos os idiomas). É a língua de quem vê, independente da língua dos textos. Em japonês e chinês cada caractere conta 2 no limite, como no Google Ads (um título de 30 cabe uns 15 caracteres).

**Biblioteca nativa** (`NATIVE` em `index.html`, da *EUROADS Global Native Copy Library v2*): os modelos da biblioteca já escritos em cada idioma são somados aos do `L`, nas mesmas regras: "site oficial" com `!`, frete grátis com `^`, e preço, desconto e garantia só quando preenchidos. Estoque limitado fica de fora (o formulário não tem esse dado), e os blocos que a biblioteca marca para traduzir na hora (`NATIVE_GENERATION_REQUIRED`) não entram, porque o gerador não traduz. O índice de países da biblioteca trouxe os mercados cujo idioma o gerador já escreve (América Latina, Caribe, África, Pacífico, Luxemburgo, Chipre, Moldávia…) e os 17 de língua árabe, com a Arábia Saudita somada à lista (`ar`; preços com algarismos ocidentais); com mais de um idioma oficial, vale o primeiro da lista da biblioteca que o gerador tem.

## Planilha para o Google Ads

Cada anúncio gerado vai para uma **planilha com nome**: o botão **Adicionar à planilha** pergunta em qual guardar (uma existente ou uma nova).

A aba **Planilhas** (`#planilhas`, ao lado de **Gerador** no topo) é o painel: números gerais, busca (nome, produto, campanha, conta), ordenação e, em cada planilha, abrir, renomear, duplicar, baixar (.zip) e excluir. Cada planilha abre em `#planilhas/<id>`, onde cada anúncio mostra o conteúdo completo e pode ser **editado** (todos os campos, com limite de caracteres e validação), **movido** ou **copiado** para outra planilha, removido ou marcado para envio de novo.

Com a chave salva, as planilhas ficam no servidor (`/var/lib/snapads/planilhas.json`, rotas `/api/sheets`) e sincronizam entre navegadores: cada mudança grava a planilha inteira, e vale a versão alterada por último. Excluídas ficam registradas para sumirem dos outros navegadores também. Sem a chave, ficam só no `localStorage` (`snapads-sheets-v2`). A fila única antiga (`snapads-sheet-v1`) vira "Minha planilha" na primeira visita.

**Várias contas de uma vez**: no formulário, o ID da conta e a URL final ficam na mesma linha, e o **+** acrescenta outra linha de conta e link (o **−** tira). Com mais de uma conta, **Adicionar à planilha** põe um anúncio por conta, cada um com o próprio link e uma variação diferente dos textos: a primeira conta leva os textos da tela (com o que foi editado) e as outras são geradas com sementes seguintes, sem repetir o conjunto de títulos de outra conta; descrições, sitelinks, callouts e snippets também mudam. O resto (campanha, grupo, lances, promoções, palavras-chave) é igual em todas.

Uma planilha sobe para o Google Ads de dois jeitos:

- **Envio direto** (padrão): **Enviar N para o Google Ads** manda os anúncios ainda não enviados da planilha aberta para o script da MCC, que cria tudo nas contas. A planilha continua guardada, com cada anúncio marcado pela data de envio. Veja a seção seguinte.
- **Enviar tudo**: no painel da aba **Planilhas**, manda de uma vez os anúncios não enviados de **todas** as planilhas, nos mesmos dois modos. Antes, confere se a mesma campanha aparece com orçamento, lance, idioma, país ou status diferentes e, nesse caso, não envia.
- **Upload manual**: os botões numerados baixam um CSV por tipo para *Ferramentas › Ações em massa › Uploads*.

O botão **Tutorial**, na aba **Planilhas**, abre o tutorial completo dentro do SnapADS (ele não aparece no Gerador). Cada campo do formulário e do editor mostra uma dica do que preencher ao receber o foco ou o mouse. O tutorial cobre preparação (chave e instalação do script), primeiro teste, uso no dia a dia, status e erros comuns.

Os CSVs do upload manual:

| Arquivo | Conteúdo |
| --- | --- |
| `snapads-N-campanhas.csv` | só se "Criar a campanha e o grupo" estiver marcado: Pesquisa, pausada ou ativa, orçamento diário, estratégia de lances, idioma e a declaração `EU political ads`. Idiomas: um ou vários, separados por "; " como no modelo oficial (`pt; es`); "Todos os idiomas" (padrão) sai vazio. CPA desejado vira `Maximize Conversions` com a coluna `Target CPA`; ROAS desejado vira `Maximize conversion value` com `Target ROAS` em % (ex.: `400%`); essas colunas só entram quando alguma campanha usa. Mesmas colunas e ordem do modelo que o Google aceitou no upload (`google_ads_TESTE_V4_FINAL.csv`) |
| `snapads-N-localizacao.csv` | o país de cada campanha nova (modelo oficial "Create New Location(s)": `Campaign`, `Location`). Sem ele, a campanha mira o mundo todo. O modelo não tem as opções de local: no envio pelo script, as campanhas novas passam para **Presença** (quem está ou costuma estar nos locais) pela API logo depois do upload; subindo o CSV à mão, marque isso na campanha |
| `snapads-N-exclusoes.csv` | os **países excluídos** de cada campanha nova (modelo oficial "Create New Location Exclusion(s)": `Campaign`, `Exclusion`), igual à exclusão de locais do Google Ads: a campanha não aparece para quem está neles. No envio direto, vira critério de local negativo |
| `snapads-N-grupos.csv` | idem, o grupo de anúncios |
| `snapads-N-anuncios.csv` | anúncio responsivo com 15 títulos, 4 descrições, caminhos e URL final |
| `snapads-N-sitelinks.csv` | sitelinks no nível da **campanha** (`Level` = `Campaign`), um por título em cada campanha; cada um com a URL final do anúncio mais `#1`, `#2`… no fim (na criação direta também) |
| `snapads-N-callouts.csv` | callouts no nível da campanha |
| `snapads-N-snippets.csv` | snippet estruturado na campanha, com o cabeçalho da categoria Tipos no idioma dos textos (`Types`, `Tipos`, `Typen`, `タイプ`, `類型`, `סוגים`…; precisa de 3 a 10 valores) |

As colunas seguem os modelos oficiais do Google (https://support.google.com/google-ads/answer/10702525). O anúncio aceita no máximo 15 títulos, então vão 7 com o nome do produto e 8 ganchos, sempre com pelo menos 3 sem inserção de local. Os 7 com o nome do produto (os primeiros da lista) vão **fixados na posição 1** (`pinnedField: HEADLINE_1`) e os ganchos ficam livres; o Google exige ao menos 2 livres para as posições 2 e 3, então um anúncio editado para ter menos de 9 títulos fixa menos. Na criação direta o anúncio nasce assim; no modo planilha o script fixa pela API depois que os anúncios aparecem na conta. Na tela, esses títulos ficam marcados com uma barra laranja. Palavras-chave só vão no envio direto.

**Promoções da campanha** (opcional, "Adicionar promoção à campanha" no formulário e no editor; **+ Adicionar outra promoção** põe até 10 na mesma campanha, e o **−** de cada bloco tira uma): os mesmos campos do recurso de promoção do Google Ads — ocasião, tipo (desconto percentual, até X%, desconto monetário, até X em valor), desconto e moeda, item (20 caracteres), detalhes (pedidos acima de / código promocional) e datas. Vai na campanha como `PromotionAsset` com a URL final do anúncio (`percentOff`: 1.000.000 = 100%), sem repetir na mesma campanha uma promoção com o mesmo item, ocasião e início. Na criação direta entra junto com o resto; no modo planilha o script cria pela API depois de aplicar os arquivos (não há modelo de planilha para promoção, então ela não vai nos CSVs).

## Contas e login

O site só abre com login. Não há cadastro: as contas são criadas por quem administra o servidor.

- **Tela de login** em `/entrar` (`login.html`): email, senha, "Lembrar de mim" e "Esqueci minha chave". O nginx pergunta ao servidor (`auth_request` em `/api/auth/check`) antes de entregar qualquer outra página; sem sessão, redireciona para `/entrar`.
- **Sessão por token** num cookie `HttpOnly; Secure; SameSite=Lax`. O servidor guarda só o hash SHA-256 do token (`sessoes.json`). Sem "Lembrar de mim", o cookie some ao fechar o navegador e a sessão dura 12 horas; com, 30 dias desde o último uso. Pedidos que mudam algo também exigem o cabeçalho `X-SnapADS: 1`, que outro site não consegue mandar.
- **Senhas** guardadas só como hash scrypt com sal por conta (`contas.json`, permissão 600). Login errado responde sempre "Email ou senha incorretos." e gasta o mesmo tempo com ou sem conta; 8 erros num email (ou 20 num IP) em 15 minutos bloqueiam por 15 minutos.
- **Chave SnapADS por conta**: liga o app ao script da MCC. Fica salva na conta, aparece em **Sua conta** (aba Planilhas) e vai dentro do **Copiar script**. "Esqueci minha chave" manda para o email da conta (máximo 3 pedidos por hora). A primeira conta criada herdou a chave antiga (`SNAPADS_KEY`), para o script já instalado continuar funcionando.
- **Dados por conta**: cada conta só vê as próprias planilhas e envios; o script só pega os envios da conta dona da chave. O que existia antes das contas passou para a primeira conta.

Administração, no servidor:

```
snapads-conta listar
snapads-conta adicionar email@exemplo.com "Nome"      # gera senha e manda senha + chave por email
printf '%s' 'senha' | snapads-conta adicionar email@exemplo.com --senha-stdin
snapads-conta senha email@exemplo.com                 # senha nova (derruba as sessões abertas)
snapads-conta chave email@exemplo.com                 # reenvia a chave por email
snapads-conta remover email@exemplo.com
```

O email usa SMTP, configurado em `/etc/snapads/fila.env`: `SMTP_HOST`, `SMTP_PORT` (465 ou 587), `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` (ex.: `SnapADS <voce@gmail.com>`). Depois de mudar, `systemctl restart snapads-fila`.

## Envio direto ao Google Ads

Em vez de baixar os CSVs, o botão **Enviar para o Google Ads** cria tudo nas contas sem upload manual:

```
SnapADS (navegador) ──POST /api/jobs──▶ fila no VPS ◀──claim / report── script na MCC ──▶ contas
```

- `server/fila.mjs`: fila em Node, sem dependências, atrás do nginx em `/api/`. Serviço `snapads-fila`, usuário descartável do systemd, dados em `/var/lib/snapads/fila.json`.
- `google-ads/snapads-google-ads.js`: script para a MCC. A cada execução pega os pendentes (até 50 contas), cria em paralelo e devolve o resultado. O app copia o script já com o endereço e a chave (botão **Copiar script do Google Ads**).
- Dois modos, escolhidos na janela de envio: **criação direta** (API) e **subir a planilha** (os CSVs montados pelo app são aplicados com `AdsApp.bulkUploads`, um arquivo por tipo, na ordem; dá para só gerar a prévia). Anúncios de contas diferentes viram um envio por conta. No modo planilha, cada envio leva até 150 anúncios e uma campanha nunca fica dividida entre dois envios. O script não espera um tempo fixo entre os arquivos: depois das campanhas e dos grupos, consulta a conta até eles aparecerem (até 6 minutos). Se não aparecerem, para ali e devolve erro dizendo o que já foi aplicado. No fim, conta os anúncios criados em cada grupo e mostra no app "N de M anúncios confirmados". Se o limite de 30 minutos do Google estiver acabando, os envios que ainda não começaram voltam como erro, sem nada criado, e dá para clicar em Tentar de novo.
- **Como a campanha sobe**: pausada (padrão) ou ativa, por anúncio, valendo nos dois modos.
- Na criação direta, cada anúncio vai numa única chamada `AdsApp.mutateAll` sem falha parcial: orçamento, campanha **pausada** (só Pesquisa Google, país e idioma, opção de local **Presença**), grupo, palavras-chave, RSA, sitelinks, callouts e snippets entram juntos ou nada entra. Os recursos (sitelinks, callouts, snippets) ficam na campanha; o que ela já tem não é criado de novo, nos dois modos.
- Campanha e grupo são procurados pelo nome. Existindo, o anúncio entra neles; não existindo, só são criados se "Criar a campanha e o grupo" estiver marcado.
- O app fala com o servidor pela sessão de login; o script usa a chave SnapADS da conta (veja "Contas e login").

Status de cada envio: `pending` (na fila) → `sent` (o script pegou) → `done` ou `error`. Um envio que ficou em `sent` por mais de 2 horas aparece como "sem resposta" e pode voltar para a fila, mas só depois de conferir na conta, porque parte pode ter sido criada.

Teste local do servidor (em http, sem o `Secure` do cookie):

```
export SNAPADS_DATA_DIR=/tmp/snapads-dados
printf '%s' 'senha-de-teste' | node server/contas.mjs adicionar voce@exemplo.com --senha-stdin
SNAPADS_INSECURE_COOKIE=1 SNAPADS_PORT=7102 node server/fila.mjs
```

## Uso

```
xdg-open index.html
```

Para mudar os textos, edite o objeto `L` em `index.html`.

## Avisos

- A caixa "Usar termos site oficial" vem marcada. Como afiliado, o Google Ads pode reprovar anúncios que se apresentam como o site oficial da marca.
- Em linhas com inserção de local o contador mostra `~`, porque o tamanho final depende de quem vê o anúncio.
- Sueco, dinamarquês, finlandês e holandês não foram revisados por falante nativo.

## Onde está no ar

- VPS: https://snapads.108-174-151-220.sslip.io
- Repositório: https://github.com/gustaOliveira0/snapads

## Deploy

```
./deploy/enviar.sh                       # root@108.174.151.220 porta 22022
./deploy/enviar.sh root@outro-host 22    # outro destino
```

O script envia `index.html` e o script do Google Ads para `/var/www/snapads/`, a fila para `/opt/snapads/`, instala o serviço `snapads-fila` e o vhost, gera a chave na primeira vez e recarrega o nginx. O vhost usado está em `deploy/nginx-snapads.conf` (site estático em `snapads.108-174-151-220.sslip.io`, certificado Let's Encrypt via `certbot certonly --webroot -w /var/www/html`).

Esse vhost **não** é `default_server` — o `default_server` da máquina pertence ao easycookies e não deve ser tomado.
