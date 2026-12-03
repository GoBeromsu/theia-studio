"""JSON Schema validation against the contract files in contracts/schemas (C9)."""

from __future__ import annotations

import json
from functools import cache
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

REPO_ROOT = Path(__file__).resolve().parents[4]
SCHEMA_DIR = REPO_ROOT / "contracts" / "schemas"

TOOL_NAMES = (
    "probe",
    "transcribe",
    "diarize",
    "detect-pauses",
    "loudness-measure",
    "audio-process",
    "bgm-mix",
    "render",
    "extract-frames",
    "caption-file",
)
# C9 tools that studio-tool does not run: motion-render is the Node CLI in tools/motion (change 013).
OTHER_RUNTIME_TOOLS = ("motion-render",)

@cache
def _registry() -> tuple[Registry, dict[str, dict[str, Any]]]:
    by_rel: dict[str, dict[str, Any]] = {}
    resources = []
    for path in sorted(SCHEMA_DIR.rglob("*.schema.json")):
        rel = path.relative_to(SCHEMA_DIR).as_posix()
        schema = json.loads(path.read_text(encoding="utf-8"))
        by_rel[rel] = schema
        resources.append((schema["$id"], Resource.from_contents(schema)))
    return Registry().with_resources(resources), by_rel


@cache
def validator(rel: str) -> Draft202012Validator:
    registry, by_rel = _registry()
    if rel not in by_rel:
        raise KeyError(f"no contract schema {rel} under {SCHEMA_DIR}")
    return Draft202012Validator(by_rel[rel], registry=registry)


def errors(rel: str, instance: Any) -> list[str]:
    """Validation errors as `pointer: message` lines; empty when valid."""
    out = []
    for err in sorted(validator(rel).iter_errors(instance), key=lambda e: list(e.absolute_path)):
        pointer = "/" + "/".join(str(p) for p in err.absolute_path)
        out.append(f"{pointer}: {err.message}")
    return out


def tool_schema(name: str, direction: str) -> str:
    return f"tools/{name}.{direction}.schema.json"
