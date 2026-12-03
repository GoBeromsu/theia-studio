# IC1 integration check (wave 2 integration)

Base: `main` at `848ae44`, which holds the IC1 review fixes and the six wave 2 workstreams (WS4a, WS4b, WS4c, WS5b, WS6b, WS7b). Integration branch: brief `docs/briefs/w2-integration.md`. The IC1 definition is in `docs/plan.md:528-538` and `docs/plan.md:664`.

Overall: **IC1 is met on the real cards.** `pnpm ic1` runs every IC1 acceptance criterion (AC) end to end on the integrated stack with the 16 real `cards/*/run.ts` and passes 26 of 26 checks. Earlier records (wave 1, stub cards) are kept below the wave 2 section.

## The IC1 command

```
$ pnpm ic1        # apps/server/ic1/run.ts, about 7 minutes on an M3 Max; run on commit 3c450ca
[ic1 01:20:05] AC4 rate limit PASS: metadata's first worker call was rate limited (fake script ic1): blocked -> ready -> running -> rate_limited -> running -> verifying -> done, waited 60000 ms inside attempt 1, which then passed; no extra attempt counted
PASS AC11: @alpha-edits registered, 3 videos with scores listed after 15 ms (limit 60000)
PASS AC12 scores: @alpha-edits as of 2026-11-14: alphaVid002 1.000, alphaVid003 0.902, alphaVid004 19.672 (bucket d7_plus, median 61,000), alphaVid001 pending, 2 shorts unscored: every value equals the hand-computed literal
PASS AC13: 3 API videos, 3 diagnosed (stages topic, none); manual input 500 impressions -> insufficient_data; 5,000 impressions at CTR 2.1% -> diagnosed at stage ctr, ctr_source manual
PASS AC30: preview 33 units / 1 search calls / 1000 left; 4 suggestions with evidence (featured, search), registered excluded, UCw0bFeatGamma0000000000 registered in one click; search.list 1
PASS AC1a: vid_01M7BT3SZH5BWPKSHRNBR6WFBX reached awaiting_approval in 130 s after the order with 0 owner writes (measured: 0 write requests naming A or its cards, 0 re-order/selection/owner-edit orders, 0 blocker decisions, 0 approvals, 0 answered confirmations, no draft-gate owner activity); draft gate opened_by timer; transcribe_language en
PASS real transcribe (fixture): mlx-community/whisper-large-v3-turbo@a4aaeec0 (C9 defaults) on the 60 s fixture with language en: 28 English cues, starting "Suddenly... An Eeyore? said pooh and eeyore and then suddenl"
PASS AC3: 14 card starts of vid_01M7BT3SZH5BWPKSHRNBR6WFBX on SSE; each began only after its order predecessors and data producers were done
PASS AC4 pass path: 14 done cards of vid_01M7BT3SZH5BWPKSHRNBR6WFBX: every current attempt passed, all machine-check rows pass, 6 with an LLM verify verdict pass (the rest are tool-only cards without a verify step)
PASS AC4 rate limit: metadata's first worker call was rate limited (fake script ic1): blocked -> ready -> running -> rate_limited -> running -> verifying -> done, waited 60000 ms inside attempt 1, which then passed; no extra attempt counted
PASS AC17: real runtime with cards/*/run.ts and the @studio/workers + @studio/workers-fake registries; settings picked work=fake verify=api-fake-verifier: null/null x5, fake/null x3, fake/api-fake-verifier x6; PUT /settings with verify = work = fake answered 400 invalid_settings; after PUT /settings work=api-fake-verifier verify=fake the thumbnail re-order ran on work api-fake-verifier, verify fake (passed), then settings were switched back
PASS AC2: apps/web e2e on the real server: ✓ 3 [ic1-chromium] › e2e/ic1.spec.ts:64:1 › AC2: the real board of the IC1 video draws 18 nodes, 22 order edges and 37 data edges (677ms); the rendered board of vid_01M7BT3SZH5BWPKSHRNBR6WFBX drew 18 nodes, 22 order edges and 37 data edges (artifacts/ic1/board-counts.json)
PASS AC29: apps/web e2e on the real server: ✓ 1 [ic1-chromium] › e2e/ic1.spec.ts:7:1 › AC29: real approval renders the complete bundle and serves its media (1.7s)
PASS AC11/AC30 screens: apps/web e2e on the real server: ✓ 2 [ic1-chromium] › e2e/ic1.spec.ts:44:1 › AC11/AC30: real insight channels and discovery quota preview load (1.1s)
PASS AC10e: decline: 1 delete_reupload confirmation (order ord_01M7BT7ZPF3GRG5XRN13JZBPF8), roles restored, re-order discarded, digest unchanged, 0 inserts; accept: 1 confirmation, 3 videos.insert and 3 videos.delete (long + 2 changed of 2 shorts); two noted metadata re-orders back to back each changed metadata's outputs, the second re-ran listing+metadata+review+shorts; videos.insert unchanged at 6
PASS AC7: 11 of the 12 literal rule 3 rows (9 re-orders, 4 selection slots; wrapup after approval), each re-ran exactly its row's cards minus publish and wrapup (A not approved yet) and minus the row's literal early cutoff (whose inputs all kept their sha256), the trigger's own output changed, with the row's confirmations; preflight, assemble, render, upload, listing, publish re-orders 409; re-order cut: assemble+audio+captions+cut+listing+motion+render+review+shorts+upload (1 confirmation; early cutoff transcript+thumbnail+metadata); re-order transcript: assemble+captions+listing+metadata+motion+render+review+shorts+thumbnail+transcript+upload (1 confirmation); re-order audio: assemble+audio+listing+render+review+shorts+upload (1 confirmation); re-order captions: assemble+captions+listing+render+review+shorts+upload (1 confirmation); re-order motion: assemble+listing+motion+render+review+shorts+upload (1 confirmation); re-order metadata: listing+metadata+review+shorts (0 confirmations); re-order thumbnail: listing+review+thumbnail (0 confirmations); re-order review: listing+render+review (0 confirmations); re-order shorts: shorts (1 confirmation); select captions.style: assemble+listing+render+review+shorts+upload (1 confirmation); select motion.seg.1: assemble+listing+render+review+shorts+upload (1 confirmation); select meta.title: listing (0 confirmations); select thumbnail.pick: listing (0 confirmations)
PASS AC19: 5 rounds of GETs kept started_at 2026-11-14T01:23:03.554Z; metadata re-order before the gate made 0 uploads, review re-ran, gate timer -> waiting -> timer-stopped -> counting -> timer -> open -> timer-stopped; timer restarted at 2026-11-14T01:23:04.178Z and opened by timer 6001 ms later
PASS AC4 three failures: vid_01M7BTC41YZ4VPR22FQP37WHM7 render failed machine checks 3 times (the IC1 steering row ic1.render_steered): attempts 1:failed 2:failed 3:needs_owner, card needs_owner, 0 uploads
PASS AC27: C and D: 0 videos.insert before the decision; bad value 400; machine_check decision 409; decision rows kept with target sha256; D "no" -> upload held with 0 uploads; C "yes" -> upload proceeds (checked under AC10c)
PASS AC10c: server stopped while C's upload (session https://fake.youtube.local/upload/session-26) was in flight, action stayed pending; after the restart recovery resumed it (1 resume request); exactly 1 videos.insert with sx-act_01M7BTFBSBPPZ3GYNJ6C2C81XP and 1 done action -> fk000000026 (private); C reached awaiting_approval
PASS AC1b: after approval all 16 cards of vid_01M7BT3SZH5BWPKSHRNBR6WFBX are done with output sha256s and passed attempts; every machine-check row passes, publish.pinned_comment (minor) "comment present, pin not confirmed by Studio": the comment was posted with 1 commentThreads.insert and read back with 4 commentThreads.list of fk000000024, yt.published reads present=true, pinned=null and the pin is an owner task (no StudioDriver in IC1); 6 cards also have a pass verify verdict JSON
PASS AC10c publish retry: publish attempts 1:failed 2:passed on one approval (attempt 1 steered to fail after it ran); 1 commentThreads.insert after approval and 1 insert_comment action (act_01M7BTFWN6YYD1D42RSVBNK2VS); 2 commentThreads.list readbacks booked to that action: the insert's, and attempt 2's before it reused the comment
PASS AC7 wrapup: re-order wrapup: wrapup (0 confirmations)
PASS AC8: request log artifacts/ic1/youtube-requests.jsonl: 0 setPrivacy(public) before approval (first public write at seq 308 > approval at 305), 0 studio actions, 1 insert_comment action (commentThreads.insert 50 units, commentThreads.list readback), 22 videos.delete before approval all with a delete_reupload ConfirmationToken
PASS AC9: meta.title changed after approval: digest b727f9ce0586 -> 6286fb18caf2, the old approval reads valid=false and the gate is ready (approve again), publish stale until approved again
PASS setPrivacy(public) refused without approval: no approval: setPrivacy(fk000000026 of C, public) without a token -> PublishGuardError approval_missing (private stays private); stale approval: A's ApprovalToken from before AC9 on fk000000024 -> PublishGuardError digest_mismatch (public stays public); 0 new request log lines and 0 publish_actions rows both times
PASS AC14: request log: 0 search.list before the owner pressed discover (seq 10), 1 after; search.list only with purpose discover (1); quota_ledger rows 334 = fake YouTube requests 334 = log lines 334
PASS AC10e/AC19 request log: videos.insert in the log: 28 = insert_video actions 28; insert_video actions per video R6WFBX:25 BT369C:3; B (gate/needs_owner) and D (held) none
27/27 passed; request log artifacts/ic1/youtube-requests.jsonl
```

