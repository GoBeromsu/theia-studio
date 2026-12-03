# 001 c3-worker-adapter-s1-s7

- Requested by: orchestrator (IC0 fixes), from spikes S1 and S7
- Contract(s): C3 (`schemas/worker.schema.json`, `src/worker.ts`, new `src/strict-output.ts`), C10 (`schemas/verify-verdict.schema.json`, new `src/verdict.ts`), `CheckRow` in `schemas/common.schema.json`, `docs/plan.md` 4.3 C3 and 4.5 rule 7
- Affected workstreams: WS2 (adapters), W0b (fake adapter, stub cards), WS1 (engine: rate limits, verdict rule, sandbox), WS4a-c and WS5b (card output schemas)
- Provisional contract settled: C3, except the three items under "Still provisional"

## Reason

- S1 (`contracts/spikes/S1.md`) found the real usage and rate-limit signals of `claude -p` and `codex exec`. The old `usage` and `rateLimited{retryAfterMs}` shapes do not match them.
- S1 also found that codex sends `--output-schema` to OpenAI strict mode. A schema without `additionalProperties: false` fails the call with HTTP 400 before any work.
- S7 (`contracts/spikes/S7.md`) found that `--sandbox workspace-write` (plan 4.5 rule 7) let the worker read `~/.codex/auth.json` (4049 bytes), the owner's files and `/tmp`.
- S7 found that a Claude shell sandbox with network off still read the owner's Claude OAuth token from the login keychain (3664 bytes) until `~/Library/Keychains` was in `denyRead`.
- S7 found that codex web search runs on OpenAI's side and ignores the sandbox, unless `-c web_search="disabled"` is passed.

## Change applied

1. **`WorkerSandbox` = `{network: "none", shell, writeRoot, readRoots, denyRead}`.**
   - Reads are an allowlist: `writeRoot` (= `cwd`) plus `readRoots`.
   - `denyRead` is a second layer. It has `minItems: 5` and must contain `mandatoryDenyRead(data_root)`:
     - `~/Library/Keychains`
     - `~/.codex`
     - `~/.claude`
     - `<data_root>/secrets`
     - `<data_root>/chrome-profile`
   - The folder names `secrets` and `chrome-profile` under the `data_root` setting are new: the plan named those folders but gave no path. `missingDenyRead()` lists missing entries, and adapters refuse a request that has any.
   - Tested in `contracts/tests/worker.test.ts`.
2. **`WorkerCapabilities.webSearch`** (required). The engine uses only adapters with `webSearch: false`.
   - The claude adapter asserts it from the `--tools` list and the init event.
   - The codex adapter asserts it from `web_search="disabled"`.
   - Either adapter fails closed if a web tool or a `web_search` item ever shows up.
3. **`WorkerUsage` = `{calls, inputTokens, outputTokens, cachedInputTokens?, reasoningTokens?, costUsd?, model?}`.** The field mapping from each CLI is in the schema description. `costUsd` is claude's list-price estimate, not money spent.
4. **`rateLimited{retryAfterMs}` is replaced by `rateLimit?{status, resetsAt?, window?, usedPercent?}`** (`WorkerRateLimit`).
   - The engine waits without counting an attempt when `status != "allowed"`, until `resetsAt`.
   - The codex adapter reads the session rollout, so it does not pass `--ephemeral`.
5. **Strict-mode rule for every `outputSchema`.** Every schema a card hands to a worker must be:
   - self-contained, with local `#/$defs` refs only
   - a root `type: object`
   - `additionalProperties: false` on every object
   - every property listed in `required`, with optional values modelled as nullable
   - free of free-form objects
   - free of `allOf`/`oneOf`/`not`/`if`/`then`/`else`/`dependent*`/`patternProperties`

   `strictModeViolations()` in `contracts/src/strict-output.ts` checks it. `contracts/tests/strict-output.test.ts` runs it on every contract-owned worker output schema (`WORKER_OUTPUT_SCHEMAS`: EdlBase, EdlAudio, EdlCaptions, EdlOverlays, VerifyVerdict). Card-specific payload schemas written in wave 2 must pass the same function, and adapters call it on every request.
6. **Schemas fixed for item 5:**
   - `CheckRow.evidence` is now required and `string | null` (it was optional). Examples now carry `"evidence": null`.
   - `VerifyVerdict` loses its `if/then/else` (and `$defs/BlockingFailedRow`). The C10 rule "pass exactly when no failed blocker or major row" now lives in `verdictForRows` / `verdictMatchesRows` (`contracts/src/verdict.ts`). The engine applies it and treats a mismatch as a failed verification.
   - The two examples that the schema used to reject are now `valid-mismatch-*` and are checked against the function instead.
7. **The adapter self-check and launch recipe** are written into the `WorkerAdapter` doc comment (`src/worker.ts`):
   - claude: S1 isolation flags plus `--tools "Read,Write,Edit,Glob,Grep" --permission-mode acceptEdits --permission-prompts none`, never `--bare`, `--safe-mode` or `dontAsk`.
   - codex: S1 switches (`contracts/spikes/S1/codex-flags.sh`) plus the S7 `worker` permission profile (`contracts/spikes/S7/codex-worker-profile.sh`) plus `-c web_search="disabled"`, with no `--sandbox` flag.
   - Both adapters throw on claude `is_error: true` with exit 0 and on codex `error`/`turn.failed`.
8. **`docs/plan.md`:**
   - 4.3 C3 now shows the new shapes.
   - 4.5 rule 7 drops `--sandbox workspace-write` for the custom profile plus `web_search="disabled"`, with the S7 reason.

## Still provisional

- Whether codex sub-agents (`collaboration.*`, which stay visible with every switch S1 tried) inherit the `worker` permission profile. This is untested.
- The dedicated macOS user `studio-worker` fallback. It is untested (S7 did not create users or load `pf` rules).
- The shape of a rate-limited call. Only `status: "allowed"` was observed for claude, and no limit was hit for codex.
- The strict-mode keyword list beyond the three rules S1 observed or documented (`additionalProperties`, `required`, nullable). It comes from OpenAI's documentation and was not exercised by a codex call.

## Compatibility

There are no shims.
- **WS2:** builds both adapters to this recipe. It replaces the old `rateLimited` and `usage` fields and maps every sandbox field.
- **W0b:** the fake adapter returns `rateLimit` (for example `{status: "rejected", resetsAt, window: "seven_day", usedPercent: 100}`) instead of `rateLimited`. It reports `webSearch: false`, and its verdict files carry `evidence`.
- **WS1:**
  - calls `verdictMatchesRows`
  - waits on `rateLimit`
  - builds sandboxes with `mandatoryDenyRead(settings.data_root)`
- **WS4a-c and WS5b:** check their card output schemas with `strictModeViolations` in their own tests.

## Status

- Applied on branch `GoBeromsu/w0a-contracts` (the IC0 fixes commits).
- IC0 re-run: see `contracts/IC0.md`, "Re-run on merged main".
- Notified: WS1, WS2, W0b, WS4a, WS4b, WS4c, WS5b, through their briefs (`docs/briefs/ws1.md`, `ws2.md`, `w0b.md`) and this file.
