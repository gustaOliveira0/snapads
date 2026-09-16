# SnapADS

Gerador de anúncios de pesquisa (RSA) para o Google Ads. Você preenche os dados do produto e ele devolve títulos, descrições, sitelinks, callouts, snippets estruturados e extensões de promoção e de preço, cada linha já dentro do limite de caracteres e com botão de copiar.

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
| Extensões de preço | 0, 3, 4 ou 5 | cabeçalho e descrição 25 |

## Como funciona

O formulário separa os campos que mudam a cada campanha (produto, país, moeda, preço, garantia, frete grátis) dos que são padrão (desconto, tipo de produto, idioma, quantidade de sitelinks, extensões de preço).

A geração é por modelos de texto, um conjunto por idioma, guardados no objeto `L` dentro de `index.html`:

- `{p}` produto, `{t}`/`{tl}` tipo, `{c}` país, `{d}` desconto %, `{m}` desconto em valor, `{pr}` preço, `{g}` garantia em dias
- `{LC}` país e `{LS}` estado viram `{LOCATION(Country)}` e `{LOCATION(State)}` quando a inserção de local está ligada
- prefixo `!` marca o modelo que usa "site oficial" (há uma caixa para desligar)
- prefixo `^` marca o modelo que só aparece com frete grátis

Modelos sem dado preenchido ou acima do limite de caracteres são descartados antes da seleção.

Na escolha dos títulos, uma palavra relevante aparece no máximo 2 vezes no conjunto (números e preço, 3 vezes) e frases com quase as mesmas palavras de uma já escolhida são descartadas. Se faltar texto para preencher as vagas, esses limites afrouxam em passes seguintes.

Idiomas: inglês, português, espanhol, francês, alemão, italiano, holandês, sueco, dinamarquês e finlandês. Mercados: 22 países, com a moeda e o idioma preenchidos automaticamente.

## Planilha para o Google Ads

Em vez de copiar linha por linha, dá para subir os anúncios pelo upload em massa do Google Ads (*Ferramentas › Ações em massa › Uploads*).

O botão **Como usar a planilha** abre o passo a passo completo dentro do próprio SnapADS, inclusive o que fazer quando a prévia do Google mostra erro.

1. Preencha a seção **Planilha Google Ads** do formulário: campanha, grupo de anúncios, URL final e caminhos. Campanha e grupo em branco viram `Produto - PAÍS` e `Produto`.
2. Clique em **Adicionar à planilha**. Repita para outros produtos ou países: a fila fica salva no navegador.
3. Clique em **Baixar todos** e envie os arquivos um por vez, na ordem dos números.

| Arquivo | Conteúdo |
| --- | --- |
| `snapads-N-campanhas.csv` | só se "Criar a campanha e o grupo" estiver marcado: Pesquisa, pausada, orçamento diário, lances, idioma e país |
| `snapads-N-grupos.csv` | idem, o grupo de anúncios |
| `snapads-N-anuncios.csv` | anúncio responsivo com 15 títulos, 4 descrições, caminhos e URL final |
| `snapads-N-sitelinks.csv` | sitelinks no nível do grupo, com a URL final do anúncio |
| `snapads-N-callouts.csv` | callouts no nível do grupo |
| `snapads-N-snippets.csv` | snippet estruturado com cabeçalho `Types` (precisa de 3 a 10 valores) |

As colunas seguem os modelos oficiais do Google (https://support.google.com/google-ads/answer/10702525). O anúncio aceita no máximo 15 títulos, então vão para a planilha 7 com o nome do produto e 8 ganchos, sempre com pelo menos 3 sem inserção de local. Na tela, esses títulos ficam marcados com uma barra laranja. Promoção e preço não têm modelo de upload em massa e continuam sendo copiados à mão.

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

O script envia `index.html` para `/var/www/snapads/` e recarrega o nginx. O vhost usado está em `deploy/nginx-snapads.conf` (site estático em `snapads.108-174-151-220.sslip.io`, certificado Let's Encrypt via `certbot certonly --webroot -w /var/www/html`).

Esse vhost **não** é `default_server` — o `default_server` da máquina pertence ao easycookies e não deve ser tomado.