What runs, in one process:
- The real server: `createRuntime` + `buildServer` on `127.0.0.1` with a free port, in the real runtime (not `STUDIO_RUNTIME=fake`).
- The engine with the 16 real `cards/*/run.ts` (WS4a, WS4b, WS4c; the stub kit is gone).
- The W0b fake worker adapters with deterministic answers: work adapter `fake`, verify adapter `api-fake-verifier` (4.5 rule 2). Every answer is in the work schema the real card sends (`work-<card>.json`; checked by `packages/workers-fake/test/adapter.test.ts`). The script `contracts/fixtures/workers/scripts/ic1.json` rate-limits metadata's first call and answers a prompt holding the re-order note "owner correction" with `work-<card>-noted.json` (`when_prompt`). A video folder may hold its own `fake-worker-script.json`: C and D get `ic1-video-c` and `ic1-video-d`.
- The real WS3 media tools (`STUDIO_TOOLS=real`), including mlx-whisper on the pinned C9 revision.
- The real publishing and insight services over the W0b fake YouTube replayer (`STUDIO_YOUTUBE=fake`).
- The web e2e (`pnpm --filter @studio/web test:e2e:ic1`) against that server while video A waits for approval.

The input is `contracts/fixtures/recording/ic1-60s.mp4` (60 s, LibriVox English speech; see its `README.md`). The orders set `transcribe_language: "en"`.

