# 013 ws4b-motion-tool-and-card-inputs

- Requested by: WS4b
- Contract(s): C11 `contracts/cards.json` (captions inputs; shorts inputs, change 004 item 6), C1/C2 role formats (`captions.tracks`, `shorts.windows`, `yt.shorts_ids`, the motion composition file behind `OverlayCandidate.composition`), C8 `src/card-runner.ts` (`CardContext`), C9 `schemas/tools/render.in.schema.json`, `packages/engine` (`previousShortsIds`), W0b fixtures (`contracts/fixtures/workers/responses/work-{captions,motion,shorts}.json`, `contracts/fixtures/roles`)
- Affected workstreams: W0a, W0b, WS1, WS3, WS4a, WS5a, WS5b, WS6b
- Provisional contract settled: none

## Reason

WS4b made captions, motion and shorts real (`cards/{captions,motion,shorts}/run.ts`) and added `tools/motion`
(HyperFrames, spike S6 in `contracts/spikes/S6.md`). Seven gaps showed up.

1. **captions has no video to preview on.** AC22 wants each caption style previewed "over the owner's video", but
   C11 gives captions only `transcript.final` and `edl.base`. The card renders one cue per style with the C9
   `render` (proxy) over `source.recording` and extracts a frame. Without that role it fails closed with
   `captions: the style previews are rendered over the owner's video and need input source.recording`. Today the
   engine never passes it, so the real captions card cannot run in the pipeline until this is applied.
2. **The motion composition file has no contract.** `edl-overlays/1` `OverlayCandidate.composition` is a bare
   `FileRef`; assemble (WS4a, through `compositionOf` in `cards/stub-kit.ts`) reads `asset` from that file. WS4b writes
   `motion-composition/1`: `{schema, spec, html, asset, preview, renderer: {name, version}}`, every file a
   `FileRef` relative to the video folder, `asset` a ProRes 4444 MOV with alpha (a still RGBA PNG with
   STUDIO_TOOLS=fixture). WS6b's motion picker and WS4a depend on it without a schema.
3. **tools/motion is not a C9 tool.** The motion card spawns `node tools/motion/src/cli.ts render --in --out` itself
   (C9 in/out, exit-code and `.done` conventions, restart reuse when input sha256 and every recorded output file
   match). It reads the mode from `process.env.STUDIO_TOOLS` because `CardContext` carries no tool mode; the server
   passes its own `env` to `createUvMediaTools` only. A runtime built with an `env` object other than `process.env`
   (tests) runs real HyperFrames renders. The engine's per-machine locks (`EXCLUSIVE_PER_MACHINE`) also do not see
   these renders.
4. **Three roles are still stub shapes.** WS4b defines them under its card folders:
   - `captions.tracks`: `captions-tracks/1` (`cards/captions/schemas/captions-tracks.schema.json`):
     `{schema, tracks: [{language, name, format: srt|vtt, cue_count, file: FileRef}]}`. listing (WS5b) already reads
     `tracks[].{language, name, file}`.
   - `shorts.windows`: `shorts-windows/1` (`cards/shorts/schemas/shorts-windows.schema.json`):
     `{schema, inputs: {video_final, edl_base, edl_captions} (sha256), windows: [{id ^sw_[0-9]+$, start_ms, end_ms,
     hook, score: 0-100 | null, origin: edl.base | reorder}]}`. Times are on video.final (the edited timeline), not
     source times; `inputs` lets the card reuse windows and files while the C11 `depends_on` inputs are unchanged.
   - `yt.shorts_ids`: `yt-shorts-ids/1` (`cards/shorts/schemas/yt-shorts-ids.schema.json`):
     `{schema, shorts: [{window_id, youtube_video_id, file_sha256}]}` (the stub shape with the final schema id).
     publish (WS5b) and `seedYouTubeFromInputs` (W0b) already read `shorts[].youtube_video_id`.
5. **The engine cannot read the shorts ids.** `Engine.previousShortsIds` (`packages/engine/src/engine.ts`) takes
   the first array in the `yt.shorts_ids` document and keeps its string items. In `yt-shorts-ids/1` (and the stub
   shape) the array holds objects, so the `delete_reupload` confirmation detail always lists `shorts: []`.
6. **Shorts inputs `audio.master` and `edl.resolved` (change 004 item 6) are not needed for 16:9 shorts, but are for
   9:16.** WS4b cuts each window from `video.final` (captions and overlays are already burned in). The C9 `render`
   plays `audio.master` from 0, so the card first cuts the window's audio with `audio-process` (a one-segment
   `edl-base/1` of the window, denoise off, -14 LUFS); measured on the 60 s fixture the short's audio envelope
   correlates 0.93 with the source at the window and 0.02 with the source at 0. The shorts are 16:9 because no C9
   tool reframes to 9:16; a vertical short would have to be rendered from `source.recording` with the window's
   part of `edl.resolved` (captions re-laid out for the tall frame), which needs these inputs and a render option.
