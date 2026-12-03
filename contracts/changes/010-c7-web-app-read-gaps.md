# 010 c7-web-app-read-gaps

- Requested by: WS6a
- Contract(s): C7 `routes.json`, `schemas/api/engine.schema.json`, `schemas/api/publishing.schema.json`, `schemas/api/insight.schema.json`
- Affected workstreams: W0a, WS1, WS5a, WS7a, W0b (fake server), WS6a, WS6b
- Provisional contract settled: none

## Reason

Building the wave-1 screens on C7 alone left three gaps. Each is handled on screen today in a limited way, described below.

1. **No way to fetch a card's media file.** `ApprovalBundle.final_video.path`, `thumbnails[].path` and `Candidate.preview_path` are `RelPath`s under the video's data folder, but no C7 route serves them. The approval screen (AC29) can only show the final video and thumbnails as path + sha256 + duration instead of a player and images. WS6b's caption-style and motion pickers (AC22, AC23 "미리보기") hit the same gap.
2. **No confirmation list.** Only `GET /confirmations/:id` exists. The confirm screen learns ids from SSE `confirmation.created`, so after a page reload or on a second browser a pending `delete_reupload` or `auto_dub_change` confirmation drops off the list until it is opened by direct link `/confirm/<id>`.
3. **No manual CTR entry (AC13).** When S5 finds that impressions/CTR are not available from the API, AC13 asks for a "수동 입력" field in the CTR stage. The screen shows that field and compares the value to the spec line 119 baseline (CTR 5 %) in the browser, but no route stores it, so the value is lost on reload and does not reach `diagnosis_findings` or `owner_defaults`. The baselines (CTR 5 %, 30 s drop-off 50 %), which spec line 119 says should be settings, are not in `Settings` either.

## Proposed change

1. `GET /videos/:id/files/*path` (owner WS1, `packages/engine/routes`): streams the file at `<data_root>/<video_id>/<path>` with its content type and `Range` support. 400 if `path` is not a `RelPath`, 404 if the file or video is missing. No request body; `owner_activity: false`.
2. `GET /videos/:id/confirmations` (owner WS5a, `packages/publishing/routes`): response `ConfirmationList = { confirmations: Confirmation[] }`, newest first, with optional query `status` (`pending | accepted | declined`). 404 if the video is missing.
3. `PUT /insight/my-videos/:youtube_video_id/manual-ctr` (owner WS7a, `packages/insight/routes`): request `{ ctr: number (0..1), impressions?: integer >= 0 }`, response `MyVideoStats` with `ctr` (and `impressions`) set from the manual value and the diagnosis re-run. 400 on schema failure, 404 if the video is unknown. `MyVideoStats` gains `ctr_source: "api" | "manual" | null`.
4. `Settings` and `SettingsPatch` gain `diagnosis_baselines: { ctr: number (0..1, default 0.05), retention_30s: number (0..1, default 0.5) }` (migration 0003 seeds the defaults).

## Compatibility

- WS1, WS5a, WS7a add the routes; W0b adds them to `packages/fake-server`.
- WS6a then shows a `<video>` player and thumbnail images through route 1, seeds the confirm list from route 2, stores the manual CTR through route 3 and reads the chart baselines from setting 4 instead of the spec constants.
- Nothing is removed, so no current caller breaks.

## Status

Accepted. Applied in `7c492c7` (routes and schemas) and `30fe54e` (migration 0003 `my_video_stats.ctr_source`); implemented by WS1 `0bde28c` (files route with Range), WS5a `cbf16ca` (confirmations list), WS7a `97cc3c5` (manual CTR) and the web app `1d0f773`.

- Notified: WS1, WS5a, WS7a, WS6a.
