# Security policy

**English** | [Português](https://github.com/carlosiwakuraa/web2md-mcp-server/blob/master/SECURITY.pt-BR.md)

## Supported versions

Only the latest version published on npm (`@carlosiwakura/web2md-mcp-server`) receives security fixes. Update to the latest version before reporting a problem.

| Version | Supported |
| --- | --- |
| Latest published version (1.x) | Yes |
| Earlier versions | No |

## How to report a vulnerability

**Do not open a public issue** for security problems.

Use GitHub's private vulnerability reporting (Security Advisories):

1. Go to <https://github.com/carlosiwakuraa/web2md-mcp-server/security/advisories/new>.
2. Describe the problem, the affected version, the steps to reproduce and the expected impact.

The report is handled privately until it is fixed. After the fix, the advisory is published with due credit (if you want it).

## Scope

In scope:

- The MCP server (`src/`) and what it publishes: SSRF and access to internal networks, redirects, size and time limits, proxy and certificate handling, writing files outside the output folder, injection into paths and file names, credential leaks.
- The release pipeline (`.github/workflows/`), the npm package, the `.mcpb` bundle and the published checksums and attestations.
- Direct dependencies with a vulnerability that is exploitable in the way the server uses them.

Out of scope:

- The content of the converted web pages: the server returns faithful Markdown of what the page contains, and treating that content as untrusted is the responsibility of the client and the LLM.
- Vulnerabilities in dependencies with no exploitation path in this project (including devDependencies used only in the build).
- Problems that require prior access to the user's computer or account, or a deliberately insecure configuration (for example, turning off TLS verification).
- Denial of service through the volume of requests made by the MCP client itself.

## Verifying the artifacts

Each Release includes `SHA256SUMS` and GitHub provenance attestations for the tarball and the `.mcpb`. See the step-by-step guide in the [Verify a release](README.md#verify-a-release) section of the README.
