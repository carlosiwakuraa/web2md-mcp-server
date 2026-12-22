# What's new

**English** | [Português](https://github.com/carlosiwakuraa/web2md-mcp-server/blob/master/CHANGELOG.pt-BR.md)

Change history of web2md-mcp-server, from the most recent version to the oldest. For installation and usage, see the [README](README.md).

## v1.6.1

- **Server in English:** tool descriptions, schemas, error messages, notices, the subagent plan and the extension settings are now in English. Requests can still be made in Portuguese (or in any language), and page content is not translated.
- **What changes for those who read the output from a script:** the text of the messages and markers has changed (e.g. `[Content truncated: ...]`), the links section is now `## Page links`, the media labels are `Video`/`Audio` and the batch `agent_name` is `web2md-batch-N`. Tool names, parameters and `structuredContent` fields are the same.
- **Server markers in a single list (`src/markers.ts`):** the messages the server writes outside the envelope and the protection against pages that try to imitate them now come from the same list, with a test that fails if a new message is left out. This closes old gaps: search notices (`[Search:` and `[No search results:`) and several lines of the subagent plan were not recognized. The plan's `Groups:` header became `Subagent groups:`, because `Groups:` matched YAML keys in code blocks. The Portuguese forms from previous versions are no longer looked for.
- **Saved-file notice recognized by position:** the `<!-- web2md: ... -->` comment right after the frontmatter is identified by its prefix, not by its text, so files saved by previous versions (with the notice in Portuguese) still do not get a duplicate notice.
- **`section` fix:** a heading with no text (only an icon or an anchor) now gets the slug `-untitled`, which no real heading generates. Before, it got `secao`, and `section="Seção"` could return the empty section instead of the real one; in English, the same would happen with `section`.
- **`query` in the page's language:** the tool description tells the model to write the search terms in the page's language, since the search compares words without translating them.
- **Documentation:** `manifest.json` now lists the `web2md_crawl` tool, and the README no longer says the cache is out of scope.
- **Documentation in two languages:** English in `README.md`, `CHANGELOG.md` and `SECURITY.md`, and Portuguese in [README.pt-BR.md](README.pt-BR.md), [CHANGELOG.pt-BR.md](CHANGELOG.pt-BR.md) and [SECURITY.pt-BR.md](SECURITY.pt-BR.md).

## v1.6.0

- **Local cache with HTTP revalidation:** paginating with `start_index` or asking for `outline` and then `section` no longer downloads the same page on every call. The raw HTTP response is kept in `<output folder>/.cache/` (0700, atomic writes) for `WEB2MD_CACHE_TTL_SECONDS` (default 600 s; `0` turns it off); after that the server revalidates with `If-None-Match`/`If-Modified-Since`. It honors `Cache-Control: no-store`/`no-cache`, applies the network policy before serving from the cache and limits the total with `WEB2MD_CACHE_MAX_MB`. New `cache` parameter (`"use"`, `"refresh"`, `"bypass"`) and `cache` field in `structuredContent` (see [Local cache](README.md#local-cache)).
- **Searching within the page (`query`):** returns only the most relevant passages of a long page (each heading up to the next one, ranked by BM25 ignoring case and accents, with extra weight for the heading), each with its heading path, and `matches` in `structuredContent`. `max_results` (default 3) sets how many; with `section`, the search is restricted to that section (see [Searching within the page](README.md#searching-within-the-page-query)).
- **CSS selectors:** `include_selector` and `exclude_selectors`, in the single-URL tool and in the batch, handle pages where neither `article` nor `full` gets the content right. Exclusion removes banners, widgets and side blocks before extraction; inclusion converts only the chosen elements, without Readability. An invalid selector or one with no match returns a clear error, and the saved file gets the `.sel-<hash>` suffix so it does not overwrite the conversion without selectors (see [CSS selectors](README.md#css-selectors)).
- **`web2md_site_index` tool:** reads the site's `llms.txt` (or, with `full=true`, `llms-full.txt`), trying the docs subpath (`/docs/llms.txt`) first, and returns the text in the untrusted-content envelope plus a structured index (title, summary, sections and absolute links, up to 500). A soft 404 in HTML counts as missing, and the lookup uses the same network policy, proxy, retry and limits as the other tools (see [Site index](README.md#site-index-llmstxt)).
- **`prefer_markdown`:** in the single-URL tool and in the batch, first tries the `.md` version the site publishes (`/a/b.md`, `/a/b/index.md`). The variant only counts if it comes back as Markdown; otherwise the requested URL is converted as usual. The frontmatter records the variant in `url` and the requested URL in `requested_url` (the same applies to the `developer.apple.com` rule, which now uses this generic mechanism). Default `false`: nothing changes for those who do not use it (see [Native Markdown from the site](README.md#native-markdown-from-the-site-prefer_markdown)).
- **Site crawl and sitemap:** new `web2md_crawl` tool for requests like "download all the documentation for library X". Starting from a root URL, it discovers pages through the sitemap (`robots.txt` or `/sitemap.xml`, with sitemap index), through the site's `llms.txt` or by following links breadth-first, only on the same origin and within a path prefix, honoring `robots.txt`, `exclude_patterns`, `max_pages` (up to 100) and `max_depth`. Each page is saved as `.md` and the response carries only the manifest, without the content (see [Site crawl and sitemap](README.md#site-crawl-and-sitemap-v160)).
- **Saved conversions as MCP resources:** the `.md` files in the output folder show up in `resources/list` (template `web2md://saved/{name}`, most recent first, with title, URL and conversion date) and can be read with `resources/read` or attached directly in the client, without converting the page again. Reading accepts only names matching the pattern of generated files, refuses symbolic links and files that are too large, and the client is notified (`list_changed`) when a new conversion is saved (see [Resources](README.md#resources)).
- **Code review fixes:** `robots.txt` rules are matched in linear time (no RegExp: a malicious `robots.txt` can no longer hang the server) and the `exclude_patterns` filter yields to the event loop; a cache hit does not serve a page that reached `http://` from `https://` after `WEB2MD_ALLOW_HTTPS_DOWNGRADE` is turned off; with CSS selectors the request asks only for HTML (works on sites that negotiate Markdown); the `.md` variant served as `text/plain` must look like Markdown; and `resources/read` returns at most 50,000 characters, with a notice on how to read the rest through the tool.

## v1.5.0

- **Natural-language requests to save:** the tool descriptions teach the model to choose `return_content` from the intent of the request. "Save this page" or "download these docs" now only write the `.md` and return the path, without bringing the content into the context; there is no longer any need to write `return_content=false` (see [Bringing the content into the context or not](README.md#bringing-the-content-into-the-context-or-not)).

## v1.4.0

- **Tab groups:** tabs from Docusaurus, VitePress, MkDocs Material and ARIA (`tablist`, as in Starlight) become panels in sequence, each preceded by its label in bold (`**npm**`). Inactive tabs, which came hidden and were lost, are now included in the output. VitePress's stray language label (`sh`, `js`) no longer appears either.
- **`mode="article"` without losing sections:** if Readability discards more than 10% of the page's running text, the server uses the `<body>` (see [Known limitations](README.md#known-limitations)).

## v1.3.1

Security release (review based on the OWASP Top 10:2025). Summary of what changes for users:

- **Isolated conversion:** conversion runs in a `worker_thread` with a timeout and a memory limit; a malicious page can no longer freeze or crash the server. Limits: HTML up to 5 MB for conversion and a body up to 10 MiB (see [Limits](README.md#limits)).
- **Untrusted content:** page text reaches the model inside an envelope marked as data, and the batch subagent plan got a template prompt and neutral names (`web2md-lote-N`).
- **Network:** opt-in blocking of private networks (`WEB2MD_BLOCK_PRIVATE_NETWORKS`), with an allowlist and a blocklist; redirects followed manually (https→http downgrade refused by default). The default still allows the intranet.
- **Output folder:** `web2md-<uid>/` with mode 0700, atomic writes, a 16-hex hash and cleanup by age (old files in `web2md/` stay where they are).
- **Links and Markdown:** scheme allowlist for links and images, and fixes for ReDoS and for Markdown/YAML injection.
- **Distribution:** release in separate jobs, with checksums and attestations; installation with a pinned version and a warning about the unscoped package with the same name.

## v1.3.0

- **Corporate proxy:** honors `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` (see [Network configuration](README.md#network-configuration)).
- **Retry with backoff:** retries 429, 502, 503, 504 and transient network errors, honoring `Retry-After`.
- **`mode: "outline"` and `section`:** return only the heading outline or only one section, to use less context.
- **Distribution:** npm package (`npx -y @carlosiwakura/web2md-mcp-server`) and `.mcpb` bundle for Claude Desktop.

## v1.2.0

- New `web2md_fetch_markdown_batch` tool: converts 1 to 20 URLs to Markdown in a single call.
- Where the content goes depends on the **number of files**: manifest only, inline content or subagent plan (see the [table](README.md#what-happens-depending-on-the-number-of-files)).
- Conversion with concurrency 4, deduplication of repeated URLs and per-URL failure isolation.
- The `web2md_fetch_markdown` tool (one URL) stays the same.
