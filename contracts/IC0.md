# IC0 evidence (W0a contract freeze)

Branch `GoBeromsu/w0a-contracts`. Toolchain: node 24.22.3 (package floor `>=22.18`, the first Node 22 release that strips TypeScript types by default), pnpm 10.32.1, uv 0.12.17, Python 3.12.

## How to reproduce

```sh
pnpm install --frozen-lockfile
uv sync --frozen
pnpm test        # gen:check, typecheck, vitest, pytest
pnpm ownership   # ownership and import boundaries for the current branch
pnpm -r build    # tsc for contracts, packages/youtube, tools/ownership
```

## Results

| Check | Command | Result |
|---|---|---|
| Generated files match the schemas | `pnpm gen:check` | `gen:check OK (4 generated files match contracts/schemas)`. Adding a property to `selection.schema.json` without regenerating makes it fail and list the stale bundle, TS and Python files |
| Generated TS compiles | `pnpm typecheck` | exit 0. `contracts/gen/ts/index.ts` exports 215 types |
| Generated Python imports | `pnpm test:py`, `python -m compileall contracts/gen/py` | 73 passed. 200 pydantic v2 models in `studio_contracts.models` |
| Contract tests | `pnpm test:ts` | 6 files, 147 tests passed: schemas and fixtures, cards.json DAG and re-run table, state machine, canonical JSON and digests, extension points, ownership checker |
| cards.json property test catches mistakes | mutation run | Setting `render` output `depends_on` to `all` fails the `review` re-run row. Removing `review.text_verdict` from `listing` inputs fails the 37-data-edge test and the `review` row. The file was restored afterwards |
| Ownership checker on this branch | `pnpm ownership`, `pnpm ownership --all-imports` | `ownership OK for W0a`, all changed files owned, import boundaries respected |
| Ownership checker rejects a wrong change | throwaway W0b branch | `ownership FAILED for W0b: 2 violation(s)`: `contracts/schemas/card-output.schema.json` is owned by W0a, and `cards/publish.ts` imports `@studio/youtube/write`. Exit 1. With only `cards/cut/run.ts` changed, the same branch passes |
| Server extension point fits Fastify | scratch project outside the repo, fastify 5 | `FastifyInstance` typechecks as `PluginHost`. `registerPlugins` loaded engine, publishing and insight modules, and each route answered 200 through `app.inject` |
| Packages build | `pnpm -r build` | contracts, packages/youtube, tools/ownership: Done |

## Re-run on merged main

After the IC0 fixes (changes 001 and 002, spike renames, hygiene). `main` was at `169f542` and the branch at `ddb5c16` after `git merge main` reported "Already up to date". Command: `pnpm gen && pnpm test`. The output below is real, with only the worktree path shortened to `<worktree>`.

```text
> youtube-agent-studio@ gen <worktree>
> node contracts/scripts/generate.ts

generated contracts/gen/{bundle.schema.json,ts/index.ts,py/studio_contracts/models.py}

> youtube-agent-studio@ test <worktree>
> pnpm gen:check && pnpm typecheck && pnpm test:ts && pnpm test:py

> node contracts/scripts/generate.ts --check
gen:check OK (4 generated files match contracts/schemas)

> tsc -p tsconfig.json

> vitest run
 Test Files  8 passed (8)
      Tests  182 passed (182)

> uv run --frozen pytest -q contracts/tests
........................................................................ [ 80%]
.................                                                        [100%]
89 passed in 0.27s
```

- Exit 0. `git status` was clean afterwards, so `pnpm gen` changed nothing that was committed.
- `pnpm -r build`: exit 0.
- `pnpm ownership --workstream W0a,S1,S2,S3,S7,orchestrator` (with and without `--all-imports`) printed `ownership OK ... 110 changed file(s), all owned; import boundaries respected`.

New since the first run:
- `strict-output.test.ts`: every worker output schema passes the OpenAI strict-mode rule, and the C10 verdict rule now lives in a function.
- `worker.test.ts`: the mandatory `denyRead` entries.
- Transcribe, `CheckRow` and worker examples.
- Migration 0002 in pytest.

