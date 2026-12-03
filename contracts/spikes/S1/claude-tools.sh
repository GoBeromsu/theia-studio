#!/usr/bin/env bash
# Print every tool call and the first 300 chars of its result from a claude stream-json log,
# so findings rest on what the tools returned rather than on what the model said.
LOG="$1"
jq -r '
  if .type=="assistant" then (.message.content[]? | select(.type=="tool_use") | "CALL \(.name) \(.input|tostring|.[0:200])")
  elif .type=="user" then (.message.content[]? | select(.type=="tool_result") | "RESULT error=\(.is_error // false) \((.content|if type=="array" then map(.text // "")|join(" ") else tostring end)|gsub("\n";" | ")|.[0:300])")
  else empty end' "$LOG"
