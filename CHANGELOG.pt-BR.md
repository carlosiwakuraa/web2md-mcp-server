# Novidades

[English](https://github.com/carlosiwakuraa/web2md-mcp-server/blob/master/CHANGELOG.md) | **Português**

Histórico de mudanças do web2md-mcp-server, da versão mais recente para a mais antiga. Para instalação e uso, veja o [README](README.pt-BR.md).

## v1.6.1

- **Servidor em inglês:** descrições das tools, schemas, mensagens de erro, avisos, plano de subagentes e configurações da extensão agora são em inglês. Os pedidos continuam podendo ser feitos em português (ou em qualquer idioma), e o conteúdo das páginas não é traduzido.
- **O que muda para quem lê a saída por script:** o texto das mensagens e dos marcadores mudou (ex.: `[Content truncated: ...]`), a seção de links passa a ser `## Page links`, os rótulos de mídia são `Video`/`Audio` e o `agent_name` do lote é `web2md-batch-N`. Nomes de tools, parâmetros e campos do `structuredContent` são os mesmos.
- **Marcadores do servidor numa lista só (`src/markers.ts`):** as mensagens que o servidor escreve fora do envelope e a proteção contra páginas que tentam imitá-las passam a vir da mesma lista, com um teste que falha se uma mensagem nova ficar de fora. Isso fecha lacunas antigas: avisos da busca (`[Search:` e `[No search results:`) e várias linhas do plano de subagentes não eram reconhecidos. O cabeçalho `Groups:` do plano virou `Subagent groups:`, porque `Groups:` coincidia com chaves de YAML em blocos de código. As formas em português das versões anteriores deixam de ser procuradas.
- **Aviso dos arquivos salvos reconhecido pela posição:** o comentário `<!-- web2md: ... -->` logo depois do frontmatter é identificado pelo prefixo, não pelo texto, então os arquivos salvos por versões anteriores (com o aviso em português) continuam sem aviso duplicado.
- **Correção de `section`:** um heading sem texto (só ícone ou âncora) agora recebe o slug `-untitled`, que nenhum heading real gera. Antes ele recebia `secao`, e `section="Seção"` podia devolver a seção vazia em vez da real; em inglês, o mesmo aconteceria com `section`.
- **`query` no idioma da página:** a descrição da tool orienta o modelo a escrever os termos da busca no idioma da página, já que a busca compara palavras sem traduzir.
- **Documentação:** o `manifest.json` passa a listar a tool `web2md_crawl`, e o README deixa de dizer que o cache está fora do escopo.
- **Documentação em dois idiomas:** inglês em `README.md`, `CHANGELOG.md` e `SECURITY.md`, e português em [README.pt-BR.md](README.pt-BR.md), [CHANGELOG.pt-BR.md](CHANGELOG.pt-BR.md) e [SECURITY.pt-BR.md](SECURITY.pt-BR.md).

## v1.6.0

- **Cache local com revalidação HTTP:** paginar com `start_index` ou pedir `outline` e depois `section` não baixa mais a mesma página a cada chamada. A resposta HTTP bruta fica em `<pasta de saída>/.cache/` (0700, gravação atômica) por `WEB2MD_CACHE_TTL_SECONDS` (padrão 600 s; `0` desliga); depois disso o servidor revalida com `If-None-Match`/`If-Modified-Since`. Respeita `Cache-Control: no-store`/`no-cache`, aplica a política de rede antes de servir do cache e limita o total com `WEB2MD_CACHE_MAX_MB`. Parâmetro novo `cache` (`"use"`, `"refresh"`, `"bypass"`) e campo `cache` no `structuredContent` (ver [Cache local](README.pt-BR.md#cache-local)).
- **Busca dentro da página (`query`):** devolve só os trechos mais relevantes de uma página longa (cada heading até o próximo, ranqueados por BM25 sem diferenciar caixa nem acentos, com peso extra para o heading), cada um com o caminho de headings, e `matches` no `structuredContent`. `max_results` (padrão 3) define quantos; com `section`, a busca fica restrita à seção (ver [Busca dentro da página](README.pt-BR.md#busca-dentro-da-página-query)).
- **Seletores CSS:** `include_selector` e `exclude_selectors`, na tool de URL única e no lote, resolvem as páginas em que nem `article` nem `full` acertam o conteúdo. A exclusão tira banners, widgets e blocos laterais antes da extração; a inclusão converte só os elementos escolhidos, sem Readability. Seletor inválido ou sem match devolve erro claro, e o arquivo salvo ganha o sufixo `.sel-<hash>` para não sobrescrever a conversão sem seletores (ver [Seletores CSS](README.pt-BR.md#seletores-css)).
- **Tool `web2md_site_index`:** lê o `llms.txt` (ou, com `full=true`, o `llms-full.txt`) do site, tentando antes o subcaminho de docs (`/docs/llms.txt`), e devolve o texto no envelope de conteúdo não confiável mais um índice estruturado (título, resumo, seções e links absolutos, até 500). Soft 404 em HTML conta como ausente, e a busca usa a mesma política de rede, proxy, retry e limites das outras tools (ver [Índice do site](README.pt-BR.md#índice-do-site-llmstxt)).
- **`prefer_markdown`:** na tool de URL única e no lote, tenta antes a versão `.md` que o site publica (`/a/b.md`, `/a/b/index.md`). A variante só vale se vier como Markdown; senão a URL pedida é convertida como sempre. O frontmatter registra a variante em `url` e a URL pedida em `requested_url` (o mesmo vale para a regra do `developer.apple.com`, que passa a usar esse mecanismo genérico). Padrão `false`: nada muda para quem não usa (ver [Markdown nativo do site](README.pt-BR.md#markdown-nativo-do-site-prefer_markdown)).
- **Crawl de site e sitemap:** nova tool `web2md_crawl` para pedidos como "baixa toda a documentação da lib X". A partir de uma URL raiz, descobre as páginas pelo sitemap (`robots.txt` ou `/sitemap.xml`, com sitemap index), pelo `llms.txt` do site ou seguindo links em largura, só na mesma origem e dentro de um prefixo de caminho, respeitando o `robots.txt`, `exclude_patterns`, `max_pages` (até 100) e `max_depth`. Cada página é salva como `.md` e a resposta traz só o manifesto, sem o conteúdo (ver [Crawl de site e sitemap](README.pt-BR.md#crawl-de-site-e-sitemap-v160)).
- **Conversões salvas como resources MCP:** os `.md` da pasta de saída aparecem em `resources/list` (template `web2md://saved/{name}`, mais recentes primeiro, com título, URL e data de conversão) e podem ser lidos com `resources/read` ou anexados direto no cliente, sem converter a página de novo. A leitura aceita só nomes no padrão dos arquivos gerados, recusa links simbólicos e arquivos grandes demais, e o cliente é avisado (`list_changed`) quando uma conversão nova é salva (ver [Resources](README.pt-BR.md#resources)).
- **Ajustes da revisão de código:** as regras do `robots.txt` são casadas em tempo linear (sem RegExp: um `robots.txt` malicioso não trava mais o servidor) e o filtro de `exclude_patterns` cede a vez ao event loop; um hit do cache não serve página que chegou a `http://` a partir de `https://` depois que `WEB2MD_ALLOW_HTTPS_DOWNGRADE` é desligado; com seletores CSS a requisição pede só HTML (funciona em sites que negociam Markdown); a variante `.md` em `text/plain` precisa parecer Markdown; e `resources/read` devolve no máximo 50.000 caracteres, com aviso de como ler o restante pela tool.

## v1.5.0

- **Pedidos em linguagem natural para salvar:** as descrições das tools ensinam o modelo a escolher `return_content` pela intenção do pedido. "Salva essa página" ou "baixa essa doc" passam a só gravar o `.md` e devolver o caminho, sem trazer o conteúdo ao contexto; não é mais preciso escrever `return_content=false` (ver [Trazer ou não o conteúdo ao contexto](README.pt-BR.md#trazer-ou-não-o-conteúdo-ao-contexto)).

## v1.4.0

- **Grupos de abas:** abas de Docusaurus, VitePress, MkDocs Material e ARIA (`tablist`, como no Starlight) viram painéis em sequência, cada um precedido do rótulo em negrito (`**npm**`). As abas inativas, que vinham escondidas e se perdiam, agora entram na saída. O rótulo de linguagem solto do VitePress (`sh`, `js`) também deixou de aparecer.
- **`mode="article"` sem perda de seções:** se o Readability descartar mais de 10% do texto corrido da página, o servidor usa o `<body>` (ver [Limitações conhecidas](README.pt-BR.md#limitações-conhecidas)).

## v1.3.1

Versão de segurança (revisão baseada no OWASP Top 10:2025). Resumo do que muda para quem usa:

- **Conversão isolada:** a conversão roda em `worker_thread` com timeout e limite de memória; uma página maliciosa não congela nem derruba mais o servidor. Limites: HTML de até 5 MB para conversão e corpo de até 10 MiB (ver [Limites](README.pt-BR.md#limites)).
- **Conteúdo não confiável:** o texto das páginas chega ao modelo dentro de um envelope identificado como dado, e o plano de subagentes do lote ganhou prompt-modelo e nomes neutros (`web2md-lote-N`).
- **Rede:** opt-in para bloquear redes privadas (`WEB2MD_BLOCK_PRIVATE_NETWORKS`), com allowlist e blocklist; redirects seguidos manualmente (downgrade https→http recusado por padrão). O padrão continua permitindo a intranet.
- **Pasta de saída:** `web2md-<uid>/` com modo 0700, gravação atômica, hash de 16 hex e limpeza por idade (arquivos antigos de `web2md/` ficam onde estão).
- **Links e Markdown:** allowlist de esquemas em links e imagens, e correções de ReDoS e de injeção de Markdown/YAML.
- **Distribuição:** release em jobs separados, com checksums e attestations; instalação com versão fixa e aviso sobre o pacote homônimo sem escopo.

## v1.3.0

- **Proxy corporativo:** respeita `HTTPS_PROXY`, `HTTP_PROXY` e `NO_PROXY` (ver [Configuração de rede](README.pt-BR.md#configuração-de-rede)).
- **Retry com backoff:** repete 429, 502, 503, 504 e erros de rede transitórios, respeitando `Retry-After`.
- **`mode: "outline"` e `section`:** devolvem só o índice de headings ou só uma seção, para gastar menos contexto.
- **Distribuição:** pacote npm (`npx -y @carlosiwakura/web2md-mcp-server`) e bundle `.mcpb` para o Claude Desktop.

## v1.2.0

- Nova tool `web2md_fetch_markdown_batch`: converte de 1 a 20 URLs em Markdown em uma só chamada.
- O destino do conteúdo depende da **quantidade de arquivos**: só manifesto, conteúdo inline ou plano de subagentes (ver a [tabela](README.pt-BR.md#o-que-acontece-conforme-a-quantidade-de-arquivos)).
- Conversão com concorrência 4, deduplicação de URLs repetidas e falha isolada por URL.
- A tool `web2md_fetch_markdown` (uma URL) continua igual.
