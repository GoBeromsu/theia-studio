# 004 Stub role payloads and card context gaps

- Requested by: W0b
- Contract(s): C1 and C2 (role payloads without a schema), C7 (`GET /videos/:id/candidates` source), C8 (`CardContext`, `PublishingPort`), C11 (`cards.json` inputs of shorts)
- Affected workstreams: WS1, WS4a, WS4b, WS4c, WS5a, WS5b, WS6a
- Provisional contract settled: none

## Reason

To write the 16 stubs (`cards/<card>/run.ts`, W0b), I had to invent payload shapes and work around missing
context. Evidence: `STUDIO_TOOLS=fixture pnpm --filter "./cards/**" test` and the pipeline test in
`packages/workers-fake/test/tools-pipeline.test.ts` pass only with the choices below. A wave 2 card owner who
replaces a stub has to make the same choices.

1. **Candidate files have no schema.** C11 has the roles `captions.candidates`, `motion.candidates`,
   `thumb.candidates` and `meta.candidates`, but no contract says what is inside them. WS1 still has to serve them as
   C7 `Candidate` rows (`slot`, `candidate_id`, `label`, `preview_path`, `sha256`). The stubs write a proposed
   `candidates/1` (`cards/stub-kit.ts`, `CandidatesFile`):
   `{schema: "candidates/1", card, slots: [{slot, candidates: [{candidate_id, label, preview: FileRef}]}], payload}`.
2. **Several roles have no schema.** These are `preflight.report`, `transcript.raw`, `transcript.final`,
   `captions.tracks`, `meta.localizations`, `meta.pinned_comment`, `review.*_verdict`, `yt.*`, `shorts.*`, `report`
   and `archive`. The stubs write `<name>/stub-1` shapes, so downstream stubs can read them. These shapes are not a
   contract.
3. **`CardContext` lacks two settings.** It does not carry `transcribe_language` (change 002, `Settings`) or
   `shorts_count`. The cut stub calls `takeDefault("transcribe.language", "ko")`, and the shorts stub always makes 3
   windows.
4. **The upload marker cannot be derived as C5 specifies.** C5 wants the marker `sx-<publish_action_id>`, but the
   card never sees a publish action id. The stub uses `sx-<sha256(videoId, video.final)[0:12]>`.
5. **No `ConfirmationToken` path into `PublishWrite.deleteVideo`.** A changed `video.final` after upload needs
   delete-and-reupload. `awaitConfirmation` returns a token, but nothing says whether upload or shorts must ask for
   one. The stubs reuse the earlier upload when the sha256 is unchanged; otherwise they upload again without deleting
   the old video.
6. **shorts does not receive `audio.master` or `edl.resolved`** in C11. A real shorts render needs the mastered audio
   and the selected captions style. The stub falls back to `edl.captions.default_style`.
7. **The pinned comment depends on Studio.** The publish stub reads the comment back through
   `PublishingPort.read.listOwnerComments`. The fake YouTube can only produce that comment through its `pinComment`
   test helper (what a StudioDriver run leaves behind).

## Proposed change

- C1/C2: adopt `candidates/1` as above (new `schemas/candidates.schema.json`) for the four candidate roles. WS1 maps
  each candidate to a C7 `Candidate` row (`preview_path` = `preview.path`, `sha256` = `preview.sha256`).
- C8: add `settings: { transcribe_language: LanguageTag; shorts_count: number }` to `CardContext`, filled from
  `Settings`.
- C8: add `publishActionId(videoId, kind): Promise<EntityId>` to `PublishingPort`, or pass the reserved
  `insert_video` publish action id to upload, so the card can build `sx-<publish_action_id>`.
- C11: add `audio.master` and `edl.resolved` to the shorts inputs. This must keep the AC7 re-run table test green.
- Each wave 2 owner defines schemas for the remaining roles in point 2 when replacing a stub.

## Compatibility

W0b stubs switch to the adopted shapes once they land. Until then the stubs are the only producers and consumers of
these files. WS4a, WS4b, WS4c and WS5b replace the stubs in wave 2. WS1 reads `candidates/1` for
`GET /videos/:id/candidates`, and WS6a reads the resulting C7 rows unchanged.

## Status

Accepted in part. Applied by the orchestrator under the IC1 fixes.

- Item 1 (`candidates/1`): `7c492c7`, engine reads it in `0bde28c`.
- Item 2: schemas for the bundle roles only (`yt-video-id/1`, `yt-listing/1`, `studio-plan/1`, `shorts-files/1`, `shorts-meta/1`) in `7c492c7`. The other stub roles stay stub shapes until their wave 2 owner defines them.
- Item 3 (`CardContext.settings`): `7c492c7`, `0bde28c`. Orchestrator decision: the language is set per video at `POST /videos` (`OrderCreate.transcribe_language`, default from Settings) and never auto-detected.
- Item 4 (upload marker): no new field. WS5a builds `sx-<publish_action_id>` itself and cards pass `""` (`contracts/src/youtube.ts`, `7c492c7`).
- Item 5 (ConfirmationToken path): `CardContext.confirmation` (change 003), used by upload and shorts in `e96930e`.
- Item 6 (shorts inputs `audio.master`, `edl.resolved`): **not applied**. The data edges stay at 37 and the AC7 table is unchanged; the shorts stub keeps reading the final video. Open for WS4b in wave 2.
- Item 7 (pinned comment through Studio): unchanged, WS5b in wave 2.
- Notified: WS1, WS4a, WS4b, WS4c, WS5a, WS5b, WS6a through `docs/IC1.md` and this file.
