# 003 engine-integration-points

- Requested by: WS1
- Contract(s):
  - C8 `src/card-runner.ts` (`CardRunner` module shape, `PublishingPort` factory, delete_reupload token path)
  - C3 `src/worker.ts` (adapter package entry point)
  - C4 `db/migrations/` (confirmations ↔ order link)
  - C2/C4 candidate role files (`captions.candidates`, `motion.candidates`, `thumb.candidates`, `meta.candidates`)
  - C13 `src/extension-points.ts` (deps handed to routes modules)
- Affected workstreams: W0b, WS2, WS4b, WS4c, WS5a, WS5b, WS7a
- Provisional contract settled: none

## Reason

WS1 wires cards, worker adapters, media tools and `PublishingPort` into the engine. Wave 1 has none of the other packages merged, so WS1 built the engine against injected interfaces and a test kit (`@studio/engine/testing`). The contracts leave the following integration points open. `apps/server/src/runtime.ts` already loads them the way this change proposes, and it fails with a clear message until each package exists.

1. **Card module shape.** C8 defines `CardRunner` but not how a card folder exports it. The runtime imports `cards/<card>/run.ts` and takes `default` (or a named `runner`).
2. **Worker adapter entry point.** C3 defines `WorkerAdapter` but no package entry point. The runtime imports `@studio/workers` (WS2) and `@studio/workers-fake` (W0b). Each one must export `createWorkerAdapters(): WorkerAdapter[]`. Adapters are picked by `settings.work_adapter` / `settings.verify_adapter` (AC17).
3. **PublishingPort factory.** C8 says WS1 wires the port, but the factory is not named. The runtime calls `createPublishingPort({ db, events }) from "@studio/publishing"`. `events` is the server `EventHub`. WS5a publishes `confirmation.*`, `blocker.decided` and `publish.action` through `events.publish(...)`, and the hub validates each one against `sse-event.schema.json`.
4. **Routes module deps.** C13 `RoutesPlugin<App, Deps>` leaves `Deps` open. The server hands every routes module the same object, `ServerDeps = { db, engine, events, publishing, diagnosis }` (`packages/engine/src/server-deps.ts`). WS7a calls `deps.diagnosis.diagnosisReady(findingIds)` for the in-process `insight.diagnosis_ready` handoff. The engine then copies those `diagnosis_findings` rows into `owner_defaults` with source=diagnosis.
5. **Candidate role files.** C4 `candidates` needs `preview_path` and `sha256` per candidate. The engine reads styles from `edl.captions` `styles[]` and motion candidates from `edl.overlays` `segments[].candidates`. Thumbnail and title candidates come from the candidates role file, whose shape is not fixed. Proposed shape for all four `*.candidates` roles: `{"candidates": [{"slot", "candidate_id", "label", "path", "sha256"}]}`, with `path` relative to the video folder. An entry without its own preview file uses the role file itself as the preview.
6. **delete_reupload confirmation ↔ order.** The `confirmations` table has no order column. The engine needs the order to restore on decline. It keeps `<video>/engine/confirmations.json` (`confirmation id → {order_id, status}`). A nullable `order_id` column, written by WS5a from a new `requestConfirmation(..., { orderId })` argument, would make this a table fact.
7. **ConfirmationToken for deleteVideo.** `PublishWrite.deleteVideo` needs a `ConfirmationToken`. The engine receives the token from `awaitConfirmation` but has no way to hand it to the upload or shorts card, because `CardContext` has no field for it. Proposed: `CardContext.confirmation?: ConfirmationToken`, set for upload and shorts when the run follows an accepted delete_reupload.
8. **Tool `.done` marker input hash.** C9 `ToolDone.input_sha256` is taken as sha256 of the canonical JSON of the tool's `in.json`. The engine reuses a marker only when tool and hash match.

## Proposed change

- C8: document items 1, 3 and 7 in `src/card-runner.ts`, and add `confirmation?: ConfirmationToken` to `CardContext`.
- C3: document `createWorkerAdapters(): WorkerAdapter[]` as the entry point of `@studio/workers` and `@studio/workers-fake`.
- C13: give `ServerDeps` (item 4) a home in `src/extension-points.ts`.
- C2/C4: add `schemas/candidates.schema.json` with the shape of item 5, referenced by the four `*.candidates` roles.
- C4: migration `0003` adds `confirmations.order_id TEXT` (nullable). `PublishingPort.requestConfirmation` takes an optional `{ orderId }`.
- C9: state that `ToolDone.input_sha256 = sha256(canonicalJson(in))`.

## Compatibility

- W0b: card stubs default-export their `CardRunner`, `packages/workers-fake` exports `createWorkerAdapters()`, and the candidate fixtures follow item 5.
- WS2: `packages/workers` exports `createWorkerAdapters()`.
- WS4b and WS4c: captions, motion, thumbnail and metadata write their candidate files in the item 5 shape.
- WS5a: export `createPublishingPort({ db, events })`, publish its SSE events through `events`, and, after the migration, store `order_id`.
- WS5b: upload and shorts read `ctx.confirmation` before calling `deleteVideo`.
- WS7a: call `deps.diagnosis.diagnosisReady(ids)` after writing `diagnosis_findings`.
- WS1: after the migration, drop `engine/confirmations.json`.

## Status

Accepted. Applied by the orchestrator under the IC1 fixes (`docs/briefs/ic1-fixes.md`, section 1).

- Contracts: `7c492c7` (C8 `CardContext.settings`, `confirmation?`, `requestConfirmation(..., { orderId })`, `PublishingPortFactory`; C13 `ServerDeps`; C2/C4 `candidates/1`; C9 `ToolDone.input_sha256 = sha256(canonicalJson(in))`), `546d618` (factory callbacks), `797a99c` (C3 `createWorkerAdapters({ dataRoot })`).
- `confirmations.order_id` already existed in `0001_init.sql`, so migration 0003 does not add it.
- Implementations: engine `0bde28c`, publishing `cbf16ca`, workers and cards `e96930e`, server `b5ac71b`.
- Re-run: `pnpm test` and `pnpm ic1` (see `docs/IC1.md`).
- Notified: WS1, WS2, WS5a, W0b, WS6a through `docs/IC1.md` and this file.
