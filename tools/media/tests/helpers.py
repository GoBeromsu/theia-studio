from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from studio_media import schemas
from studio_media.canonical import canonical_json

REPO = Path(__file__).resolve().parents[3]
# The 60 s owner fixture from spike S2 (contracts/spikes/S2.md), kept under the git-ignored media/ folder.
FIXTURE_60S = Path(os.environ.get("STUDIO_FIXTURE_60S", REPO / "media" / "fixture-60s.mp4"))
FIXTURE_60S_SHA256 = "d792fe11b480294cb11034bbfcf8e6e49573ff24e345f861dbd2f6c0cd052ca3"
STUDIO_TOOL = Path(sys.executable).parent / "studio-tool"


@dataclass
class Run:
    code: int
    stderr: str
    in_path: Path
    out_path: Path
    out_dir: Path

    @property
    def output(self) -> dict[str, Any]:
        return json.loads(self.out_path.read_text(encoding="utf-8"))

    @property
    def done(self) -> dict[str, Any]:
        return json.loads((self.out_dir / ".done").read_text(encoding="utf-8"))


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run_tool(name: str, inp: dict[str, Any], work: Path, mode: str = "real", env: dict[str, str] | None = None) -> Run:
    work.mkdir(parents=True, exist_ok=True)
    in_path = work / f"{name}.in.json"
    out_path = work / f"{name}.out.json"
    in_path.write_text(json.dumps(inp, indent=1), encoding="utf-8")
    proc = subprocess.run(
        [str(STUDIO_TOOL), name, "--in", str(in_path), "--out", str(out_path)],
        capture_output=True,
        text=True,
        env={**os.environ, "STUDIO_TOOLS": mode, **(env or {})},
    )
    return Run(proc.returncode, proc.stderr, in_path, out_path, Path(inp.get("out_dir", work)))


def assert_contract_run(name: str, run: Run, exit_code: int = 0) -> dict[str, Any]:
    """Exit code, schema-valid in/out, canonical out.json and a truthful `.done` marker."""
    assert run.code == exit_code, run.stderr
    inp = json.loads(run.in_path.read_text(encoding="utf-8"))
    assert schemas.errors(schemas.tool_schema(name, "in"), inp) == []
    out = run.output
    assert schemas.errors(schemas.tool_schema(name, "out"), out) == []
    assert run.out_path.read_text(encoding="utf-8") == canonical_json(out)
    done = run.done
    assert schemas.errors("tool-done.schema.json", done) == []
    assert done["tool"] == name
    assert done["exit_code"] == exit_code
    # change 018: the marker carries the failed check lines, the same ones the tool printed to stderr
    reported = [json.loads(line)["detail"] for line in run.stderr.splitlines() if line.startswith('{"check": "failed"')]
    assert done["failures"] == reported
    assert (len(done["failures"]) > 0) == (exit_code == 2)
    assert done["input_sha256"] == sha256(run.in_path)
    for ref in done["outputs"]:
        assert sha256(Path(ref["path"])) == ref["sha256"]
    return out


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], check=True)
