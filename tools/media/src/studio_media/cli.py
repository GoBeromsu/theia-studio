"""`studio-tool <name> --in in.json --out out.json` (C9).

Exit 0 success, 2 check failed, 1 error. Input and output are validated against
contracts/schemas/tools/<name>.{in,out}.schema.json. Every run that ends with exit 0 or 2 writes out.json (C1
canonical) and then a tool-done/1 `.done` marker into the input's out_dir; a stale marker is removed before work
starts so a crashed run never looks finished (C5 restart recovery). STUDIO_TOOLS=fixture returns fixed results
without heavy work, STUDIO_TOOLS=real (default) does the real work.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import traceback
from importlib import import_module
from pathlib import Path

from . import schemas
from .canonical import canonical_json, sha256_bytes, sha256_file, write_atomic, write_canonical
from .errors import ToolError
from .runtime import Context, Result

MODULES = {name: name.replace("-", "_") for name in schemas.TOOL_NAMES}
DONE_MARKER = ".done"


def _mode() -> str:
    mode = os.environ.get("STUDIO_TOOLS", "real")
    if mode not in ("fixture", "real"):
        raise ToolError(f"STUDIO_TOOLS must be fixture or real, got {mode!r}")
    return mode


def _report(failures: list[str]) -> None:
    for f in failures:
        print(json.dumps({"check": "failed", "detail": f}, ensure_ascii=False), file=sys.stderr)


def run_tool(name: str, in_path: Path, out_path: Path) -> int:
    raw = in_path.read_bytes()
    try:
        inp = json.loads(raw)
    except json.JSONDecodeError as e:
        raise ToolError(f"--in is not JSON: {e}") from e
    errs = schemas.errors(schemas.tool_schema(name, "in"), inp)
    if errs:
        raise ToolError("input does not match " + schemas.tool_schema(name, "in") + ":\n  " + "\n  ".join(errs))

    out_dir = Path(inp["out_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / DONE_MARKER).unlink(missing_ok=True)
    tmp = out_dir / f".tmp-{name}"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir()
    ctx = Context(name=name, mode=_mode(), out_dir_str=inp["out_dir"], out_dir=out_dir, tmp=tmp)
    try:
        module = import_module(f".tools.{MODULES[name]}", __package__)
        result: Result = module.fixture(inp, ctx) if ctx.mode == "fixture" else module.run(inp, ctx)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    errs = schemas.errors(schemas.tool_schema(name, "out"), result.output)
    if errs:
        raise ToolError("tool output does not match " + schemas.tool_schema(name, "out") + ":\n  " + "\n  ".join(errs))
    exit_code = 2 if result.failures else 0
    write_canonical(out_path, result.output)
    done = {
        "schema": "tool-done/1",
        "tool": name,
        "input_sha256": sha256_bytes(raw),
        "exit_code": exit_code,
        "outputs": [{"path": ref, "sha256": sha256_file(p)} for ref, p in result.files],
        "failures": list(result.failures),
    }
    errs = schemas.errors("tool-done.schema.json", done)
    if errs:
        raise ToolError("done marker does not match tool-done.schema.json:\n  " + "\n  ".join(errs))
    write_atomic(out_dir / DONE_MARKER, canonical_json(done))
    _report(result.failures)
    return exit_code


def versions_command(model: str, hf_revision: str | None) -> int:
    from .tools.transcribe import environment_versions

    print(canonical_json(environment_versions(model, hf_revision)), end="")
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["versions"]:
        p = argparse.ArgumentParser(prog="studio-tool versions", description="Print TranscribeVersions for this environment.")
        p.add_argument("--model", default="mlx-community/whisper-large-v3-turbo")
        p.add_argument("--hf-revision", default=None, help="40-hex snapshot commit; default: the cached snapshot of the model")
        a = p.parse_args(argv[1:])
        try:
            return versions_command(a.model, a.hf_revision)
        except ToolError as e:
            print(f"studio-tool versions: {e}", file=sys.stderr)
            return 1
    p = argparse.ArgumentParser(prog="studio-tool", description="C9 media tools. Also: studio-tool versions.")
    p.add_argument("name", choices=schemas.TOOL_NAMES)
    p.add_argument("--in", dest="inp", required=True, type=Path)
    p.add_argument("--out", required=True, type=Path)
    a = p.parse_args(argv)
    try:
        return run_tool(a.name, a.inp, a.out)
    except ToolError as e:
        print(f"studio-tool {a.name}: {e}", file=sys.stderr)
        return 1
    except Exception:  # noqa: BLE001 - any crash is exit 1 with the traceback on stderr
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
