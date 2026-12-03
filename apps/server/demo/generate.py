#!/usr/bin/env python3
"""Reproducible generator for the COASTLINE demo film. Original procedural art:
every pixel is computed here (numpy) and every sound is synthesised by ffmpeg
filters. No third-party footage, images, fonts, models or network access.
Run:  /path/to/python generate.py   (needs numpy + Pillow; ffmpeg at FFMPEG env or /opt/homebrew/bin)
"""
import json, os, subprocess, sys
import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
FF = os.environ.get("FFMPEG", "/opt/homebrew/bin/ffmpeg")
W, H, FPS = 1280, 720, 24
yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
u = xx / W
v = yy / H

def smooth(t): return t * t * (3 - 2 * t)

def vnoise(x, y, seed):
    """2D value noise, x,y float arrays in lattice units."""
    xi = np.floor(x).astype(np.int64); yi = np.floor(y).astype(np.int64)
    fx = smooth(x - xi); fy = smooth(y - yi)
    def h(a, b):
        n = (a * 374761393 + b * 668265263 + seed * 1442695041) & 0xFFFFFFFF
        n = ((n ^ (n >> 13)) * 1274126177) & 0xFFFFFFFF
        return ((n ^ (n >> 16)) & 0xFFFF).astype(np.float32) / 65535.0
    a = h(xi, yi); b = h(xi + 1, yi); c = h(xi, yi + 1); d = h(xi + 1, yi + 1)
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy

def fbm(x, y, seed, oct=5):
    s = 0; amp = 0.5; f = 1.0
    for i in range(oct):
        s = s + amp * vnoise(x * f, y * f, seed + i * 7); amp *= 0.5; f *= 2.0
    return s

def mix(a, b, t):
    t = np.clip(t, 0, 1)[..., None] if np.ndim(t) == 2 else t
    return a * (1 - t) + b * t

def col(h): return np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], np.float32) / 255

def finish(img, t, seed, grade):
    # vignette, soft bloom-ish lift, film grain, grade tint
    r = np.sqrt(((u - .5) * 1.1) ** 2 + (v - .5) ** 2)
    img = img * (1 - 0.55 * smooth(np.clip((r - .3) / .7, 0, 1)))[..., None]
    img = img ** grade["gamma"] * grade["tint"]
    rng = np.random.default_rng(seed * 1000 + int(t * FPS))
    img = img + rng.normal(0, 0.012, (H, W, 1)).astype(np.float32)
    return (np.clip(img, 0, 1) * 255 + .5).astype(np.uint8)

def sky_clouds(t, seed, top, mid, glow, glow_pos, horizon, speed=.012, cover=.55):
    y = v / horizon
    base = mix(mix(top, mid, smooth(np.clip(y, 0, 1))), glow, 0)
    gx, gy = glow_pos
    g = np.exp(-(((u - gx) * 1.6) ** 2 + ((v - gy) * 2.6) ** 2) * 5.5)
    img = base + (glow * g[..., None]) * .9
    c = fbm(u * 3.2 + t * speed * 3, v * 9 + 3, seed, 5)
    c = smooth(np.clip((c - (1 - cover)) * 3.2, 0, 1)) * np.clip(1 - y * .9, 0, 1) * (v < horizon)
    lit = mix(mid * 1.05, glow * 1.25, np.exp(-(((u - gx) * 1.3) ** 2) * 3)[..., None] * .9)
    return mix(img, lit * (0.8 + .4 * g[..., None]), c * .75)

