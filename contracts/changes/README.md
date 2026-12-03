# Contract change procedure

This is the procedure from plan section 5.2. It applies to every file under `contracts/` except `contracts/fixtures/` (W0b), to `tools/ownership/ownership.json`, and to the W0a extension points `apps/server/src/plugins.ts`, `apps/web/src/routes.tsx` and `packages/youtube/src/interfaces/`. Frozen and provisional contracts follow the same procedure.

Only W0a edits these files. Any other workstream that edits them fails the ownership checker (`pnpm ownership`). The checker also lets every workstream add a change request file under `contracts/changes/`.

## Provisional contracts

| Contract | Provisional part | Settled by |
|---|---|---|
| C3 `WorkerAdapter` (`schemas/worker.schema.json`, `src/worker.ts`) | After changes 001 and 008 only: the `studio-worker` OS user fallback, the rate-limited call shape (`WorkerRateLimit`) | A later spike or WS2's live tests; spikes S1 and S7 (`contracts/spikes/S1.md`, `S7.md`) and WS2's live tests (change 008, sub-agents) settled the rest |
| C12 `StudioDriver` (`packages/youtube/src/interfaces/studio.ts`) | Task kinds, result shape, agent-browser fallback (one action-list call) | Spike S4 (`contracts/spikes/S4.md`, WS5a) |

When a spike reports, W0a either files a change through this procedure or adds a change file that confirms the contract and removes the word PROVISIONAL.

## Steps

1. **Request.** The requesting workstream adds `contracts/changes/NNN-<title>.md`. `NNN` is the next free three-digit number and `<title>` is lower-case kebab-case. Use the template below. This file is the only `contracts/` path other workstreams may add.
2. **Apply.** The W0a owner edits the source of truth: `contracts/schemas/**`, `cards.json`, `routes.json`, `state-machine.json`, `db/migrations/` (a new numbered migration, never an edit to `0001`), or `src/`. Then W0a runs `pnpm gen` to regenerate `contracts/gen/` (TypeScript, Python and the bundle). Nobody edits `contracts/gen/` by hand.
3. **Re-run IC0.** Run `pnpm test`, which runs `gen:check`, `typecheck`, the vitest suites and pytest, and `pnpm ownership`. Then update `contracts/IC0.md` with the new results. If a check exits non-zero, the change is not applied.
4. **Notify.** W0a lists every workstream named under "Affected workstreams" in the change file's `Status` section and tells each of them about the change. A change to `cards.json` inputs or outputs also has to keep the re-run table property test (`contracts/tests/cards.test.ts`, AC7) green. A change that alters a re-run row changes plan 4.5 rule 3, so the orchestrator must approve it.

## Template

```markdown
# NNN <title>

- Requested by: <workstream id>
- Contract(s): <C1..C13 and file paths>
- Affected workstreams: <ids>
- Provisional contract settled: <C3 | C12 StudioDriver | none>

## Reason
<why the current contract does not work, with evidence: test output, spike result, plan reference>

## Proposed change
<exact fields, types, routes or rows to add, remove or rename>

## Compatibility
<what each affected workstream must change; there are no compatibility shims>

## Status
<filled by W0a: applied in <commit>, IC0 re-run result, notified workstreams>
```

## Who reads which contract

| Contract | Files | Main consumers |
|---|---|---|
| C1 card output | `schemas/card-output.schema.json`, `src/canonical.ts` | WS1, WS4a-c, WS5b, W0b |
| C2 EDL fragments | `schemas/edl-*.schema.json` | WS4a, WS4b, WS3, WS6b |
| C3 worker adapter (partly provisional, change 001) | `schemas/worker.schema.json`, `src/worker.ts`, `src/strict-output.ts` | WS1, WS2, W0b, every card that calls a worker |
| C4 storage | `db/migrations/0001_init.sql`, `0002_transcribe_language.sql`, `0003_ic1.sql` | WS1, WS5a, WS7a, WS7b |
| C5 state machine | `state-machine.json` | WS1, WS6a |
| C6 publish guard | `schemas/bundle-digest-input.schema.json`, `schemas/api/publishing.schema.json`, `src/card-runner.ts` (`PublishGuard`), `src/tokens.ts` | WS5a, WS5b, WS6a |
| C7 API and SSE | `routes.json`, `schemas/api/*.schema.json`, `schemas/events/*.schema.json`, `schemas/sse-event.schema.json` | WS1, WS5a, WS7a, WS6a, WS6b, W0b |
| C8 card runner and publishing port | `src/card-runner.ts`, `schemas/selection.schema.json`, `schemas/order-settings.schema.json`, `schemas/owner-default.schema.json`, `schemas/machine-checks.schema.json` | WS1, WS4a-c, WS5a, WS5b, W0b |
| C9 media tools | `schemas/tools/*.schema.json`, `schemas/tool-done.schema.json`, `src/media-tools.ts` (transcribe settled by S2, change 002) | WS3, WS4a-c, W0b |
| C10 verdict | `schemas/verify-verdict.schema.json`, `src/verdict.ts` | WS1, WS2, W0b |
| C11 card list | `cards.json`, `schemas/card-manifest.schema.json`, `src/dag.ts` | everyone |
| C12 YouTube boundary | `src/youtube.ts`, `packages/youtube/src/interfaces/` | WS5a, WS5b, WS7a, W0b |
| C13 extension points | `apps/server/src/plugins.ts`, `apps/web/src/routes.tsx`, `src/extension-points.ts` | WS1, WS5a, WS7a, WS6a, WS6b |
