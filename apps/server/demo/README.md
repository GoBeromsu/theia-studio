# COASTLINE / 해안선의 기록 — first-run sample film

Three locally generated clips make up the 21-second starter sequence. Each is 1280×720 at 24 fps, H.264 Main yuv420p with AAC audio.

| id | file name (manifest `name`) | length | content |
|---|---|---|---|
| shore-1 | coastline-01-golden-cliffs.mp4 | 7 s | headland silhouettes at golden hour, slow push-in |
| shore-2 | coastline-02-breaking-surf.mp4 | 6 s | swells breaking on sand; deliberate **silent pause 2.8-4.3 s** (≈1.5 s true digital silence) between two surf swells |
| shore-3 | coastline-03-blue-horizon.mp4 | 8 s | blue-hour horizon, rising moon, moonlit swell |

## Rights / provenance
Fully authored here, no third-party material of any kind:
- **Pictures**: procedurally rendered frame by frame in `generate.py` (numpy value-noise + Pillow only for the JPEG poster). No photos, footage, textures, fonts or models.
- **Audio**: ambience synthesised by ffmpeg filters (`anoisesrc` pink/brown noise, filtered, swell-modulated). No samples.
- **Narration**: none. No redistributable TTS voice was available offline (no espeak-ng/piper installed) and macOS `say` output redistribution terms were not verified, so speech was deliberately skipped. Do not add captions into frames.
- The project owner has not designated a separate distribution licence for the generated assets or script. This provenance note is not a public-domain dedication.
- Runtime needs no network; files are served from this folder.

## Files
`shore-N.mp4`, `shore-N.jpg` (poster, frame at 40 %), six source-time `shore-N-frame-i.jpg` thumbnails for each filmstrip, `manifest.json` (EditorAsset[], dimensions/duration measured by ffprobe, `peaks` = 64 normalized RMS buckets of the decoded audio), `generate.py`.

## Rebuild
`FFMPEG=/opt/homebrew/bin/ffmpeg .venv/bin/python apps/server/demo/generate.py [shore-1 shore-2 shore-3]` (repo `.venv` has numpy+Pillow; ~1-2 min per clip, noise grain is seeded so output is near-deterministic). `--index` rebuilds the thumbnail strips, sound peaks and manifest without replacing the movies.