# ---------- scene 1: cliffs at golden hour (slow push-in / pan) ----------
def scene_cliffs(t, T):
    k = t / T
    zoom = 1.0 + .06 * k; pan = -.02 * k
    # camera transform of the u,v domain
    cu = (u - .5) / zoom + .5 + pan * -1; cv = (v - .55) / zoom + .55
    hor = .5
    top, mid, glow = col("#2b3a63"), col("#d98a63"), col("#ffcf8a")
    img = np.zeros((H, W, 3), np.float32)
    uu, vv = cu, cv
    sk = sky_clouds(t, 11, top, mid, glow, (.62, .47), hor, cover=.5)
    # recompute sky in camera space for parallax
    yk = vv / hor
    base = mix(mix(top, mid, smooth(np.clip(yk, 0, 1))), glow, 0)
    g = np.exp(-(((uu - .62) * 1.6) ** 2 + ((vv - .47) * 2.6) ** 2) * 5.5)
    sky = base + glow * g[..., None] * .85
    c = fbm(uu * 3.2 + t * .04, vv * 9 + 3, 11, 5)
    c = smooth(np.clip((c - .45) * 3.2, 0, 1)) * np.clip(1 - yk * .9, 0, 1)
    sky = mix(sky, mix(mid * 1.1, glow * 1.3, (g * 1.0)[..., None]), (c * .8)[..., None])
    sea_t = np.clip((vv - hor) / (1 - hor), 0, 1)
    # sea: gradient + sun glitter column + swell
    sea = mix(col("#e0a074"), col("#1d4a68"), np.sqrt(sea_t)[..., None])
    ripple = fbm(uu * 40 + t * .6, vv ** .5 * 120 - t * 1.4, 21, 3)
    glit = np.exp(-((uu - .62) * (3 + 8 * (1 - sea_t))) ** 2 * 12) * smooth(np.clip((ripple - .55) * 5, 0, 1))
    sea = sea + col("#ffe2a8") * (glit * (1.2 - sea_t))[..., None]
    # sea waves lines near cliff
    img = np.where((vv < hor)[..., None], sky, sea)
    # haze at horizon
    hz = np.exp(-((vv - hor) * 28) ** 2)
    img = img + col("#ffd9a8") * (hz * .35)[..., None]
    # cliff layers (back to front) with aerial perspective
    layers = [(.0, .62, 3.0, .55, "#8c6f85", 31, .55), (.15, .70, 2.2, .50, "#6a5578", 41, .38), (-.1, .86, 1.5, .55, "#2f2640", 51, .0)]
    for off, base_y, freq, amp, colr, seed, fog in layers:
        x = uu * freq + off * 10 + (t * .01 * (1 - fog))
        ridge = base_y - amp * .4 * (fbm(x, 0.5, seed, 5) - .1) - amp * .35 * smooth(np.clip((uu - .45) * -2.4, 0, 1))
        if seed == 51:  # foreground headland on the left, jagged
            ridge = .28 + .70 * smooth(np.clip(uu / .9, 0, 1)) ** 1.3 + .07 * (fbm(uu * 9, .7, 61, 5) - .3)
            ridge = np.clip(ridge, .0, 1)
        mask = (vv > ridge)
        rock = col(colr)
        shade = .6 + .4 * fbm(uu * 18, vv * 10, seed + 3, 4)
        rc = rock * shade[..., None]
        rim = np.exp(-np.clip(vv - ridge, 0, 1) * 70)[..., None] * col("#ffb87a") * (.5 if fog == 0 else .25)
        rc = mix(rc + rim, mid * .8, fog)
        img = np.where(mask[..., None], rc, img)
    # surf foam at the cliff base
    foam = smooth(np.clip((fbm(uu * 16 + t * .15, vv * 40 - t * .5, 71, 4) - .55) * 5, 0, 1)) * np.exp(-((vv - .9) * 9) ** 2) * smooth(np.clip((uu - .55) * 4, 0, 1))
    img = img + (foam * .55)[..., None]
    return finish(img.astype(np.float32), t, 1, {"gamma": .95, "tint": np.array([1.04, 1.0, .96], np.float32)})

# ---------- scene 2: breaking surf from above-shore ----------
def scene_surf(t, T):
    k = t / T
    uu = (u - .5) / (1.0 + .05 * k) + .5 + .015 * k
    vv = (v - .5) / (1.0 + .05 * k) + .5
    shore = .62 + .06 * np.sin(uu * 5 + 1.3) + .03 * np.sin(uu * 13 - t * .1)
    deep, mid, shallow = col("#0b3a52"), col("#1b8696"), col("#6fd0c3")
    d = (shore - vv)  # >0 water, distance from the beach line
    n = fbm(uu * 6 + t * .05, vv * 6, 5, 4)
    base = mix(deep, mid, smooth(np.clip(1 - d * 2.6, 0, 1))[..., None] * 1.0)
    base = mix(base, shallow, smooth(np.clip(1 - d * 9, 0, 1))[..., None] * .8)
    # swell bands travelling toward the shore
    wave = np.zeros_like(vv); crest = np.zeros_like(vv)
    for i, sp in enumerate((0.075, 0.062)):
        ph = (d * (3.2 + i) - t * sp * 6 + .3 * fbm(uu * 4 + i, vv * 2, 9 + i, 3) * 2) % 1.0
        wave += np.sin(ph * 2 * np.pi) * .5
        crest = np.maximum(crest, smooth(np.clip((ph - .78) * 5, 0, 1)) * smooth(np.clip((1 - ph) * 12, 0, 1)))
    img = base * (.82 + .12 * wave[..., None]) + col("#9ee8e0") * (.08 * n)[..., None]
    # foamy crests with lace texture
    lace = smooth(np.clip((fbm(uu * 60, vv * 30 + t * .3, 13, 4) - .35) * 3, 0, 1))
    img = img + (crest * lace * np.clip(d * 4, 0, 1) * .95)[..., None] * col("#f2fffb")
    # swash cycles on the sand
    cyc = .5 + .5 * np.sin(t * 2 * np.pi / 3.2)
    swash = shore + .05 * cyc + .02 * fbm(uu * 20, t * .4, 17, 3) - .01
    sand_dry, sand_wet = col("#d9bd94"), col("#8b7b6a")
    sand = mix(sand_dry, sand_wet, smooth(np.clip((swash - vv) * 20 + 1, 0, 1))[..., None]) * (.9 + .2 * fbm(uu * 90, vv * 90, 3, 2))[..., None]
    edge = np.exp(-((vv - swash) * 55) ** 2)
    on_sand = (vv > shore + .0)
    img = np.where((vv > swash)[..., None], sand, img)
    img = img + (edge * .8)[..., None] * col("#ffffff") * (.6 + .4 * lace[..., None])
    # thin water sheet over sand with sky reflection
    sheet = np.exp(-np.clip(vv - swash, 0, 1) * 25) * (vv > swash)
    img = mix(img, col("#cfe9ea") * .8 + 0 * img, (sheet * .35)[..., None])
    return finish(img.astype(np.float32), t, 2, {"gamma": .92, "tint": np.array([.98, 1.02, 1.04], np.float32)})

