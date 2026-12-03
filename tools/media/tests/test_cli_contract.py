"""C9 contract for every tool: fixture mode, schema validation, exit codes 0/2/1 and the `.done` marker."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import pytest
from helpers import REPO, assert_contract_run, run_tool, sha256
from inputs import edl_captions, tool_inputs

from studio_media import schemas

FAKE = {
    "source": "/nonexistent/recording.mov",
    "audio": "/nonexistent/audio.wav",
    "track": "/nonexistent/music.mp3",
    "edl_base": "/nonexistent/edl-base.json",
    "edl_resolved": "/nonexistent/edl-resolved.json",
    "cues": "/nonexistent/edl-captions.json",
    "words": "/nonexistent/transcribe.out.json",
}


def test_tool_list_matches_contract_enum() -> None:
    done = json.loads((schemas.SCHEMA_DIR / "tool-done.schema.json").read_text())
    assert list(schemas.TOOL_NAMES) + list(schemas.OTHER_RUNTIME_TOOLS) == done["$defs"]["ToolName"]["enum"]
    for name in schemas.TOOL_NAMES:
        assert (schemas.SCHEMA_DIR / "tools" / f"{name}.in.schema.json").is_file()
        assert (schemas.SCHEMA_DIR / "tools" / f"{name}.out.schema.json").is_file()


def test_render_source_is_required_by_the_unmodified_contract_schema(tmp_path: Path) -> None:
    contract = json.loads((schemas.SCHEMA_DIR / "tools" / "render.in.schema.json").read_text())
    assert schemas.validator("tools/render.in.schema.json").schema == contract
    inp = tool_inputs(tmp_path / "w", FAKE)["render"]
    assert schemas.errors("tools/render.in.schema.json", inp) == []
    inp.pop("source")
    assert any("source" in error for error in schemas.errors("tools/render.in.schema.json", inp))


@pytest.mark.parametrize("name", schemas.TOOL_NAMES)
def test_fixture_mode_returns_fixed_valid_results(name: str, tmp_path: Path) -> None:
    """STUDIO_TOOLS=fixture: no media needed, schema-valid output, `.done` written, same input -> same bytes."""
    inp = tool_inputs(tmp_path / "w", FAKE)[name]
    first = run_tool(name, inp, tmp_path / "a", mode="fixture")
    out = assert_contract_run(name, first)
    first_bytes = first.out_path.read_bytes()
    second = run_tool(name, inp, tmp_path / "b", mode="fixture")
    assert_contract_run(name, second)
    assert second.out_path.read_bytes() == first_bytes
    assert out["schema"] == f"tool.{name}.out/1"


@pytest.mark.parametrize("name", schemas.TOOL_NAMES)
def test_invalid_input_is_exit_1_without_outputs(name: str, tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path / "w", FAKE)[name]
    inp.pop("schema")
    for mode in ("fixture", "real"):
        run = run_tool(name, inp, tmp_path / mode, mode=mode)
        assert run.code == 1
        assert "input does not match" in run.stderr
        assert not run.out_path.exists()
        assert not (Path(inp["out_dir"]) / ".done").exists()


def test_extra_input_field_is_rejected(tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path / "w", FAKE)["probe"] | {"unexpected": 1}
    run = run_tool("probe", inp, tmp_path, mode="fixture")
    assert run.code == 1 and "unexpected" in run.stderr


def test_missing_media_is_exit_1_and_clears_a_stale_done_marker(tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path / "w", FAKE)["probe"]
    out_dir = Path(inp["out_dir"])
    out_dir.mkdir(parents=True)
    (out_dir / ".done").write_text("{}")
    run = run_tool("probe", inp, tmp_path, mode="real")
    assert run.code == 1
    assert "source not found" in run.stderr
    assert not (out_dir / ".done").exists()
    assert not run.out_path.exists()


def test_unknown_mode_is_exit_1(tmp_path: Path) -> None:
    run = run_tool("probe", tool_inputs(tmp_path / "w", FAKE)["probe"], tmp_path, mode="bogus")
    assert run.code == 1 and "STUDIO_TOOLS" in run.stderr


def test_check_failure_is_exit_2_with_outputs_and_done(tmp_path: Path) -> None:
    cues = [
        {"id": "cue_1", "start_ms": 0, "end_ms": 2000, "text": "first"},
        {"id": "cue_2", "start_ms": 1500, "end_ms": 3000, "text": "overlaps the first"},
    ]
    cues_path = tmp_path / "edl-captions.json"
    cues_path.write_text(json.dumps(edl_captions(cues)))
    inp = tool_inputs(tmp_path / "w", FAKE | {"cues": str(cues_path)})["caption-file"]
    run = run_tool("caption-file", inp, tmp_path, mode="real")
    out = assert_contract_run("caption-file", run, exit_code=2)
    assert "captions.cue_overlap" in run.stderr
    assert out["cue_count"] == 2
    assert run.done["outputs"] == [out["file"]]


def test_done_marker_tracks_the_input_bytes(tmp_path: Path) -> None:
    inp = tool_inputs(tmp_path / "w", FAKE)["loudness-measure"]
    a = run_tool("loudness-measure", inp, tmp_path / "a", mode="fixture")
    marker_a = a.done["input_sha256"]
    assert marker_a == sha256(a.in_path)
    b = run_tool("loudness-measure", {**inp, "audio": "/nonexistent/other.wav"}, tmp_path / "b", mode="fixture")
    assert b.done["input_sha256"] == sha256(b.in_path) != marker_a


def test_uv_run_invocation_from_the_repo_root(tmp_path: Path) -> None:
    """The exact C9 command line: uv run --directory tools/media studio-tool <name> --in --out."""
    inp = tool_inputs(tmp_path / "w", FAKE)["probe"]
    in_path, out_path = tmp_path / "in.json", tmp_path / "out.json"
    in_path.write_text(json.dumps(inp))
    proc = subprocess.run(
        ["uv", "run", "--directory", "tools/media", "studio-tool", "probe", "--in", str(in_path), "--out", str(out_path)],
        cwd=REPO,
        capture_output=True,
        text=True,
        env={**os.environ, "STUDIO_TOOLS": "fixture"},
    )
    assert proc.returncode == 0, proc.stderr
    assert schemas.errors("tools/probe.out.schema.json", json.loads(out_path.read_text())) == []
