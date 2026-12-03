# IC3 (real channel, private upload, stops at the approval screen)

Brief: `docs/briefs/ic3-prep.md`. IC3 definition: `docs/plan.md:666` (plan section 9, step 4).

Overall: **FAIL**. Run on `fe5c737` at 2026-11-15T17:01:49.254Z.

Resumed run: work dir `artifacts/ic3/run-3-review-timeout`, video `vid_01M7DPZ5E200FXYE3JMH5Z5611` (uploading at the resume, ordered 2026-11-14T19:01:25.570Z); no new order, the original before snapshot.

## Command

```
$ pnpm ic3 --resume ~/orca/youtube-agent-studio/artifacts/ic3/run-3-review-timeout --lang ko --timeout 12h
```

`pnpm ic3` (apps/server/ic3/run.ts): preflight, source preparation, the real server in this process with `STUDIO_IC3=1` (the publishing gate refuses approval and every post-approval action), a channel snapshot, one order with `--lang` and the server's default order settings, a wait for `awaiting_approval` that prints every card state change and every question for the owner with the web link (the runner answers nothing), a second snapshot, the checks below, `artifacts/ic3/summary.json` and this file.

## Preflight

| Check | Result | Detail |
|---|---|---|
| bstack | PASS | no enabled bstack plugin in 2 settings source(s) read (claude-cli --settings (packages/workers/src/claude-cli.ts claudeSettings), ~/.claude/settings.json); switched off: ~/.claude/settings.json enabledPlugins["bstack@bstack"] = false |
| keychain | PASS | keychain item service=youtube-agent-studio account=youtube-oauth exists (presence only, secret not read by this check) |
| scopes | PASS | youtube.force-ssl present; granted scopes: youtube.force-ssl yt-analytics.readonly |
| scopes | PASS | yt-analytics.readonly present |
| tools | PASS | ffmpeg version 9.0.2; ffprobe version 9.0.2 |
| recording | PASS | video file artifacts/ic3/run-3-review-timeout/data/vid_01M7DPZ5E200FXYE3JMH5Z5611/blobs/2c04c8ea379f5e6defffb31c1a9ad4499af217fecfdd3a1980086ff6879574e5.mp4: sha256 2c04c8ea379f5e6defffb31c1a9ad4499af217fecfdd3a1980086ff6879574e5, 457.3 s |

## Source

- Recording: `~/Desktop/2026-11-12 2026-11-12 NVIDIA — people rivals two axes.excalidraw - Ataraxia - Obsidian 1.15.1.cleanshotvideo` (CleanShot folder)
- Ordered file: `artifacts/ic3/run/source/ic3-source.mp4`, sha256 `2c04c8ea379f5e6defffb31c1a9ad4499af217fecfdd3a1980086ff6879574e5`, 457.3 s
- Voice: video.mov#1 aac 1 ch: speech in 82% of 300 s (chosen by speech activity)
- Audio streams scored by speech activity (share of 1 s windows above the speech level): video.mov#1 aac 1 ch: speech in 82% of 300 s; video.mov#2 aac 1 ch: speech in 1% of 300 s
- Camera/screen sync: metadata 0 ms (whole-second creation times); audio cross-correlation not measured (a file has no audio); --offset-ms -442; durations differ by 290 ms; applied -442 ms (--offset-ms), positive = camera started later
- ffmpeg: `ffmpeg -hide_banner -loglevel error -y -i <recording>/files/video.mov -ss 0.442 -i <recording>/files/camera.mov -filter_complex [0:v]scale=2560:-2,fps=49,setsar=1[screen];[1:v]scale=564:-2,fps=49,setsar=1[cam];[screen][cam]overlay=main_w-overlay_w-52:main_h-overlay_h-52:eof_action=pass[v];[0:1]aresample=48000:async=1:first_pts=0[a] -map [v] -map [a] -c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p -c:a aac -b:a 192k -ar 48000 -shortest -movflags +faststart -map_metadata -1 <work>/source/ic3-source.mp4`, 147.5 s

## Timeline

Video `vid_01M7DPZ5E200FXYE3JMH5Z5611`, web http://127.0.0.1:5175/board/vid_01M7DPZ5E200FXYE3JMH5Z5611. Settings: `{"order":{"bgm":null,"denoise_strength":"medium","loudness_target_lufs":-14},"work_adapter":"claude-cli","verify_adapter":"codex-cli","draft_gate_timeout_ms":7200000}`.

| t (s) | Event |
|---|---|
| 6 | snapshot before (original, 2026-11-14T19:01:21.278Z): 277 uploads (256 public), statistics {"viewCount":"61965","subscriberCount":"146","hiddenSubscriberCount":false,"videoCount":"254"} |
| 6 | resumed vid_01M7DPZ5E200FXYE3JMH5Z5611 (uploading; lang ko, work claude-cli, verify codex-cli, draft gate 7200 s); blockers http://127.0.0.1:5175/blockers/vid_01M7DPZ5E200FXYE3JMH5Z5611, board http://127.0.0.1:5175/board/vid_01M7DPZ5E200FXYE3JMH5Z5611; the runner answers nothing |
| 6 | preflight: new -> done |
| 6 | cut: new -> done |
| 6 | transcript: new -> done |
| 6 | audio: new -> done |
| 6 | captions: new -> done |
| 6 | motion: new -> done |
| 6 | thumbnail: new -> done |
| 6 | metadata: new -> done |
| 6 | assemble: new -> done |
| 6 | review: new -> done |
| 6 | render: new -> done |
| 6 | upload: new -> done |
| 6 | listing: new -> needs_owner |
| 6 | listing needs the owner: see http://127.0.0.1:5175/board/vid_01M7DPZ5E200FXYE3JMH5Z5611; the runner keeps waiting |
| 6 | shorts: new -> done |
| 16 | listing: needs_owner -> running |
| 24 | video uploading -> awaiting_approval |
| 24 | listing: running -> done |
| 24 | awaiting_approval after 18 s; approval screen http://127.0.0.1:5175/approval/vid_01M7DPZ5E200FXYE3JMH5Z5611 (look, do not approve: the gate refuses it in IC3 mode) |
| 24 | writes quiesced: writes closed and engine stopped before the after snapshot; in flight: 0, settled in 0.0 s: none; still running: none |
| 32 | snapshot after: 281 uploads, 7 difference(s) |

