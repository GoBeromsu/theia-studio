"""extract-frames: scaled PNGs, optionally with centred Latin/Hangul thumbnail text."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path
from typing import Any

from .. import ffmpeg
from ..errors import ToolError
from ..runtime import Context, Result, existing

FONT_PATHS = [
    "/System/Library/Fonts/AppleSDGothicNeo.ttc",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
]


def frame_name(at_ms: int, text: str | None = None) -> str:
    suffix = f"-text-{sha256(text.encode()).hexdigest()[:8]}" if text is not None else ""
    return f"frame-{at_ms:09d}{suffix}.png"


def texts(inp: dict[str, Any]) -> list[str | None]:
    values = inp.get("text", [None] * len(inp["at_ms"]))
    if len(values) != len(inp["at_ms"]):
        raise ToolError("text must have the same length as at_ms")
    return values


def wrap_text(text: str, width: int, height: int) -> tuple[list[str], int]:
    """Balance at word boundaries, shrinking before splitting an oversized word."""
    clean = " ".join(text.split())
    minimum = min(12, max(1, height // 9))
    capacity = width * 0.88
    words = clean.split()
    for size in range(max(minimum, height // 9), minimum - 1, -1):
        candidates = [[clean]]
        candidates += [[" ".join(words[:i]), " ".join(words[i:])] for i in range(1, len(words))]
        fitting = [lines for lines in candidates if max(map(len, lines), default=0) * size * 1.5 <= capacity]
        if fitting:
            return min(fitting, key=lambda lines: (max(map(len, lines), default=0), len(lines))), size
    # Unspaced scripts and words too wide even at minimum size need character wrapping.
    limit = capacity / (minimum * 1.5)
    breaks = []
    offset = 0
    for word in words:
        if len(word) > limit:
            breaks.extend(range(offset + 1, offset + len(word)))
        offset += len(word) + 1
        if offset <= len(clean):
            breaks.append(offset - 1)
    middle = min(breaks, key=lambda i: max(i, len(clean) - i)) if breaks else (len(clean) + 1) // 2
    lines = [clean[:middle].rstrip(), clean[middle:].lstrip()]
    size = max(1, min(minimum, int(capacity / (max(1, *map(len, lines)) * 1.5))))
    return lines, size


def text_filter(text: str, width: int, height: int, ctx: Context) -> str:
    font = next((Path(p) for p in FONT_PATHS if Path(p).is_file()), None)
    if font is None:
        raise ToolError(f"No Latin/Hangul font found; tried: {', '.join(FONT_PATHS)}")
    # Conservative glyph bounds leave padding even for full-width Hangul.
    lines, size = wrap_text(text, width, height)
    path = ctx.tmp / f"text-{sha256(text.encode()).hexdigest()}.txt"
    path.write_text("\n".join(lines), encoding="utf-8")

    def escaped(p: Path) -> str:
        return str(p).replace("\\", "\\\\").replace("'", "'\\''").replace(":", "\\:")

    common = (f"drawtext=fontfile='{escaped(font)}':textfile='{escaped(path)}':expansion=none:"
              f"fontsize={size}:fontcolor=white:x=(w-text_w)/2:y=h*0.80-text_h/2:fix_bounds=1")
    # A small white stroke gives TTC regular faces a bold weight as well; the
    # larger black stroke beneath it preserves a contrasting outer outline.
    return (f"{common}:borderw={max(2, size // 14)}:bordercolor=black:"
            f"box=1:boxcolor=black@0.55:boxborderw={max(1, size // 10)},"
            f"{common}:borderw={max(1, size // 45)}:bordercolor=white")


def run(inp: dict[str, Any], ctx: Context) -> Result:
    labels = texts(inp)
    src = existing(inp["video"], "video")
    info = ffmpeg.probe(src)
    stream = ffmpeg.first_stream(info, "video")
    if stream is None:
        raise ToolError(f"video {inp['video']} has no video stream")
    total = ffmpeg.duration_ms(info)
    late = [t for t in inp["at_ms"] if t >= total]
    if late:
        raise ToolError(f"at_ms {late} lie at or after the end of the {total} ms video")
    height = round(int(stream["height"]) * inp["width"] / int(stream["width"]) / 2) * 2
    frames, files = [], {}
    for t, text in zip(inp["at_ms"], labels):
        name = frame_name(t, text)
        if name not in files:
            ref, local = ctx.out_file(name)
            filters = f"scale={inp['width']}:-2:flags=bicubic"
            if text is not None:
                filters += "," + text_filter(text, inp["width"], height, ctx)
            ffmpeg.run(
                ["-y", "-ss", f"{t / 1000:.3f}", "-i", str(src), "-map", "0:v:0", "-frames:v", "1",
                 "-vf", filters, *ffmpeg.BITEXACT, "-update", "1", "-c:v", "png", str(local)],
                f"frame at {t} ms",
            )
            if not local.is_file():
                raise ToolError(f"ffmpeg wrote no frame at {t} ms")
            files[name] = (ref, local)
        frames.append({"at_ms": t, "file": ctx.file_ref(name)})
    return Result({"schema": "tool.extract-frames.out/1", "frames": frames}, list(files.values()))


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    frames, files = [], {}
    for t, text in zip(inp["at_ms"], texts(inp)):
        name = frame_name(t, text)
        if name not in files:
            files[name] = ctx.write_fixture_file(name)
        frames.append({"at_ms": t, "file": ctx.file_ref(name)})
    return Result({"schema": "tool.extract-frames.out/1", "frames": frames}, list(files.values()))
