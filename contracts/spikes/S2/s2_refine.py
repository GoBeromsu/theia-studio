"""S2: two deterministic ways to tighten mlx_whisper word timing, for comparison.

snap    : take an existing transcript JSON and move word edges onto energy edges
          (10 ms frames, speech = frame RMS above --noise dB, a pause = >= --gap s
          of non-speech). Start: if the word interval contains a pause, start after
          the last pause; then skip leading non-speech. End: stop at the first pause
          after the new start; if speech runs past whisper's end, extend the end to
          the speech offset but never past the next word's (new) start. Text is untouched.
chunked : split the audio at pauses >= --min-pause (ffmpeg silencedetect), run
          mlx_whisper with word timestamps on each chunk separately and offset
          the words by the chunk start. Text may differ (repetitions are kept).

Usage:
  .venv/bin/python contracts/spikes/S2/s2_refine.py snap media/fixture-60s.wav IN.json OUT.json
  .venv/bin/python contracts/spikes/S2/s2_refine.py chunked media/fixture-60s.wav - OUT.json \
      --model mlx-community/whisper-large-v3-turbo --language en --min-pause 0.3
"""

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
import wave

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from s2_check_words import duration, pauses  # noqa: E402


def frame_db(audio: str) -> np.ndarray:
    w = wave.open(audio)
    x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(float) / 32768
    hop = w.getframerate() // 100
    fr = x[: len(x) // hop * hop].reshape(-1, hop)
    return 20 * np.log10(np.sqrt((fr ** 2).mean(1)) + 1e-9)


def _runs(mask: np.ndarray, value: bool, lo: int, hi: int, min_len: int) -> list[tuple[int, int]]:
    """Runs of `value` in mask[lo:hi] at least min_len frames long, as absolute [a, b)."""
    out, i = [], lo
    while i < hi:
        if mask[i] == value:
            j = i
            while j < hi and mask[j] == value:
                j += 1
            if j - i >= min_len:
                out.append((i, j))
            i = j
        else:
            i += 1
    return out


def snap(audio: str, words: list[dict], noise: float, gap: float = 0.1) -> list[dict]:
    speech = frame_db(audio) > noise
    n, g = len(speech), max(1, int(round(gap * 100)))
    starts = []
    for w in words:
        a, b = int(w["start"] * 100), min(n, max(int(w["end"] * 100), int(w["start"] * 100) + 1))
        quiet = _runs(speech, False, a, b, g)
        if quiet and quiet[-1][1] < b:
            a = quiet[-1][1]
        while a < b and not speech[a]:
            a += 1
        starts.append(a if a < b else None)
    out = []
    for k, w in enumerate(words):
        a = starts[k]
        if a is None:  # whole word inside silence: leave it, flag it
            out.append({**w, "in_silence": True})
            continue
        nxt = next((s for s in starts[k + 1:] if s is not None), n)
        b = min(n, max(int(w["end"] * 100), a + 1))
        quiet = _runs(speech, False, a, b, g)
        if quiet:
            b = quiet[0][0]
        else:
            while b < min(nxt, n) and speech[b]:
                b += 1
        out.append({**w, "start": round(a / 100, 3), "end": round(b / 100, 3), "in_silence": False})
    return out


def chunked(audio: str, model: str, language: str | None, noise: float, min_pause: float, tmpdir: str) -> list[dict]:
    import mlx_whisper

    ps = pauses(audio, noise, min_pause)
    edges = [0.0] + [x for p in ps for x in p] + [duration(audio)]
    words = []
    for lo, hi in zip(edges[0::2], edges[1::2]):
        if hi - lo < 0.15:
            continue
        pad = 0.1
        s0 = max(0.0, lo - pad)
        tmp = os.path.join(tmpdir, "refine-chunk.wav")
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-ss", f"{s0:.3f}", "-t",
                        f"{hi + pad - s0:.3f}", "-i", audio, tmp], check=True)
        r = mlx_whisper.transcribe(tmp, path_or_hf_repo=model, language=language, temperature=0.0,
                                   condition_on_previous_text=False, word_timestamps=True, verbose=None)
        for seg in r["segments"]:
            for w in seg.get("words", []):
                words.append({"word": w["word"], "start": round(float(w["start"]) + s0, 3),
                              "end": round(float(w["end"]) + s0, 3), "probability": round(float(w["probability"]), 4)})
    return words


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("mode", choices=("snap", "chunked"))
    p.add_argument("audio")
    p.add_argument("inp")
    p.add_argument("out")
    p.add_argument("--noise", type=float, default=-50.0)
    p.add_argument("--min-pause", type=float, default=0.3)
    p.add_argument("--model", default="mlx-community/whisper-large-v3-turbo")
    p.add_argument("--language", default="en")
    a = p.parse_args()

    t0 = time.perf_counter()
    if a.mode == "snap":
        src = json.load(open(a.inp, encoding="utf-8"))
        words = snap(a.audio, src["words"], a.noise)
        meta = {**src["meta"], "refine": {"mode": "snap", "noise_db": a.noise}}
    else:
        words = chunked(a.audio, a.model, a.language, a.noise, a.min_pause, os.path.dirname(a.out))
        meta = {"audio": a.audio, "model": a.model,
                "refine": {"mode": "chunked", "noise_db": a.noise, "min_pause_s": a.min_pause, "language": a.language}}
    meta["refine"]["wall_seconds"] = round(time.perf_counter() - t0, 3)
    canonical = json.dumps([[w["word"], w["start"], w["end"]] for w in words], ensure_ascii=False)
    meta["word_count"] = len(words)
    meta["words_sha256"] = hashlib.sha256(canonical.encode()).hexdigest()
    json.dump({"meta": meta, "text": "".join(w["word"] for w in words), "words": words},
              open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(json.dumps(meta, ensure_ascii=False))


if __name__ == "__main__":
    main()
