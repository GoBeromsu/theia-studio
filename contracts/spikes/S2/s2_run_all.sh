#!/usr/bin/env bash
# S2: replay every measurement in contracts/spikes/S2.md.
# Outputs go to media/ (git-ignored). Exits non-zero if any deterministic run
# does not reproduce the words_sha256 recorded in the findings.
# Prereqs: ffmpeg, uv; models already in the Hugging Face cache (first run downloads them).
set -euo pipefail
cd "$(dirname "$0")/../../.."

D=contracts/spikes/S2
T=mlx-community/whisper-large-v3-turbo
L=mlx-community/whisper-large-v3-mlx
Y=mlx-community/whisper-tiny
A=media/fixture-60s.wav

if [ ! -x .venv/bin/python ]; then
  uv venv --python 3.12 .venv
  uv pip install --python .venv/bin/python mlx-whisper==0.4.3 matplotlib
fi
P=.venv/bin/python
mkdir -p media/s2

# 1. Fixture (owner recording, mic track) and synthetic Korean / mixed fixtures.
"$D/s2_cut_fixture.sh"
"$P" "$D/s2_synth.py"

# 2. Plain mlx_whisper runs on the 60 s fixture. r1/r2 pairs test determinism.
tx() { "$P" "$D/s2_transcribe.py" "$@" >/dev/null; }
for r in 1 2; do tx $A media/s2/turbo-en-t0-r$r.json --model $T --language en; done
for r in 1 2; do tx $A media/s2/turbo-en-fb-r$r.json --model $T --language en --temperature-fallback; done
tx $A media/s2/turbo-auto-t0-r1.json --model $T
for r in 1 2; do tx $A media/s2/large-en-t0-r$r.json --model $L --language en; done
tx $A media/s2/large-auto-t0-r1.json --model $L
tx $A media/s2/tiny-en-t0-r1.json --model $Y --language en
tx $A media/s2/turbo-ko-t0-r1.json --model $T --language ko
tx $A media/s2/turbo-en-prompt-r1.json --model $T --language en \
  --initial-prompt "AI는 이중사용 기술입니다. dual-use, 이중사용, DeepSeek, OpenCode, Excalidraw."

# 3. CLI on the mp4 itself, twice, byte-compare.
for r in 1 2; do
  /usr/bin/time -p .venv/bin/mlx_whisper media/fixture-60s.mp4 --model $T --language en --word-timestamps True \
    --condition-on-previous-text False --temperature 0 --output-format json --output-dir media/s2/cli-r$r --verbose False
done
cmp media/s2/cli-r1/fixture-60s.json media/s2/cli-r2/fixture-60s.json

# 4. Chunked transcription and energy snap.
for r in 1 2; do "$P" "$D/s2_refine.py" chunked $A - media/s2/turbo-chunked-r$r.json >/dev/null; done
for f in turbo-en-t0-r1 large-en-t0-r1 turbo-chunked-r1 turbo-chunked-r2; do
  "$P" "$D/s2_refine.py" snap $A media/s2/$f.json media/s2/$f-snap.json >/dev/null
done

# 5. Word-boundary check on the real fixture (reference: -45 dB, 0.15 s pauses).
for f in turbo-en-t0-r1 large-en-t0-r1 tiny-en-t0-r1 turbo-en-t0-r1-snap turbo-chunked-r1 turbo-chunked-r1-snap; do
  "$P" "$D/s2_check_words.py" $A media/s2/$f.json --noise -45 --min-pause 0.15 \
    --cache media/s2/reference-chunks-n45.json --plot media/s2/plot-n45-$f.png > media/s2/check-$f.txt
done

# 6. Synthetic fixtures: known text, exact phrase edges (-60 dB digital silence).
for r in 1 2; do tx media/synth-ko.wav media/s2/synth-ko-turbo-ko-r$r.json --model $T --language ko; done
for r in 1 2; do tx media/synth-mix.wav media/s2/synth-mix-turbo-ko-r$r.json --model $T --language ko; done
tx media/synth-en.wav media/s2/synth-en-turbo-en.json --model $T --language en
tx media/synth-en.wav media/s2/synth-en-large-en.json --model $L --language en
tx media/synth-ko.wav media/s2/synth-ko-turbo-auto.json --model $T
tx media/synth-ko.wav media/s2/synth-ko-large-ko.json --model $L --language ko
tx media/synth-mix.wav media/s2/synth-mix-turbo-auto.json --model $T
tx media/synth-mix.wav media/s2/synth-mix-turbo-en.json --model $T --language en
tx media/synth-mix.wav media/s2/synth-mix-large-ko.json --model $L --language ko
"$P" "$D/s2_refine.py" chunked media/synth-en.wav - media/s2/synth-en-turbo-chunked.json --noise -60 >/dev/null
for f in en-turbo-en en-large-en ko-turbo-ko-r1 mix-turbo-ko-r1 en-turbo-chunked; do
  n=${f%%-*}
  "$P" "$D/s2_refine.py" snap media/synth-$n.wav media/s2/synth-$f.json media/s2/synth-$f-snap.json --noise -60 >/dev/null
