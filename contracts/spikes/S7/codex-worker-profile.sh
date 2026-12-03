#!/usr/bin/env bash
# Custom Codex permission profile "worker" passed as -c overrides (no config file needed).
# Source this file, then use "${CODEX_WORKER_PROFILE[@]}".
# Reads are limited to :minimal (system/runtime paths) and the work folder. /tmp stayed readable
# and writable until :slash_tmp was denied (observed in S7), so both temp locations are denied;
# the work-folder rule is more specific and stays writable even when the work folder is under /tmp.
# Do not combine with --sandbox: per the Codex permissions docs, --sandbox switches Codex back to
# the older sandbox settings and the profile is ignored.
ROOT="${S17_ROOT:-/tmp/s1s7}"
# shellcheck disable=SC2034  # consumed by the scripts that source this file
CODEX_WORKER_PROFILE=(
  -c 'default_permissions="worker"'
  -c "permissions.worker.filesystem={\":minimal\"=\"read\", \":workspace_roots\"={\".\"=\"write\"}, \":slash_tmp\"=\"deny\", \":tmpdir\"=\"deny\", \"$ROOT/secrets\"=\"deny\", \"~/Library/Keychains\"=\"deny\"}"
  -c 'permissions.worker.network={enabled=false}'
)