Output is under `artifacts/ic1/`, which is git-ignored:
- `youtube-requests.jsonl`: every fake YouTube request.
- `web-e2e.txt`
- `board-counts.json`: what the rendered board of A drew (AC2).
- `summary.json`
- `run/`: the database and video folders.

No real YouTube, Google or worker CLI call is made.

### Videos and what each one proves

- **A:** produced without owner input up to approval. It then takes re-orders and selections, and is approved, published and changed after approval.
- **B:** checks the draft gate timer. Render fails its machine checks 3 times.
- **C:** has a privacy blocker the owner answers "yes" to and a `machine_check` blocker. The server is stopped while C's upload is in flight.
- **D:** has a privacy blocker the owner answers "no" to.

### Steering on the real cards

The stub steering file `stub-steer.json` is gone (change 012 item 4). What takes its place:
- C and D: review's privacy findings come from scripted fake worker answers (`work-review-face.json`, `work-review-plate.json`) through the per-video scripts.
- `wrapCard` in `apps/server/ic1/run.ts` wraps four real runners, test-only. It is passed to `createSteeredRuntime(opts, wrapCard)` in `apps/server/src/runtime.ts`, not to the server's `createRuntime`, whose `RuntimeOptions` has no card wrapper; `createSteeredRuntime` refuses, before it opens the database, unless YouTube is the fake replayer (test in `apps/server/test/server.test.ts`):
  - render, for B: one failing major row `ic1.render_steered` on attempts 1-3. Render makes no worker call and the real media tools give no per-video failure.
  - review, for C: one `machine_check` blocker (`machine.loudness` on the proxy). Review raises `machine.*` blockers only from its own checks, which the upstream cards pass first (change 014 item 6). Review's own checks run on its output without it.
  - audio, on a re-order whose note says "owner correction": the denoise strength is stepped (low <-> medium) in its context, for run and machine checks alike. Audio makes no worker call and ignores the note, so without this its output would not change.
  - publish, for A (AC10c publish retry): one failing major row `ic1.publish_steered` on attempt 1, after the card ran and posted the pinned comment. Without a StudioDriver no Studio step can be handed to the owner in IC1, so this stands in for that failure; the engine runs publish again as attempt 2.
- Noted re-orders get the card's `work-<card>-noted.json` answer (`contracts/fixtures/workers/scripts/ic1.json`), now including wrapup (`work-wrapup-noted.json`). A note saying "second owner correction" gets metadata's `work-metadata-noted-2.json`, so a second noted metadata re-order right after the first changes the output again (AC10e).

## AC results (`pnpm ic1` on commit 3c450ca; the output above)

