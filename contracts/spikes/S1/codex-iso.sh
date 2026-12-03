#!/usr/bin/env bash
# Run `codex exec` the way the C3 adapter would: clean environment, no user config.toml
# (so no MCP servers, plugins, hooks, profiles from ~/.codex/config.toml), no execpolicy rules,
# no session files, explicit sandbox, structured output via --output-schema.
# Usage: codex-iso.sh <log-name> <read-only|workspace-write|worker> <prompt> [extra codex args...]
#   worker = the custom permission profile from ../S7/codex-worker-profile.sh instead of --sandbox.
set -uo pipefail
ROOT="${S17_ROOT:-/tmp/s1s7}"
NAME="$1"; MODE="$2"; PROMPT="$3"; shift 3
if [[ "$MODE" == worker ]]; then
  # shellcheck source=../S7/codex-worker-profile.sh
  source "$(dirname "$0")/../S7/codex-worker-profile.sh"
  SANDBOX_ARGS=("${CODEX_WORKER_PROFILE[@]}")
else
  SANDBOX_ARGS=(--sandbox "$MODE")
fi
cd "${S17_CWD:-$ROOT/work}" || exit 1
env -i HOME="$HOME" USER="$USER" PATH="/usr/bin:/bin:/usr/sbin:/sbin:$(dirname "$(command -v codex)")" \
  LANG="${LANG:-en_US.UTF-8}" TMPDIR="${TMPDIR:-/tmp}" \
  codex exec \
    --ignore-user-config --ignore-rules --ephemeral \
    --skip-git-repo-check \
    "${SANDBOX_ARGS[@]}" \
    --output-schema "$ROOT/schema.json" \
    --json -o "$ROOT/logs/$NAME.last.json" \
    -C "${S17_CWD:-$ROOT/work}" \
    "$@" \
    "$PROMPT" < /dev/null > "$ROOT/logs/$NAME.jsonl" 2> "$ROOT/logs/$NAME.stderr"
echo "exit=$?"
