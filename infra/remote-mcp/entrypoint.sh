#!/bin/bash
# Khala's MCP server listens on loopback only; socat is the container's one way in.
set -u
: "${PUBLIC_URL:?set PUBLIC_URL to the public https origin}"
session="${KHALA_REMOTE_SESSION:-dot}"
trap 'kill $(jobs -p) 2>/dev/null; wait; exit 0' TERM INT
khala mcp --http --session "$session" --public-url "$PUBLIC_URL" --port 8787 &
server=$!
socat "TCP-LISTEN:${PORT:-8080},fork,reuseaddr" TCP:127.0.0.1:8787 &
proxy=$!
# While nothing is connected, keep one fresh pairing code (10 min, single use) in the private service log.
while true; do
  khala mcp grants --session "$session" | grep -q 'active$' || khala mcp grant --session "$session"
  sleep "${PAIRING_INTERVAL:-540}"
done &
# If the server or the proxy dies, exit so the platform restarts both.
wait -n "$server" "$proxy"
kill $(jobs -p) 2>/dev/null
wait
exit 1