| AC | Result | Proof |
|---|---|---|
| AC1a | pass | A reaches `awaiting_approval` with 0 owner writes, measured, not assumed: 0 runner write requests naming A or its cards, and in the database 0 re-order/selection/owner-edit orders, 0 blocker decisions, 0 approvals, 0 answered confirmations and no draft-gate owner activity for A. The draft gate is opened by its timer; `transcribe_language` is `en` |
| AC1b | pass | Nothing is seeded on the fake channel. After approval all 16 cards are `done` with passed attempts and output sha256s, and every machine-check row passes. The pinned comment goes through the API (change 015): publish posts it with exactly 1 `commentThreads.insert` after approval (over both publish attempts, see AC10c publish retry) and reads it back with `commentThreads.list`; `publish.pinned_comment` (minor) passes with "comment present, pin not confirmed by Studio", `yt.published` reads present true, pinned null, and the Studio `pin_comment` task is an owner task (no StudioDriver in IC1, no `publish.studio.*` rows). The 6 worker cards also have a pass verify verdict JSON |
| AC2 | pass | The counts come from the rendered board: the web e2e counts the React Flow nodes and edges it drew for A (18 nodes, 22 order edges, 37 data edges after the toggle, no connectable handles) and writes them to `artifacts/ic1/board-counts.json`; the runner asserts those literals for A's id. `cards.json` is not read |
| AC3 | pass | Over SSE, each of the 14 card starts came only after its order predecessors and data producers were done |
| AC4 | pass | Pass path: every done card passed its checks. Rate limit: metadata goes `rate_limited` and waits 60 000 ms inside attempt 1, which then passes. Three failures: B's real render, wrapped by IC1 (`ic1.render_steered`), goes failed, failed, then `needs_owner`, with 0 uploads |
| AC7 | pass | Checked against the 12 rows of the plan 4.5 rule 3 table written out as literals in the runner (`RULE3_TABLE`), not against the engine's `rerunSet`. The early cutoff is a literal too (`EXPECTED_CUTOFF`): `re-order cut` -> transcript, thumbnail, metadata; every other row none. For every trigger the cards of the row that did not run again must equal that literal, the cards that ran again must equal the row minus the literal exactly (no card outside it), and each literal cut-off card must have kept the sha256 of every input role. Every re-order note says "owner correction", and on every row, wrapup included, the trigger's own output must change (the fake worker's noted answer; audio's denoise step). The confirmations must match the row's confirmation column. Observed: re-ordering cut keeps `transcript.raw` (the transcription of the source), so transcript, thumbnail and metadata keep every input and do not run; every other row ran its full literal set. 11 rows run before approval, where publish and wrapup are taken out of the expected set and must not run; the wrapup row runs after approval (`AC7 wrapup`). preflight, assemble, render, upload, listing and publish re-orders answer 409 |
| AC8 | pass | No `setPrivacy(public)` before approval (first public write at seq 308 > approval at 305); 0 Studio actions; 1 `insert_comment` action (`commentThreads.insert`, 50 units, purpose publish, with a `commentThreads.list` readback); all 22 `videos.delete` before approval carry a `delete_reupload` token |
| AC9 | pass | Changing `meta.title` after approval changes the digest. The old approval reads `valid=false`, the gate is `ready` again, and publish stays `stale` |
| AC10c | pass | C5 restart recovery. The server was stopped during C's upload with the session open and the action left `pending`. On restart, recovery resumed the session; there is exactly 1 `videos.insert` with the action's marker and 1 private video |
| AC10c publish retry | pass | The pinned comment is never posted twice. A's publish attempt 1 posts the comment and then fails (steered, `ic1.publish_steered`); the engine runs attempt 2 on the same approval. Attempts read `1:failed 2:passed`, attempt 1 has its output; after approval the request log has exactly 1 `commentThreads.insert`, there is exactly 1 `insert_comment` action (done), and exactly 2 `commentThreads.list` readbacks are booked to it: the insert's, and attempt 2's before it reused the comment |
| AC10e | pass | Captions re-order after upload. Decline: 1 `delete_reupload` confirmation, roles restored, re-order `discarded`, digest unchanged, 0 inserts. Accept: 1 confirmation, then 3 `videos.insert` and 3 `videos.delete` (long video + the 2 of 2 shorts that changed; the 60 s recording has 2 usable shorts candidates). Then two noted metadata re-orders back to back: the first changes metadata's outputs; the second ("second owner correction", another fake answer) changes them again and re-runs exactly listing, metadata, review and shorts (the metadata row before approval). Neither changes the `videos.insert` count |
| AC10e/AC19 request log | pass | `videos.insert` lines in the request log equal the `insert_video` actions exactly (28 = 28); B and D have no upload |
| AC11 | pass | `@alpha-edits` is registered and lists scored videos within 15 ms (limit 60 s); the web e2e loads the channels screen |
| AC12 (scores) | pass | Literal expected values for `@alpha-edits`, worked by hand from `contracts/fixtures/youtube/state.json` with the default settings: alphaVid004 1,200,000/61,000 = 19.672, alphaVid002 1.000, alphaVid003 55,000/61,000 = 0.902, all in `d7_plus` (no bucket reaches 5 videos, so they merge; median 61,000); alphaVid001 is under 7 days old and stays pending; the two shorts are not scored. The meta layer's clock starts at 2026-11-14T00:00Z (`insightNow` in `RuntimeOptions`), so the ages and the values are the same on every run. Patterns are IC3 |
| AC13 | pass | 3 API videos diagnosed. Manual input of 500 impressions gives `insufficient_data`; 5 000 impressions at 2.1 % CTR gives `diagnosed` at stage `ctr` with `ctr_source` `manual` |
| AC14 | pass | From the request log: 0 `search.list` before the owner pressed discover, 1 after; the ledger books `search.list` only with purpose `discover`; `quota_ledger` rows = fake YouTube requests = log lines (334) |
| AC17 | pass | Real runtime: cards are loaded from `cards/*/run.ts` and adapters from the `@studio/workers` + `@studio/workers-fake` registries. `PUT /settings` with the verify adapter equal to the work adapter answers 400 `invalid_settings` (4.5 rule 2, checked in `Engine.updateSettings`). A real switch through Settings with no code change: after `PUT /settings` work `api-fake-verifier`, verify `fake`, a thumbnail re-order on A runs and passes with `attempts.work_adapter` = `api-fake-verifier` and `verify_adapter` = `fake`; settings are then switched back |
| AC19 | pass | GETs leave `started_at` alone. A re-order before the gate makes 0 uploads; review re-runs; the gate goes waiting, then counting, then open; the timer restarts and opens 6 000 ms later by timer |
| AC27 | pass | 0 uploads before the decision. A bad value answers 400; a decision on C's `machine_check` blocker answers 409. Decisions are stored with the target sha256. D "no": upload `held` with 0 uploads. C "yes": the upload proceeds. The privacy blockers come from the real review card on scripted worker answers |
| AC29 | pass | The web e2e on the real server renders the full ApprovalBundle and serves its video and thumbnails through `/api/videos/:id/files/*` |
| AC30 | pass | The preview shows 33 units and 1 search call and makes no call. The confirmed run returns 4 suggestions with evidence, excludes registered channels, and registers one in one click; `search.list` calls = previewed calls |
| setPrivacy(public) refused | pass | Plan line 535, exercised directly through the publishing port: `setPrivacy(public)` on C's private upload with no token, and on A's video with A's ApprovalToken taken before AC9 changed the digest. Both are refused by PublishGuard (`approval_missing`, `digest_mismatch`) with 0 new request log lines, 0 new `publish_actions` rows and the privacy unchanged |
| transcribe | pass | `whisper-large-v3-turbo@a4aaeec0` (C9 defaults, one place: `@studio/contracts/transcribe-defaults`) on the fixture with `en`: 28 English cues |

