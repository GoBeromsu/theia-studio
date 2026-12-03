# @studio/workers-fake (W0b)

Everything a card needs to run without the engine: the fake worker with deterministic answers in each real card's
work schema, fixture media tools, a fake publishing port, the card test harness and the fixture builders.

| Module | What it is |
| --- | --- |
| `src/adapter.ts` | `FakeWorkerAdapter`, C3 `WorkerAdapter` id `"fake"`. Answers from fixed files in `contracts/fixtures/workers/responses/`, chosen by a `fake-worker-script/1` file in `contracts/fixtures/workers/scripts/`. It fails closed like the real adapters: the outputSchema must pass `strictModeViolations`, `sandbox.network` must be `none`, `denyRead` must cover the mandatory paths (`missingDenyRead` when `dataRoot` is set), and the response must match the requested outputSchema. Capabilities include `webSearch: false`. |
| `src/tools.ts` | C9 `MediaTools` for `STUDIO_TOOLS=fixture` (`mediaToolsFromEnv()` refuses any other mode). Fixed results come from `contracts/fixtures/tools/<name>.out.json`. Inputs and outputs are validated against `contracts/schemas/tools`, invalid input gives exit 1, and each call writes a `tool-done/1` `.done` marker. Output files are small deterministic JSON placeholders, not media. Their bytes depend only on the input content, not on paths, so identical inputs give identical sha256 in any data dir. |
| `src/publishing.ts` | `fakePublishingPort(youtube)`, a C8 `PublishingPort` over the fake YouTube replayer. `requireApproved` rejects with `PublishGuardRejection` until `approve(true)` is called. |
| `src/harness.ts` | `createCardContext({card, dataDir, ...})` builds a C8 `CardContext`. Inputs are staged from `contracts/fixtures/roles` (one consistent pipeline run of all 16 cards), and it wires in the fake adapter, the fixture tools and, for upload, listing, shorts and publish, a fake port seeded from the input roles. |
| `src/testkit.ts` | `ROLE_SCHEMAS` (the contract schema of every role) and helpers for the card suites (`runCard`, `readOutput`, `tempDirs`, `importSpecifiers`). |
| `scripts/pipeline.ts` | `runPipeline(dataDir)` runs the 16 cards in C11 topological order on one fake YouTube. |
| `scripts/build-*.{mjs,ts}` | Fixture builders (see below). |

## Running

```sh
STUDIO_TOOLS=fixture pnpm --filter "./cards/**" test     # 16 card suites
pnpm --filter @studio/workers-fake test                  # adapter, tools, fake YouTube, pipeline
```

## Steering the fake worker (IC1)

The real cards read no steering file. Different answers come from `fake-worker-script/1` files:

**Failing verification N times, rate limits.** The engine's verify call goes to the verify adapter. For the fake
adapter, the call sequence comes from a `fake-worker-script/1`, given either as the `script` option or through
`$STUDIO_FAKE_WORKER_SCRIPT`. The n-th call of a card and kind (`work` or `verify`) uses `steps[n]`, and the last step
repeats:

| Script | Effect |
| --- | --- |
| `default` | every work call returns `work-<card>.json`, every verdict passes |
| `verify-fail-3` | cut verification fails 3 times (AC4: needs_owner) |
| `verify-fail-then-pass` | captions fails once, then passes |
| `verify-mismatch` | metadata's first verdict says pass with a failed major row (`verdictMatchesRows` false) |
| `rate-limited-once` | cut's first work call returns `rateLimit: {status: "rejected", resetsAt, window: "seven_day", usedPercent: 100}` (change 001 shape) |
| `ic1` | metadata's first work call is rate limited with no `resetsAt`; a prompt holding "owner correction" gets `work-<card>-noted.json` (wrapup included); for metadata, "second owner correction" gets `work-metadata-noted-2.json` |
| `ic1-video-c`, `ic1-video-d` | review finds a face (C) or a licence plate (D) on the proxy |

- `when_prompt: [{contains, work}]` on a card answers a work call whose prompt contains `contains` with `work`
  instead of the next step. The cards put the owner's re-order note in the prompt, so a note can change an answer.
- A video folder may hold its own `fake-worker-script.json` (`VIDEO_SCRIPT_FILE`). That video's calls then follow it,
  counted per video, instead of the adapter's script.
- Every `work-<card>*.json` matches the work schema the real card sends (`test/adapter.test.ts`).

**Re-order and candidates.** These come from the C8 context:

- motion honours `ctx.reorder.segments`. Only the listed segments get new candidates (`mc_<seg>_g<generation><a|b>`); the
  other segments and their composition files stay byte for byte the same.
- captions, motion, thumbnail and metadata write `candidates/1` files for the slots `captions.style`,
  `motion.seg.<n>`, `thumbnail.pick` and `meta.title`.
- assemble and listing apply `ctx.selections`. When a selection is missing, they record the fallback in
  `defaults_taken`.

## Fixtures and how they are built

Run these in order. Each step reads the output of the step before it:

1. `pnpm --filter @studio/workers-fake fixtures:base` writes the hand-authored base fixtures: the recording manifest,
   order settings, tool outputs, worker responses and scripts and the fake YouTube world.
2. `pnpm --filter @studio/workers-fake fixtures:roles` runs the 16 cards and writes `contracts/fixtures/roles`.
   The pipeline test fails if this output goes stale.
3. `pnpm --filter @studio/fake-server fixtures:world` writes `contracts/fixtures/server` from a pipeline run. The
   fake-server test fails if this output goes stale.

The 60 s recording itself is not committed. `contracts/fixtures/recording-60s.json` records its path under the
git-ignored `media/`, its sha256 and how to recreate it (spike S2). With fixture tools the cards never read the
media bytes: `source.recording` is passed by its manifest sha256.
