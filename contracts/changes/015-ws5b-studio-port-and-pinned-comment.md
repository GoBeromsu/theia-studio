# 015 ws5b-studio-port-and-pinned-comment

- Requested by: WS5b
- Contract(s): C8 `PublishingPort` (`contracts/src/card-runner.ts`), C12 `PublishWrite` and `PublishActionKind` (`contracts/src/youtube.ts`, `db/migrations`), C12 `StudioDriver` (`packages/youtube/src/interfaces/studio.ts`), a new role schema `yt-published/1` (`contracts/schemas/`)
- Affected workstreams: WS5a, WS5b, WS1 (runtime wiring in `apps/server`), WS6a (owner tasks shown on the board), W0b (fake port, fake YouTube)
- Provisional contract settled: C12 StudioDriver (partly: result shape; task kinds stay provisional until IC3 verifies the selectors)

## Reason

1. **No Studio entry on the port.** The publish card must run the Studio-only steps of the approved `studio_plan` (end screen, related video, pinned comment, B/C thumbnails in Test and compare). C8 gives a card only `ctx.publishing` (`PublishingPort`), and it has no Studio method, so the card cannot reach a `StudioDriver` through the contract. The agent-browser fallback (C11 `publish.fallback_calls` 1, C12) also has to run on the card's own `ctx.callWorker`, so the order budget counts it; a server-level driver cannot see that call.
2. **No comment insert.** The pinned comment text needs `commentThreads.insert` (S3: 50 units, scope `youtube.force-ssl`). `PublishWrite` has no such method and `PublishActionKind` has no `insert_comment`. Studio can only pin a comment that already exists. The C12 `pin_comment` task therefore cannot cover both steps: it pins the owner's existing comment with the approved text and otherwise hands the task to the owner. IC1 works around this with `fake.pinComment` before approval.
3. **StudioResult has no readback.** AC10a asks for a readback value per step; the provisional `StudioResult` has only status and counts.
4. **yt.published has no schema.** The stub wrote `yt-published/stub-1`; wrapup reads the file untyped.

## Proposed change

1. C8 `PublishingPort`:

   ```ts
   /** The StudioDriver of this card run; its one agent-browser retry calls `worker` (the card's ctx.callWorker). */
   studio(worker: (req: CardWorkerRequest) => Promise<WorkerRunResult>): StudioDriver;
   ```

   WS5a's `createPublishingPort` returns it from `port(videoId, card)` over `publishingStudioDriver(publishing, { browser: persistentChrome({ dataRoot }) })` from `packages/publishing/studio`. That file has the shim `withStudio(port, driver)` that WS1/WS5a can use until this is applied.

2. C12 `StudioResult`: add `readback: JsonValue | null` (the saved state read back from the reloaded Studio page; null when refused or handed to the owner) and `blockedUrls: string[]` (documents the allowlist refused). Both are already returned by `packages/publishing/studio` (`StudioRunResult`).

3. C12 `PublishWrite`: add

   ```ts
   /** commentThreads.insert as the channel owner (50 units, youtube.force-ssl); publish action insert_comment. */
   insertComment(id: YouTubeVideoId, text: string, token: ApprovalToken): Promise<string>;
   ```

   and `insert_comment` to `PublishActionKind` (and the `publish_actions.kind` CHECK in a new migration). The publish card then posts the approved text through the port while the video is private and the Studio `pin_comment` task pins that comment id (`StudioTask` `pin_comment` gains `commentId: string`). No `pinned` field is proposed for `YtComment`, because the Data API does not expose pinning. The Studio readback stays the only evidence that a comment is pinned.

4. New role schema `yt-published/1` for `yt.published` (`contracts/schemas/yt-published.schema.json`, added to the W0b `ROLE_SCHEMAS`), as written by `cards/publish/run.ts`:

   ```ts
   {
     schema: "yt-published/1";
     video: { youtube_video_id: YouTubeVideoId; privacy: PrivacyStatus | null };
     shorts: { youtube_video_id: YouTubeVideoId; privacy: PrivacyStatus | null }[];
     pinned_comment: { text: string | null; present: boolean; pinned: boolean | null };
     studio: { kind: StudioTask["kind"]; status: "done" | "fallback_done" | "handed_to_owner" | "refused" | "owner"; readback: JsonValue | null; instructions: string | null; reverted_video_ids: YouTubeVideoId[] }[];
     /** Set when a step failed and every video was left (or put back) private. */
     stopped: string | null;
   }
   ```

5. `LangFile` in `bundle-digest-input` has no path, so publish cannot hand a translated thumbnail file to Studio. Add `path: RelPath` to `LangFile` when the thumbnail card starts producing translated thumbnails; until then publish runs no `translated_thumbnail` task.

## Compatibility

- **WS5a:** implement `PublishingPort.studio` (wire `publishingStudioDriver`), `PublishWrite.insertComment` with its publish action and readback (`commentThreads.list`), and pass `studioExecutor(publishing, { browser })` as `PublishingOptions.studio` so restart recovery can re-run a pending Studio row. Export `./studio` from `packages/publishing/package.json` and include `studio` in its `tsconfig.json`.
- **WS5b:** delete `cards/publish/studio-port.ts` and `withStudio`; call `ctx.publishing.studio(ctx.callWorker)`; post the comment with `insertComment` before `pin_comment`.
- **WS1:** `apps/server` passes the data root to the Chrome profile; IC1's `fake.pinComment` before approval and its "0 studio actions" assertion change (with a wired driver publish records `studio_*` rows after approval).
- **W0b:** the fake port gains `studio` (over `packages/publishing/studio/testing` FakeStudio) and `insertComment`; the fake YouTube gains `commentThreads.insert`.
- **WS6a:** `yt-published/1` `studio[].instructions` of steps that are not done are the owner tasks to show.

## Status

Partial. Items 1-4 applied in `9428077`: `PublishingPort.studio(worker)`, `StudioResult.readback` and `blockedUrls`, `PublishWrite.insertComment` (50 units, `insert_comment` publish action, migration `0004_publish_insert_comment.sql`), `StudioTask` `pin_comment.commentId` and `yt-published/1` in `ROLE_SCHEMAS`. Orchestrator decision: the pinned comment is posted with `commentThreads.insert` on the API, and Studio stays the fallback for pinning. `pnpm ic1` checks it (AC1b, AC8): one `commentThreads.insert` after approval with a `commentThreads.list` readback, `yt.published` reads present true, pinned null.

- Open, item 5: `LangFile.path` is added once the thumbnail card produces translated thumbnails (change 014, still open); until then publish runs no `translated_thumbnail` task.
- Wave 2 review (`docs/briefs/w2-review-fixes.md` item 6): restart recovery of a Studio step dropped the Studio readback. `studioExecutor(driver)` discarded `result.readback` and the recovered row was done with `{ rerun: true }` only, so it carried no evidence; the executor also ran the card-facing driver, which began a second `studio_*` row next to the pending one. Now `StudioExecutor` is `(task, approval, actionId) => Promise<readback>`, `studioExecutor(publishing, wiring)` runs the step on the pending row (no second row) and returns the readback, and the Writer stores `{ rerun: true, readback }` in the row's done record, or fails the row when the step is not done.
- Wave 2 review item 1: `insertComment` reuses a `done` `insert_comment` action of the same video and text after a `commentThreads.list` readback, so a publish retry or re-run never posts the comment twice (AC10c); it inserts again only when the readback finds nothing.
- Notified through `docs/IC1.md`: WS5a, WS5b, WS1, WS6a, W0b.
