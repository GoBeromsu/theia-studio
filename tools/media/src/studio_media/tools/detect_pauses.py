"""detect-pauses: silences (ffmpeg silencedetect) and filler words (matched against the transcript) on the source timeline.

`words` is a JSON file with a `words` array of {text, start_ms, end_ms} (tool.transcribe.out/1 or a transcript with
the same word shape), or null for silence-only detection. Fillers match case-insensitively after stripping
punctuation; a multi-word filler ("you know") matches consecutive words.
"""

from __future__ import annotations

import re
from typing import Any

from .. import ffmpeg
from ..errors import ToolError
from ..runtime import Context, Result, existing, fixture_data, read_json


def norm(text: str) -> str:
    return re.sub(r"[^\w]+", "", text.casefold())


def find_fillers(words: list[dict[str, Any]], fillers: list[str]) -> list[dict[str, Any]]:
    patterns = sorted({tuple(t for t in (norm(p) for p in f.split()) if t) for f in fillers} - {()}, key=len, reverse=True)
    tokens = [norm(w["text"]) for w in words]
    out = []
    i = 0
    while i < len(words):
        hit = next((p for p in patterns if tuple(tokens[i : i + len(p)]) == p), None)
        if hit is None:
            i += 1
            continue
        span = words[i : i + len(hit)]
        out.append({"start_ms": span[0]["start_ms"], "end_ms": span[-1]["end_ms"], "text": " ".join(w["text"] for w in span)})
        i += len(hit)
    return out


def load_words(path: str) -> list[dict[str, Any]]:
    data = read_json(path, "words")
    words = data.get("words") if isinstance(data, dict) else None
    if not isinstance(words, list) or not all(
        isinstance(w, dict) and isinstance(w.get("text"), str) and isinstance(w.get("start_ms"), int) and isinstance(w.get("end_ms"), int)
        for w in words
    ):
        raise ToolError(f"words file {path} needs a `words` array of {{text, start_ms, end_ms}}")
    return words


def run(inp: dict[str, Any], ctx: Context) -> Result:
    src = existing(inp["audio"], "audio")
    total = ffmpeg.duration_ms(ffmpeg.probe(src))
    silences = ffmpeg.silences(src, inp["silence_threshold_db"], max(1, inp["min_silence_ms"]), total)
    fillers = find_fillers(load_words(inp["words"]), inp["fillers"]) if inp["words"] is not None else []
    return Result(
        {
            "schema": "tool.detect-pauses.out/1",
            "silences": [{"start_ms": a, "end_ms": b} for a, b in silences],
            "fillers": fillers,
        }
    )


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    data = fixture_data("detect-pauses")
    if inp["words"] is None:
        data["fillers"] = []
    return Result(data)
