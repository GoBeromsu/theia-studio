"""loudness-measure: EBU R128 integrated loudness, true peak and loudness range of an audio (or video) file."""

from __future__ import annotations

from typing import Any

from .. import ffmpeg
from ..runtime import Context, Result, existing, fixture_data


def run(inp: dict[str, Any], ctx: Context) -> Result:
    m = ffmpeg.loudness(existing(inp["audio"], "audio"))
    return Result(
        {
            "schema": "tool.loudness-measure.out/1",
            "integrated_lufs": m["integrated_lufs"],
            "true_peak_dbtp": m["true_peak_dbtp"],
            "lra": max(0.0, m["lra"]),
        }
    )


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    return Result(fixture_data("loudness-measure"))
