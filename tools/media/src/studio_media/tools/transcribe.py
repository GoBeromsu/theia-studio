"""transcribe: mlx_whisper word timestamps with the S2 chunk-then-snap pipeline (C9, change 002).

1. Decode to 16 kHz mono; split at pauses (silencedetect at chunking.silence_db for chunking.min_pause_ms).
2. Transcribe each speech chunk padded by chunking.pad_ms with temperature 0.0 (no fallback ladder),
   condition_on_previous_text False, word timestamps on, the explicit language and no initial prompt.
   A decode with a segment above compression_ratio_max (a repetition loop; deterministic decoding repeats it on
   every run) is replaced by the decodes of its two halves split at the quietest point (change 019), recursively
   while both halves stay at least chunking.resplit_min_ms long. Every re-split is listed in the output `resplits`.
3. Snap word edges to the 10 ms energy envelope (speech = frame RMS above chunking.silence_db, pause = snap.min_pause_ms
   or more below it): move the start past any pause inside the word and onto the first speech frame, cut the end at
   the first pause (or pull it back to the last speech frame), extend it through continuing speech up to the next
   word's start.
4. Flag words (never delete them) and run the tool's own machine checks (exit 2): no word longer than max_word_ms, no
   snapped word edge inside a pause of chunking.min_pause_ms or longer, every segment compression ratio at or below
   compression_ratio_max, and the language detected on the first 30 s of speech equals the requested one.

The input pins model, HF revision and software versions; a mismatch with this environment is an error (exit 1),
so input_sha256 in `.done` always describes what really ran.
"""

from __future__ import annotations

import platform
import re
from importlib.metadata import version as pkg_version
from collections.abc import Callable
from typing import Any

import numpy as np

from .. import ffmpeg
from ..errors import ToolError
from ..runtime import Context, Result, existing, fixture_data

SAMPLE_RATE = 16000
FRAME_MS = 10
MIN_CHUNK_MS = 150  # S2: speech spans shorter than this between pauses are not decoded
LANGUAGE_PROBE_MS = 30_000
HALLUCINATION_PROB = 0.5
KNOWN_HALLUCINATIONS = {"thankyou", "thankyouforwatching", "thanksforwatching", "you"}


# ---------------------------------------------------------------- environment


def model_snapshot(model: str, revision: str | None) -> str:
    """Local snapshot folder of the model at `revision` (cached first; downloads a public model when missing)."""
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError

    try:
        return snapshot_download(repo_id=model, revision=revision, local_files_only=True)
    except LocalEntryNotFoundError:
        pass
    try:
        return snapshot_download(repo_id=model, revision=revision)
    except Exception as e:  # network and auth failures both mean "model unavailable"
        raise ToolError(f"model {model}@{revision or 'main'} is not in the Hugging Face cache and could not be downloaded: {e}") from e


def environment_versions(model: str, hf_revision: str | None) -> dict[str, str]:
    snapshot = model_snapshot(model, hf_revision)
    rev = snapshot.rstrip("/").rsplit("/", 1)[-1]
    if not re.fullmatch(r"[0-9a-f]{40}", rev):
        raise ToolError(f"cannot read the snapshot commit of {model} from {snapshot}")
    return {
        "model": model,
        "hf_revision": rev,
        "mlx_whisper": pkg_version("mlx-whisper"),
        "mlx": pkg_version("mlx"),
        "python": platform.python_version(),
        "ffmpeg": ffmpeg.version(),
    }


# ---------------------------------------------------------------- energy envelope and snap (S2 s2_refine.py)


