"""diarize: speaker turns with pyannote (pyannote/speaker-diarization-community-1 at a pinned revision, CPU).

The pipeline is gated on Hugging Face. The tool loads it from the local Hugging Face cache without any token. Only
when the pinned snapshot is missing does it download, and then it needs HF_TOKEN in the environment (a token whose
account accepted the model terms). Tokens are never read from files, printed or logged. No snapshot and no
HF_TOKEN is an error (exit 1) that says so.
"""

from __future__ import annotations

import os
from typing import Any

from .. import ffmpeg
from ..errors import ToolError
from ..runtime import Context, Result, existing, fixture_data

PIPELINE = "pyannote/speaker-diarization-community-1"
PIPELINE_REVISION = "3533c8cf8e369892e6b79ff1bf80f7b0286a54ee"
SAMPLE_RATE = 16000


def pipeline_snapshot() -> str:
    # Never fall back to a token stored on disk; HF_TOKEN from the environment is the only credential source.
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError

    try:
        return snapshot_download(repo_id=PIPELINE, revision=PIPELINE_REVISION, local_files_only=True)
    except LocalEntryNotFoundError:
        pass
    token = os.environ.get("HF_TOKEN")
    if not token:
        raise ToolError(
            f"diarize needs the gated model {PIPELINE}@{PIPELINE_REVISION}: it is not in the local Hugging Face cache and "
            "HF_TOKEN is not set. Accept the model terms on huggingface.co and run with HF_TOKEN in the environment."
        )
    try:
        return snapshot_download(repo_id=PIPELINE, revision=PIPELINE_REVISION, token=token)
    except Exception as e:  # auth and network failures both mean "model unavailable"; the message never holds the token
        raise ToolError(f"downloading {PIPELINE}@{PIPELINE_REVISION} with HF_TOKEN failed: {type(e).__name__}") from e


def run(inp: dict[str, Any], ctx: Context) -> Result:
    src = existing(inp["audio"], "audio")
    snapshot = pipeline_snapshot()
    import torch
    from pyannote.audio import Pipeline

    torch.manual_seed(0)
    torch.use_deterministic_algorithms(True, warn_only=True)
    pipeline = Pipeline.from_pretrained(snapshot)
    if pipeline is None:
        raise ToolError(f"pyannote could not load {snapshot}")
    pipeline.to(torch.device("cpu"))
    x = ffmpeg.decode_pcm(src, SAMPLE_RATE)
    waveform = torch.from_numpy(x).unsqueeze(0)
    kwargs = {} if inp["num_speakers"] is None else {"num_speakers": inp["num_speakers"]}
    result = pipeline({"waveform": waveform, "sample_rate": SAMPLE_RATE}, **kwargs)
    # pyannote 4 returns DiarizeOutput; the exclusive annotation has no overlapping turns.
    annotation = getattr(result, "exclusive_speaker_diarization", None)
    if annotation is None:
        annotation = getattr(result, "speaker_diarization", result)
    turns = []
    for segment, _, speaker in annotation.itertracks(yield_label=True):
        a, b = int(round(segment.start * 1000)), int(round(segment.end * 1000))
        if b > a:
            turns.append({"speaker": str(speaker), "start_ms": a, "end_ms": b})
    turns.sort(key=lambda t: (t["start_ms"], t["end_ms"], t["speaker"]))
    return Result({"schema": "tool.diarize.out/1", "turns": turns})


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    return Result(fixture_data("diarize"))
