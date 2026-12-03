"""ffmpeg / ffprobe helpers shared by the tools. Every encode is metadata-free and bit-exact (C1)."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from fractions import Fraction
from pathlib import Path
from typing import Any

import numpy as np

from .errors import ToolError

# Strip container/stream metadata and encoder version strings so identical inputs give identical bytes (C1, C9).
BITEXACT = ["-map_metadata", "-1", "-map_chapters", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact"]
# Fixed encoder thread count: x264 output depends on the thread count, so it must not follow the host's core count.
ENCODE_THREADS = "8"


def _bin(name: str) -> str:
    path = shutil.which(name)
    if path is None:
        raise ToolError(f"{name} not found on PATH")
    return path


def run(args: list[str], what: str) -> str:
    """Run ffmpeg with args; return stderr (ffmpeg logs there). Raise ToolError with the log tail on failure."""
    proc = subprocess.run([_bin("ffmpeg"), "-nostdin", "-hide_banner", *args], capture_output=True, text=True)
    if proc.returncode != 0:
        raise ToolError(f"ffmpeg failed ({what}): {proc.stderr.strip()[-2000:]}")
    return proc.stderr


def version() -> str:
    out = subprocess.run([_bin("ffmpeg"), "-version"], capture_output=True, text=True, check=True).stdout
    m = re.match(r"ffmpeg version (\S+)", out)
    if m is None:
        raise ToolError(f"cannot read the ffmpeg version from: {out[:200]}")
    return m.group(1)


def probe(path: str | Path) -> dict[str, Any]:
    p = Path(path)
    if not p.is_file():
        raise ToolError(f"input file not found: {path}")
    proc = subprocess.run(
        [_bin("ffprobe"), "-v", "error", "-show_format", "-show_streams", "-of", "json", str(p)],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise ToolError(f"ffprobe failed on {path}: {proc.stderr.strip()[-1000:]}")
    return json.loads(proc.stdout)


def first_stream(info: dict[str, Any], kind: str) -> dict[str, Any] | None:
    for s in info.get("streams", []):
        if s.get("codec_type") == kind and not s.get("disposition", {}).get("attached_pic"):
            return s
    return None


def duration_ms(info: dict[str, Any]) -> int:
    d = info.get("format", {}).get("duration")
    if d is None:
        raise ToolError("ffprobe reported no duration")
    return int(round(float(d) * 1000))


def frame_rate(stream: dict[str, Any]) -> Fraction:
    for key in ("avg_frame_rate", "r_frame_rate"):
        raw = stream.get(key, "0/0")
        num, _, den = raw.partition("/")
        if den and int(den) != 0 and int(num) != 0:
            return Fraction(int(num), int(den))
    raise ToolError("video stream has no frame rate")


def output_rate(stream: dict[str, Any]) -> Fraction:
    """Constant frame rate for renders: the stream's base rate (r_frame_rate, e.g. 60 for a variable-rate screen
    recording) when it is plausible, otherwise the rounded average rate."""
    num, _, den = stream.get("r_frame_rate", "0/0").partition("/")
    if den and int(den) != 0 and 0 < Fraction(int(num), int(den)) <= 120:
        return Fraction(int(num), int(den))
    return Fraction(max(1, round(float(frame_rate(stream)))))


def count_frames(path: str | Path) -> int:
    proc = subprocess.run(
        [_bin("ffprobe"), "-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries",
         "stream=nb_read_packets", "-of", "csv=p=0", str(path)],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise ToolError(f"ffprobe frame count failed on {path}: {proc.stderr.strip()[-500:]}")
    return int(proc.stdout.strip().rstrip(","))


def loudness(path: str | Path, stream: str = "0:a:0") -> dict[str, float]:
    """EBU R128 integrated loudness (LUFS), true peak (dBTP) and loudness range (LU) via the loudnorm analysis pass."""
    log = run(["-i", str(path), "-map", stream, "-af", "loudnorm=print_format=json", "-f", "null", "-"], "loudness")
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", log)
    if m is None:
        raise ToolError("loudnorm printed no measurement")
    data = json.loads(m.group(0))
    out = {"integrated_lufs": float(data["input_i"]), "true_peak_dbtp": float(data["input_tp"]), "lra": float(data["input_lra"])}
    if not np.isfinite(out["integrated_lufs"]):
        raise ToolError(f"{path}: loudness is undefined (silent audio)")
    out["thresh"] = float(data["input_thresh"])
    return out


def decode_pcm(path: str | Path, rate: int, channels: int = 1, stream: str = "0:a:0") -> np.ndarray:
    """Decode one audio stream to float32 samples at `rate` Hz, shape (n,) for mono or (n, channels)."""
    proc = subprocess.run(
        [_bin("ffmpeg"), "-nostdin", "-v", "error", "-i", str(path), "-map", stream, "-ac", str(channels), "-ar",
         str(rate), "-f", "f32le", "-acodec", "pcm_f32le", "-"],
        capture_output=True,
    )
    if proc.returncode != 0:
        raise ToolError(f"ffmpeg decode failed on {path}: {proc.stderr.decode(errors='replace').strip()[-1000:]}")
    x = np.frombuffer(proc.stdout, dtype=np.float32).copy()
    return x if channels == 1 else x.reshape(-1, channels)


def encode_pcm(samples: np.ndarray, rate: int, out: str | Path, filters: str | None, codec_args: list[str], what: str) -> None:
    """Encode float32 samples (n,) or (n, ch) through an optional audio filter chain into `out` (bit-exact)."""
    channels = 1 if samples.ndim == 1 else samples.shape[1]
    args = [_bin("ffmpeg"), "-nostdin", "-hide_banner", "-v", "error", "-y", "-f", "f32le", "-ar", str(rate), "-ac",
            str(channels), "-i", "-"]
    if filters:
        args += ["-af", filters]
    args += [*BITEXACT, *codec_args, str(out)]
    proc = subprocess.run(args, input=np.ascontiguousarray(samples, dtype=np.float32).tobytes(), capture_output=True)
    if proc.returncode != 0:
        raise ToolError(f"ffmpeg failed ({what}): {proc.stderr.decode(errors='replace').strip()[-2000:]}")


def silences(path: str | Path, noise_db: float, min_ms: int, total_ms: int, stream: str = "0:a:0") -> list[tuple[int, int]]:
    """ffmpeg silencedetect ranges in integer ms; a trailing open silence ends at total_ms."""
    log = run(
        ["-i", str(path), "-map", stream, "-af", f"silencedetect=noise={noise_db}dB:d={min_ms / 1000}", "-f", "null", "-"],
        "silencedetect",
    )
    starts = [float(x) for x in re.findall(r"silence_start: (-?[0-9.]+)", log)]
    ends = [float(x) for x in re.findall(r"silence_end: ([0-9.]+)", log)]
    out = []
    for i, s in enumerate(starts):
        a = max(0, int(round(s * 1000)))
        b = int(round(ends[i] * 1000)) if i < len(ends) else total_ms
        if b > a:
            out.append((a, min(b, total_ms)))
    return out


def filter_path(path: str | Path) -> str:
    """Quote a file path for use inside a filtergraph option value."""
    s = str(Path(path).resolve())
    return "'" + s.replace("\\", "\\\\").replace("'", r"'\''").replace(":", r"\:") + "'"