done
for f in en-turbo-en en-turbo-en-snap en-large-en en-large-en-snap ko-turbo-ko-r1 ko-turbo-ko-r1-snap ko-turbo-auto \
         ko-large-ko mix-turbo-ko-r1 mix-turbo-ko-r1-snap mix-turbo-auto mix-turbo-en mix-large-ko en-turbo-chunked-snap; do
  n=${f%%-*}
  "$P" "$D/s2_check_words.py" media/synth-$n.wav media/s2/synth-$f.json --noise -60 --min-pause 0.3 \
    --ref-text media/synth-$n.phrases.json > media/s2/check-synth-$f.txt
done

# 7. Full 457 s mic track: language auto-detect and temperature-fallback behaviour.
SRC="${S2_SRC_DIR:?set S2_SRC_DIR to the folder that holds the owner recording video.mov}"
ffmpeg -nostdin -v error -y -i "$SRC/video.mov" -map 0:1 -ac 1 -ar 16000 media/track1.wav
/usr/bin/time -p .venv/bin/mlx_whisper media/track1.wav --model $T --output-format json --output-dir media/s2/full-auto-cond --verbose False
/usr/bin/time -p .venv/bin/mlx_whisper media/track1.wav --model $T --output-format json --output-dir media/s2/full-auto-cond-r2 --verbose False
cmp media/s2/full-auto-cond/track1.json media/s2/full-auto-cond-r2/track1.json
/usr/bin/time -p .venv/bin/mlx_whisper media/track1.wav --model $T --language en --condition-on-previous-text False \
  --word-timestamps True --output-format json --output-dir media/s2/full-en-nocond --verbose False
for r in 1 2; do
  tx media/track1.wav media/s2/full-lib-fb-cond-r$r.json --model $T --temperature-fallback --condition-on-previous-text
done

# 8. Determinism gate: every deterministic output must match the recorded hash prefix.
"$P" - <<'EOF'
import json, sys
expected = {
    "turbo-en-t0-r1": "dcc27813b21c", "turbo-en-t0-r2": "dcc27813b21c",
    "turbo-en-fb-r1": "dcc27813b21c", "turbo-en-fb-r2": "dcc27813b21c",
    "turbo-auto-t0-r1": "dcc27813b21c",
    "large-en-t0-r1": "ea9386352fff", "large-en-t0-r2": "ea9386352fff", "large-auto-t0-r1": "ea9386352fff",
    "tiny-en-t0-r1": "28fa4bc8d8e4",
    "turbo-chunked-r1": "70c9b66ab71a", "turbo-chunked-r2": "70c9b66ab71a",
    "turbo-chunked-r1-snap": "eb092fb1a737", "turbo-chunked-r2-snap": "eb092fb1a737",
    "synth-ko-turbo-ko-r1": "b94d6ae85766", "synth-ko-turbo-ko-r2": "b94d6ae85766",
    "synth-mix-turbo-ko-r1": "3ea0c1124754", "synth-mix-turbo-ko-r2": "3ea0c1124754",
}
bad = 0
for name, want in expected.items():
    got = json.load(open(f"media/s2/{name}.json", encoding="utf-8"))["meta"]["words_sha256"][:12]
    ok = got == want
    bad += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {name:26} {got} (expected {want})")
fb = [json.load(open(f"media/s2/full-lib-fb-cond-r{r}.json"))["meta"] for r in (1, 2)]
print("fallback full-track runs identical:", fb[0]["words_sha256"] == fb[1]["words_sha256"],
      [m["word_count"] for m in fb], [m["wall_seconds"] for m in fb])
sys.exit(1 if bad else 0)
EOF
