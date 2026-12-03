"""C1 canonical serialization matches contracts/src/canonical.ts byte for byte."""

from __future__ import annotations

import json
import shutil
import subprocess

import pytest
from helpers import REPO

from studio_media.canonical import canonical_json

SAMPLE = {
    "z": 1,
    "a": {"y": [3, 2.0, -0.0, 1.0625, -1.0625, 0.1 + 0.2, 1e-7, 123456.789499], "b": "line\r\nend\rx"},
    "m": None,
    "t": True,
    "u": "한국어 ünïcode",
    "e": [],
    "o": {},
}


def test_rules() -> None:
    out = canonical_json(SAMPLE)
    assert out.endswith("}\n")
    data = json.loads(out)
    assert list(data) == sorted(data)
    assert data["a"]["y"] == [3, 2, 0, 1.063, -1.063, 0.3, 0, 123456.789]
    assert data["a"]["b"] == "line\nend\nx"
    assert '"u": "한국어 ünïcode"' in out
    assert '"y": [\n      3,\n      2,\n      0,' in out


def test_non_finite_is_rejected() -> None:
    with pytest.raises(TypeError):
        canonical_json({"x": float("nan")})


@pytest.mark.skipif(shutil.which("node") is None, reason="node not on PATH")
def test_byte_identical_to_the_typescript_contract() -> None:
    script = (
        "import { canonicalJson } from './contracts/src/canonical.ts';"
        "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(canonicalJson(JSON.parse(s))));"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input=json.dumps(SAMPLE),
        capture_output=True,
        text=True,
        cwd=REPO,
        check=True,
    )
    assert proc.stdout == canonical_json(SAMPLE)
