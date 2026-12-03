# Local timeline waveforms

A1 and A2 initially show the imported asset's measured overview, if present. Zooming and panning refine only the visible portion of each clip from the local edit master. Clip and music in-points are in **source milliseconds**: e.g., 1 s into a sequence clip trimmed to `[60000,70000)` starts at source 61000 ms. A missing measurement produces no waveform, and digital silence has no minimum bar height. The envelope measures source audio, not mixer output or rendered FX. Display gain leaves headroom; boosting does not crop the loudest peaks.

## GET /editor/media/:id/waveform

The existing loopback-only API, served to the web app under `/api`. No file paths, remote URLs, external services, or new project fields. The browser accepts only a same-origin loopback endpoint, without redirects.

`?from=64620&to=68716&bins=512` returns min/max for 512 contiguous 8-ms bins. `from` is inclusive, `to` exclusive. All three parameters must be unsigned decimal integers, with `0 <= from < to <= asset.durationMs`, and `1 <= bins <= min(2048, to-from)`. The bin edges are `from + floor(i*(to-from)/bins)`. Repeated or unknown parameters are rejected. An optional `fingerprint=<64 lowercase hex characters>` pins a request to one generation.

Response fields: `version: 1`, `encoding: "s16"`, `assetId`, `durationMs`, `fingerprint`, `from`, `to`, `bins`, `min` and `max`. Both arrays have exactly `bins` signed 16-bit integers; divide by 32768 for normalized amplitude. `400` malformed query, `404` missing source, `409` changed fingerprint, `416` out-of-source span, `422` no measurable audio or decode failure. No PCM is returned.

## Cost and cache

The first request decodes **audio only**, once per source fingerprint, in a single-threaded local FFmpeg pipe. 48 kHz signed PCM is reduced across the original channels (up to eight, without averaging); timestamps are aligned to the master's zero. A 1-ms base envelope folds into 8-ms, 64-ms, and progressively larger aligned min/max blocks. Queries use whole blocks inside their bin boundaries, never a transient beyond the requested source range. At most one index build runs at once, with a bounded queue. Requests for different parts of the same source share it. The 1-hour import limit also bounds every allocation.

`<editorRoot>/waveform-cache/<assetId>.bin` is disposable. The header binds the data to the format version, source stat (including inode, size and nanosecond modification/change times), sample rate, bin scheme and duration. A checksum and atomic replace keep partial or stale cache files out of responses. The server retains at most 40 MiB of indexed data in its in-memory cache. The web app shares 512-bin source tiles across clips (three concurrent requests, 96 cached tiles), independent of sequence order. It rejects misaligned and late results, never interpolating detail from an overview.

## Verification

With FFmpeg and ffprobe on PATH:

```sh
pnpm --filter @studio/server exec vitest run test/editor-waveform-peaks.test.ts
pnpm --filter @studio/web exec vitest run src/editor/useWaveformPeaks.test.tsx src/editor/timelineTransport.test.ts
```

Server tests generate a temporary lossless stereo master with quiet tone, exact silence and a louder tone, including opposite channel phases. They check extrema against the original PCM, 104 concurrent requests, disk reuse, and stale generations. Web tests cover trimmed and zoomed clips, shared requests, pan races, overview-only and missing data, full-scale gain, and no synthetic signal. None uses the user's media directory.
