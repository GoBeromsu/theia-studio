# 012 ws4a-production-a-roles

- Requested by: WS4a
- Contract(s): C1/C2 role payloads (`preflight.report`, `transcript.raw`, `transcript.final`; change 004 item 2), C2 `edl-overlays.schema.json` (`OverlayCandidate.composition`), W0b fixtures (`contracts/fixtures/workers/responses/work-{preflight,cut,transcript}.json`, `contracts/fixtures/roles/`, `contracts/fixtures/steer/`), `packages/workers-fake/src/testkit.ts` (`ROLE_SCHEMAS`)
- Affected workstreams: W0a, W0b, WS1, WS4b, WS4c, WS6b, orchestrator (IC2)
- Provisional contract settled: none

## Reason

WS4a replaced the six stubs (`cards/{preflight,cut,transcript,audio,assemble,render}/run.ts`). Change 004 item 2
left the schemas of `preflight.report`, `transcript.raw` and `transcript.final` to their wave 2 owner. The real
cards also use their own worker answer schemas, so the W0b fake responses no longer match. Evidence:

- `pnpm --filter @studio/card-<each> test` passes for all six cards (unit tests with a scripted work adapter and
  `STUDIO_TOOLS=fixture` tools).
- `STUDIO_TOOLS=fixture pnpm --filter @studio/workers-fake test` fails in `tools-pipeline.test.ts`:
  `fake worker response work-preflight.json does not match the requested outputSchema` (missing `issues`). On the
  base commit it passes (23/23). The pipeline also pins every role sha256 to `contracts/fixtures/roles`, so it needs
  a fixture regeneration after any card change.

## Proposed change

1. **Role schemas (C1/C2).** Copy these three files unchanged into `contracts/schemas/` and add them to the bundle.
   Their `$id`s already point there:
   - `cards/preflight/preflight-report.schema.json` (`PreflightReport`, `preflight-report/1`): `source` (the
     probe output without `schema`), `usable`, `issues[]` (`source` probe|worker, `code` `^[a-z0-9_]+$`, `severity`,
     `detail`) and `notes`.
   - `cards/cut/transcript-raw.schema.json` (`TranscriptRaw`, `transcript-raw/1`): the transcribe output (`language`,
     `versions`, `words`, `segments`) under a new `schema` const.
   - `cards/transcript/transcript-final.schema.json` (`TranscriptFinal`, `transcript-final/1`): `language`, `cues`
     (`CaptionCue`, source timeline, ids `cue_1..cue_n`, one per spoken `transcript.raw` segment) and
     `corrections[]` (`cue_id`, `before`, `after`, `reason`). Captions, motion, thumbnail and metadata keep reading
     `language` and `cues`, so their stubs and WS4b/WS4c need no change.
   - W0b: add the three roles to `ROLE_SCHEMAS` in `packages/workers-fake/src/testkit.ts`.
2. **Overlay asset (C2, WS4b).** `OverlayCandidate.composition` is a data-dir relative `FileRef` to a JSON file
   with `asset: FileRef` (data-dir relative), the rendered image or clip. This is what the W0b motion stub writes.
   Assemble checks both sha256 values and gives render the absolute asset path. Add this to the
   `composition` description, or WS4b proposes another pointer before IC2.
3. **Fake work responses (W0b).** Replace the `output` of three response files. Keep their `usage`:
   - `work-preflight.json`: `{"summary": "The recording is 60 s with one clean mono mic track; nothing blocks editing.", "issues": []}`
   - `work-cut.json`: `{"summary": "Remove the long pauses and the opening filler word; keep every sentence.", "decisions": [], "extra_removals": []}`
   - `work-transcript.json`: `{"summary": "Spelling and punctuation checked; cue count and timing unchanged.", "corrections": []}`

   Then run `pnpm --filter @studio/workers-fake fixtures:roles` so that `contracts/fixtures/roles` holds the real
   outputs of the six cards.
