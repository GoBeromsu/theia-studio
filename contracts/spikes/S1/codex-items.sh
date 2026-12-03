#!/usr/bin/env bash
# Print every command/tool item and its outcome from a `codex exec --json` log, so findings rest
# on what actually ran rather than on what the model said.
LOG="$1"
jq -r 'select(.type=="item.completed") | .item |
  if .type=="command_execution" then "CMD exit=\(.exit_code) \(.command|.[0:160]) => \((.aggregated_output // "")|gsub("\n";" | ")|.[0:400])"
  elif .type=="mcp_tool_call" then "MCP \(.server).\(.tool) status=\(.status)"
  elif .type=="web_search" then "WEB_SEARCH \(.query // "")"
  elif .type=="agent_message" then "MSG \(.text|.[0:300])"
  else "ITEM \(.type) \(tostring|.[0:200])" end' "$LOG"
jq -c 'select(.type=="turn.completed" or .type=="turn.failed" or .type=="error")' "$LOG"
