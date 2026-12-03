"""Edited-timeline ranges from EDL fragments (C2): optional cold open first, then the kept segments in source order."""

from __future__ import annotations

from typing import Any

from . import schemas
from .errors import ToolError
from .runtime import read_json


def load(path: str, schema_file: str, what: str) -> dict[str, Any]:
    data = read_json(path, what)
    errs = schemas.errors(schema_file, data)
    if errs:
        raise ToolError(f"{what} {path} does not match {schema_file}:\n  " + "\n  ".join(errs))
    return data


def ranges(edl: dict[str, Any]) -> list[tuple[int, int]]:
    """Source ranges [in_ms, out_ms) in edited-timeline order."""
    out = []
    if edl.get("cold_open") is not None:
        out.append((edl["cold_open"]["src_in_ms"], edl["cold_open"]["src_out_ms"]))
    out.extend((s["src_in_ms"], s["src_out_ms"]) for s in edl["segments"])
    for a, b in out:
        if b <= a:
            raise ToolError(f"EDL range {a}-{b} ms is empty or reversed")
    return out


def timeline_ms(rs: list[tuple[int, int]]) -> int:
    return sum(b - a for a, b in rs)
