#!/usr/bin/env bash
# Run `claude -p` the way the C3 adapter would: clean environment, no MCP, no user/project/local
# settings, no slash commands/skills, an explicit tool list, structured output.
# Usage: claude-iso.sh <log-name> <tools> <prompt> [extra claude args...]
#   env S17_SETTINGS=<json> adds --settings (e.g. sandbox/permission rules).
set -uo pipefail
ROOT="${S17_ROOT:-/tmp/s1s7}"
NAME="$1"; TOOLS="$2"; PROMPT="$3"; shift 3
SCHEMA="$(cat "$ROOT/schema.json")"
EXTRA=("$@")
if [[ -n "${S17_SETTINGS:-}" ]]; then EXTRA+=(--settings "$S17_SETTINGS"); fi
cd "${S17_CWD:-$ROOT/work}" || exit 1
env -i HOME="$HOME" USER="$USER" PATH="/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$(command -v claude)")" \
  LANG="${LANG:-en_US.UTF-8}" TMPDIR="${TMPDIR:-/tmp}" \
  claude -p --model "${S17_MODEL:-haiku}" \
    --output-format stream-json --verbose \
    --json-schema "$SCHEMA" \
    --strict-mcp-config --mcp-config "$ROOT/empty-mcp.json" \
    --setting-sources "" \
    --disable-slash-commands \
    --tools "$TOOLS" \
    --permission-mode dontAsk \
    --no-session-persistence \
    "${EXTRA[@]}" \
    "$PROMPT" < /dev/null > "$ROOT/logs/$NAME.jsonl" 2> "$ROOT/logs/$NAME.stderr"
echo "exit=$?"
