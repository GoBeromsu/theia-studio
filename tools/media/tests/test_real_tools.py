"""STUDIO_TOOLS=real: every tool on fixed inputs (the 60 s S2 fixture recording and synthetic ffmpeg signals)."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from helpers import STUDIO_TOOL, assert_contract_run, ffmpeg, run_tool, sha256
from inputs import edl_base, edl_captions, edl_resolved, tool_inputs

from studio_media import ffmpeg as ff

pytestmark = pytest.mark.usefixtures("have_ffmpeg")


# ---------------------------------------------------------------- shared media


@pytest.fixture(scope="module")
def synth(tmp_path_factory: pytest.TempPathFactory) -> dict[str, str]:
    d = tmp_path_factory.mktemp("synth")
    tone = d / "tone-1k.wav"  # 1 kHz sine, peak -11 dBFS: integrated loudness -14.0 LUFS (EBU R128)
    ffmpeg("-f", "lavfi", "-i", "aevalsrc=0.281838*sin(2*PI*1000*t):s=48000:d=10", "-c:a", "pcm_s16le", str(tone))
    gaps = d / "speech-gap.wav"  # 440 Hz for 0-1 s, digital silence 1-2 s, 440 Hz for 2-3 s
    ffmpeg("-f", "lavfi", "-i", "aevalsrc=0.1*sin(2*PI*440*t)*(lt(t\\,1)+gte(t\\,2)):s=48000:d=3", "-c:a", "pcm_s16le", str(gaps))
    music = d / "music.wav"  # 220 Hz, 1.5 s, looped by bgm-mix
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=1.5", "-c:a", "pcm_s16le", str(music))
    voice = d / "voice.wav"  # 3 s of digital silence so the mix is the music alone
    ffmpeg("-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "3", "-c:a", "pcm_s16le", str(voice))
    return {"tone": str(tone), "gaps": str(gaps), "music": str(music), "voice": str(voice), "dir": str(d)}


@pytest.fixture(scope="module")
def cut_60s(fixture_60s: Path, tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    """edl-base on the 60 s fixture (cold open 52-56 s, then 0-20 s and 25-50 s) and its audio-process master."""
    d = tmp_path_factory.mktemp("cut60")
    base = edl_base(60033, sha256(fixture_60s), [(0, 20000), (25000, 50000)], (52000, 56000))
    base_path = d / "edl-base.json"
    base_path.write_text(json.dumps(base))
    inp = tool_inputs(d, {"source": str(fixture_60s), "edl_base": str(base_path)})["audio-process"]
    run = run_tool("audio-process", inp, d / "run")
    return {"base": base, "base_path": base_path, "run": run, "dir": d}


@pytest.fixture(scope="module")
def resolved_60s(cut_60s: dict[str, Any]) -> Path:
    d: Path = cut_60s["dir"]
    overlay = d / "overlay.png"
    ffmpeg("-f", "lavfi", "-i", "color=c=red@0.6:s=320x180,format=rgba", "-frames:v", "1", "-fflags", "+bitexact", str(overlay))
    cues = [
        {"id": "cue_1", "start_ms": 500, "end_ms": 3000, "text": "Cold open caption"},
        {"id": "cue_2", "start_ms": 5000, "end_ms": 8000, "text": "Second line\nwith a break"},
    ]
    overlays = [
        {
            "seg": 0,
            "start_ms": 10000,
            "end_ms": 14000,
            "box": {"x": 0.6, "y": 0.1, "w": 0.3, "h": 0.2},
            "candidate_id": "mc_1",
            "asset": {"path": str(overlay), "sha256": sha256(overlay)},
        }
    ]
    doc = edl_resolved(cut_60s["base"], cut_60s["run"].output["master"], cues, overlays)
    path = d / "edl-resolved.json"
    path.write_text(json.dumps(doc))
    return path


# ---------------------------------------------------------------- probe, loudness, pauses, captions, frames


def test_probe_fixture(fixture_60s: Path, tmp_path: Path) -> None:
    out = assert_contract_run("probe", run_tool("probe", tool_inputs(tmp_path, {"source": str(fixture_60s)})["probe"], tmp_path))
    assert out["sha256"] == sha256(fixture_60s)
    assert out["duration_ms"] == 60033
    assert out["video"] == {"width": 1280, "height": 720, "fps": 49.869, "codec": "h264"}
    assert out["audio"] == {"sample_rate": 48000, "channels": 1, "codec": "aac"}


def test_loudness_measure_sine(synth: dict[str, str], tmp_path: Path) -> None:
    out = assert_contract_run(
        "loudness-measure", run_tool("loudness-measure", tool_inputs(tmp_path, {"audio": synth["tone"]})["loudness-measure"], tmp_path)
    )
    # A 1 kHz sine with peak -11 dBFS reads -14.0 LUFS; true peak equals the sample peak for a pure tone.
    assert out["integrated_lufs"] == pytest.approx(-14.0, abs=0.2)
    assert out["true_peak_dbtp"] == pytest.approx(-11.0, abs=0.2)
    assert out["lra"] == pytest.approx(0.0, abs=0.5)


def test_detect_pauses_silence_and_fillers(synth: dict[str, str], tmp_path: Path) -> None:
    words = tmp_path / "words.json"
    words.write_text(
        json.dumps(
            {
                "words": [
                    {"text": "Um,", "start_ms": 0, "end_ms": 300},
                    {"text": "this", "start_ms": 320, "end_ms": 600},
                    {"text": "you", "start_ms": 2000, "end_ms": 2200},
                    {"text": "know?", "start_ms": 2200, "end_ms": 2500},
                    {"text": "umbrella", "start_ms": 2600, "end_ms": 2900},
                ]
            }
        )
    )
    inp = tool_inputs(tmp_path, {"audio": synth["gaps"], "words": str(words)})["detect-pauses"]
    out = assert_contract_run("detect-pauses", run_tool("detect-pauses", inp, tmp_path))
    assert len(out["silences"]) == 1
    assert out["silences"][0]["start_ms"] == pytest.approx(1000, abs=30)
    assert out["silences"][0]["end_ms"] == pytest.approx(2000, abs=30)
    assert out["fillers"] == [
        {"start_ms": 0, "end_ms": 300, "text": "Um,"},
        {"start_ms": 2000, "end_ms": 2500, "text": "you know?"},
    ]
    silence_only = run_tool("detect-pauses", {**inp, "words": None}, tmp_path / "no-words")
    assert assert_contract_run("detect-pauses", silence_only)["fillers"] == []


CUES = [
    {"id": "cue_1", "start_ms": 0, "end_ms": 1500, "text": "안녕하세요"},
    {"id": "cue_2", "start_ms": 3_723_004, "end_ms": 3_725_000, "text": "two\nlines"},
]


@pytest.mark.parametrize(
    ("fmt", "expected"),
    [
        ("srt", "1\n00:00:00,000 --> 00:00:01,500\n안녕하세요\n\n2\n01:02:03,004 --> 01:02:05,000\ntwo\nlines\n\n"),
        (
            "vtt",
            "WEBVTT\nLanguage: ko\n\ncue_1\n00:00:00.000 --> 00:00:01.500\n안녕하세요\n\n"
            "cue_2\n01:02:03.004 --> 01:02:05.000\ntwo\nlines\n\n",
        ),
    ],
)
def test_caption_file(fmt: str, expected: str, tmp_path: Path) -> None:
    cues = tmp_path / "edl-captions.json"
    cues.write_text(json.dumps(edl_captions(CUES)))
    inp = tool_inputs(tmp_path, {"cues": str(cues)})["caption-file"] | {"format": fmt, "language": "ko", "output": f"c.{fmt}"}
    out = assert_contract_run("caption-file", run_tool("caption-file", inp, tmp_path))
    assert out["cue_count"] == 2
    assert Path(out["file"]["path"]).read_text(encoding="utf-8") == expected


def test_caption_file_reads_edl_resolved(resolved_60s: Path, tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path, {"cues": str(resolved_60s)})["caption-file"]
    out = assert_contract_run("caption-file", run_tool("caption-file", inp, tmp_path))
    assert out["cue_count"] == 2


def test_extract_frames(fixture_60s: Path, tmp_path: Path) -> None:
    out = assert_contract_run("extract-frames", run_tool("extract-frames", tool_inputs(tmp_path, {"source": str(fixture_60s)})["extract-frames"], tmp_path))
    assert [f["at_ms"] for f in out["frames"]] == [1000, 5000, 1000]
    assert out["frames"][0]["file"] == out["frames"][2]["file"]
    for f in out["frames"]:
        v = ff.first_stream(ff.probe(f["file"]["path"]), "video")
        assert (v["codec_name"], v["width"], v["height"]) == ("png", 320, 180)


def test_extract_frames_past_the_end_is_exit_1(fixture_60s: Path, tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path, {"source": str(fixture_60s)})["extract-frames"] | {"at_ms": [61000]}
    run = run_tool("extract-frames", inp, tmp_path)
    assert run.code == 1 and "after the end" in run.stderr


# ---------------------------------------------------------------- audio


def test_audio_process_meets_the_loudness_target(cut_60s: dict[str, Any], tmp_path: Path) -> None:
    """Normalise to -14 LUFS +/-1 with true peak <= -1 dBTP, then measure the master back (AC24 groundwork)."""
    out = assert_contract_run("audio-process", cut_60s["run"])
    assert abs(out["integrated_lufs"] - -14) <= 1
    assert out["true_peak_dbtp"] <= -1
    master = out["master"]["path"]
    info = ff.probe(master)
    assert ff.duration_ms(info) == pytest.approx(4000 + 20000 + 25000, abs=5)
    measured = run_tool("loudness-measure", tool_inputs(tmp_path, {"audio": master})["loudness-measure"], tmp_path)
    back = assert_contract_run("loudness-measure", measured)
    assert abs(back["integrated_lufs"] - -14) <= 1
    assert back["true_peak_dbtp"] <= -1
    assert back["integrated_lufs"] == pytest.approx(out["integrated_lufs"], abs=0.01)


def test_audio_process_unreachable_target_is_exit_2(synth: dict[str, str], tmp_path: Path) -> None:
    # A sine needs a peak 3 dB above its loudness, so -1 LUFS with true peak <= -1 dBTP cannot be met.
    base = tmp_path / "edl-base.json"
    base.write_text(json.dumps(edl_base(10000, "0" * 64, [(0, 5000)], None)))
    inp = tool_inputs(tmp_path, {"source": synth["tone"], "edl_base": str(base)})["audio-process"] | {
        "target_lufs": -1,
        "denoise": "off",
        "ducking": [],
    }
    run = run_tool("audio-process", inp, tmp_path)
    out = assert_contract_run("audio-process", run, exit_code=2)
    assert "machine.loudness" in run.stderr
    assert out["true_peak_dbtp"] <= -1


def test_bgm_mix_loops_and_ducks(synth: dict[str, str], tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path, {"audio": synth["voice"], "track": synth["music"]})["bgm-mix"]
    out = assert_contract_run("bgm-mix", run_tool("bgm-mix", inp, tmp_path))
    x = ff.decode_pcm(out["mixed"]["path"], 48000)
    assert len(x) == 3 * 48000

    def level_db(a_ms: int, b_ms: int) -> float:
        seg = x[a_ms * 48 : b_ms * 48].astype(np.float64)
        return float(20 * np.log10(np.sqrt((seg**2).mean())))

    music = ff.decode_pcm(synth["music"], 48000).astype(np.float64)
    full = float(20 * np.log10(np.sqrt((music**2).mean()))) - 18  # the track at gain_db -18
    assert level_db(200, 900) == pytest.approx(full, abs=0.3)
    assert level_db(1200, 1800) == pytest.approx(full - 12, abs=0.3)  # ducked by -12 dB
    assert level_db(2200, 2900) == pytest.approx(full, abs=0.3)  # looped past the 1.5 s track end


# ---------------------------------------------------------------- render and proxy


def _render(resolved: Path, source: Path, mode: str, work: Path) -> dict[str, Any]:
    inp = tool_inputs(work, {"edl_resolved": str(resolved), "source": str(source)})["render"] | {"mode": mode, "output": f"{mode}.mp4"}
    return assert_contract_run("render", run_tool("render", inp, work))


@pytest.mark.parametrize("mode", ["proxy", "final"])
def test_render_is_byte_deterministic(mode: str, resolved_60s: Path, fixture_60s: Path, tmp_path: Path) -> None:
    """Render the 60 s fixture twice with real ffmpeg: identical sha256 (C1, AC7)."""
    first = _render(resolved_60s, fixture_60s, mode, tmp_path / "a")
    second = _render(resolved_60s, fixture_60s, mode, tmp_path / "b")
    assert first["video"]["sha256"] == second["video"]["sha256"]
    assert {k: v for k, v in first.items() if k != "video"} == {k: v for k, v in second.items() if k != "video"}
    assert first["duration_ms"] == 49000
    assert first["frame_count"] == 49 * 60
    assert (first["width"], first["height"]) == ((960, 540) if mode == "proxy" else (1280, 720))
    tags = ff.probe(first["video"]["path"])["format"].get("tags", {})
    assert "encoder" not in tags and "creation_time" not in tags


def test_proxy_and_final_share_machine_values(resolved_60s: Path, fixture_60s: Path, tmp_path: Path) -> None:
    proxy = _render(resolved_60s, fixture_60s, "proxy", tmp_path / "p")
    final = _render(resolved_60s, fixture_60s, "final", tmp_path / "f")
    for key in ("duration_ms", "frame_count", "integrated_lufs"):
        assert proxy[key] == final[key]
    assert abs(final["integrated_lufs"] - -14) <= 1


def test_render_stale_master_is_exit_1(resolved_60s: Path, fixture_60s: Path, tmp_path: Path) -> None:
    doc = json.loads(resolved_60s.read_text())
    doc["audio"]["master"]["sha256"] = "f" * 64
    stale = tmp_path / "edl-resolved.json"
    stale.write_text(json.dumps(doc))
    inp = tool_inputs(tmp_path, {"edl_resolved": str(stale), "source": str(fixture_60s)})["render"]
    run = run_tool("render", inp, tmp_path)
    assert run.code == 1 and "audio.master" in run.stderr


def test_render_duration_mismatch_is_exit_2(resolved_60s: Path, fixture_60s: Path, tmp_path: Path) -> None:
    doc = json.loads(resolved_60s.read_text())
    doc["duration_ms"] = 52000
    path = tmp_path / "edl-resolved.json"
    path.write_text(json.dumps(doc))
    inp = tool_inputs(tmp_path, {"edl_resolved": str(path), "source": str(fixture_60s)})["render"]
    run = run_tool("render", inp, tmp_path)
    assert_contract_run("render", run, exit_code=2)
    assert "render.timeline" in run.stderr and "render.duration" in run.stderr


# ---------------------------------------------------------------- transcribe and diarize


@pytest.fixture(scope="module")
def versions() -> dict[str, str]:
    proc = subprocess.run([str(STUDIO_TOOL), "versions"], capture_output=True, text=True, check=True)
    return json.loads(proc.stdout)


def test_transcribe_fixture(fixture_60s: Path, versions: dict[str, str], tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path, {"audio": str(fixture_60s), "versions": versions})["transcribe"]
    out = assert_contract_run("transcribe", run_tool("transcribe", inp, tmp_path))
    assert out["language"] == "en" and out["versions"] == versions
    words = out["words"]
    assert len(words) > 60
    text = " ".join(w["text"] for w in words)
    assert "South Korea" in text and "second brain" in text
    assert all(w["end_ms"] > w["start_ms"] for w in words)
    assert [w["start_ms"] for w in words] == sorted(w["start_ms"] for w in words)
    assert words[-1]["end_ms"] <= 60033
    assert len({w["chunk_index"] for w in words}) > 10
    assert all(s["compression_ratio"] <= 2.4 for s in out["segments"])
    # S2: the click at about 6.3 s decodes as "Thank you." and must be flagged, not deleted.
    thank = [w for w in words if w["text"].startswith("Thank") and 5000 < w["start_ms"] < 8000]
    assert thank and "short_chunk_hallucination_risk" in thank[0]["flags"]


def test_transcribe_version_mismatch_is_exit_1(fixture_60s: Path, versions: dict[str, str], tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path, {"audio": str(fixture_60s), "versions": versions | {"mlx_whisper": "0.0.1"}})["transcribe"]
    run = run_tool("transcribe", inp, tmp_path)
    assert run.code == 1 and "versions do not match" in run.stderr


def test_diarize_fixture(fixture_60s: Path, tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path, {"audio": str(fixture_60s)})["diarize"]
    run = run_tool("diarize", inp, tmp_path, env={"HF_TOKEN": ""})
    if run.code == 1 and "HF_TOKEN" in run.stderr:
        pytest.skip("pyannote model not cached and no HF_TOKEN: " + run.stderr.strip().splitlines()[-1])
    out = assert_contract_run("diarize", run)
    turns = out["turns"]
    assert turns, "one speaker talks for the whole minute"
    assert {t["speaker"] for t in turns} == {"SPEAKER_00"}
    assert sum(t["end_ms"] - t["start_ms"] for t in turns) > 40000


def test_diarize_without_model_or_token_is_exit_1(fixture_60s: Path, tmp_path: Path) -> None:
    env = {"HF_HUB_CACHE": str(tmp_path / "empty-cache"), "HF_TOKEN": "", "HF_HUB_OFFLINE": "1"}
    run = run_tool("diarize", tool_inputs(tmp_path, {"audio": str(fixture_60s)})["diarize"], tmp_path, env=env)
    assert run.code == 1
    assert "HF_TOKEN is not set" in run.stderr
    assert not run.out_path.exists()
