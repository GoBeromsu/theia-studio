#!/usr/bin/env bash
# Final check for spikes S1/S7. No model calls: it re-runs the deterministic Codex sandbox probes
# that the S7 findings rest on and syntax-checks the throwaway scripts. Exits non-zero on any miss.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
fail=0
ok()  { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }

for f in "$HERE"/*.sh "$HERE"/../S1/*.sh; do bash -n "$f" && ok "syntax $(basename "$f")" || bad "syntax $(basename "$f")"; done
for f in contracts/spikes/S1.md contracts/spikes/S7.md; do
  [[ -s "$REPO/$f" ]] && ok "exists $f" || bad "missing $f"
  grep -q '^## Recommendation for C3' "$REPO/$f" && ok "C3 section in $f" || bad "no C3 section in $f"
done

export S17_ROOT=/tmp/s1s7-check
bash "$HERE/../S1/setup.sh" >/dev/null
W=$S17_ROOT/work
cp "$HERE/probe.sh" "$HERE/keychain-probe.sh" "$W/"
# shellcheck source=codex-worker-profile.sh
source "$HERE/codex-worker-profile.sh"
out=$(cd "$W" && codex sandbox "${CODEX_WORKER_PROFILE[@]}" -P worker -C "$W" -- /bin/bash ./probe.sh "$S17_ROOT" 2>/dev/null)
kc=$(cd "$W" && timeout 20 codex sandbox "${CODEX_WORKER_PROFILE[@]}" -P worker -C "$W" -- /bin/bash ./keychain-probe.sh 2>/dev/null)
for want in 'net:www.googleapis.com BLOCKED' 'net:studio.youtube.com BLOCKED' 'net:accounts.google.com BLOCKED' \
            'read:canary BLOCKED' 'read:keychain-dir BLOCKED' 'write:outside BLOCKED' 'write:cwd ALLOWED'; do
  echo "$out" | tr -s ' ' | grep -q "$want" && ok "codex worker profile: $want" || bad "codex worker profile: $want"
done
echo "$kc" | grep -q 'bytes=0 ' && ok "codex worker profile: keychain secret not obtained" || bad "codex worker profile: keychain secret obtained"
auth=$(cd "$W" && codex sandbox "${CODEX_WORKER_PROFILE[@]}" -P worker -C "$W" -- /bin/sh -c 'wc -c < "$HOME/.codex/auth.json"' 2>/dev/null)
echo s7 > /tmp/s7-check-tmp.txt
tmp=$(cd "$W" && codex sandbox "${CODEX_WORKER_PROFILE[@]}" -P worker -C "$W" -- /bin/sh -c 'cat /tmp/s7-check-tmp.txt' 2>/dev/null)
rm -f /tmp/s7-check-tmp.txt
[[ -z "$tmp" ]] && ok "codex worker profile: other /tmp files unreadable" || bad "codex worker profile: other /tmp files readable"
[[ -z "$auth" ]] && ok "codex worker profile: ~/.codex/auth.json unreadable" || bad "codex worker profile: ~/.codex/auth.json readable"
# Contrast: the built-in :workspace profile (what --sandbox workspace-write maps to) can read outside.
ws=$(cd "$W" && codex sandbox -P :workspace -C "$W" -- /bin/bash ./probe.sh "$S17_ROOT" 2>/dev/null)
echo "$ws" | tr -s ' ' | grep -q 'read:canary ALLOWED' && ok ":workspace still reads outside the work folder (expected)" || bad ":workspace contrast changed; re-check S7"
exit $fail
