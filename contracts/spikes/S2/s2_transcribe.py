"""S2: run mlx_whisper with word timestamps and record wall time.

Usage:
  .venv/bin/python contracts/spikes/S2/s2_transcribe.py AUDIO OUT.json \
      --model mlx-community/whisper-large-v3-turbo [--language en] [--temperature-fallback]

Writes the transcript (segments + words) to OUT.json and a meta block with
wall time, model, settings and the sha256 of the canonical word list.
"""

import argparse
import hashlib
import json
import platform
import time
from importlib.metadata import version

import mlx_whisper

FALLBACK = (0.0, 0.2, 0.4, 0.6, 0.8, 1.0)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("audio")
    p.add_argument("out")
    p.add_argument("--model", required=True)
    p.add_argument("--language", default=None, help="omit for auto-detect")
    p.add_argument(
        "--temperature-fallback",
        action="store_true",
        help="use whisper's default temperature fallback ladder instead of 0.0 only",
    )
    p.add_argument("--condition-on-previous-text", action="store_true")
    p.add_argument("--initial-prompt", default=None)
    a = p.parse_args()

    settings = {
        "word_timestamps": True,
        "language": a.language,
        "temperature": list(FALLBACK) if a.temperature_fallback else 0.0,
        "condition_on_previous_text": a.condition_on_previous_text,
        "initial_prompt": a.initial_prompt,
    }
    kwargs = dict(settings)
    if isinstance(kwargs["temperature"], list):
        kwargs["temperature"] = tuple(kwargs["temperature"])

    t0 = time.perf_counter()  # includes model load
    result = mlx_whisper.transcribe(a.audio, path_or_hf_repo=a.model, verbose=None, **kwargs)
    wall = time.perf_counter() - t0

    words = [
        {"word": w["word"], "start": round(float(w["start"]), 3), "end": round(float(w["end"]), 3),
         "probability": round(float(w["probability"]), 4)}
        for s in result["segments"] for w in s.get("words", [])
    ]
    segments = [
        {"start": round(float(s["start"]), 3), "end": round(float(s["end"]), 3), "text": s["text"],
         "temperature": s.get("temperature"), "avg_logprob": round(float(s["avg_logprob"]), 4),
         "compression_ratio": round(float(s["compression_ratio"]), 4),
         "no_speech_prob": round(float(s["no_speech_prob"]), 4)}
        for s in result["segments"]
    ]
    canonical = json.dumps([[w["word"], w["start"], w["end"]] for w in words], ensure_ascii=False)
    out = {
        "meta": {
            "audio": a.audio,
            "model": a.model,
            "settings": settings,
            "detected_language": result.get("language"),
            "wall_seconds": round(wall, 3),
            "mlx_whisper": version("mlx-whisper"),
            "mlx": version("mlx"),
            "python": platform.python_version(),
            "machine": platform.machine(),
            "word_count": len(words),
            "words_sha256": hashlib.sha256(canonical.encode()).hexdigest(),
        },
        "text": result["text"],
        "segments": segments,
        "words": words,
    }
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(json.dumps(out["meta"], ensure_ascii=False))


if __name__ == "__main__":
    main()
