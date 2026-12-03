# 002 c9-transcribe-s2

- Requested by: orchestrator (IC0 fixes), from spike S2
- Contract(s):
  - C9 `schemas/tools/transcribe.in.schema.json` and `schemas/tools/transcribe.out.schema.json`
  - C7 `Settings` / `SettingsPatch` in `schemas/api/engine.schema.json`
  - C4 new migration `db/migrations/0002_transcribe_language.sql`
- Affected workstreams:
  - WS3 (`tools/media` transcribe)
  - WS4a (`cut` builds the input and reads words)
  - the transcript card owner (reads flags)
  - WS1 (settings route)
  - WS6a (settings screen)
  - W0b (fixture tool output)
- Provisional contract settled: none

## Reason

S2 (`contracts/spikes/S2.md`) measured mlx_whisper on a 60 s recording of the owner and on synthetic Korean and mixed fixtures.

- Raw word timestamps are not usable for cuts. The median edge error is 0.42 s, and 8 of 31 edges are off by more than 1 s.
- Chunking at pauses and then snapping to energy edges brings the median to 0.007 s.
- Auto-detect chose Korean for English speech and translated it.
- The library's default temperature ladder gave four different transcripts in four runs. Only `temperature=0.0` with `condition_on_previous_text=False` was byte-identical across repeats.

The old input had a nullable `language` and only a model name, so `input_sha256` did not change when decode settings, thresholds or versions changed.

## Change applied

1. **`language` is required, non-null and never auto-detected.** It comes from the video or from the new setting `transcribe_language`.
   - The setting is seeded as `ko` by migration 0002. 0001 is not edited.
   - **S2's fixture was English speech by a Korean speaker. The owner must confirm the `ko` default.** Changing it is a settings change (`PUT /settings`), not a contract change.
2. **The input carries everything that changes the output, so it all feeds `input_sha256`** (C9 `.done`: the sha256 of the `--in` file):
   - `versions` (`TranscribeVersions`): `model` (default `mlx-community/whisper-large-v3-turbo`), `hf_revision` (40-hex snapshot commit), and the `mlx_whisper` (pin 0.4.3), `mlx`, `python` and `ffmpeg` versions.
   - `decode`: `temperature` const `0`, `condition_on_previous_text` const `false`. `word_timestamps` is always on and there is no `initial_prompt`.
   - `chunking`: `silence_db` -50, `min_pause_ms` 300, `pad_ms` 100.
   - `snap`: `min_pause_ms` 100.
   - `flag_thresholds`: `low_prob_below` 0.2, `short_chunk_ms` 1000, `compression_ratio_max` 2.4, `max_word_ms` 3000.

   These are schema defaults. The caller writes them explicitly, so the hash covers them.
3. **Output:**
   - `words[]` gains `chunk_index` and `flags` (`low_prob`, `short_chunk_hallucination_risk`, `in_silence`, `segment_repetitive`). Flags never delete words; `cut` and `transcript` decide.
   - Each segment gains `compression_ratio`.
   - The output repeats `versions`.
4. **Machine checks the tool runs itself (exit 2):**
   - no word longer than `max_word_ms`
   - no word edge inside a pause of `chunking.min_pause_ms` or longer after snapping
   - compression ratio at or below `compression_ratio_max` in every segment
   - the detected language (a separate detection on the first 30 s of speech, used only for this check) equals the requested one

   On a mismatch the tool reports and does not switch language.

## Still open (from S2, not contract changes)

- There is no human-speech Korean or mixed fixture yet. IC2 should add one and rerun `contracts/spikes/S2/s2_check_words.py`.
- Mid-phrase word edges are unmeasured.
- The -50 dB threshold is tuned on one microphone. `preflight` may pass noise floor + 15 dB instead.
- Code-switched speech needs an owner glossary in the `transcript` card.

## Compatibility

There are no shims.
- **WS3:** implements the pipeline and output above.
- **WS4a:** builds the full input (language from video or settings, versions from the `tools/media` lock).
- **WS1:** serves `transcribe_language` through `GET/PUT /settings` and applies migrations 0001 and 0002 in order.
- **W0b:** fixture transcribe outputs carry `versions`, `chunk_index`, `flags` and `compression_ratio`.

## Status

- Applied on branch `GoBeromsu/w0a-contracts` (the IC0 fixes commits).
- IC0 re-run: see `contracts/IC0.md`, "Re-run on merged main".
- Notified: WS3, WS4a, WS1, WS6a, W0b, through `docs/briefs/ws3.md`, `w0b.md` and this file.
