"""Local speech tools for Theia. Runs only models already on this Mac through mlx-audio; nothing is uploaded.
  enhance IN.wav OUT.wav [--wet 0.7]   DeepFilterNet noise reduction per channel, blended with the original (wet 0..1)
  diarize IN.wav                       who speaks when (Sortformer, up to 4 speakers), JSON on stdout
Input: mono or stereo WAV. `enhance` keeps the length and sample alignment of the input."""
import argparse, json, sys

def floor_and_speech(x, sr):
    import numpy as np
    n = int(sr * 0.05)
    if len(x) < n * 4: return None
    r = np.sqrt(np.mean(x[: len(x) // n * n].reshape(-1, n) ** 2, axis=1) + 1e-12)
    d = 20 * np.log10(r)
    return {"noise_floor_db": round(float(np.percentile(d, 10)), 1), "speech_db": round(float(np.percentile(d, 90)), 1)}

def enhance_channel(model, x, sr):
    """One channel through the model in overlapping 60 s blocks (flat memory), cross-faded over 1 s."""
    import numpy as np
    block, lap = sr * 60, sr * 1
    out = np.zeros_like(x); at = 0
    while at < len(x):
        end = min(len(x), at + block); start = max(0, at - lap)
        y = np.asarray(model.enhance_array(x[start:end]), dtype=np.float32)
        want = end - start
        if len(y) < want: y = np.pad(y, (0, want - len(y)))
        y = y[:want]
        if at == 0: out[:end] = y
        else:
            head = y[:lap]; ramp = np.linspace(0, 1, len(head), dtype=np.float32)
            out[at - lap: at] = out[at - lap: at] * (1 - ramp) + head * ramp
            out[at:end] = y[lap:]
        at = end
    return out

def high_band_db(x, sr, hz=6000):
    """Energy above `hz` over the first 30 s, in dB (absolute, not a share). Noise reduction must not raise it."""
    import numpy as np
    n = min(len(x), sr * 30)
    if n < sr: return None
    spectrum = np.abs(np.fft.rfft(x[:n] * np.hanning(n))) ** 2
    freqs = np.fft.rfftfreq(n, 1 / sr)
    return round(float(10 * np.log10(spectrum[freqs >= hz].sum() / n + 1e-12)), 1)

def enhance(a):
    import numpy as np, soundfile as sf
    from mlx_audio.sts.models.deepfilternet import DeepFilterNetModel
    if not 0 <= a.wet <= 1: raise SystemExit("--wet must be between 0 and 1")
    dry, sr = sf.read(a.input, always_2d=True, dtype="float32")
    if sr != 48000: raise SystemExit("input must be 48 kHz (ffmpeg -ar 48000)")
    model = DeepFilterNetModel.from_pretrained()
    # Every channel is cleaned on its own and blended with its own original. A gain derived from the mono sum and applied
    # per sample distorts recordings whose left and right differ (wind, room), so that shortcut is not used.
    result = np.empty_like(dry)
    for c in range(dry.shape[1]):
        result[:, c] = (1 - a.wet) * dry[:, c] + a.wet * enhance_channel(model, dry[:, c], sr)
    sf.write(a.output, result, sr, subtype="PCM_24")
    mono_in, mono_out = dry.mean(axis=1), result.mean(axis=1)
    report = {"engine": "DeepFilterNet (mlx-audio, local)", "wet": a.wet, "channels": int(dry.shape[1]), "seconds": round(len(dry) / sr, 2),
              "before": floor_and_speech(mono_in, sr), "after": floor_and_speech(mono_out, sr),
              "high_band_db": {"before": high_band_db(dry[:, 0], sr), "after": high_band_db(result[:, 0], sr)}}
    hb = report["high_band_db"]
    if hb["before"] is not None and hb["after"] > hb["before"] + 1:
        report["warning"] = "energy above 6 kHz went up: listen before using this file"
    print(json.dumps(report))

def diarize(a):
    from mlx_audio.vad.utils import load
    r = load("mlx-community/diar_streaming_sortformer_4spk-v2.1-fp16").generate(a.input)
    segs = [{"start_ms": int(round(s.start * 1000)), "end_ms": int(round(s.end * 1000)), "speaker": int(s.speaker)} for s in r.segments]
    total = {}
    for s in segs: total[s["speaker"]] = total.get(s["speaker"], 0) + s["end_ms"] - s["start_ms"]
    print(json.dumps({"engine": "Sortformer 4spk (mlx-audio, local)", "speakers": len(total), "speech_ms_by_speaker": total, "segments": segs,
                      "note": "labels are a model estimate; outdoor noise or one voice at two distances can be split into two speakers"}))

p = argparse.ArgumentParser(prog="theia audio"); sub = p.add_subparsers(dest="cmd", required=True)
e = sub.add_parser("enhance"); e.add_argument("input"); e.add_argument("output"); e.add_argument("--wet", type=float, default=0.7); e.set_defaults(fn=enhance)
d = sub.add_parser("diarize"); d.add_argument("input"); d.set_defaults(fn=diarize)
a = p.parse_args(); a.fn(a)
