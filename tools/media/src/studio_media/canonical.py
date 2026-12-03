"""C1 canonical serialization, byte-compatible with contracts/src/canonical.ts.

Sorted keys, non-integer numbers rounded to 3 decimals (half away from zero, like JS toFixed), integral numbers
written as integers, LF line endings inside strings, 2-space indent, trailing newline.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any

CANONICAL_DECIMALS = 3
_QUANTUM = Decimal(1).scaleb(-CANONICAL_DECIMALS)


def _normalize(value: Any, path: str) -> Any:
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.replace("\r\n", "\n").replace("\r", "\n")
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise TypeError(f"canonical_json: non-finite number at {path}")
        if value.is_integer():
            return int(value)
        rounded = float(Decimal(value).quantize(_QUANTUM, rounding=ROUND_HALF_UP))
        if rounded == 0:
            return 0
        return int(rounded) if rounded.is_integer() else rounded
    if isinstance(value, (list, tuple)):
        return [_normalize(v, f"{path}/{i}") for i, v in enumerate(value)]
    if isinstance(value, dict):
        return {k: _normalize(value[k], f"{path}/{k}") for k in sorted(value)}
    raise TypeError(f"canonical_json: unsupported {type(value).__name__} at {path}")


def canonical_json(value: Any) -> str:
    return json.dumps(_normalize(value, ""), ensure_ascii=False, indent=2) + "\n"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str | os.PathLike[str]) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def write_atomic(path: str | os.PathLike[str], data: str | bytes) -> None:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.tmp")
    tmp.write_bytes(data.encode("utf-8") if isinstance(data, str) else data)
    os.replace(tmp, p)


def write_canonical(path: str | os.PathLike[str], value: Any) -> None:
    write_atomic(path, canonical_json(value))
