# 009 insight-ws7a-s5

- Requested by: WS7a, from spike S5 (`contracts/spikes/S5.md`) and the WS7a build
- Contract(s):
  - C7 `Settings` / `SettingsPatch` in `schemas/api/engine.schema.json`; C4 new migration (settings seed)
  - C7 `routes.json` and `schemas/api/insight.schema.json` (`MyVideoStats`, new request bodies)
  - C4 `db/migrations/0001_init.sql` writer note of `quota_ledger`
  - C8 in-process event `insight.diagnosis_ready` (no type in `contracts/src` yet)
  - C12 `AnalyticsMetric` in `contracts/src/youtube.ts` (deferred part of S5)
- Affected workstreams: WS1 (settings route, server wiring, owner_defaults on diagnosis), WS5a (quota ledger,
  Google `YouTubeRead`), WS6a (settings and insight screens), WS7b (routes it needs), W0b (fake server, fixtures)
- Provisional contract settled: none

## Reason

1. **Discovery cap counts the wrong thing.** S5 section 2: `search.list` has its own 100 calls/day bucket and costs
   1 per call and 0 shared units. The plan cap is "5 discover calls per day"; the seed `discover_daily_quota_units`
   = 1000 never binds in either unit (S5 section 3). `packages/insight` counts the existing key in search calls.
2. **The insight numbers are not settings.** Plan section 3 says the outlier numbers (60, 5, 3.0, bucket bounds) and
   the diagnosis thresholds (5.0 %, 50 %, 1,000, 72 h) are settings, but `Settings` has none of them.
   `packages/insight` takes them as `createInsight({ config })` (`src/config.ts`, defaults = plan values).
3. **`quota_ledger` has one writer (WS5a), but insight must record its own reads.** `contracts/src/youtube.ts` says
   "callers record them in quota_ledger"; the purposes `insight` and `discover` exist in the CHECK; AC14 needs the
   ledger to equal the call count. `packages/insight` records every request through a `QuotaLedger` port
   (`src/quota.ts`: `record(entry, at)`, `unitsOn(day, {method?, purpose?})`) that the server must wire to a
   ledger implementation. Today no package provides one.
4. **Routes the plan needs are missing from `routes.json`:**
   - manual input of impressions/CTR (AC13 "수동 입력" when S5 finds Analytics cannot return them);
   - a trigger for the my-video Analytics refresh (job kind `analytics` exists, no route starts it);
   - removing an item from a folder (plan section 3 "넣고 뺀다");
   - re-collecting a registered channel.
5. **`MyVideoStats` cannot say why there is no diagnosis** (waiting 72 h, insufficient data under 1,000 impressions,
   manual input needed). AC13 requires the screen to show "데이터 부족" and the manual-input field.
6. **`insight.diagnosis_ready` has no contract type.** WS1 must subscribe to it; WS7a exports it from
   `@studio/insight` for now (`DiagnosisReadyEvent`, `Insight.onDiagnosisReady`).
7. **(Deferred, S5 section 4)** `reports.query` documents no thumbnail impressions/CTR metric; they exist only in
   Reporting API reach reports. `AnalyticsMetric` names `impressions` and `impressionsClickThroughRate` that
   `reports.query` does not have. To be decided after the re-consent with `yt-analytics.readonly`.

## Proposed change

1. Settings (new migration `0003_insight_settings.sql`, `Settings` + `SettingsPatch`):
   - remove `discover_daily_quota_units`; add `discover_daily_search_calls` integer 0..100, seed 5;
     `DiscoverResult.quota.estimated_units` / `remaining_today` described as search calls (rename to
     `estimated_search_calls` / `remaining_search_calls_today`).
   - add `insight` object: `outlier {sample_size: 60, bucket_bounds_days: [7,30,90,365], min_bucket_size: 5,
     threshold: 3.0, shorts_max_duration_ms: 180000}`, `diagnosis {ctr_min: 0.05, dropoff_30s_max: 0.5,
     min_impressions: 1000, wait_hours: 72}`, `discover {queries_per_run: 3, enrich_max: 10}`.
2. C4 `quota_ledger`: writers WS5a (purposes publish, readback, privacy_watch) and WS7a (purposes insight,
   discover). Alternatively WS5a exports a `QuotaLedger` implementation from `@studio/publishing` with the shape
   in reason 3; then the writer note stays WS5a and the server passes it to `createInsight`.
3. `routes.json` (owner WS7a, module `packages/insight/routes`):
   - `PUT /insight/my-videos/:youtube_video_id/manual-stats`, request `ManualStats {impressions: integer >= 0,
     ctr: number 0..1}`, response `MyVideoStats`, errors 400 (body), 404 (no stats for the video).
   - `POST /insight/my-videos/refresh`, request null, response `InsightJob`.
   - `DELETE /insight/folders/:id/items`, request `FolderItem`, response `Folder`, errors 400, 404.
   - `POST /insight/channels/:id/refresh`, request null, response `InsightJob`, error 404.
4. `MyVideoStats`: add `diagnosis_status` enum `waiting | manual_input | insufficient_data | diagnosed` and
   `diagnosis_stage` (`ctr | retention_30s | topic | null`).
5. `contracts/src` (C8): `export interface DiagnosisReadyEvent { youtube_video_id: YouTubeVideoId; video_id:
   VideoId | null; findings: DiagnosisFinding[] }` and `export type DiagnosisReadyListener = (event:
   DiagnosisReadyEvent) => void | Promise<void>`; WS7a then imports them instead of declaring them.
6. Deferred: after the S5 Analytics check, either add a Reporting API reach method to `YouTubeRead` or drop
   `impressions` / `impressionsClickThroughRate` from `AnalyticsMetric` and rely on manual input.

## Compatibility

- WS7a: replace `DISCOVER_CAP_SETTING` and `resolveConfig` overrides with the new settings keys; add the four
  routes (domain methods already exist: `recordManualStats`, `refreshMyVideos`, `removeFolderItem`,
  `refreshChannel`); fill `diagnosis_status` from `Insight.diagnosis()`.
- WS1: settings route and screen keys; pass a `QuotaLedger` and an SSE sink to `createInsight`; subscribe to
  `onDiagnosisReady` and write `owner_defaults` (source=diagnosis).
- WS5a: ledger port or co-writer rule; the Google `YouTubeRead` must return CTR as a 0..1 ratio.
- WS6a, W0b: new routes and fields in the fake server and screens.

## Status

Accepted in part. Applied in `7c492c7` (contracts) and `97cc3c5` (WS7a).

- Item 1: the `insight` settings object is adopted (migration 0003 seeds it; diagnosis baselines moved to change 010's `diagnosis_baselines`). `discover_daily_search_calls` is **rejected**: the orchestrator kept the cap in quota units (`discover_daily_quota_units`); the preview shows both units and `estimated_search_calls`.
- Item 2: WS5a exports the ledger (`QuotaLedger.record`, `unitsOn`, `cbf16ca`); the server passes it to insight.
- Item 3: refresh routes and the folder-item DELETE adopted; manual stats go through change 010's `manual-ctr` route instead of `manual-stats`.
- Items 4 and 5 adopted. Item 6 stays deferred to the S5 Analytics check.
- Notified: WS7a, WS5a, WS6a, WS1.