## Checks

| Check | Result | Proof |
|---|---|---|
| writes quiesced | PASS | writes closed and engine stopped before the after snapshot; in flight: 0, settled in 0.0 s: none; still running: none |
| AC8 | FAIL | the work dir has no ic3-run.json (a run from before the logs were kept across resumes): the requests before the resume cannot be audited; uploaded video(s) not private in the after snapshot: kO1TVecrQ10=public |
| AC1c | FAIL | 2 of 7 difference(s) without a publish_actions row: upload kO1TVecrQ10 added (public); upload S5yXZIJAbIg removed |
| AC14/AC30 | PASS | quota_ledger rows 27 = API requests 27 method by method (captions.list 3, captions.update 1, channels.list 2, playlistItems.list 12, thumbnails.set 1, videos.list 7, videos.update 1); search.list 0 (the owner did not press discover); 2 OAuth request(s) are not Data/Analytics API calls and have no ledger row |
| AC1a | PASS | the video reached awaiting_approval 18 s after the resume with no owner input from the runner (it answers no question and presses nothing) |
| AC1b | PASS | 14 of 16 cards done with output sha256s and machine-check JSON (6 with a verify verdict JSON); publish blocked, wrapup blocked: they run only after approval, which IC3 never gives |
| time and calls | PASS | awaiting_approval 18 s after the resume; 0 worker calls (0 live, 0 cached; order counter 20): none; adapters - |

Time to awaiting_approval: 18 s. Worker calls: 0 (0 live, 0 cached).

| Card | Work calls | Verify calls | Adapters |
|---|---|---|---|

Snapshots: `artifacts/ic3/run-3-review-timeout/snapshot-before.json`, `artifacts/ic3/run-3-review-timeout/snapshot-after.json`, diff `artifacts/ic3/run-3-review-timeout/snapshot-diff.json` (7 difference(s)).

## What the owner judges by hand

- **AC18**: the private video's quality against the current bstack result for the same recording (cut and flow, motion graphics, captions, audio). The owner watches the private upload in Studio; the runner records nothing for this.
- **AC12**: whether the common patterns and hook slots of the reference outliers are useful (the insight screen). Deferred if Q7 moved it after IC3.
- The approval screen: the owner looks at the bundle and does **not** press approve. With `STUDIO_IC3=1` the server would refuse it anyway (409 `gate_locked`).

## Resume and owner decisions

When a card ends `needs_owner` with hard blockers (run 3: review, 7 blockers), the owner answers each one yes or no on the blockers page (`/blockers/<video>`, or `POST /blockers/:id/decision` with the header `X-Studio-Client: web`, which the server requires on every write). The runner prints that link and answers nothing; it never writes a decision.

- Once every hard blocker of the card's last attempt has a decision and all of them are **yes**, the engine moves the card `needs_owner -> ready` (trigger `owner_decided`) for **one** more attempt; the order is reopened if it had ended. That attempt receives the decisions (`CardContext.decisions`). Review treats a finding the owner accepted (same blocker id: card, scope, rule and the target's sha256) as accepted, not as a blocker, and its prompt carries the decisions. A finding not answered before (a new blocker) still holds upload, listing and shorts.
- A **no** keeps the card in `needs_owner`; the note is stored with the decision and shown with the blocker. Changing it to yes resumes the card. A card whose attempts ended on a machine check gets no extra attempt from decisions.
- The extra attempt counts as the last one (attempt limit 3): if it fails again, the card goes back to `needs_owner` with that attempt's blockers.
- Decisions only resume a card whose blockers are the reason it stopped. If the attempts also failed on quality rows (run 3: review's media and text passes), the extra attempt can fail on those again.

`pnpm ic3 --resume <work dir> [--fake]` reopens a stopped run instead of starting a new video: the work dir's `studio.db` (video, cards, attempts, decisions), the card outputs and the original `snapshot-before.json`. It runs the preflight on the stored source, starts the server and the web UI, prints the blockers link and waits with the normal timeout; the after snapshot and every check (AC1a/b/c, AC8, AC14/30, writes quiesced) run as in a fresh run against the original before snapshot, and the request and worker logs are appended to, not deleted: AC8's write audit covers the whole run (the requests logged from the original start through the resume). AC14 still compares this process's requests with the quota rows booked since the resume, and `time and calls` counts from the resume. A fresh run and a resume hold the work dir's `ic3.lock` (the runner's pid) while they run: a second runner on the same work dir is refused before it deletes anything, and a stale lock (dead pid) is taken over with a message. It refuses, before starting anything, a work dir without `studio.db` or `snapshot-before.json`, a video already past `awaiting_approval`, a `--fake` work dir resumed without `--fake` (or the reverse), and a fake run whose fake channel already took a write (the fake channel does not persist).

## Open items

- AC1b counts the 14 cards that run before approval; `publish` and `wrapup` run only after approval, which IC3 never gives, so their outputs are checked only by IC1/IC2 (fake replayer).
- AC10a, AC10b, AC28 and the after-approval path of AC8 are not checked on the real channel (plan section 9 step 4); IC2 covers them on the fake replayer.

