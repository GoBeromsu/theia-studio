from __future__ import annotations

import shutil
from pathlib import Path

import pytest
from helpers import FIXTURE_60S, FIXTURE_60S_SHA256, sha256


@pytest.fixture(scope="session")
def fixture_60s() -> Path:
    if not FIXTURE_60S.is_file():
        pytest.skip(f"60 s fixture recording missing at {FIXTURE_60S} (copy media/fixture-60s.mp4 from spike S2)")
    assert sha256(FIXTURE_60S) == FIXTURE_60S_SHA256
    return FIXTURE_60S


@pytest.fixture(scope="session")
def have_ffmpeg() -> None:
    if shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None:
        pytest.fail("ffmpeg and ffprobe must be on PATH for real-mode tests")
