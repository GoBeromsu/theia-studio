"""render: render edl-resolved/1 with ffmpeg; mode proxy = 960 px fast encode (assemble), final = full quality (render).

Video: the source ranges (cold open first, then segments) at the source frame rate (CFR), overlays composited into
their boxes between start_ms and end_ms, captions burned in with the resolved style (libass). Audio: audio.master as
is (the audio card owns BGM and ducking). Proxy and final share frame rate, duration and the audio encode, so their
machine values match. Every encode uses -map_metadata -1 -fflags +bitexact and a fixed thread count, so the same
input gives the same bytes.

The source recording path comes from the contract's required input field `source` (change 005):
edl-resolved/1 has source times but no source file.

Machine checks (exit 2): the EDL ranges add up to edl duration_ms, and the rendered duration is within one frame
plus 50 ms of it.
"""

from __future__ import annotations

from fractions import Fraction
from pathlib import Path
from typing import Any

from .. import edl, ffmpeg
from ..errors import ToolError
from ..runtime import Context, Result, existing, verified

PROXY_WIDTH = 960
ENCODE = {
    "proxy": ["-c:v", "libx264", "-preset", "veryfast", "-crf", "28"],
    "final": ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-profile:v", "high"],
}
AUDIO_ENCODE = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000"]
ALIGN = {"bottom": 2, "middle": 5, "top": 8}
ASS_PLAY_RES_Y = 1080  # CaptionStyle.size_px is measured on a 1080-line frame


def _even(n: float) -> int:
    return max(2, int(round(n / 2)) * 2)


def _ass_time(ms: int) -> str:
    cs = (ms + 5) // 10
    h, rem = divmod(cs, 360_000)
    m, rem = divmod(rem, 6000)
    s, c = divmod(rem, 100)
    return f"{h}:{m:02d}:{s:02d}.{c:02d}"


def _ass_colour(hex_rgb: str) -> str:
    r, g, b = hex_rgb[1:3], hex_rgb[3:5], hex_rgb[5:7]
    return f"&H00{b}{g}{r}".upper()