def frame_db(x: np.ndarray) -> np.ndarray:
    hop = SAMPLE_RATE * FRAME_MS // 1000
    fr = x[: len(x) // hop * hop].astype(np.float64).reshape(-1, hop)
    return 20 * np.log10(np.sqrt((fr**2).mean(1)) + 1e-9)


def runs(mask: np.ndarray, value: bool, lo: int, hi: int, min_len: int) -> list[tuple[int, int]]:
    """Runs of `value` in mask[lo:hi] at least min_len frames long, as absolute [a, b)."""
    out, i = [], lo
    while i < hi:
        if mask[i] == value:
            j = i
            while j < hi and mask[j] == value:
                j += 1
            if j - i >= min_len:
                out.append((i, j))
            i = j
        else:
            i += 1
    return out


def snap(speech: np.ndarray, words: list[dict[str, Any]], gap_frames: int) -> list[dict[str, Any]]:
    """Word times in 10 ms frames ('a', 'b') snapped to speech edges; adds 'in_silence'."""
    n = len(speech)
    starts: list[int | None] = []
    for w in words:
        a = w["a"]
        b = min(n, max(w["b"], a + 1))
        quiet = runs(speech, False, a, b, gap_frames)
        if quiet and quiet[-1][1] < b:
            a = quiet[-1][1]
        while a < b and not speech[a]:
            a += 1
        starts.append(a if a < b else None)
    out = []
    for k, w in enumerate(words):
        a = starts[k]
        if a is None:
            out.append({**w, "in_silence": True})
            continue
        nxt = next((s for s in starts[k + 1 :] if s is not None), n)
        b = min(n, max(w["b"], a + 1))
        quiet = runs(speech, False, a, b, gap_frames)
        if quiet:
            b = quiet[0][0]
        else:
            # A pause shorter than gap_frames may start inside the word and run past whisper's end: end the word
            # where its speech ends instead of inside that pause (S2 left such ends in place).
            while b > a + 1 and not speech[b - 1]:
                b -= 1
            while b < min(nxt, n) and speech[b]:
                b += 1
        out.append({**w, "a": a, "b": b, "in_silence": False})
    return out


def edge_in_pause(speech: np.ndarray, frame: int, min_frames: int) -> bool:
    """True when `frame` lies strictly inside a non-speech run of at least min_frames."""
    n = len(speech)
    if frame <= 0 or frame >= n or speech[frame] or speech[frame - 1]:
        return False
    lo = frame
    while lo > 0 and not speech[lo - 1]:
        lo -= 1
    hi = frame
    while hi < n and not speech[hi]:
        hi += 1
    return hi - lo >= min_frames


# ---------------------------------------------------------------- pipeline


def _norm(text: str) -> str:
    return re.sub(r"[^\w]+", "", text.casefold())


def speech_chunks(pauses: list[tuple[int, int]], total_ms: int) -> list[tuple[int, int]]:
    edges = [0, *[x for p in pauses for x in p], total_ms]
    return [(lo, hi) for lo, hi in zip(edges[0::2], edges[1::2]) if hi - lo >= MIN_CHUNK_MS]


def quietest_split(db: np.ndarray, lo_ms: int, hi_ms: int, min_ms: int, window_ms: int) -> int | None:
    """Split point (ms, on a 10 ms frame edge) of [lo_ms, hi_ms): the edge whose window_ms centred on it has the lowest
    mean frame level, both parts at least min_ms long, the earliest edge on a tie. None when the span is too short."""
    first = -(-(lo_ms + min_ms) // FRAME_MS)
    last = (hi_ms - min_ms) // FRAME_MS
    if last < first:
        return None
    n = len(db)
    width = max(1, window_ms // FRAME_MS)
    edges = np.arange(first, last + 1)
    a = np.clip(edges - width // 2, 0, n)
    b = np.clip(edges - width // 2 + width, 0, n)
    cum = np.concatenate([[0.0], np.cumsum(db, dtype=np.float64)])
    level = (cum[b] - cum[a]) / np.maximum(b - a, 1)
    return int(edges[int(np.argmin(level))]) * FRAME_MS


Segments = list[dict[str, Any]]


def decode_resplit(
    lo_ms: int,
    hi_ms: int,
    decode: Callable[[int, int], Segments],
    db: np.ndarray,
    ratio_max: float,
    min_ms: int,
    window_ms: int,
) -> tuple[list[tuple[int, int, Segments]], list[dict[str, Any]]]:
    """Decodes [lo_ms, hi_ms) with `decode`; a decode with a segment above ratio_max is replaced by the decodes of the
    two parts at quietest_split, recursively. Returns the kept decodes (start, end, segments) in time order and one
    record per looping decode ({start_ms, end_ms, compression_ratio, split_ms}, split_ms None when too short)."""
    kept: list[tuple[int, int, Segments]] = []
    records: list[dict[str, Any]] = []

    def visit(a: int, b: int) -> None:
        segments = decode(a, b)
        worst = max((float(s["compression_ratio"]) for s in segments), default=0.0)
        if worst <= ratio_max:
            kept.append((a, b, segments))
            return
        split = quietest_split(db, a, b, min_ms, window_ms)
        records.append({"start_ms": a, "end_ms": b, "compression_ratio": round(worst, 3), "split_ms": split})
        if split is None:
            kept.append((a, b, segments))
            return
        visit(a, split)
        visit(split, b)

    visit(lo_ms, hi_ms)
    return kept, records


def decoded_words(
    decoded: Segments, s0: int, span_ms: int, chunk_index: int, segments: list[dict[str, Any]], short_chunk_ms: int
) -> list[dict[str, Any]]:
    """Appends one decode's segments (decoded from s0 ms on) to `segments` and returns its words in 10 ms frames.
    The decode's words are hallucination risks when its span is shorter than short_chunk_ms and every word has
    p < HALLUCINATION_PROB, or when they spell a known filler such as "Thank you"."""
    out = []
    for seg in decoded:
        seg_index = len(segments)
        segments.append(
            {
                "text": seg["text"].strip(),
                "compression_ratio": float(seg["compression_ratio"]),
                "start_ms": s0 + int(round(float(seg["start"]) * 1000)),
                "end_ms": s0 + int(round(float(seg["end"]) * 1000)),
            }
        )
        for w in seg.get("words", []):
            start = s0 + int(round(float(w["start"]) * 1000))
            end = s0 + int(round(float(w["end"]) * 1000))
            out.append(
                {
                    "text": w["word"].strip(),
                    "a": start // FRAME_MS,
                    "b": -(-end // FRAME_MS),
                    "confidence": min(1.0, max(0.0, float(w["probability"]))),
                    "chunk_index": chunk_index,
                    "segment": seg_index,
                }
            )
    hallucination = span_ms < short_chunk_ms and bool(out) and all(w["confidence"] < HALLUCINATION_PROB for w in out)
    hallucination = hallucination or _norm("".join(w["text"] for w in out)) in KNOWN_HALLUCINATIONS
    for w in out:
        w["hallucination"] = hallucination
    return out


def detect_language(model_path: str, chunks: list[np.ndarray]) -> str:
    import mlx.core as mx
    from mlx_whisper.audio import N_FRAMES, N_SAMPLES, log_mel_spectrogram, pad_or_trim
    from mlx_whisper.transcribe import ModelHolder

    limit = LANGUAGE_PROBE_MS * SAMPLE_RATE // 1000
    speech = np.concatenate(chunks)[:limit] if chunks else np.zeros(SAMPLE_RATE, dtype=np.float32)
    model = ModelHolder.get_model(model_path, mx.float16)
    mel = log_mel_spectrogram(speech, n_mels=model.dims.n_mels, padding=N_SAMPLES)
    _, probs = model.detect_language(pad_or_trim(mel, N_FRAMES, axis=-2).astype(mx.float16))
    return max(probs, key=probs.get)


def run(inp: dict[str, Any], ctx: Context) -> Result:
    import mlx_whisper

    src = existing(inp["audio"], "audio")
    pinned = inp["versions"]
    actual = environment_versions(pinned["model"], pinned["hf_revision"])
    if actual != pinned:
        diff = {k: {"input": pinned[k], "environment": actual[k]} for k in pinned if pinned[k] != actual[k]}
        raise ToolError(f"input versions do not match this environment (run `studio-tool versions`): {diff}")
    model_path = model_snapshot(pinned["model"], pinned["hf_revision"])
    language = inp["language"]
    whisper_language = language.split("-")[0]
    chunking, th = inp["chunking"], inp["flag_thresholds"]

    x = ffmpeg.decode_pcm(src, SAMPLE_RATE)
    total_ms = len(x) * 1000 // SAMPLE_RATE
    wav = ctx.tmp / "audio16k.wav"
    ffmpeg.encode_pcm(x, SAMPLE_RATE, wav, None, ["-c:a", "pcm_s16le"], "16 kHz decode")
    chunks = speech_chunks(ffmpeg.silences(wav, chunking["silence_db"], chunking["min_pause_ms"], total_ms), total_ms)

    def padded(lo: int) -> int:
        return max(0, lo - chunking["pad_ms"])

    def decode(lo: int, hi: int) -> Segments:
        s0, s1 = padded(lo), min(total_ms, hi + chunking["pad_ms"])
        r = mlx_whisper.transcribe(
            x[s0 * SAMPLE_RATE // 1000 : s1 * SAMPLE_RATE // 1000],
            path_or_hf_repo=model_path,
            language=whisper_language,
            temperature=0.0,
            condition_on_previous_text=inp["decode"]["condition_on_previous_text"],
            word_timestamps=True,
            initial_prompt=None,
            verbose=None,
        )
        return r["segments"]

    db = frame_db(x)
    words: list[dict[str, Any]] = []
    segments: list[dict[str, Any]] = []
    resplits: list[dict[str, Any]] = []
    chunk_audio: list[np.ndarray] = []
    for ci, (lo, hi) in enumerate(chunks):
        chunk_audio.append(x[lo * SAMPLE_RATE // 1000 : hi * SAMPLE_RATE // 1000])
        kept, records = decode_resplit(
            lo, hi, decode, db, th["compression_ratio_max"], chunking["resplit_min_ms"], chunking["resplit_quiet_window_ms"]
        )
        resplits.extend({"chunk_index": ci, **rec} for rec in records)
        for a, b, decoded in kept:
            words.extend(decoded_words(decoded, padded(a), b - a, ci, segments, th["short_chunk_ms"]))

    speech = db > chunking["silence_db"]
    snapped = snap(speech, words, max(1, inp["snap"]["min_pause_ms"] // FRAME_MS))
    failures: list[str] = []
    out_words = []
    for w in snapped:
        flags = []
        if w["confidence"] < th["low_prob_below"]:
            flags.append("low_prob")
        if w["hallucination"]:
            flags.append("short_chunk_hallucination_risk")
        if w["in_silence"]:
            flags.append("in_silence")
        if segments[w["segment"]]["compression_ratio"] > th["compression_ratio_max"]:
            flags.append("segment_repetitive")
        out_words.append(
            {
                "text": w["text"],
                "start_ms": w["a"] * FRAME_MS,
                "end_ms": max(w["a"] + 1, w["b"]) * FRAME_MS,
                "confidence": round(w["confidence"], 4),
                "chunk_index": w["chunk_index"],
                "flags": flags,
            }
        )

    # Segment times follow their snapped words, so segments and words share one timeline.
    for i, seg in enumerate(segments):
        own = [ow for ow, w in zip(out_words, snapped) if w["segment"] == i and not w["in_silence"]]
        if own:
            seg["start_ms"], seg["end_ms"] = own[0]["start_ms"], own[-1]["end_ms"]
        seg["compression_ratio"] = round(seg["compression_ratio"], 3)

    # Machine checks (exit 2).
    pause_frames = max(1, chunking["min_pause_ms"] // FRAME_MS)
    for ow, w in zip(out_words, snapped):
        if ow["end_ms"] - ow["start_ms"] > th["max_word_ms"]:
            failures.append(f"transcribe.word_length: {ow['text']!r} at {ow['start_ms']} ms lasts {ow['end_ms'] - ow['start_ms']} ms (max {th['max_word_ms']})")
        if not w["in_silence"]:
            for edge in (w["a"], max(w["a"] + 1, w["b"])):
                if edge_in_pause(speech, edge, pause_frames):
                    failures.append(f"transcribe.edge_in_pause: {ow['text']!r} has an edge at {edge * FRAME_MS} ms inside a pause of {chunking['min_pause_ms']} ms or more")
    for seg in segments:
        if seg["compression_ratio"] > th["compression_ratio_max"]:
            failures.append(f"transcribe.compression_ratio: segment at {seg['start_ms']} ms has ratio {seg['compression_ratio']} (max {th['compression_ratio_max']})")
    detected = detect_language(model_path, chunk_audio)
    if detected != whisper_language:
        failures.append(f"transcribe.language: requested {language!r} but the first 30 s of speech sound like {detected!r}; language not switched")

    output = {
        "schema": "tool.transcribe.out/1",
        "language": language,
        "versions": pinned,
        "words": out_words,
        "segments": [{k: s[k] for k in ("start_ms", "end_ms", "text", "compression_ratio")} for s in segments],
        "resplits": resplits,
    }
    return Result(output, [], failures)


def fixture(inp: dict[str, Any], ctx: Context) -> Result:
    data = fixture_data("transcribe")
    data["language"] = inp["language"]
    data["versions"] = inp["versions"]
    return Result(data)
