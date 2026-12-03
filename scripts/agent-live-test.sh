#!/bin/sh
# Live check with a real agent: Claude Code talks to sealbook, sealbook fronts the test MCP server.
# Uses a temporary --mcp-config file and --strict-mcp-config, so no Claude Code config file is touched.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
NODE=$(command -v node)
T=$(mktemp -d)
cat > "$T/mcp.json" <<JSON
{"mcpServers":{"sb":{"command":"$NODE","args":["$ROOT/bin/sealbook.js","serve","--home","$T/home","--","$NODE","$ROOT/test/fixtures/echo-server.js"]}}}
JSON
cd "$T"
claude -p "Use the sb echo tool to echo 'sealbook live test', then call the sb pii tool, then call sealbook_query with op timeline. Reply with the echoed text and how many timeline lines start with '#'." \
  --mcp-config "$T/mcp.json" --strict-mcp-config \
  --allowedTools "mcp__sb__echo mcp__sb__pii mcp__sb__sealbook_query" < /dev/null
echo "--- sealbook view of the same session"
"$NODE" "$ROOT/bin/sealbook.js" verify --home "$T/home"
"$NODE" "$ROOT/bin/sealbook.js" timeline --home "$T/home"
printf 'raw phone number occurrences in log: '; grep -c "010-1234-5678" "$T/home/log/chain.jsonl" || true
