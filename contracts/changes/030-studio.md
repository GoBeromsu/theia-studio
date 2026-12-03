# 030 · Music lane, voice clean-up, graphic styles in commands, shorts

- Requested by: Cutroom stage 3 (product finish)
- Contract(s): `contracts/editor.ts`, `contracts/editor-audio.ts`, `contracts/editor-commands.ts`, `contracts/editor-range.ts`, `contracts/editor-edit.ts`, new `contracts/editor-shorts.ts`
- Affected workstreams: Cutroom web editor (music lane, shorts tab), server render (music mix, clean-up), tools, role agents, shorts

## What changed

Saved project JSON gains two optional properties, and `EditorAsset` two optional fields. A reader that ignores them still sees a valid version-1 project.

| Property | Shape | Absent means |
|---|---|---|
| `music` | up to 32 of `{ id, assetId, startMs, inMs, outMs, gainDb?, fadeInMs?, fadeOutMs?, duck? }` on one lane | no music |
| `clips[].audio.clean` | `'light'` or `'strong'` | no voice clean-up |
| `EditorAsset.kind` | `'video'` or `'audio'` | video |
| `EditorAsset.folder` | `'/'`-separated library folder | library root |

### Music

A music clip sits at a fixed **sequence** time (`startMs`) and plays `[inMs, outMs)` of its asset. It does not ripple: splitting, cutting, trimming, moving, duplicating or deleting video clips never changes `project.music`. `sequenceMusic(project)` returns what is heard: a clip that starts at or after the sequence end is dropped, one that runs past it is shortened, and its fades are clamped to the shortened length (fade-in first, fade-out to what is left).

`validateEditorProjectShape` requires: at most 32 clips; no keys other than the nine above; ids in the usual id form, unique among music and not used by any clip; `startMs`, `inMs`, `outMs` integer ms within 24 hours with `outMs > inMs`; `gainDb` -60..12 in 0.5 steps; each fade at most min(10000, length) and both together at most the length; `duck` boolean; and no two clips overlapping on the lane. Overlap is checked on the full, unclamped spans, so it holds whatever the video length becomes. The validator cannot see asset lengths; the commands check those.

`contracts/editor-audio.ts` adds `DUCK_DB = 12`, `clampFades`, `musicGainAt(music, sourceMs)` for the preview and `musicFilters(music, durationMs?)` for FFmpeg (`volume=<n>dB`, then linear `afade` at exact 48 kHz sample positions). Both reuse the clip maths. Ducking is not part of either: the exporter builds the sidechain graph, the preview multiplies by `gainLinear(-DUCK_DB)`.

### Voice clean-up

`audio.clean` is carried like gain and mute through splits, range cuts, trims and duplicates. `CLEAN_CHAINS` holds the two FFmpeg chains and `cleanFilters(clip)` returns the chain for a clip, to run before `audioFilters`; it is empty for a muted clip. `audioFilters` is unchanged. The preview does not apply clean-up.

### Commands

`COMMANDS` now has 21 entries. New, all in the `audio` domain:

- `add_music { asset_id, start_ms, in_ms?, out_ms?, gain_db?, duck? }`: the asset may be audio or video; the id is `music_n<index>`.
- `set_music { music_id, start_ms?, in_ms?, out_ms?, gain_db?, fade_in_ms?, fade_out_ms?, duck? }`: a patch. A fade named in the command must fit as given; a fade that is only inherited is clamped when the clip gets shorter.
- `delete_music { music_ids }`: destructive.

Changed: `set_audio` takes `clean: 'off' | 'light' | 'strong'`; `add_graphic` takes an optional `style`, stored on the graphic as given and accepted or rejected by the graphics validator in `editor-motion.ts`; `add_graphic.kind` follows `GRAPHIC_KINDS`.

A music start must be on the timeline (`0 <= start_ms < length`). Error codes added: `unknown_music`, `invalid_style` (32 codes in total). Music commands reuse `unknown_asset`, `outside_source`, `invalid_range`, `too_short`, `outside_timeline`, `overlap`, `invalid_fades` and `limit`.

### Shorts

`contracts/editor-shorts.ts` is pure and deterministic.

- `shortCandidates(project, evidence?, opts?)` returns ranked `{ startMs, endMs, score, reasons }`. Captions are grouped into sentences (terminal punctuation or a 600 ms gap); a candidate grows from a sentence start to `targetMs` (default 35 s) within `minMs..maxMs` (15..60 s). Without usable captions, windows run between silences, or at fixed `targetMs` steps when there is no silence evidence. A sequence shorter than `minMs` gives the whole sequence when it is at least 5 s long, else nothing. Ranking is by score, then earlier start; a candidate that overlaps a kept one by more than 1/3 of the shorter is dropped.
- The score is the sum of hook (0..20), energy (0..15), pace (0..10), payoff (0..10), cuts (0..5), a greeting penalty (-20) and an opener penalty (-15), never below 0, in steps of 0.1; the highest possible value is 60 (`SHORT_SCORE_MAX`). Every number is in `SHORT_WEIGHTS` and the file header.
- `shortScore(project, range, evidence?)` scores one range by the same rule.
- `makeShort(project, range, opts?)` keeps `[startMs, endMs)` with the range cut, sets the aspect to 9:16, trims music to the range and moves it to the new start, and titles the result `<title> · 쇼츠`. `opts.zoom` sets a centred punch-in on every clip; without it framing is untouched. An invalid range returns the input object.

## Compatibility

- Version stays 1. Projects saved before this change validate unchanged, and `applyCommands(project, [], ctx)` returns them byte-identically.
- `validateEditorProjectShape` now rejects a malformed `music` list and an `audio.clean` other than `light` or `strong`; it did not look at these before.
- `commandsForDomain('audio')` returns four ops instead of one, so the audio role and `list_commands` expose the music commands. Tests that pinned 18 commands or `['set_audio']` need the new numbers.
- A range cut now also avoids music ids when it derives a clip id.
- Code that rebuilds `clip.audio` from only gain, mute and fades drops `clean`; spread the existing audio first.

## Tests

`contracts/tests/editor-music.test.ts`, `editor-shorts.test.ts`, `editor-commands.test.ts`.
