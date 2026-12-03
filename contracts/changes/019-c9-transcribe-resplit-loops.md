# 019 c9-transcribe-resplit-loops

- Requested by: transcribe-repetition fix (brief `docs/briefs/transcribe-repetition.md`, step 2)
- Contract(s):
  - C9 `schemas/tools/transcribe.in.schema.json` (`chunking.resplit_min_ms`, `chunking.resplit_quiet_window_ms`)
  - C9 `schemas/tools/transcribe.out.schema.json` (`resplits`, `$defs/TranscribeResplit`)
  - `schemas/transcript-raw.schema.json` (`resplits`, role `transcript.raw`)
- Affected workstreams: WS3 (`tools/media` transcribe), WS4a (`cut` emits transcript.raw and shows the re-splits in row `cut.transcript_resplits`), W0b (fixture transcribe output and roles)
- Provisional contract settled: none

## Reason

The first real IC3 run failed the cut card three times on `tool.transcribe` (exit 2). On the owner's 7.6-minute Korean recording, six chunks decoded into repetition loops (compression ratio 15.5 to 44.55, limit 2.4). Decoding is deterministic (S2, change 002), so a retry repeats the same loop.

Evidence per looping chunk (pause-delimited chunk, chunking defaults of change 002):

| chunk | span ms | length ms | mean frame level dBFS | no_speech_prob | avg_logprob | ratio | tokens |
|---|---|---|---|---|---|---|---|
| 22 | 112688-119015 | 6327 | -43.3 | 0.000 | -0.124 | 44.55 | 224 |
| 31 | 153041-158475 | 5434 | -47.2 | 0.000 | -0.266 | 15.50 | 224 |
| 51 | 203780-206597 | 2817 | -50.3 | 0.000 | -0.151 | 44.55 | 224 |
| 65 | 266539-278911 | 12372 | -45.7 | 0.000 | -0.368 | 22.95 | 224 |
| 74 | 318768-328208 | 9440 | -43.9 | 0.000 | -0.150 | 35.45 | 224 |
| 93 | 429054-432111 | 3057 | -45.5 | 0.000 | -0.063 | 33.45 | 224 |

(Recording mean frame level -48.7 dBFS.) Every loop ran to Whisper's 224-token cap with `no_speech_prob` 0.000 and a confident `avg_logprob`, so a non-speech skip by those thresholds would skip none of them. A decode-length bound would only shorten the loop, and a shortened loop can pass the compression check while still being a loop. Decoding each chunk again in two parts split at its quietest point removed every loop.

## Proposed change

1. `chunking.resplit_min_ms` (integer, minimum 10, default 500) and `chunking.resplit_quiet_window_ms` (integer, minimum 10, default 100). A decode of a span with a segment above `flag_thresholds.compression_ratio_max` is split at the 10 ms frame edge whose `resplit_quiet_window_ms` window centred on it has the lowest mean frame level, with both parts at least `resplit_min_ms` long (earliest edge on a tie), and both parts are decoded again with the same pinned settings (temperature 0, no conditioning, explicit language). This repeats on a part that still loops. A span too short to split keeps its decode.
2. Output `resplits` (required array): one `{chunk_index, start_ms, end_ms, compression_ratio, split_ms}` per looping decode, in decode order. `split_ms` null means too short to split.
3. `transcript-raw/1` carries `resplits` too, so the owner sees it on the cut card (row `cut.transcript_resplits`, minor, fails when a span was too short to split).

The words of a looping decode are replaced by the words of the decodes of its parts. This is the one case where words of a decode do not reach the output. It is recorded per span in `resplits` and the replacement decodes cover the same audio. A loop that survives at `resplit_min_ms` stays in the output, its words keep `segment_repetitive`, and the compression-ratio check still fails (exit 2). No check is weakened.

Defaults: with `resplit_min_ms` 1000, one loop on a 1.27 s span of chunk 74 survived (exit 2). With 500, all six looping chunks were cleared (exit 0). The numbers are in `docs/briefs/transcribe-repetition.result.md`. S2 determinism still holds: two runs on the recording gave the same output sha256.

## Compatibility

Every caller builds its transcribe input from the schema defaults (`contracts/src/transcribe-defaults.ts`), so cards pick up the new knobs without code changes. The input sha256 changes, so cached transcribe runs are run again once. Fixture outputs (`tools/media` fixture, `contracts/fixtures/tools/transcribe.out.json`, roles and world) carry `resplits: []`. There is no shim.

## Status

Applied with this change: schemas, `pnpm gen`, fixture builders re-run, tool and cut card. `pnpm gen && pnpm test` and `pnpm -r build` exit 0.