# ---------- scene 3: horizon at blue hour, rising moon ----------
def scene_horizon(t, T):
    k = t / T
    hor = .58
    cv = v + .012 * k  # very slow tilt
    top, mid, glow = col("#0d1b3d"), col("#5b6fa6"), col("#f2b6a0")
    yk = np.clip(cv / hor, 0, 1)
    sky = mix(mix(top, mid, smooth(yk) ** 1.2), glow, (smooth(np.clip((yk - .6) / .4, 0, 1)) * .85)[..., None])
    mx, my = .30 + .06 * k, .30 - .06 * k
    md = np.sqrt(((u - mx) * W / H) ** 2 + (cv - my) ** 2)
    moon = smooth(np.clip((.045 - md) / .004, 0, 1))
    halo = np.exp(-md * 11) * .35
    sky = sky + col("#fff1d6") * (halo)[..., None]
    mtex = .85 + .15 * fbm(u * 60, cv * 60, 3, 3)
    sky = mix(sky, col("#fff4de") * mtex[..., None], moon[..., None])
    # stars fade at top
    rng = np.random.default_rng(5); st = rng.random((H, W)) > .9993
    tw = .6 + .4 * np.sin(t * 3 + rng.random((H, W)) * 6)
    sky = sky + (st * tw * (1 - yk) * (cv < hor))[..., None] * .9
    # long thin clouds
    c = fbm(u * 2.2 + t * .012, cv * 22, 7, 5)
    c = smooth(np.clip((c - .5) * 4, 0, 1)) * smooth(np.clip((yk - .15) / .5, 0, 1)) * (1 - smooth(np.clip((yk - .95) * 20, 0, 1)))
    sky = mix(sky, mix(col("#3a4672"), col("#f0b3a3"), yk[..., None] ** 2) * 1.1, (c * .65)[..., None])
    st_ = np.clip((cv - hor) / (1 - hor), 0, 1)
    sea = mix(col("#7f8fb8"), col("#0a1630"), np.sqrt(st_)[..., None])
    rip = fbm(u * 30 + t * .4, np.sqrt(st_) * 150 - t * .9, 29, 3)
    refl_x = (u - mx) * (1 + 7 * (1 - st_))
    refl = np.exp(-(refl_x * 5) ** 2) * smooth(np.clip((rip - .5) * 5, 0, 1)) * np.exp(-st_ * 2.2)
    sea = sea + col("#ffeccc") * (refl * 1.3)[..., None]
    swell = np.sin(np.sqrt(st_) * 70 - t * 1.6 + fbm(u * 5, st_ * 3, 4, 2) * 5) * .04 * (st_ > 0)
    sea = sea * (1 + swell)[..., None]
    img = np.where((cv < hor)[..., None], sky, sea)
    img = img + col("#f4c3b0") * (np.exp(-((cv - hor) * 40) ** 2) * .5)[..., None]
    # distant ship light, tiny + blinking subtly
    sx, sy = .74 - .01 * k, hor + .006
    sh = np.exp(-(((u - sx) * W) ** 2 + ((v - sy) * H) ** 2) / 5.0)
    img = img + col("#ffd27a") * (sh * (.8 + .2 * np.sin(t * 2)))[..., None]
    return finish(img.astype(np.float32), t, 3, {"gamma": .98, "tint": np.array([1.0, 1.0, 1.04], np.float32)})

