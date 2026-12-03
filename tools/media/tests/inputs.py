"""Schema-valid tool inputs shared by the fixture-mode and real-mode tests."""

from __future__ import annotations

from pathlib import Path
from typing import Any

TRANSCRIBE_DEFAULTS = {
    "decode": {"temperature": 0, "condition_on_previous_text": False},
    "chunking": {"silence_db": -50, "min_pause_ms": 300, "pad_ms": 100, "resplit_min_ms": 500, "resplit_quiet_window_ms": 100},
    "snap": {"min_pause_ms": 100},
    "flag_thresholds": {"low_prob_below": 0.2, "short_chunk_ms": 1000, "compression_ratio_max": 2.4, "max_word_ms": 3000},
}

PINNED_VERSIONS = {
    "model": "mlx-community/whisper-large-v3-turbo",
    "hf_revision": "a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb",
    "mlx_whisper": "0.4.3",
    "mlx": "0.32.4",
    "python": "3.12.12",
    "ffmpeg": "9.0.2",
}

CAPTION_STYLE = {
    "id": "cs_bold",
    "label": "Bold",
    "font": "Helvetica",
    "size_px": 56,
    "color": "#FFFFFF",
    "outline_color": "#000000",
    "position": "bottom",
}


def tool_inputs(work: Path, media: dict[str, str]) -> dict[str, dict[str, Any]]:
    """One valid input per tool. `media` maps placeholder names (source, audio, ...) to paths."""
    def d(name: str) -> str:
        return str(work / name)

    def m(key: str) -> str:
        return media.get(key, f"/unused/{key}")

    return {
        "probe": {"schema": "tool.probe.in/1", "out_dir": d("probe"), "source": m("source")},
        "transcribe": {
            "schema": "tool.transcribe.in/1",
            "out_dir": d("transcribe"),
            "audio": m("audio"),
            "language": "en",
            "versions": media.get("versions", PINNED_VERSIONS),
            **TRANSCRIBE_DEFAULTS,
        },
        "diarize": {"schema": "tool.diarize.in/1", "out_dir": d("diarize"), "audio": m("audio"), "num_speakers": None},
        "detect-pauses": {
            "schema": "tool.detect-pauses.in/1",
            "out_dir": d("detect-pauses"),
            "audio": m("audio"),
            "words": media.get("words"),
            "min_silence_ms": 500,
            "silence_threshold_db": -50,
            "fillers": ["um", "uh", "you know"],
        },
        "loudness-measure": {"schema": "tool.loudness-measure.in/1", "out_dir": d("loudness-measure"), "audio": m("audio")},
        "audio-process": {
            "schema": "tool.audio-process.in/1",
            "out_dir": d("audio-process"),
            "source": m("source"),
            "edl_base": m("edl_base"),
            "target_lufs": -14,
            "true_peak_dbtp": -1,
            "denoise": "medium",
            "ducking": [{"start_ms": 1000, "end_ms": 3000, "gain_db": -6}],
            "output": "master.wav",
        },
        "bgm-mix": {
            "schema": "tool.bgm-mix.in/1",
            "out_dir": d("bgm-mix"),
            "voice": m("audio"),
            "track": m("track"),
            "gain_db": -18,
            "ducking": [{"start_ms": 1000, "end_ms": 2000, "gain_db": -12}],
            "output": "mixed.wav",
        },
        "render": {
            "schema": "tool.render.in/1",
            "out_dir": d("render"),
            "edl_resolved": m("edl_resolved"),
            "source": m("source"),
            "mode": "proxy",
            "output": "proxy.mp4",
        },
        "extract-frames": {
            "schema": "tool.extract-frames.in/1",
            "out_dir": d("extract-frames"),
            "video": m("source"),
            "at_ms": [1000, 5000, 1000],
            "width": 320,
        },
        "caption-file": {
            "schema": "tool.caption-file.in/1",
            "out_dir": d("caption-file"),
            "cues": m("cues"),
            "format": "srt",
            "language": "en",
            "output": "captions.en.srt",
        },
    }


def edl_base(duration_ms: int, sha: str, segments: list[tuple[int, int]], cold_open: tuple[int, int] | None) -> dict[str, Any]:
    return {
        "schema": "edl-base/1",
        "source": {"sha256": sha, "duration_ms": duration_ms},
        "segments": [{"id": f"seg_{i}", "src_in_ms": a, "src_out_ms": b} for i, (a, b) in enumerate(segments, 1)],
        "removed": [],
        "covers": [],
        "cold_open": None if cold_open is None else {"src_in_ms": cold_open[0], "src_out_ms": cold_open[1]},
        "shorts": [],
    }


def edl_resolved(base: dict[str, Any], master: dict[str, str], cues: list[dict[str, Any]], overlays: list[dict[str, Any]]) -> dict[str, Any]:
    zero = "0" * 64
    ranges = ([base["cold_open"]] if base["cold_open"] else []) + base["segments"]
    return {
        "schema": "edl-resolved/1",
        "fragments": {"edl_base": zero, "edl_audio": zero, "audio_master": master["sha256"], "edl_captions": zero, "edl_overlays": zero},
        "selections": [],
        "duration_ms": sum(r["src_out_ms"] - r["src_in_ms"] for r in ranges),
        "segments": base["segments"],
        "cold_open": base["cold_open"],
        "audio": {"master": master, "ducking": [], "bgm": None},
        "captions": {"style": CAPTION_STYLE, "cues": cues},
        "overlays": overlays,
    }


def edl_captions(cues: list[dict[str, Any]]) -> dict[str, Any]:
    styles = [dict(CAPTION_STYLE, id=f"cs_{n}", label=n) for n in ("bold", "plain", "boxed")]
    return {"schema": "edl-captions/1", "language": "en", "cues": cues, "styles": styles, "default_style": "cs_bold"}
