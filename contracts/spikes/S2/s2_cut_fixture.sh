#!/usr/bin/env bash
# S2: cut the 60-second fixture from the owner's local recording (read only).
# video.mov carries two mono AAC tracks: stream 0:1 is the microphone (speech),
# stream 0:2 is system audio (silent for ~95% of the recording). camera.mov has no audio.
set -euo pipefail

SRC_DIR="${S2_SRC_DIR:?set S2_SRC_DIR to the folder that holds the owner recording video.mov}"
START="${S2_START:-340}"   # 05:40 in the source; contains the Korean word "이중사용" inside English speech
DUR=60
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT="$ROOT/media"
mkdir -p "$OUT"

ffmpeg -nostdin -v error -y -ss "$START" -t "$DUR" -i "$SRC_DIR/video.mov" \
  -map 0:0 -map 0:1 \
  -vf scale=1280:-2 -c:v libx264 -preset veryfast -crf 23 \
  -c:a aac -b:a 128k -ac 1 -ar 48000 \
  -movflags +faststart "$OUT/fixture-60s.mp4"

# 16 kHz mono PCM copy for energy analysis (same sample rate whisper resamples to).
ffmpeg -nostdin -v error -y -i "$OUT/fixture-60s.mp4" -map 0:a:0 -ac 1 -ar 16000 -c:a pcm_s16le "$OUT/fixture-60s.wav"

ffprobe -v error -show_entries format=duration:stream=index,codec_type,codec_name,sample_rate,channels,width,height -of compact "$OUT/fixture-60s.mp4"
shasum -a 256 "$OUT/fixture-60s.mp4" "$OUT/fixture-60s.wav"