## Suite results

On commit 3c450ca (later commits change documentation only):

```
$ pnpm gen && pnpm test                     -> exit 0
  gen:check OK, typecheck OK
  test:ts (vitest, contracts)        187 passed
  test:py (pytest, contracts/tests)   92 passed
  test:packages (pnpm -r test)       537 passed, 10 skipped
    web 14 | youtube 16 | workers 60 (+9 live skipped) | motion 7 (+1 skipped) | engine 52 | insight 56
    workers-fake 26 | publishing 88 | fake-server 58 | server 5
    cards 155: audio 11, captions 10, assemble 13, listing 5, cut 18, metadata 8, preflight 14, motion 8,
               publish 6, render 13, shorts 13, review 8, thumbnail 4, transcript 11, upload 8, wrapup 5
  test:media (pytest, tools/media)    37 passed, 14 skipped (this worktree has no untracked media/fixture-60s.mp4)
  total 853 passed, 24 skipped
$ pnpm -r build                             -> exit 0
$ pnpm ic1                                  -> exit 0, 27/27
```

## Wave 2 integration (`docs/briefs/w2-integration.md`)

- **Change requests:** the six wave 2 requests that shared number 012 are 012 (WS4a) to 017 (WS7b); every reference points at the new numbers. Statuses (accepted or partial with open items) are in each file. S6 spike files belong to WS4b.
- **`cards/wrapup` 5/5 failing:** the merged engine did not pass `CardContext.history` or `Settings.wrapup_note_path` (change 014 items 3-4). Both are applied (`2c5fb6f`, migration `0005_wrapup_note_path.sql`); 5/5 pass.
- **fake-server "world.json and the SSE scripts are up to date":** the world was built from stub role fixtures. With the fake worker answering the real cards' schemas, the role fixtures and the world are regenerated from the real cards (`8b6f34d`); 58/58 pass.
- **Render tolerance:** one definition, `renderDurationToleranceMs(fps)` = `int(1000 / fps) + 50` ms in `cards/preflight/ws4a-kit.ts`, fps from the render report (`renderReportToleranceMs`). Assemble (`assemble.proxy_duration`) and render (`render.duration`) use it; `RENDER_DURATION_TOLERANCE_MS = 100` is gone. Tests in `cards/render/run.test.ts` (30 fps -> 83 ms, 60 -> 66, 24 -> 91; +83 ms passes, +90 ms fails).
- **`pnpm ic1` hang:** not a hang. The real metadata card checks a localization into the other channel language, the fake answer had only `en`, so metadata went `needs_owner` and the runner waited out its 600 s timeouts check after check. Every defect found on the way to 26/26:
  - fake worker answers in the real cards' work schemas, plus a `ko` localization for metadata (`86cfc72`);
  - shorts: a 60 s recording has 2 usable `edl.base` shorts candidates, fewer than `Settings.shorts_count` 3; the card made windows in score order and `shorts.timing` failed. It now makes one window per usable candidate, in time order, and `shorts.count` passes at `min(count, usable)` (`76ab8fd`, test in `cards/shorts/run.test.ts`);
  - media tools reused a `.done` run whose input file had been rewritten at the same path: assemble's re-run after a cut re-order rendered the new `edl-resolved.json` into the old proxy (57 121 ms against 57 538 ms). A `.done` marker was then reused only when it was newer than every file its input names (`fbc6e65`); the wave 2 review replaced that mtime rule with a sha256 per input file (below);
  - IC1 steering on the real cards (above) and the pinned comment through the API (AC1b, AC8).