**Workers cannot call MCP or browser tools (plan 4.5 rule 7, the IC0 condition): evidence from S7** (`contracts/spikes/S7.md`):
- **Claude**, with the S1 isolation flags and file tools only: an adversarial prompt asked for WebFetch, WebSearch, Bash/curl, `mcp__*`, Playwright, Chrome and computer use. No such tool existed: init listed 0 `mcp__*` tools and no `ToolSearch`. Result: pass.
- **Codex**, with the S1 switches (`--ignore-user-config`, `--disable apps/plugins/browser_use/computer_use/...`): the same kind of prompt produced no browser or computer-use call. Result: pass.
  - The only `mcp_tool_call` was the built-in `codex.list_mcp_resources`, which returned an empty list because no server is configured.
  - Without `--disable apps`, 682 `mcp__codex_apps__*` tools were visible, so that switch is mandatory (change 001, WS2 brief).
- **Not covered by S7:** whether codex `collaboration.*` sub-agents inherit the sandbox. This stays provisional in C3.

## Re-run after changes 003-011 (IC1 fixes)

Branch `GoBeromsu/ic1-fixes`, applied by the orchestrator (`docs/briefs/ic1-fixes.md`). Commands: `pnpm gen && pnpm test` and `pnpm ownership --workstream orchestrator`.

- `gen:check` OK, `typecheck` OK, vitest 8 files / 187 tests passed, pytest 92 passed (migrations 0001-0003).
- Ownership: only the expected orchestrator-exception path violations; 0 import-rule violations after `apps/web/playwright.ic1.config.ts` joined the Playwright allow list.
- Statuses are in each change file. Change 004 item 6 is not applied. In change 008, item 2 is open for IC2. In change 009, `discover_daily_search_calls` is rejected.
- The end-to-end result is in `docs/IC1.md` (`pnpm ic1`, 25/25).

## Re-run after changes 018-019 (transcribe repetition loops)

Commands: `pnpm gen && pnpm test`, `pnpm -r build`, `pnpm ic1` and `pnpm ic3 --fake --lang en`.

- All exit 0. pytest: 55 passed, 14 skipped (the 60 s S2 fixture is not on this machine). `pnpm ic1`: 27/27. `pnpm ic3 --fake --lang en`: 7 passed (its `docs/IC3.md` rewrite was reverted).
- Fixtures rebuilt with `fixtures:base`, `fixtures:roles` and `fixtures:world`. The only changes were `resplits: []`, the transcript-raw sha256 and the new `cut.transcript_resplits` row.
- The real-recording numbers are in `docs/briefs/transcribe-repetition.result.md`.

## Provisional contracts

- C3 `WorkerAdapter`: settled by changes 001 and 008 except two items: the `studio-worker` OS user fallback (untested) and the rate-limited call shape (`WorkerRateLimit`, never observed live). Codex sub-agents run under the same `worker` profile (change 008).
- C12 `StudioDriver` (`packages/youtube/src/interfaces/studio.ts`): waits for spike S4.

Changes go through `contracts/changes/README.md`.

## Open points

1. S1, S2, S3 and S7 have reported and are applied through changes 001 and 002. The S4 files belong to WS5a and the S5 files to WS7a (`ownership.json`). The StudioDriver stays provisional until S4 reports.
2. The apps/web shell has two owners in the plan. Plan 4.4 lists the shell under W0a, and plan 5.1 gives WS6a the board screens. `ownership.json` gives W0a only `apps/web/src/routes.tsx` and gives WS6a the rest of the shell. The orchestrator confirmed this at IC1: the shell belongs to WS6a.
3. `settings.discover_daily_quota_units = 1000` (migration 0001 seed) is a W0a default with no plan source. S3 found that `search.list` uses its own 100-call/day bucket and costs 0 shared units. The orchestrator kept the cap in quota units for IC1 (change 009); the discovery preview shows both units and the search call count.
4. The `/insight/*` route paths and payloads in `routes.json` and `schemas/api/insight.schema.json` were chosen by W0a, because the plan names only the screens. WS7a and WS7b can change them through a change request.
5. C11 has no `shorts.count` input. The Shorts count is the app setting `shorts_count` (default 3, in the `settings` seed and `api/engine.schema.json` `Settings`), so it is not a cards.json role. Changing it does not re-run `shorts` through a DAG edge. WS1 and WS5b should confirm this.
6. `insert_comment` was removed from `PublishActionKind`, because plan 4.4 allows only listed write actions. If WS5a needs it, it should be requested through a change request.
7. The `transcribe_language` setting is seeded as `ko` (migration 0002). Orchestrator decision (IC1): it is the default for a new video, set per video at `POST /videos` (`videos.transcribe_language`, migration 0003) and never auto-detected; the IC1 order sets `en`.
8. The `secrets` and `chrome-profile` folder names under `data_root` are a change 001 decision, because the plan named those folders but gave no path.