def audio_filter(kind, dur):
    # original ambience: shaped noise with slow swell envelopes (all synthesised)
    if kind == "surf":
        return (f"anoisesrc=d={dur}:c=pink:r=44100:a=0.9,lowpass=f=2200,highpass=f=120,"
                "volume='(0.35+0.65*pow(0.5+0.5*sin(2*PI*t/3.4-1.2),2))*(1-clip(min((t-2.7)/0.1,(4.4-t)/0.1),0,1))':eval=frame,aformat=channel_layouts=stereo")
    if kind == "tide":
        return (f"anoisesrc=d={dur}:c=brown:r=44100:a=0.9,lowpass=f=900,"
                "volume='0.3+0.7*pow(0.5+0.5*sin(2*PI*t/5.2),2)':eval=frame,aformat=channel_layouts=stereo")
    return (f"anoisesrc=d={dur}:c=pink:r=44100:a=0.5,lowpass=f=1400,highpass=f=200,"
            "volume='0.25+0.5*pow(0.5+0.5*sin(2*PI*t/4.4),2)':eval=frame,aformat=channel_layouts=stereo")

CLIPS = [
    ("shore-1", "coastline-01-golden-cliffs.mp4", scene_cliffs, 7.0, "tide"),
    ("shore-2", "coastline-02-breaking-surf.mp4", scene_surf, 6.0, "surf"),
    ("shore-3", "coastline-03-blue-horizon.mp4", scene_horizon, 8.0, "wind"),
]

def run(cmd, **kw): subprocess.run(cmd, check=True, **kw)

def make(cid, fname, fn, dur, snd):
    n = int(dur * FPS)
    out = os.path.join(HERE, f"{cid}.mp4"); tmp = os.path.join(HERE, f".{cid}.noaudio.mp4")
    p = subprocess.Popen([FF, "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                          "-c:v", "libx264", "-profile:v", "main", "-pix_fmt", "yuv420p", "-crf", "24", "-preset", "slow", "-movflags", "+faststart", "-an", tmp], stdin=subprocess.PIPE)
    poster = None
    for i in range(n):
        f = fn(i / FPS, dur)
        if i == int(n * .4): poster = f.copy()
        p.stdin.write(f.tobytes())
    p.stdin.close(); p.wait()
    Image.fromarray(poster).save(os.path.join(HERE, f"{cid}.jpg"), quality=88, optimize=True)
    fade = f"afade=t=in:d=0.4,afade=t=out:st={dur-0.6}:d=0.6"
    run([FF, "-y", "-loglevel", "error", "-i", tmp, "-f", "lavfi", "-i", audio_filter(snd, dur), "-af", fade + ",volume=0.8",
         "-c:v", "copy", "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-shortest", "-movflags", "+faststart", out])
    os.remove(tmp)

def probe(path):
    import json as j
    o = subprocess.run([FF.replace("ffmpeg", "ffprobe"), "-v", "error", "-show_streams", "-show_format", "-of", "json", path], capture_output=True, check=True).stdout
    return j.loads(o)

def filmstrip(cid, path, duration, count=6):
    urls = []
    for i in range(count):
        at = duration * (i + 0.5) / count
        target = os.path.join(HERE, f"{cid}-frame-{i}.jpg")
        run([FF, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-ss", f"{at:.4f}", "-i", path,
             "-frames:v", "1", "-vf", "scale=240:-2", "-q:v", "4", target])
        urls.append(f"/api/editor/assets/{cid}/frames/{i}")
    return urls

def peaks(path, buckets=64):
    raw = subprocess.run([FF, "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], capture_output=True, check=True).stdout
    a = np.frombuffer(raw, np.int16).astype(np.float32) / 32768
    chunks = np.array_split(a, buckets)
    rms = np.array([np.sqrt(np.mean(c ** 2)) if len(c) else 0 for c in chunks])
    rms = rms / max(rms.max(), 1e-6)
    return [round(float(x), 3) for x in rms]

if __name__ == "__main__":
    only = sys.argv[1:]
    # --index regenerates the filmstrips/metadata without re-encoding or changing the masters.
    manifest = []
    for cid, fname, fn, dur, snd in CLIPS:
        if not only or cid in only: make(cid, fname, fn, dur, snd)
        path = os.path.join(HERE, f"{cid}.mp4")
        if not os.path.exists(path): continue
        info = probe(path)
        vs = next(s for s in info["streams"] if s["codec_type"] == "video")
        has_a = any(s["codec_type"] == "audio" for s in info["streams"])
        manifest.append({"id": cid, "name": fname, "durationMs": round(float(info["format"]["duration"]) * 1000),
                         "width": int(vs["width"]), "height": int(vs["height"]), "hasAudio": has_a,
                         "mediaUrl": f"/api/editor/assets/{cid}/media", "posterUrl": f"/api/editor/assets/{cid}/poster",
                         "frames": filmstrip(cid, path, float(info["format"]["duration"])),
                         "peaks": peaks(path) if has_a else []})
    meta = os.path.join(HERE, "manifest.json")
    with open(meta + ".tmp", "w") as handle:
        json.dump(manifest, handle, indent=2, ensure_ascii=False)
        handle.write("\n")
    os.replace(meta + ".tmp", meta)
    print("ok")
