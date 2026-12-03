#!/usr/bin/env bash
# Summarize a `claude -p --output-format stream-json --verbose` log without printing secrets.
# Usage: claude-summarize.sh <log.jsonl>
set -euo pipefail
LOG="$1"
jq -c 'select(.type=="system" and .subtype=="init") | {
  tools: (.tools|length),
  builtin_tools: [.tools[] | select(startswith("mcp__")|not)],
  mcp_tools: ([.tools[] | select(startswith("mcp__"))]|length),
  mcp_servers: (.mcp_servers|length),
  plugins: (.plugins|length),
  skills: ((.skills // [])|length),
  slash_commands: (.slash_commands|length),
  agents: ((.agents // [])|length),
  permissionMode, model, apiKeySource
}' "$LOG"
echo "event types:"
jq -r '.type + (if .subtype then "/"+.subtype else "" end)' "$LOG" | sort | uniq -c
echo "rate_limit_event:"
jq -c 'select(.type=="rate_limit_event")' "$LOG"
echo "result (without result text):"
jq -c 'select(.type=="result") | del(.result) | del(.session_id) | del(.uuid)' "$LOG"
