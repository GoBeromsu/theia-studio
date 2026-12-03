"""probe: ffprobe a recording and hash it (preflight)."""

from __future__ import annotations

from typing import Any

from .. import ffmpeg
from ..canonical import sha256_file
from ..runtime import Context, Result, existing, fixture_data


def run(inp: dict[str, Any], ctx: Context) -> Result:
    src = existing(inp["source"], "source")
    info = ffmpeg.probe(src)
    v = ffmpeg.first_stream(info, "video")
    a = ffmpeg.first_stream(info, "audio")
    output = {
        "schema": "tool.probe.out/1",
        "sha256": sha256_file(src),
        "duration_ms": ffmpeg.duration_ms(info),
        "container": info["format"]["format_name"],
        "video": None
        if v is None
        else {
            "width": int(v["width"]),
            "height": int(v["height"]),
            "fps": round(float(ffmpeg.frame_rate(v)), 3),
            "codec": v["codec_name"],
        },
        "audio": None
        if a is None
        else {"sample_rate": int(a["sample_rate"]), "channels": int(a["channels"]), "codec": a["codec_name"]},
    }
    return Result(output)


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    return Result(fixture_data("probe"))
