# 017 ws7b-insight-suggestions-mount

- Requested by: WS7b
- Contract(s):
  - C7 `routes.json` (`GET /insight/patterns`, `GET /insight/topic-suggestions`, `GET /insight/style-suggestions`, a new refresh route) and `schemas/api/insight.schema.json` (`Pattern`, `TopicSuggestion`, `StyleSuggestion`, `InsightJobKind`)
  - C4 `db/migrations/0001_init.sql` writer note of `ref_videos.captions_path`
  - C13 route module `packages/insight/routes` (WS7a) and the server wiring in `apps/server/src/runtime.ts` (WS1)
  - Package config of `packages/insight` (`package.json`, `tsconfig.json`, `vitest.config.ts`, all WS7a)
- Affected workstreams: WS7a, WS1, WS6a, W0b
- Provisional contract settled: none

## Reason

WS7b built the domain code in `packages/insight/patterns/` and `packages/insight/suggest/` (brief ws7b, deliverables 1-4).
It cannot mount it or test it from the package's own config, because these files are WS7a's:

1. **The three routes have no handler.** `routes.json` lists them under owner WS7a, module
   `packages/insight/routes`, but `routes/index.ts` does not register them, and `InsightRouteDeps` has only `insight`.
   WS7b exports the response builders: `createSuggest(deps)` returns a `Suggest` with `patterns(): Promise<PatternList>`,
   `topicSuggestions(): TopicSuggestionList` and `styleSuggestions(): StyleSuggestionList`
   (`packages/insight/suggest/suggest.ts`). Each matches its schema (tested with the contracts bundle).
2. **Nothing triggers a refresh.** Topic and style suggestions are written to `topic_suggestions` /
   `style_suggestions` by `Suggest.refresh()` (fetches missing yt-dlp captions, then rewrites both tables). No route
   or job kind starts it.
3. **The package config leaves WS7b's folders out.** `tsconfig.json` includes only `src`, `routes`, `test`;
   `vitest.config.ts` includes only `test/**/*.test.ts`; `package.json` has no export for `suggest/`. So
   `pnpm --filter @studio/insight test`, `pnpm -r build` and root `pnpm test` neither typecheck nor run the WS7b
   tests. Until then WS7b runs them with `packages/insight/suggest/tsconfig.json` and `suggest/vitest.config.ts`.
4. **AC15 asks for evidence links naming the video and the metric, but the responses carry only ids.**
   `Pattern`, `TopicSuggestion` and `StyleSuggestion` have `evidence_video_ids` (ref_videos ids). The metric, value,
   baseline, CTR provenance and the S5 CTR note are stored in `evidence_json` but cannot reach the screen.
5. **`ref_videos.captions_path` has writer WS7a, but WS7b fetches the captions** (brief open point: WS7a left caption
   fetching open). WS7b stores them at a fixed path, `<data_root>/insight/captions/<youtube_video_id>.{<lang>.vtt,
   full.json,hook.json}`, and does not write the column.
6. **`Pattern.kind` has `thumbnail`, but there is no deterministic thumbnail pattern.** Telling thumbnail styles
   apart needs image analysis, which means a model call or an image library; insight has no worker contract (brief:
   report it rather than add one). WS7b produces only `title` and `hook` patterns.

## Proposed change

1. **Mount (WS7a, `packages/insight/routes/index.ts`)**: `InsightRouteDeps` gets `suggest: Suggest` (type from
   `@studio/insight/suggest`), and the routes are:
   - `app.get("/insight/patterns", handle(() => deps.suggest.patterns()))`
   - `app.get("/insight/topic-suggestions", handle(() => deps.suggest.topicSuggestions()))`
   - `app.get("/insight/style-suggestions", handle(() => deps.suggest.styleSuggestions()))`
2. **Server wiring (WS1, `apps/server/src/runtime.ts`)**: build it once next to `createInsight`:
   `createSuggest({ db, dataRoot: dataRoot(settings), captions: createCaptionFetcher({ dataRoot: dataRoot(settings), source: ytDlpSource() }) })`
   and pass it as `suggest` to the routes. In the fake runtime use `fixtureSource(<dir>)` instead of `ytDlpSource()`.
   `dataRoot` is the git-ignored data root (`settings.data_root`); captions never go into the repository.
3. **Refresh (C7, owner WS7a)**: add `POST /insight/suggestions/refresh`, request null, response `InsightJob`, no
   errors; add `suggest` to `InsightJobKind`; the job runs `suggest.refresh()` and reports `insight.job` progress like
   the other jobs. Also run it at the end of `collect_channel` and `analytics` jobs, so the suggestions follow new
   scores and CTR. (Alternative if no new route is wanted: only the end-of-job calls.)
4. **Package config (WS7a)**: `tsconfig.json` include `"patterns", "suggest"`; `vitest.config.ts` include
   `"patterns/**/*.test.ts", "suggest/**/*.test.ts"`; `package.json` export `"./suggest": "./suggest/index.ts"`. WS7b
   then deletes `suggest/tsconfig.json` and `suggest/vitest.config.ts`.
5. **Evidence in the responses (C7, `insight.schema.json`)**: add a `$defs/EvidenceLink`
   `{ youtube_video_id: YouTubeVideoId, url: string (uri), role: "outlier" | "reference" | "mine", metric: "outlier_score" |
   "views" | "ctr" | "title_length" | "hook_length_s" | "title_term_at_s" | "question_at_s" | "speech_rate_wpm" |
   "caption_density", value: number, baseline?: number, source?: "api" | "manual" }`, and a required
   `evidence: EvidenceLink[]` on `Pattern`, `TopicSuggestion` and `StyleSuggestion`; `TopicSuggestion` also gets
   `ctr: { available: boolean, note: string }`. The data is already in `evidence_json`
   (`Suggest.topicEvidence()`, `Suggest.styleEvidence()`); the builders then copy `links` into `evidence`.
6. **`ref_videos.captions_path` (C4 writer note)**: writers WS7a (row) and WS7b (column `captions_path`, set to the
   `full.json` path relative to the data root when a fetch succeeds). Alternatively drop the column and keep the fixed
   path; either way no migration of data is needed (the column is NULL everywhere today).
7. **`Pattern.kind = "thumbnail"`**: owner/orchestrator decision: drop `thumbnail` from the enum for the first
   version, or approve a worker call (a C3 role for image description) for WS7b in a later wave.

## Compatibility

- WS7a: three GET handlers, one POST handler and job kind, end-of-job `refresh()` calls, the package config lines.
  Route tests can reuse `packages/insight/suggest/test/world.ts` (harness + caption fixtures).
- WS1: construct `Suggest` and pass it with `insight` to the insight routes; real runtime needs `yt-dlp` on PATH
  (already required by plan section 3 for captions).
- WS6a: insight screens read `evidence` (item 5) to render links and the CTR note.
- W0b: fake server answers for the three routes, with `evidence` once item 5 lands.

## Status

Accepted. Applied in `f5920b7`: suggestion routes mounted in `packages/insight/routes` and wired once in `apps/server/src/runtime.ts` (items 1-2), `POST /insight/suggestions/refresh` (item 3; a failed refresh marks its job failed), `patterns` and `suggest` in the insight `tsconfig.json` and `vitest.config.ts` (item 4), `EvidenceLink` in the responses (item 5), `ref_videos.captions_path` written by WS7b (item 6), and `thumbnail` dropped from `Pattern.kind` (item 7, orchestrator decision).

- Notified through `docs/IC1.md`: WS7a, WS1, WS6a, W0b.
