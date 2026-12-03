#!/usr/bin/env bash
# Spike S4: read-only Studio reachability probe. The probe itself is packages/publishing/scripts/s4-studio-probe.ts
# (playwright may be imported only from packages/publishing, tools/ownership rule playwright-outside-publishing).
#
#   contracts/spikes/S4/run.sh logged-out                 # fresh empty profile: what Studio does without a session
#   contracts/spikes/S4/run.sh profile <private video id> # dedicated profile <data_root>/chrome-profile, no clicks
#   contracts/spikes/S4/run.sh editors <private video id> # same, and open editor panels/menus (never Save/Pin)
#
# Output is a JSON report on stdout. It never contains cookies or tokens.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
PROBE="$ROOT/packages/publishing/scripts/s4-studio-probe.ts"
PROFILE="${STUDIO_CHROME_PROFILE:-$HOME/StudioData/chrome-profile}"
case "${1:-}" in
  logged-out)
    tmp=$(mktemp -d /tmp/s4-empty-profile.XXXXXX)
    trap 'rm -rf "$tmp"' EXIT
    node "$PROBE" --profile "$tmp" --video dQw4w9WgXcQ ;;
  profile)
    [[ -d "$PROFILE" ]] || { echo "dedicated Chrome profile $PROFILE does not exist (plan 5.2 setup step 4)" >&2; exit 2; }
    node "$PROBE" --profile "$PROFILE" --video "${2:?private video id}" --headed ;;
  editors)
    [[ -d "$PROFILE" ]] || { echo "dedicated Chrome profile $PROFILE does not exist (plan 5.2 setup step 4)" >&2; exit 2; }
    node "$PROBE" --profile "$PROFILE" --video "${2:?private video id}" --headed --open-editors ;;
  *) echo "usage: $0 logged-out | profile <video id> | editors <video id>" >&2; exit 64 ;;
esac
