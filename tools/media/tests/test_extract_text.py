"""Text overlays exercise the real CLI and its fixture-mode input contract."""
from hashlib import sha256
from pathlib import Path

import pytest
from helpers import assert_contract_run, ffmpeg, run_tool


@pytest.mark.usefixtures("have_ffmpeg")
def test_extract_text_and_bare(tmp_path: Path) -> None:
    video = tmp_path / "source.mp4"
    ffmpeg("-f", "lavfi", "-i", "color=c=blue:s=1280x720:d=1", str(video))
    text = "한글 thumbnail: 100% '안전'"
    inp = {"schema": "tool.extract-frames.in/1", "video": str(video), "out_dir": str(tmp_path / "frames"),
           "at_ms": [0, 0], "width": 1280, "text": [text, None]}
    out = assert_contract_run("extract-frames", run_tool("extract-frames", inp, tmp_path / "run"))
    overlay, bare = [f["file"] for f in out["frames"]]
    assert overlay["sha256"] != bare["sha256"]
    assert overlay["path"].endswith(f"-text-{sha256(text.encode()).hexdigest()[:8]}.png")
    plain = assert_contract_run("extract-frames", run_tool("extract-frames", {**inp, "at_ms": [0], "text": [None], "out_dir": str(tmp_path / "plain")}, tmp_path / "plain-run"))
    assert bare["sha256"] == plain["frames"][0]["file"]["sha256"]


@pytest.mark.parametrize("mode", ["real", "fixture"])
def test_extract_text_length_mismatch(tmp_path: Path, mode: str) -> None:
    inp = {"schema": "tool.extract-frames.in/1", "video": "not-needed.mp4", "out_dir": str(tmp_path / "frames"),
           "at_ms": [0, 10], "width": 1280, "text": ["hello"]}
    run = run_tool("extract-frames", inp, tmp_path, mode=mode)
    assert run.code == 1
    assert "same length" in run.stderr
