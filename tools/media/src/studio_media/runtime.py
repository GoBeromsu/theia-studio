"""What every tool receives (Context) and returns (Result)."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .canonical import sha256_file
from .errors import ToolError


@dataclass
class Result:
    output: dict[str, Any]
    # (path as written in the output FileRef, local path) for every file the run produced; listed in `.done`.
    files: list[tuple[str, Path]] = field(default_factory=list)
    # Failed machine checks; any entry makes the exit code 2.
    failures: list[str] = field(default_factory=list)


@dataclass
class Context:
    name: str
    mode: str
    out_dir_str: str
    out_dir: Path
    tmp: Path

    def out_file(self, file_name: str) -> tuple[str, Path]:
        """(FileRef path, local path) of a file created inside out_dir."""
        return os.path.join(self.out_dir_str, file_name), self.out_dir / file_name

    def file_ref(self, file_name: str) -> dict[str, str]:
        ref, local = self.out_file(file_name)
        return {"path": ref, "sha256": sha256_file(local)}

    def write_fixture_file(self, file_name: str) -> tuple[str, Path]:
        """Fixture mode: a small fixed placeholder instead of real media, so FileRefs and `.done` stay truthful."""
        ref, local = self.out_file(file_name)
        local.write_bytes(f"studio-tool fixture output: {self.name} {file_name}\n".encode())
        return ref, local


def existing(path: str, what: str) -> Path:
    p = Path(path)
    if not p.is_file():
        raise ToolError(f"{what} not found: {path}")
    return p


def verified(ref: dict[str, str], what: str) -> Path:
    """A FileRef whose bytes still match its sha256; a mismatch means the caller's input is stale (exit 1)."""
    p = existing(ref["path"], what)
    actual = sha256_file(p)
    if actual != ref["sha256"]:
        raise ToolError(f"{what} {ref['path']} has sha256 {actual}, expected {ref['sha256']}")
    return p


def read_json(path: str, what: str) -> Any:
    p = existing(path, what)
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise ToolError(f"{what} {path} is not JSON: {e}") from e


FIXTURE_DIR = Path(__file__).resolve().parent / "fixtures"


def fixture_data(name: str) -> Any:
    return json.loads((FIXTURE_DIR / f"{name}.json").read_text(encoding="utf-8"))
