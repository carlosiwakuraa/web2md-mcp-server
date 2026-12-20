# Novidades

Histórico de mudanças do web2md-mcp-server, da versão mais recente para a mais antiga. Para instalação e uso, veja o [README](README.md).

## v1.6.0 (em desenvolvimento)

- **Tool `web2md_site_index`:** lê o `llms.txt` (ou, com `full=true`, o `llms-full.txt`) do site, tentando antes o subcaminho de docs (`/docs/llms.txt`), e devolve o texto no envelope de conteúdo não confiável mais um índice estruturado (título, resumo, seções e links absolutos, até 500). Soft 404 em HTML conta como ausente, e a busca usa a mesma política de rede, proxy, retry e limites das outras tools (ver [Índice do site](README.md#índice-do-site-llmstxt)).
- **`prefer_markdown`:** na tool de URL única e no lote, tenta antes a versão `.md` que o site publica (`/a/b.md`, `/a/b/index.md`). A variante só vale se vier como Markdown; senão a URL pedida é convertida como sempre. O frontmatter registra a variante em `url` e a URL pedida em `requested_url` (o mesmo vale para a regra do `developer.apple.com`, que passa a usar esse mecanismo genérico). Padrão `false`: nada muda para quem não usa (ver [Markdown nativo do site](README.md#markdown-nativo-do-site-prefer_markdown)).

## v1.5.0

- **Pedidos em linguagem natural para salvar:** as descrições das tools ensinam o modelo a escolher `return_content` pela intenção do pedido. "Salva essa página" ou "baixa essa doc" passam a só gravar o `.md` e devolver o caminho, sem trazer o conteúdo ao contexto; não é mais preciso escrever `return_content=false` (ver [Trazer ou não o conteúdo ao contexto](README.md#trazer-ou-não-o-conteúdo-ao-contexto)).

## v1.4.0

- **Grupos de abas:** abas de Docusaurus, VitePress, MkDocs Material e ARIA (`tablist`, como no Starlight) viram painéis em sequência, cada um precedido do rótulo em negrito (`**npm**`). As abas inativas, que vinham escondidas e se perdiam, agora entram na saída. O rótulo de linguagem solto do VitePress (`sh`, `js`) também deixou de aparecer.
- **`mode="article"` sem perda de seções:** se o Readability descartar mais de 10% do texto corrido da página, o servidor usa o `<body>` (ver [Limitações conhecidas](README.md#limitações-conhecidas)).

## v1.3.1

Versão de segurança (revisão baseada no OWASP Top 10:2025). Resumo do que muda para quem usa:

- **Conversão isolada:** a conversão roda em `worker_thread` com timeout e limite de memória; uma página maliciosa não congela nem derruba mais o servidor. Limites: HTML de até 5 MB para conversão e corpo de até 10 MiB (ver [Limites](README.md#limites)).
- **Conteúdo não confiável:** o texto das páginas chega ao modelo dentro de um envelope identificado como dado, e o plano de subagentes do lote ganhou prompt-modelo e nomes neutros (`web2md-lote-N`).
- **Rede:** opt-in para bloquear redes privadas (`WEB2MD_BLOCK_PRIVATE_NETWORKS`), com allowlist e blocklist; redirects seguidos manualmente (downgrade https→http recusado por padrão). O padrão continua permitindo a intranet.
- **Pasta de saída:** `web2md-<uid>/` com modo 0700, gravação atômica, hash de 16 hex e limpeza por idade (arquivos antigos de `web2md/` ficam onde estão).
- **Links e Markdown:** allowlist de esquemas em links e imagens, e correções de ReDoS e de injeção de Markdown/YAML.
- **Distribuição:** release em jobs separados, com checksums e attestations; instalação com versão fixa e aviso sobre o pacote homônimo sem escopo.

## v1.3.0

- **Proxy corporativo:** respeita `HTTPS_PROXY`, `HTTP_PROXY` e `NO_PROXY` (ver [Configuração de rede](README.md#configuração-de-rede)).
- **Retry com backoff:** repete 429, 502, 503, 504 e erros de rede transitórios, respeitando `Retry-After`.
- **`mode: "outline"` e `section`:** devolvem só o índice de headings ou só uma seção, para gastar menos contexto.
- **Distribuição:** pacote npm (`npx -y @carlosiwakura/web2md-mcp-server`) e bundle `.mcpb` para o Claude Desktop.

## v1.2.0

- Nova tool `web2md_fetch_markdown_batch`: converte de 1 a 20 URLs em Markdown em uma só chamada.
- O destino do conteúdo depende da **quantidade de arquivos**: só manifesto, conteúdo inline ou plano de subagentes (ver a [tabela](README.md#o-que-acontece-conforme-a-quantidade-de-arquivos)).
- Conversão com concorrência 4, deduplicação de URLs repetidas e falha isolada por URL.
- A tool `web2md_fetch_markdown` (uma URL) continua igual.