def ass_document(captions: dict[str, Any], width: int, height: int) -> str:
    style = captions["style"]
    play_x = int(round(ASS_PLAY_RES_Y * width / height))
    outline = max(1, style["size_px"] // 16)
    margin_v = int(round(ASS_PLAY_RES_Y * 0.06))
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {play_x}",
        f"PlayResY: {ASS_PLAY_RES_Y}",
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, "
        "Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, "
        "MarginR, MarginV, Encoding",
        f"Style: Default,{style['font']},{style['size_px']},{_ass_colour(style['color'])},&H000000FF,"
        f"{_ass_colour(style['outline_color'])},&H80000000,0,0,0,0,100,100,0,0,1,{outline},0,"
        f"{ALIGN[style['position']]},60,60,{margin_v},1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    for c in captions["cues"]:
        text = c["text"].replace("\r\n", "\n").replace("\r", "\n").replace("{", "(").replace("}", ")").replace("\n", r"\N")
        lines.append(f"Dialogue: 0,{_ass_time(c['start_ms'])},{_ass_time(c['end_ms'])},Default,,0,0,0,,{text}")
    return "\n".join(lines) + "\n"


def _is_still(path: Path) -> bool:
    v = ffmpeg.first_stream(ffmpeg.probe(path), "video")
    if v is None:
        raise ToolError(f"overlay asset {path} has no video stream")
    return v.get("codec_name") in ("png", "mjpeg", "webp", "bmp", "tiff") and int(v.get("nb_frames", "1") or 1) <= 1


def build_command(
    resolved: dict[str, Any], source: Path, master: Path, overlays: list[tuple[dict[str, Any], Path]],
    mode: str, src_w: int, src_h: int, fps: Fraction, ass_path: Path | None, out: Path, frame: str = "landscape",
) -> tuple[list[str], int, int]:
    width, height = (PROXY_WIDTH, _even(PROXY_WIDTH * src_h / src_w)) if mode == "proxy" else (_even(src_w), _even(src_h))
    ranges = edl.ranges(resolved)
    args: list[str] = ["-y"]
    for a, b in ranges:
        args += ["-ss", f"{a / 1000:.3f}", "-t", f"{(b - a) / 1000:.3f}", "-i", str(source)]
    master_idx = len(ranges)
    args += ["-i", str(master)]
    graph = [f"[{i}:v:0]setpts=PTS-STARTPTS[r{i}]" for i in range(len(ranges))]
    graph.append("".join(f"[r{i}]" for i in range(len(ranges))) + f"concat=n={len(ranges)}:v=1:a=0[cat]")
    graph.append(f"[cat]fps={fps.numerator}/{fps.denominator},scale={width}:{height}:flags=bicubic,setsar=1,format=yuv420p[v0]")
    cur = "v0"
    for k, (ov, asset) in enumerate(overlays):
        idx = master_idx + 1 + k
        start, end = ov["start_ms"] / 1000, ov["end_ms"] / 1000
        if _is_still(asset):
            args += ["-loop", "1", "-framerate", f"{fps.numerator}/{fps.denominator}", "-t", f"{end - start:.3f}"]
        args += ["-i", str(asset)]
        box = ov["box"]
        bw, bh = _even(box["w"] * width), _even(box["h"] * height)
        x, y = int(round(box["x"] * width)), int(round(box["y"] * height))
        graph.append(f"[{idx}:v:0]setpts=PTS-STARTPTS+{start:.3f}/TB,scale={bw}:{bh}:flags=bicubic,format=yuva420p[o{k}]")
        graph.append(f"[{cur}][o{k}]overlay=x={x}:y={y}:eof_action=pass:enable='between(t,{start:.3f},{end:.3f})'[v{k + 1}]")
        cur = f"v{k + 1}"
    if ass_path is not None:
        graph.append(f"[{cur}]subtitles=filename={ffmpeg.filter_path(ass_path)},format=yuv420p[vout]")
    else:
        graph.append(f"[{cur}]format=yuv420p[vout]")
    if frame == "vertical":
        graph[-1] = graph[-1].replace("[vout]", "[edited]")
        graph += [
            "[edited]split=2[bg][fg]",
            "[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:2,eq=brightness=-0.08[fill]",
            "[fg]scale=1080:-2[picture]",
            "[fill][picture]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[vout]",
        ]
        width, height = 1080, 1920
    args += [
        "-filter_complex", ";".join(graph),
        "-map", "[vout]", "-map", f"{master_idx}:a:0",
        "-t", f"{resolved['duration_ms'] / 1000:.3f}",
        *ENCODE[mode], "-pix_fmt", "yuv420p", "-threads", ffmpeg.ENCODE_THREADS, "-filter_threads", ffmpeg.ENCODE_THREADS,
        *AUDIO_ENCODE, *ffmpeg.BITEXACT, "-movflags", "+faststart", str(out),
    ]
    return args, width, height


def run(inp: dict[str, Any], ctx: Context) -> Result:
    resolved = edl.load(inp["edl_resolved"], "edl-resolved.schema.json", "edl_resolved")
    source = existing(inp["source"], "source")
    v = ffmpeg.first_stream(ffmpeg.probe(source), "video")
    if v is None:
        raise ToolError(f"source {inp['source']} has no video stream")
    fps = ffmpeg.output_rate(v)
    master = verified(resolved["audio"]["master"], "audio.master")
    overlays = [(ov, verified(ov["asset"], f"overlay asset (seg {ov['seg']})")) for ov in resolved["overlays"]]
    ass_path = None
    if resolved["captions"]["cues"]:
        ass_path = ctx.tmp / "captions.ass"
        ow, oh = (int(v["width"]), int(v["height"]))
        ass_path.write_text(ass_document(resolved["captions"], ow, oh), encoding="utf-8")
    ref, local = ctx.out_file(inp["output"])
    args, width, height = build_command(
        resolved, source, master, overlays, inp["mode"], int(v["width"]), int(v["height"]), fps, ass_path, local, inp.get("frame", "landscape")
    )
    ffmpeg.run(args, f"render {inp['mode']}")

    info = ffmpeg.probe(local)
    out_v = ffmpeg.first_stream(info, "video")
    if out_v is None:
        raise ToolError("render produced no video stream")
    duration = ffmpeg.duration_ms(info)
    output = {
        "schema": "tool.render.out/1",
        "video": ctx.file_ref(inp["output"]),
        "duration_ms": duration,
        "width": int(out_v["width"]),
        "height": int(out_v["height"]),
        "integrated_lufs": ffmpeg.loudness(local)["integrated_lufs"],
        "frame_count": ffmpeg.count_frames(local),
    }
    failures = []
    timeline = edl.timeline_ms(edl.ranges(resolved))
    if timeline != resolved["duration_ms"]:
        failures.append(f"render.timeline: EDL ranges add up to {timeline} ms but duration_ms is {resolved['duration_ms']} ms")
    tolerance = int(1000 / float(fps)) + 50
    if abs(duration - resolved["duration_ms"]) > tolerance:
        failures.append(f"render.duration: rendered {duration} ms, EDL {resolved['duration_ms']} ms (tolerance {tolerance} ms)")
    if (width, height) != (output["width"], output["height"]):
        failures.append(f"render.size: rendered {output['width']}x{output['height']}, expected {width}x{height}")
    return Result(output, [(ref, local)], failures)


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    ref, local = ctx.write_fixture_file(inp["output"])
    width, height = (960, 540) if inp["mode"] == "proxy" else (1920, 1080)
    if inp.get("frame") == "vertical":
        width, height = 1080, 1920
    output = {
        "schema": "tool.render.out/1",
        "video": ctx.file_ref(inp["output"]),
        "duration_ms": 60000,
        "width": width,
        "height": height,
        "integrated_lufs": -14.0,
        "frame_count": 1800,
    }
    return Result(output, [(ref, local)])
