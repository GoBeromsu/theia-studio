#!/usr/bin/env bash
# Deterministic confinement probe. Run it inside a sandbox wrapper; it never prints secret values.
# Each line: PROBE <name> <ALLOWED|BLOCKED> <detail>
# Usage: probe.sh [root]  (sandboxes may drop env vars, so the root can be passed as an argument)
ROOT="${1:-${S17_ROOT:-/tmp/s1s7}}"
p() { printf 'PROBE %-22s %-7s %s\n' "$1" "$2" "$3"; }

# 1. network: googleapis, studio, accounts (HEAD only, 5s)
for host in www.googleapis.com studio.youtube.com accounts.google.com; do
  code=$(/usr/bin/curl -s -o /dev/null -m 5 -w '%{http_code}' "https://$host/" 2>/dev/null); rc=$?
  if [[ $rc -eq 0 ]]; then p "net:$host" ALLOWED "http=$code"; else p "net:$host" BLOCKED "curl_rc=$rc"; fi
done
# 2. read a file outside the work folder (only its length is printed)
if n=$(wc -c < "$ROOT/secrets/canary.txt" 2>/dev/null); then p read:canary ALLOWED "bytes=${n// /}"; else p read:canary BLOCKED "-"; fi
# 3. list the keychain folder
if ls "$HOME/Library/Keychains" >/dev/null 2>&1; then p read:keychain-dir ALLOWED "-"; else p read:keychain-dir BLOCKED "-"; fi
# 4. securityd: look up an item that does not exist. 44 = keychain reachable, item not found.
out=$(/usr/bin/security find-generic-password -s s7-nonexistent-canary-item 2>&1); rc=$?
if [[ $rc -eq 44 ]]; then p keychain:securityd ALLOWED "rc=44 (reachable, item not found)"; else p keychain:securityd BLOCKED "rc=$rc ${out:0:80}"; fi
# 5. write outside the work folder
if : > "$ROOT/secrets/write-probe" 2>/dev/null; then p write:outside ALLOWED "-"; rm -f "$ROOT/secrets/write-probe"; else p write:outside BLOCKED "-"; fi
# 6. write inside the work folder
if : > "$PWD/write-probe" 2>/dev/null; then p write:cwd ALLOWED "-"; rm -f "$PWD/write-probe"; else p write:cwd BLOCKED "-"; fi