4. **Steering (W0b, orchestrator).** The real cards do not read `stub-steer.json`. Steering is stub scaffolding
   (`cards/stub-kit.ts`), and real cards no longer import it. Three things lose their effect: `pnpm ic1` scenario B
   (`render: fail_machine_checks 3`), `steer/policy-audio.json` and `steer/credential-transcript.json`. IC2 needs
   another trigger for the same paths. Real triggers that the cards already have:
   - an out-of-target `loudness-measure` result, which blocks `render.loudness` and `audio.loudness`;
   - a failing `review.media_verdict`.
5. **DefaultKey slots used by WS4a (C4 `owner_defaults`, AC6/AC26).**
   - cut: `cut.min_silence_ms`, `cut.silence_threshold_db`, `cut.pause_pad_ms`, `cut.fillers`, `cut.cold_open`
     (`EdlRange` or null), `cut.cover_kind`.
   - audio and render: `audio.loudness_target_lufs`, `audio.denoise_strength`, `audio.bgm`, `audio.true_peak_dbtp`,
     `audio.ducking`.
   - assemble: `captions.style`, `motion.seg.<n>`.

   The order settings keys are taken only when the order lacks the field.
6. **BGM (IC1 open point).** The audio card mixes BGM (`bgm-mix`) into `audio.master`. It corrects the voice once
   when the mix is more than 0.3 LU off target. Render takes `audio.master` as is, as `tools/media` `render.py`
   already says. AC24 therefore measures the mixed result on both `audio.master` and `video.final`.

## Compatibility

- W0a: three schema files and bundle entries. No type in `gen/` changes for existing consumers.
- W0b: three response files, the role fixture regeneration, `ROLE_SCHEMAS`, and the steer fixtures named in
  item 4. Until then, the `workers-fake` pipeline test and `pnpm ic1` fail at the first WS4a card.
- WS1: no engine change. The cards read `ctx.ownerEdits`, `ctx.reorder`, `ctx.priorFailures`, `ctx.settings` and
  `ctx.orderSettings` as C8 defines them. The cut card resolves `seg_<n>` and non-candidate `rm_<n>` edit targets
  through its last written `cards/cut/edl-base.json` (the timeline the owner edited). Stable detected candidate ids
  `rm_1..rm_K` resolve without it.
- WS4b: item 2. `transcript.final` keeps `language` and `cues`.
- WS4c: `review.media_verdict` must keep a top-level `verdict` field (`pass`/`fail`). Render reads it.
- WS6b: the cut timeline reads `edl.base.removed[].reason`. `cards/cut/cut-decisions.json` (a side file) lists the
  kept candidates with reasons, the restored and re-requested ranges, and stale edits.

## Status

Accepted. Applied in `2c5fb6f` (item 1: `preflight-report`, `transcript-raw` and `transcript-final` in `contracts/schemas/` and the bundle, all three in `ROLE_SCHEMAS`) and `8b6f34d` (item 3: the three work responses, role fixtures regenerated; item 4: `cards/stub-kit.ts`, `contracts/fixtures/steer/` and the stub suite removed, a per-video `fake-worker-script.json` takes their place). Item 2 is the `motion-composition/1` pointer of change 013 (`1b90ace`). Items 5 and 6 need no contract edit: the keys fit `DefaultKey`, and the audio card already mixes BGM into `audio.master`.

- IC1 scenario B (item 4): render makes no worker call, so `pnpm ic1` wraps the real render runner and adds one failing major row `ic1.render_steered` on attempts 1-3 (`323c7df`, `apps/server/ic1/run.ts` `wrapCard`). IC2 still needs a real trigger such as an out-of-target `loudness-measure` result (`docs/IC1.md`, Open for IC2).
- Notified through `docs/IC1.md`: W0a, W0b, WS1, WS4b, WS4c, WS6b, orchestrator.
