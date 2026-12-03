"""audio-process: cut the source audio by edl.base, denoise, duck, normalize to the loudness target (audio.master).

Timeline: optional cold open, then the kept segments (C2). Machine checks (exit 2): integrated loudness within 1 LU
of target_lufs and true peak at or below true_peak_dbtp (AC24).
"""

from __future__ import annotations

from typing import Any

from .. import audio, edl, ffmpeg
from ..errors import ToolError
from ..runtime import Context, Result, existing


def run(inp: dict[str, Any], ctx: Context) -> Result:
    src = existing(inp["source"], "source")
    base = edl.load(inp["edl_base"], "edl-base.schema.json", "edl_base")
    a = ffmpeg.first_stream(ffmpeg.probe(src), "audio")
    if a is None:
        raise ToolError(f"source {inp['source']} has no audio stream")
    channels = min(2, int(a["channels"]))
    x = ffmpeg.decode_pcm(src, audio.RATE, channels)
    x = audio.cut(x, edl.ranges(base))
    x = audio.denoise(x, inp["denoise"], ctx.tmp)
    x = audio.apply_gain(x, audio.gain_envelope(len(x), inp["ducking"]))
    ref, local = ctx.out_file(inp["output"])
    m = audio.normalize(x, inp["target_lufs"], inp["true_peak_dbtp"], local, ctx.tmp)
    output = {
        "schema": "tool.audio-process.out/1",
        "master": ctx.file_ref(inp["output"]),
        "integrated_lufs": m["integrated_lufs"],
        "true_peak_dbtp": m["true_peak_dbtp"],
    }
    return Result(output, [(ref, local)], audio.loudness_failures(m, inp["target_lufs"], inp["true_peak_dbtp"]))


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    ref, local = ctx.write_fixture_file(inp["output"])
    output = {
        "schema": "tool.audio-process.out/1",
        "master": ctx.file_ref(inp["output"]),
        "integrated_lufs": inp["target_lufs"],
        "true_peak_dbtp": min(-1.0, inp["true_peak_dbtp"]),
    }
    return Result(output, [(ref, local)])