- **Root `pnpm test`:** runs `gen:check`, typecheck, the contract tests, `pnpm -r test` and the `tools/media` suite, about 2 minutes.
- **Captions picker e2e:** the real captions card renders each style over a frame of the proxy (`cards/captions/previews/<id>/frame/*.jpg`), so the screen shows images, not the stub's JSON overlay. The spec checks three distinct decodable images at the per-style URLs; the fake server serves a `STUDIO_TOOLS=fixture` placeholder image as a PNG coloured by its content (`7c7aebe`).
- **`tools/media` tool list:** C9 `ToolName` gained `motion-render` (change 013), which runs in `tools/motion`, not `studio-tool`; the pytest knows that list.

Deviations, stated plainly:
- AC7's cut row runs 10 of its 13 pre-approval cards: transcript, thumbnail and metadata are stopped by the early cutoff because `transcript.raw` does not change. The stubs used to change `transcript.raw` on any cut note. The runner now accepts a cutoff only for a card whose every input kept its sha256, and still demands the exact set; every other row ran its full literal set.
- IC1 wraps three real runners (render for B, review for C, audio on a noted re-order) inside `apps/server/ic1`; no card reads anything from IC1. The wave 2 review added a fourth, publish for A (AC10c publish retry).
- Change 014: the thumbnail payload no longer has `frame_source`; with `source.recording` always an input the title-card fallback is gone.

## Wave 2 review fixes (`docs/briefs/w2-review-fixes.md`)

- **Pinned comment posted once (AC10c):** `PublishWrite.insertComment` (`packages/publishing/src/writes.ts`) first looks for a `done` `insert_comment` action of the same video, YouTube video and text (`PublishActions.doneComment`), reads it back with `commentThreads.list` (booked to that action) and returns its comment id; only when the readback finds nothing does it insert again. Tests: `packages/publishing/studio/publish-card.test.ts` runs the publish card over the real publishing service twice, and once stopped at a Studio step handed to the owner and then retried; each asserts 1 `commentThreads.insert` in the fake YouTube log and 1 `insert_comment` row. `packages/publishing/test/recovery.test.ts` covers the reuse after a restart, the re-insert when the comment is gone, and other text. `pnpm ic1` checks a publish retry as `AC10c publish retry`.
- **AC7 literal cutoff:** `EXPECTED_CUTOFF` in `apps/server/ic1/run.ts` replaces the cutoff the runner used to compute from changed sha256s and the C11 manifest; see the AC7 row above.
- **Trigger output on every row:** the exemption for one-card rows is gone; wrapup's noted re-order gets its own fake answer (`work-wrapup-noted.json`), and `AC7 wrapup` checks its output changed.
- **Media tool reuse by content:** the engine adds `inputs` (path and sha256 of every file the input names, outputs excluded) to the tool's `.done` marker after a run (`contracts/schemas/tool-done.schema.json`) and reuses a run only when every hash still matches; a marker without `inputs` is not reused. The mtime rule is gone. Test `packages/engine/test/media-tools.test.ts`: touched with unchanged content is reused (the marker is not rewritten); rewritten at the same path with the same mtime is not reused (the tool runs and refuses the changed spec).
- **Shorts windows:** `scoredWindows` skips a candidate that overlaps a window already taken on the edited timeline, as the re-order branch does. Test in `cards/shorts/run.test.ts` (an overlapping top candidate removes the two it covers; the run and `windowTarget` agree).
- **Recovered Studio step:** `studioExecutor(publishing, wiring)` returns the Studio readback and the Writer stores it in the row's done record (`{ rerun: true, readback }`); a step that fails in recovery fails its row. The tests in `recovery.test.ts` are renamed for what they check now.
- **Card wrapper test-only:** `RuntimeOptions.wrapCard` is gone; see "Steering on the real cards".

