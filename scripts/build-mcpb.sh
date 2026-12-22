#!/usr/bin/env bash
# Builds web2md.mcpb (MCP Bundle for Claude Desktop) without touching the working tree.
# Assembles a staging folder in .mcpb-staging/ with: manifest.json, icon.png, dist/ and
# production-only node_modules (npm ci --omit=dev), then validates and packs it.
# The mcpb CLI comes from devDependencies (version pinned in package.json + lockfile);
# nothing is downloaded at run time (npm exec --no-install). Requires `npm ci` first.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE="$ROOT/.mcpb-staging"
OUT="${1:-$ROOT/web2md.mcpb}"

cd "$ROOT"

echo "==> build"
npm run build

echo "==> staging in $STAGE"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp manifest.json icon.png package.json package-lock.json LICENSE README.md README.pt-BR.md "$STAGE/"
cp -R dist "$STAGE/dist"
find "$STAGE/dist" -name '*.map' -delete

echo "==> production dependencies (npm ci --omit=dev)"
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)

echo "==> validate manifest"
npm exec --no-install -- mcpb validate "$STAGE/manifest.json"

echo "==> pack"
rm -f "$OUT"
npm exec --no-install -- mcpb pack "$STAGE" "$OUT"

rm -rf "$STAGE"
echo "==> done: $OUT ($(du -h "$OUT" | cut -f1))"
