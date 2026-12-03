"""caption-file: write an SRT or WebVTT track from edl-captions/1 or edl-resolved/1 cues.

Machine checks (exit 2, the file is still written): every cue ends after it starts and no cue starts before the
previous one ends.
"""

from __future__ import annotations

from typing import Any

from .. import edl
from ..errors import ToolError
from ..runtime import Context, Result, read_json


def _ts(ms: int, sep: str) -> str:
    h, rem = divmod(ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, milli = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{milli:03d}"


def load_cues(path: str) -> list[dict[str, Any]]:
    data = read_json(path, "cues")
    kind = data.get("schema") if isinstance(data, dict) else None
    if kind == "edl-captions/1":
        return edl.load(path, "edl-captions.schema.json", "cues")["cues"]
    if kind == "edl-resolved/1":
        return edl.load(path, "edl-resolved.schema.json", "cues")["captions"]["cues"]
    raise ToolError(f"cues file {path} must be edl-captions/1 or edl-resolved/1, got schema {kind!r}")


def render_track(cues: list[dict[str, Any]], fmt: str, language: str) -> str:
    lines: list[str] = ["WEBVTT", f"Language: {language}", ""] if fmt == "vtt" else []
    for i, c in enumerate(cues, start=1):
        text = c["text"].replace("\r\n", "\n").replace("\r", "\n").strip("\n")
        if fmt == "srt":
            lines += [str(i), f"{_ts(c['start_ms'], ',')} --> {_ts(c['end_ms'], ',')}", text, ""]
        else:
            lines += [c["id"], f"{_ts(c['start_ms'], '.')} --> {_ts(c['end_ms'], '.')}", text, ""]
    return "\n".join(lines) + ("\n" if lines else "")


def cue_failures(cues: list[dict[str, Any]]) -> list[str]:
    out = []
    prev_end = 0
    for c in cues:
        if c["end_ms"] <= c["start_ms"]:
            out.append(f"captions.cue_duration: {c['id']} ends at {c['end_ms']} ms, not after its start {c['start_ms']} ms")
        if c["start_ms"] < prev_end:
            out.append(f"captions.cue_overlap: {c['id']} starts at {c['start_ms']} ms before the previous cue ends at {prev_end} ms")
        prev_end = max(prev_end, c["end_ms"])
    return out


def run(inp: dict[str, Any], ctx: Context) -> Result:
    cues = load_cues(inp["cues"])
    ref, local = ctx.out_file(inp["output"])
    local.write_bytes(render_track(cues, inp["format"], inp["language"]).encode("utf-8"))
    output = {"schema": "tool.caption-file.out/1", "file": ctx.file_ref(inp["output"]), "cue_count": len(cues)}
    return Result(output, [(ref, local)], cue_failures(cues))


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    cues = [
        {"id": "cue_1", "start_ms": 0, "end_ms": 1800, "text": "Fixture caption one"},
        {"id": "cue_2", "start_ms": 2000, "end_ms": 3600, "text": "Fixture caption two"},
    ]
    ref, local = ctx.out_file(inp["output"])
    local.write_bytes(render_track(cues, inp["format"], inp["language"]).encode("utf-8"))
    output = {"schema": "tool.caption-file.out/1", "file": ctx.file_ref(inp["output"]), "cue_count": len(cues)}
    return Result(output, [(ref, local)])