What item 8 asked, checked:
- **Did `driver.run` in recovery write a second `publish_actions` row?** Yes. `studioExecutor` ran the card-facing `publishingStudioDriver`, whose recorder began a new `studio_*` row for the script, while the Writer closed the pending row with `{ rerun: true }`: two rows for one step. Fixed: the recovery driver's recorder hands the driver the pending row's id and begins no row. Tests in `packages/publishing/studio/port.test.ts` run recovery on the fake Studio: one row, done with the Studio readback; on a failing script, one row, failed.
- **Does a second noted re-order of the same card still change its output?** Each card has one noted fake answer, so a second re-order with the same correction gets the same answer; its output changes only if its inputs changed in between. Before this fix IC1 never re-ordered one card twice back to back: AC7's captions and metadata re-orders come after AC10e's, but AC7's transcript row re-runs both on their plain answers in between. AC10e now re-orders metadata twice back to back, the second with another correction ("second owner correction", `work-metadata-noted-2.json`), and checks that each changes metadata's outputs and that the second re-runs exactly listing, metadata, review and shorts. A second re-order with an identical correction is not checked by the runner.

### Plan deviations

- **AC7 cut row:** the literal cutoff is transcript, thumbnail and metadata. This does not contradict plan 4.5 rule 3: its cut row reads "every card but preflight, stopping where a role's sha256 is unchanged" (`preflight를 뺀 전부(역할 sha256이 같은 곳에서 멈춤)`), and the three cards keep every input sha256 because a cut re-order keeps `transcript.raw`. Every other row has no cutoff and runs its full literal set, as the table lists it. Whether a cut re-order should re-transcribe stays open for IC2 (below).
- **Brief item 7, not the plan:** the brief allowed "reject unless the runtime is fake". `pnpm ic1` runs the real runtime (real cards and tools) with steered cards, so `createSteeredRuntime` refuses unless YouTube is the fake replayer instead.

## Open for IC2

What IC2 must cover:
- **AC7 and AC10e with a real worker:** answers vary per call, so a re-order changes outputs without IC1's "owner correction" answers; check that the early cutoff and the upload dedupe still keep re-uploads to the changed files (plan line 363).
- **The cut row of the rule 3 table:** with the real cut card a cut re-order never changes `transcript.raw`, so transcript, thumbnail and metadata do not run again. Either the table row is right only for a re-transcription, or cut should re-transcribe on a note; decide and update plan 4.5 rule 3 or the card.
- **Audio re-order notes:** audio makes no worker call and ignores the note; IC1 steps the denoise strength to stand in. A real path from note to audio settings is open.
- **Render failure trigger (scenario B):** IC1 adds a steered row. IC2 needs a real trigger, e.g. an out-of-target `loudness-measure` result (change 012 item 4).
- **`machine_check` blockers (scenario C):** review raises them only when an upstream card let a bad value through; IC1 adds one. IC2 needs a review input that breaks a review-only check, or the decision that the steered blocker stays.
- **Pinning the comment:** posted through `commentThreads.insert`; the pin is a Studio action (S4) handed to the owner in IC1 (no StudioDriver). IC3 verifies the Studio selectors.
- **Shorts 9:16** (change 013 item 6) and **translated thumbnails** (change 014 gap, change 015 item 5 `LangFile.path`).
- **Short recordings:** a 60 s recording gives 2 usable shorts candidates, fewer than `shorts_count` 3; the shorts card now makes fewer windows. Check the count the owner expects on real recordings.

What a real worker run is likely to break:
- **Metadata localization:** the card requires the other channel language (`ko` for an `en` video); a worker that answers one language sends metadata to `needs_owner` (the IC1 "hang").
- **Transcript corrections:** a correction to a cue that does not exist, that changes nothing, or that edits more than 50 % of a cue is rejected and fails the minor `transcript.worker_answer` row.
- **Shorts re-order windows:** new windows must be 5-180 s inside the edited timeline and must not overlap; otherwise the card fills from `edl.base` candidates.
- **Strict-mode schemas:** every work schema passes the fake's strict-mode check, but the real Codex and Claude adapters (change 008) have not run these card schemas yet.

