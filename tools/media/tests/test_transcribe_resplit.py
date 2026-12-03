"""transcribe change 019: re-split of looping decodes (synthetic data, no model) and run-to-run determinism."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from helpers import STUDIO_TOOL, assert_contract_run, ffmpeg, run_tool
from inputs import tool_inputs

from studio_media.tools.transcribe import FRAME_MS, decode_resplit, decoded_words, quietest_split

LOOP = 20.0
CLEAN = 1.1


def level(n_frames: int, quiet: dict[int, float] | None = None) -> np.ndarray:
    """Frame levels in dBFS: -30 everywhere, `quiet` frame -> level overrides."""
    db = np.full(n_frames, -30.0)
    for frame, value in (quiet or {}).items():
        db[frame] = value
    return db


# ---------------------------------------------------------------- quietest_split


def test_split_lands_on_the_earliest_edge_whose_window_covers_the_dip() -> None:
    db = level(300, {f: -70.0 for f in range(120, 126)})  # 1200-1260 ms
    # A 10-frame window [e-5, e+5) covers all six dip frames for e in 121..125; the earliest wins.
    assert quietest_split(db, 0, 3000, 500, 100) == 1210


def test_split_keeps_both_parts_at_least_min_ms() -> None:
    db = level(300, {f: -90.0 for f in range(15, 25)})  # dip at 150-250 ms, inside the first 500 ms
    split = quietest_split(db, 0, 3000, 500, 100)
    assert split is not None and 500 <= split <= 2500
    assert split == 500  # no allowed window reaches the dip: every allowed edge ties and the earliest wins


def test_split_on_flat_level_is_the_first_allowed_edge() -> None:
    assert quietest_split(level(300), 1003, 3000, 500, 100) == 1510  # ceil((1003 + 500) / 10) frames


def test_span_shorter_than_two_minimum_parts_is_not_split() -> None:
    assert quietest_split(level(300), 0, 999, 500, 100) is None
    assert quietest_split(level(300), 0, 1000, 500, 100) == 500


def test_window_width_changes_which_dip_is_quietest() -> None:
    # One very deep frame at 800 ms against a wide shallow dip at 1500-1700 ms.
    db = level(300, {80: -120.0, **{f: -55.0 for f in range(150, 170)}})
    assert quietest_split(db, 0, 3000, 500, 10) == 800
    assert quietest_split(db, 0, 3000, 500, 200) == 1600  # the 20-frame window [150, 170) lies inside the dip


# ---------------------------------------------------------------- decode_resplit


class FakeDecoder:
    """Loops on any span longer than `loop_over_ms` that contains `loop_at_ms`; records every call."""

    def __init__(self, loop_at_ms: int, loop_over_ms: int) -> None:
        self.loop_at_ms, self.loop_over_ms = loop_at_ms, loop_over_ms
        self.calls: list[tuple[int, int]] = []

    def __call__(self, lo: int, hi: int) -> list[dict[str, Any]]:
        self.calls.append((lo, hi))
        loops = lo <= self.loop_at_ms < hi and hi - lo > self.loop_over_ms
        return [{"text": f"{lo}-{hi}", "compression_ratio": LOOP if loops else CLEAN}]


def covers(kept: list[tuple[int, int, Any]], lo: int, hi: int) -> bool:
    edges = [lo] + [b for _, b, _ in kept]
    return [a for a, _, _ in kept] == edges[:-1] and edges[-1] == hi


def test_clean_decode_is_kept_after_one_call() -> None:
    dec = FakeDecoder(loop_at_ms=10**9, loop_over_ms=0)
    kept, records = decode_resplit(0, 4000, dec, level(400), 2.4, 500, 100)
    assert dec.calls == [(0, 4000)]
    assert records == []
    assert [(a, b) for a, b, _ in kept] == [(0, 4000)]


def test_ratio_at_the_limit_is_not_a_loop() -> None:
    kept, records = decode_resplit(0, 4000, lambda lo, hi: [{"compression_ratio": 2.4}], level(400), 2.4, 500, 100)
    assert records == [] and len(kept) == 1


def test_looping_decode_is_split_at_the_quiet_point_and_both_parts_decoded_again() -> None:
    db = level(600, {f: -80.0 for f in range(300, 306)})  # pause at 3000-3060 ms
    dec = FakeDecoder(loop_at_ms=1000, loop_over_ms=3500)
    kept, records = decode_resplit(0, 6000, dec, db, 2.4, 500, 100)
    assert records == [{"start_ms": 0, "end_ms": 6000, "compression_ratio": LOOP, "split_ms": 3010}]
    assert dec.calls == [(0, 6000), (0, 3010), (3010, 6000)]
    assert [(a, b) for a, b, _ in kept] == [(0, 3010), (3010, 6000)]
    assert all(s["compression_ratio"] == CLEAN for _, _, segs in kept for s in segs)


def test_resplit_recurses_into_the_looping_part_only_in_time_order() -> None:
    dec = FakeDecoder(loop_at_ms=700, loop_over_ms=900)
    kept, records = decode_resplit(0, 8000, dec, level(800), 2.4, 500, 100)
    # Flat level: every split is the first allowed edge (lo + 500), so the loop is carved off from the left.
    assert [r["split_ms"] for r in records] == [500, 1000]
    assert [(r["start_ms"], r["end_ms"]) for r in records] == [(0, 8000), (500, 8000)]
    assert [(a, b) for a, b, _ in kept] == [(0, 500), (500, 1000), (1000, 8000)]
    assert covers(kept, 0, 8000)


def test_loop_that_survives_the_minimum_is_kept_and_recorded_unsplit() -> None:
    dec = FakeDecoder(loop_at_ms=2000, loop_over_ms=0)  # loops however short the span
    kept, records = decode_resplit(0, 4000, dec, level(400), 2.4, 500, 100)
    assert covers(kept, 0, 4000)
    stuck = [r for r in records if r["split_ms"] is None]
    assert len(stuck) == 1 and stuck[0]["start_ms"] <= 2000 < stuck[0]["end_ms"]
    assert stuck[0]["end_ms"] - stuck[0]["start_ms"] < 1000
    looping = [(a, b) for a, b, segs in kept if segs[0]["compression_ratio"] == LOOP]
    assert looping == [(stuck[0]["start_ms"], stuck[0]["end_ms"])]


def test_decode_resplit_is_deterministic() -> None:
    db = level(1200, {f: -60.0 - (f % 7) for f in range(0, 1200, 13)})
    runs = [decode_resplit(0, 12000, FakeDecoder(5000, 700), db, 2.4, 500, 100) for _ in range(2)]
    assert runs[0] == runs[1]


# ---------------------------------------------------------------- decoded_words


def whisper_segment(text: str, start: float, end: float, p: float, ratio: float = CLEAN) -> dict[str, Any]:
    return {"text": text, "start": start, "end": end, "compression_ratio": ratio, "words": [{"word": f" {text}", "start": start, "end": end, "probability": p}]}


def test_decoded_words_offsets_by_the_padded_start_and_flags_short_low_prob_spans() -> None:
    segments: list[dict[str, Any]] = [{"text": "earlier", "compression_ratio": 1.0, "start_ms": 0, "end_ms": 10}]
    words = decoded_words([whisper_segment("hm", 0.105, 0.31, 0.3)], 2000, 800, 4, segments, 1000)
    assert segments[1] == {"text": "hm", "compression_ratio": CLEAN, "start_ms": 2105, "end_ms": 2310}
    assert words == [{"text": "hm", "a": 2105 // FRAME_MS, "b": 231, "confidence": 0.3, "chunk_index": 4, "segment": 1, "hallucination": True}]
    long_span = decoded_words([whisper_segment("hm", 0.1, 0.3, 0.3)], 0, 1000, 0, [], 1000)
    assert long_span[0]["hallucination"] is False
    known = decoded_words([whisper_segment("Thank you.", 0.1, 0.5, 0.9)], 0, 5000, 0, [], 1000)
    assert known[0]["hallucination"] is True


# ---------------------------------------------------------------- determinism on a real decode


@pytest.fixture(scope="module")
def spoken(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Two sentences from the macOS `say` voice with a 1 s pause between them, 48 kHz mono."""
    if shutil.which("say") is None or shutil.which("ffmpeg") is None:
        pytest.skip("needs macOS `say` and ffmpeg")
    d = tmp_path_factory.mktemp("spoken")
    aiff = d / "spoken.aiff"
    text = "Today I want to show you how one recording becomes a finished video. [[slnc 1000]] The first step cuts the long pauses."
    subprocess.run(["say", "-o", str(aiff), text], check=True)
    wav = d / "spoken.wav"
    ffmpeg("-i", str(aiff), "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", "-fflags", "+bitexact", str(wav))
    return wav


def test_transcribe_output_is_byte_identical_across_two_runs(spoken: Path, tmp_path: Path) -> None:
    versions = json.loads(subprocess.run([str(STUDIO_TOOL), "versions"], capture_output=True, text=True, check=True).stdout)
    outs = []
    for i in range(2):
        work = tmp_path / f"run{i}"
        inp = tool_inputs(work, {"audio": str(spoken), "versions": versions})["transcribe"]
        run = run_tool("transcribe", inp, work)
        out = assert_contract_run("transcribe", run, exit_code=run.code)
        assert run.code in (0, 2)
        outs.append((run.code, run.out_path.read_bytes(), run.done["failures"]))
        assert "show you" in " ".join(w["text"] for w in out["words"])
    assert outs[0] == outs[1]
