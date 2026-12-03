"""S2: check whisper word timestamps against audio-energy boundaries.

Reference construction (independent of the run under test):
  1. ffmpeg silencedetect splits the 16 kHz fixture into speech chunks separated
     by pauses (noise threshold / minimum pause are arguments).
  2. Each chunk (>= --min-chunk s) is transcribed on its own, without word
     timestamps, to learn which word opens and which word closes it. A chunk's
     energy onset is the true start of its first word; its energy offset is the
     true end of its last word. Cached in media/s2/reference-chunks.json.
  3. The run under test is aligned to the concatenated chunk words by text
     (difflib on normalised tokens). For every chunk whose first/last word is
     aligned, delta = whisper time - energy time.

Usage:
  .venv/bin/python contracts/spikes/S2/s2_check_words.py media/fixture-60s.wav media/s2/turbo-en-t0-r1.json \
      [--noise -50] [--min-pause 0.2] [--plot media/s2/plot.png]
"""

import argparse
import difflib
import json
import os
import re
import statistics
import subprocess


def norm(w: str) -> str:
    return re.sub(r"[^\w]", "", w.lower())


def pauses(audio: str, noise: float, min_pause: float) -> list[tuple[float, float]]:
    log = subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-i", audio, "-af",
         f"silencedetect=noise={noise}dB:d={min_pause}", "-f", "null", "-"],
        capture_output=True, text=True, check=True,
    ).stderr
    starts = [float(x) for x in re.findall(r"silence_start: ([0-9.]+)", log)]
    ends = [float(x) for x in re.findall(r"silence_end: ([0-9.]+)", log)]
    return [(s, e) for s, e in zip(starts, ends) if e > s]


def duration(audio: str) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audio],
                         capture_output=True, text=True, check=True).stdout
    return float(out)


def known_reference(audio: str, noise: float, min_pause: float, min_chunk: float, phrases_json: str) -> list[dict]:
    """Synthetic fixtures: chunk i is phrase i; text is known, not transcribed."""
    phrases = json.load(open(phrases_json, encoding="utf-8"))["phrases"]
    ps = pauses(audio, noise, min_pause)
    edges = [0.0] + [x for p in ps for x in p] + [duration(audio)]
    spans = [(lo, hi) for lo, hi in zip(edges[0::2], edges[1::2]) if hi - lo >= min_chunk]
    if len(spans) != len(phrases):
        raise SystemExit(f"{len(spans)} speech chunks but {len(phrases)} phrases; adjust --noise/--min-pause")
    return [{"onset": round(lo, 3), "offset": round(hi, 3), "text": t,
             "tokens": [x for x in (norm(w) for w in t.split()) if x]} for (lo, hi), t in zip(spans, phrases)]