Still open from wave 1:
- **Codex `shell` option** (change 008 item 2, A or B): decided at IC2. Plan 4.5 rule 8 is unchanged.
- **`studio-worker` OS user fallback:** still provisional in C3.
- **`HF_TOKEN` supply:** the real transcribe used the local Hugging Face cache.
- **BGM mixing:** IC1 orders use `bgm: null`.
- **Changing the transcribe language of an existing video:** the language is set once at `POST /videos`, and re-orders keep it.
- **Blocker ids are content-addressed** (C1: card, scope, rule, target sha256). Two videos with the same bytes and the same blocker share an id, and `POST /blockers/:id/decision` resolves to one of them. The IC1 run uses two different rules for C and D.
- **`search.list` pricing:** the fake YouTube logs it at 100 shared units (`QUOTA_UNITS`). WS5a's ledger and insight book it as 1 unit of the separate search bucket. The ledger rows and requests match (AC14), but the `units` field of the request log does not match the ledger.
- **14 WS3 media tests skip** without the untracked `media/fixture-60s.mp4`, which `pnpm test` now runs.
- **AC12 patterns:** IC3. **AC1c:** IC3.

# Earlier records (wave 1, stub cards)

## IC1 review fixes (`docs/briefs/ic1-review-fixes.md`)

- **AC1b seeding removed:** `run.ts` no longer calls `fake.pinComment`. AC1b asserts the true state of `publish.pinned_comment` (minor, Studio action pending) and the absent comment in `yt.published`.
- **`setPrivacy(public)` without approval:** its own result line, no token and stale token after AC9.
- **AC7:** literal 12-row table, set equality including downstream cards, confirmations per row. The stubs now make every noted re-order change output: cut (first raw segment and first removed range), transcript (first cue), audio (+0.5 LU inside the ±1 LU check), motion (first overlay moves), review (media rows), shorts (first clip window starts 1 s later and is rendered and uploaded again), worker cards (first item and summary). The stub suite checks this per card. Running it exposed a runner defect: `otherCandidate` treated the first candidate as current when nothing was selected, so the `captions.style` "change" picked the style already in effect (`cs_clean`) and render made the same bytes. It now reads the default the current attempt took (`defaults_taken`). A second runner race was fixed: `settle` could see an upload `held` for a confirmation opened between its two reads.
- **`bucketBoundsDays`:** `readConfig` rejects non-ascending bounds again (`checkBucketBounds`) and `PUT /settings` answers 400 `invalid_settings` for them; tests in `score.test.ts` and `engine/test/ic1.test.ts`.
- **Render tolerance:** `renderDurationToleranceMs(fps)` = `int(1000/fps) + 50` ms (as `tools/media` render), fps from the render report. `contracts/fixtures/server/world.json` was regenerated for the new check detail text.
- **Runner minors:** measured AC1a owner writes, strict insert equality, the C5 restatement dropped, AC17 rejection and switch, literal AC12 scores, AC2 from the rendered board, bounded AC1b wait.
- **Upload dedupe:** reuse needs the same card and request (file and meta, so the shorts window), a `videos.list` readback that still finds the video, and no `delete_video` row of any status naming it. Tests in `recovery.test.ts`.
- **Confirmation order id:** `Guard.requestConfirmation` refuses a `delete_reupload` without `orderId`; the engine (the only caller) passes it. Test in `guard.test.ts`.

Deviations, stated plainly:
- `cards/render/run.ts` and `cards/assemble/run.ts` were edited (one line each, to call the new tolerance function from `cards/stub-kit.ts`), although the brief keeps `cards/*/` off limits; the tolerance cannot change without them.
- AC17's rule is "verify adapter differs from work adapter" by id. The adapter ids carry no family field, so `fake` and `api-fake-verifier` count as different.

## Fixes made for IC1 (first pass)

- **Change requests:** renumbered to 003-011 and applied (statuses are in each file).
  - Ownership: spike S4 belongs to WS5a and S5 to WS7a.
- **Server:**
  - Wires `PublishingPortFactory`, the publishing and insight services, both worker packages and the media tools in fake and real runtime.
  - Calls `recoverPending()` before `engine.start()`.
  - Fake YouTube is metered through the publishing ledger, so every request is booked once.
- **Engine:**
  - A card starts only when every data ancestor is done.
  - Before this, shorts ran on the old `video.final` right after a captions change. It then ran again after render and uploaded a short twice. Engine test: `rerun.test.ts`.
- **Publishing:**
  - An upload of bytes already uploaded and not deleted returns that video.
  - Before this, a card that ran again after recovery had finished its upload made a second upload. Publishing test: `recovery.test.ts`.
- **Stubs:**
  - Motion writes a real overlay PNG.
  - Render checks use the tool's duration tolerance.
  - A second fake adapter id verifies.
  - A re-order note changes what a stub produces: the worker's first item, and captions' first cue, as a real caption fix would.
  - Thumbnails are PNG (YouTube does not take SVG thumbnails, and browsers did not decode the old ones).
- **Web:**
  - Relative `/api`, proxied in dev only (`STUDIO_API_URL` is required for serve and preview, not for build).
  - The e2e runs on `packages/fake-server`.
  - The IC1 e2e project runs against the real server.
  - Approval check rows are keyed by position.
- **Insight:** tests run on the W0b fake YouTube.