7. **The W0b fixture worker responses no longer match.** `work-{captions,motion,shorts}.json` hold the stub
   `{summary, items}` shape; the real cards send their own strict-mode output schemas, so `pnpm ic1` with the fake
   adapter fails at captions. The same holds for the W0b stub pipeline test
   (`packages/workers-fake/test/tools-pipeline.test.ts`, which imports every `cards/*/run.ts`, passes only the C11
   input roles and compares the outputs with `contracts/fixtures/roles`): with STUDIO_TOOLS=fixture it now fails
   at captions (no `source.recording`). The card tests use a scripted adapter (`cards/captions/test-kit.ts`).

## Proposed change

1. C11 `cards.json`, captions: add `source.recording` to `inputs.roles` and to the `depends_on` of
   `captions.candidates` only (`edl.captions` and `captions.tracks` keep `["transcript.final", "edl.base"]`). This
   adds one data edge (38); `rerunSet` rows are unchanged because `source.recording` is external. The AC7 table test
   must stay green.
2. C2: add `schemas/motion-composition.schema.json` (`MotionComposition`, fields as in Reason 2, all required,
   `additionalProperties: false`) and say in `edl-overlays.schema.json` `OverlayCandidate.composition` that the file
   is `motion-composition/1`.
3. C8/C9: either add `motion-render` to C9 (`schemas/tools/motion-render.{in,out}.schema.json` from
   `tools/motion/schemas/`, `ToolName` and `MediaTools` dispatch in the engine to `node tools/motion/src/cli.ts`,
   and the fixture tools) so the motion card calls `ctx.tools.run("motion-render", ...)`, or add
   `CardContext.toolsMode: "fixture" | "real"`. WS4b recommends the first: one tool caller, one lock table, one
   restart rule. Until then the motion card keeps spawning the CLI.
4. C1/C2: move `captions-tracks/1`, `shorts-windows/1` and `yt-shorts-ids/1` from the card folders into
   `contracts/schemas/` (add `CaptionTracksFile`, `ShortsWindowsFile`, `YtShortsIdsFile` to the bundle and to
   `ROLE_SCHEMAS` in `packages/workers-fake/src/testkit.ts`); WS4b then imports the generated types.
5. WS1: `previousShortsIds` reads `yt-shorts-ids/1` `shorts[].youtube_video_id`.
6. Decide 16:9 vs 9:16 shorts (see Status). For 9:16: C9 `render.in` gains `frame: "source" | "vertical"` (WS3:
   crop or pad to 1080x1920 around the speaker), and C11 shorts gains `source.recording`, `audio.master` and
   `edl.resolved` inputs (`depends_on` of the three upload roles). The `audio-process` workaround then goes away.
7. W0b: replace `work-{captions,motion,shorts}.json` with answers in the cards' work schemas
   (`CAPTIONS_WORK_SCHEMA`, `MOTION_WORK_SCHEMA`, `SHORTS_WORK_SCHEMA`, exported from each `run.ts`) and regenerate
   the role fixtures with the real cards, so `pnpm ic1` and `tools-pipeline.test.ts` run again before IC2.

## Compatibility

- WS4a assemble: no change; it already reads `asset` from the composition file.
- WS5b listing and publish: no change (`captions-tracks/1` and `yt-shorts-ids/1` keep the fields they read).
- WS5a bundle: no change (`shorts-files/1`, `shorts-meta/1` as fixed by change 006).
- WS6b motion picker: reads `motion-composition/1` `preview` (or `motion.candidates` previews) once item 2 lands.
- WS1: items 1, 3 and 5. W0b: items 4 and 7. WS3: item 6 only if 9:16 is chosen.

## Status

Partial. Applied in `1b90ace` (item 2 `motion-composition/1`; item 3 the C9 tool `motion-render`, which is also in `exclusive_per_machine`; item 4 `captions-tracks/1`, `shorts-windows/1` and `yt-shorts-ids/1` moved into `contracts/schemas/`), `2c5fb6f` (item 1: `source.recording` in the captions inputs) and `8b6f34d` (item 7: captions, motion and shorts work responses in the cards' schemas). Item 5 is in place: the engine's `previousShortsIds` reads `yt-shorts-ids/1`.

- Open, item 6: shorts ship 16:9 for now (orchestrator decision). 9:16 needs the C9 `render.in` `frame` option (WS3) and the C11 inputs, and is scheduled after IC2.
- `76ab8fd`: a recording with fewer usable `edl.base` shorts candidates than `Settings.shorts_count` gets one window per candidate, in time order (`shorts.count` passes at `min(count, usable)`).
- Notified through `docs/IC1.md`: W0a, W0b, WS1, WS3, WS4a, WS5a, WS5b, WS6b.