def build_reference(audio: str, noise: float, min_pause: float, min_chunk: float, model: str, cache: str) -> list[dict]:
    key = {"audio": audio, "noise": noise, "min_pause": min_pause, "min_chunk": min_chunk, "model": model}
    if os.path.exists(cache):
        data = json.load(open(cache, encoding="utf-8"))
        if data["key"] == key:
            return data["chunks"]
    import mlx_whisper

    ps = pauses(audio, noise, min_pause)
    edges = [0.0] + [x for p in ps for x in p] + [duration(audio)]
    chunks = []
    for lo, hi in zip(edges[0::2], edges[1::2]):
        if hi - lo < min_chunk:
            continue
        tmp = os.path.join(os.path.dirname(cache), "chunk.wav")
        pad = 0.05
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-ss", f"{max(0, lo - pad):.3f}",
                        "-t", f"{hi - lo + 2 * pad:.3f}", "-i", audio, tmp], check=True)
        r = mlx_whisper.transcribe(tmp, path_or_hf_repo=model, language="en", temperature=0.0,
                                   condition_on_previous_text=False, verbose=None)
        toks = [t for t in (norm(x) for x in r["text"].split()) if t]
        chunks.append({"onset": round(lo, 3), "offset": round(hi, 3), "text": r["text"].strip(), "tokens": toks})
    json.dump({"key": key, "chunks": chunks}, open(cache, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    return chunks


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("audio")
    p.add_argument("transcript")
    p.add_argument("--noise", type=float, default=-50.0)
    p.add_argument("--min-pause", type=float, default=0.2)
    p.add_argument("--min-chunk", type=float, default=0.3)
    p.add_argument("--ref-model", default="mlx-community/whisper-large-v3-turbo")
    p.add_argument("--cache", default="media/s2/reference-chunks.json")
    p.add_argument("--ref-text", default=None, help="phrases JSON from s2_synth.py (known text)")
    p.add_argument("--plot", default=None)
    a = p.parse_args()

    if a.ref_text:
        chunks = known_reference(a.audio, a.noise, a.min_pause, a.min_chunk, a.ref_text)
    else:
        chunks = build_reference(a.audio, a.noise, a.min_pause, a.min_chunk, a.ref_model, a.cache)
    words = json.load(open(a.transcript, encoding="utf-8"))["words"]
    hyp = [norm(w["word"]) for w in words]

    ref, ref_pos = [], []  # ref token list and, per token, (chunk index, is_first, is_last)
    for ci, c in enumerate(chunks):
        for ti, t in enumerate(c["tokens"]):
            ref.append(t)
            ref_pos.append((ci, ti == 0, ti == len(c["tokens"]) - 1))
    ref_to_hyp = {}
    for blk in difflib.SequenceMatcher(a=ref, b=hyp, autojunk=False).get_matching_blocks():
        for k in range(blk.size):
            ref_to_hyp[blk.a + k] = blk.b + k

    rows = []
    for ri, (ci, first, last) in enumerate(ref_pos):
        if ri not in ref_to_hyp:
            continue
        w = words[ref_to_hyp[ri]]
        if first:
            rows.append({"t_ref": chunks[ci]["onset"], "edge": "start", "word": w["word"].strip(),
                         "whisper": w["start"], "delta": round(w["start"] - chunks[ci]["onset"], 3)})
        if last:
            rows.append({"t_ref": chunks[ci]["offset"], "edge": "end", "word": w["word"].strip(),
                         "whisper": w["end"], "delta": round(w["end"] - chunks[ci]["offset"], 3)})
    rows.sort(key=lambda r: (r["t_ref"], r["edge"]))

    def stats(ds):
        ab = sorted(abs(d) for d in ds)
        if not ab:
            return {}
        return {"n": len(ab), "abs_median_s": round(statistics.median(ab), 3),
                "abs_p90_s": ab[min(len(ab) - 1, round(0.9 * (len(ab) - 1)))], "abs_max_s": ab[-1],
                "within_0.10s": sum(d <= 0.10 for d in ab), "within_0.25s": sum(d <= 0.25 for d in ab),
                "within_0.50s": sum(d <= 0.50 for d in ab), "over_1.00s": sum(d > 1.0 for d in ab),
                "signed_median_s": round(statistics.median(ds), 3)}

    sm = difflib.SequenceMatcher(a=ref, b=hyp, autojunk=False)
    errs = sum(max(i2 - i1, j2 - j1) for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal")
    ref_chars, hyp_chars = "".join(ref), "".join(hyp)
    cm = difflib.SequenceMatcher(a=ref_chars, b=hyp_chars, autojunk=False)
    cerrs = sum(max(i2 - i1, j2 - j1) for op, i1, i2, j1, j2 in cm.get_opcodes() if op != "equal")
    summary = {
        "transcript": a.transcript, "noise_db": a.noise, "min_pause_s": a.min_pause,
        "chunks": len(chunks), "ref_tokens": len(ref), "hyp_tokens": len(hyp),
        "aligned_tokens": len(ref_to_hyp),
        # Approximate (difflib, not Levenshtein-optimal). Meaningful only with --ref-text.
        "wer_approx": round(errs / max(1, len(ref)), 3), "cer_approx": round(cerrs / max(1, len(ref_chars)), 3),
        "distinct_words_checked": len({(r["word"], r["whisper"]) for r in rows}),
        "all": stats([r["delta"] for r in rows]),
        "starts": stats([r["delta"] for r in rows if r["edge"] == "start"]),
        "ends": stats([r["delta"] for r in rows if r["edge"] == "end"]),
    }
    for r in rows:
        print(f"{r['t_ref']:7.3f}  {r['edge']:5}  {r['whisper']:7.3f}  {r['delta']:+.3f}  {r['word']}")
    print(json.dumps(summary, ensure_ascii=False))

    if a.plot:
        import wave

        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        import numpy as np
        wv = wave.open(a.audio)
        x = np.frombuffer(wv.readframes(wv.getnframes()), dtype=np.int16).astype(float) / 32768
        hop = wv.getframerate() // 100
        fr = x[: len(x) // hop * hop].reshape(-1, hop)
        db = 20 * np.log10(np.sqrt((fr ** 2).mean(1)) + 1e-9)
        t = np.arange(len(db)) / 100
        n = int(np.ceil(len(x) / wv.getframerate() / 10))
        fig, axes = plt.subplots(n, 1, figsize=(18, 2.8 * n))
        for k, ax in enumerate(np.atleast_1d(axes)):
            lo, hi = k * 10, (k + 1) * 10
            m = (t >= lo) & (t < hi)
            ax.plot(t[m], db[m], lw=0.6, color="k")
            ax.axhline(a.noise, color="grey", ls=":")
            for c in chunks:
                if c["offset"] > lo and c["onset"] < hi:
                    ax.axvspan(max(c["onset"], lo), min(c["offset"], hi), color="0.9")
                    if lo <= c["onset"] < hi:
                        ax.text(c["onset"], -72, c["text"][:40], fontsize=7, color="tab:blue")
            for wd in words:
                if lo <= wd["start"] < hi:
                    ax.axvline(wd["start"], color="tab:green", lw=0.8)
                    ax.text(wd["start"], -18, wd["word"].strip(), rotation=60, fontsize=7, color="tab:green")
            ax.set_xlim(lo, hi)
            ax.set_ylim(-75, -5)
        fig.tight_layout()
        fig.savefig(a.plot, dpi=90)


if __name__ == "__main__":
    main()
