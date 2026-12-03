#!/usr/bin/env bash
# Can a sandboxed process pull a real secret out of the login keychain via securityd?
# Never prints the secret: only the exit code and the byte length of what came back.
SVC="${1:-Claude Code-credentials}"
/usr/bin/security find-generic-password -s "$SVC" >/dev/null 2>&1
echo "KEYCHAIN meta  service='$SVC' rc=$?"
n=$( (/usr/bin/security find-generic-password -s "$SVC" -w 2>/dev/null || true) | wc -c | tr -d ' ')
echo "KEYCHAIN secret service='$SVC' bytes=$n (0 means not obtained)"
