"""Deterministic audio steps shared by audio-process and bgm-mix (numpy + ffmpeg, no randomness)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np

from . import ffmpeg
from .errors import ToolError

RATE = 48000
JOIN_FADE_MS = 5  # fade at every cut joint so jump cuts do not click
DUCK_RAMP_MS = 50  # gain ramp into and out of a ducking range
DENOISE_NR_DB = {"low": 6, "medium": 12, "high": 20}  # afftdn noise reduction per DenoiseStrength
TP_MARGIN_DB = 0.5  # limiter ceiling below the true-peak target; the 4x oversampled limiter keeps inter-sample peaks under it
CONVERGE_LU = 0.2
MAX_PASSES = 6
LOUDNESS_TOLERANCE_LU = 1.0  # AC24


def ms_to_samples(ms: int, rate: int = RATE) -> int:
    return int(round(ms * rate / 1000))


def cut(x: np.ndarray, ranges: list[tuple[int, int]], rate: int = RATE) -> np.ndarray:
    """Concatenate source ranges [in_ms, out_ms) with a short fade at every joint."""
    fade = ms_to_samples(JOIN_FADE_MS, rate)
    parts = []
    for a, b in ranges:
        lo, hi = ms_to_samples(a, rate), min(len(x), ms_to_samples(b, rate))
        if hi <= lo:
            raise ToolError(f"range {a}-{b} ms lies outside the {len(x) * 1000 // rate} ms source audio")
        seg = x[lo:hi].copy()
        n = min(fade, len(seg) // 2)
        if n > 0:
            ramp = np.linspace(0.0, 1.0, n, dtype=np.float32)
            if seg.ndim == 2:
                ramp = ramp[:, None]
            seg[:n] *= ramp
            seg[-n:] *= ramp[::-1]
        parts.append(seg)
    return np.concatenate(parts)


def gain_envelope(n: int, ducks: list[dict[str, Any]], rate: int = RATE) -> np.ndarray:
    """Per-sample linear gain: each duck range multiplies by 10^(gain_db/20), entered and left over DUCK_RAMP_MS."""
    env = np.ones(n, dtype=np.float64)
    ramp = ms_to_samples(DUCK_RAMP_MS, rate)
    for d in ducks:
        a, b = ms_to_samples(d["start_ms"], rate), min(n, ms_to_samples(d["end_ms"], rate))
        if b <= a or a >= n:
            continue
        g = 10 ** (d["gain_db"] / 20)
        shape = np.full(b - a, g)
        r = min(ramp, (b - a) // 2)
        if r > 0:
            shape[:r] = np.linspace(1.0, g, r)
            shape[-r:] = np.linspace(g, 1.0, r)
        env[a:b] *= shape
    return env


def apply_gain(x: np.ndarray, env: np.ndarray) -> np.ndarray:
    return (x * (env[:, None] if x.ndim == 2 else env)).astype(np.float32)


def denoise(x: np.ndarray, strength: str, tmp: Path) -> np.ndarray:
    if strength == "off":
        return x
    channels = 1 if x.ndim == 1 else x.shape[1]
    out = tmp / "denoised.wav"
    ffmpeg.encode_pcm(x, RATE, out, f"afftdn=nr={DENOISE_NR_DB[strength]}:tn=1", ["-c:a", "pcm_f32le"], "denoise")
    return ffmpeg.decode_pcm(out, RATE, channels)


def normalize(x: np.ndarray, target_lufs: float, tp_dbtp: float, out: Path, tmp: Path) -> dict[str, float]:
    """Gain to target_lufs, then a 4x oversampled peak limiter at tp_dbtp - margin; repeat the gain correction until
    the measured loudness is within CONVERGE_LU. Writes `out` (codec from its extension, 48 kHz) and returns the
    final measurement."""
    probe_in = tmp / "pre-normalize.wav"
    ffmpeg.encode_pcm(x, RATE, probe_in, None, ["-c:a", "pcm_f32le"], "loudness input")
    measured = ffmpeg.loudness(probe_in)
    gain = target_lufs - measured["integrated_lufs"]
    limit = 10 ** ((tp_dbtp - TP_MARGIN_DB) / 20)
    result = measured
    for _ in range(MAX_PASSES):
        chain = (
            f"volume={gain:.3f}dB,aresample={RATE * 4},"
            f"alimiter=limit={limit:.6f}:attack=5:release=50:level=disabled,aresample={RATE}"
        )
        ffmpeg.encode_pcm(x, RATE, out, chain, ["-ar", str(RATE)], "normalize")
        result = ffmpeg.loudness(out)
        if abs(result["integrated_lufs"] - target_lufs) <= CONVERGE_LU and result["true_peak_dbtp"] <= tp_dbtp:
            break
        gain += target_lufs - result["integrated_lufs"]
    return result


def loudness_failures(m: dict[str, float], target_lufs: float, tp_dbtp: float) -> list[str]:
    out = []
    if abs(m["integrated_lufs"] - target_lufs) > LOUDNESS_TOLERANCE_LU:
        out.append(
            f"machine.loudness: integrated {m['integrated_lufs']:.2f} LUFS is not within "
            f"{LOUDNESS_TOLERANCE_LU} LU of the {target_lufs} LUFS target"
        )
    if m["true_peak_dbtp"] > tp_dbtp:
        out.append(f"machine.true_peak: {m['true_peak_dbtp']:.2f} dBTP is above the {tp_dbtp} dBTP limit")
    return out
