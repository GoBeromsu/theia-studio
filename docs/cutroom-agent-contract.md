# Edit a saved project without an external agent host

Start Cutroom with `pnpm dev` if it is not already running. Use `pnpm cutroom call list_projects '{}'` to choose a source ID. The workflow only connects to a loopback `STUDIO_API_URL` (default `http://127.0.0.1:4317`). Neither path needs Aside, MCP, a web account or a publish step to save a draft. Configured online crew providers do need their own authenticated subscription.

## Local silence edit, no provider account

```sh
pnpm cutroom workflow preview PROJECT --provider local --out review.json
# Inspect preview.details, removed ranges, before/after counts, durations and plan_id.
pnpm cutroom workflow save review.json --confirm FULL_PLAN_ID_FROM_REVIEW
```

`local` uses FFmpeg silence evidence, leaves 150 ms on each edge, skips caption intersections and keeps at least 300 ms on each side within the clip. It proposes at most 12 cuts and at most 20% of runtime. `mock` is an offline test proposer that selects at most one qualifying range from the same evidence. A silent interval is not proof that its removal improves the edit. `commands:[]` is a valid preview, not a reason to create a draft. `--out` refuses to overwrite files. Open the returned `draft_id` in Cutroom or inspect it with `get_project`.

## Configured crew, separate spend and save decisions

```sh
pnpm cutroom workflow crew-plan PROJECT --roles cut,audio --brief 'Shorten long pauses and level dialogue' --share-text no --share-frames no
# Only after reviewing the roles, sharing settings and estimated provider calls:
pnpm cutroom workflow crew-start PROJECT --roles cut,audio --brief 'Shorten long pauses and level dialogue' --share-text no --share-frames no --consent-provider
pnpm cutroom workflow crew-status JOB
pnpm cutroom workflow crew-preview JOB --out crew-review.json
pnpm cutroom workflow save crew-review.json --confirm FULL_PLAN_ID_FROM_REVIEW
```

`crew-plan` counts windows locally; it does not check out a provider or reserve calls. `crew-start` uses existing Cutroom assignments (or explicit `--provider ID --model MODEL`) and returns immediately. Poll `crew-status`. Cut runs first; the following roles run against its result, then merge in fixed order. Translation follows captions when both are selected. A provider receives only the role’s evidence packet, not the file-backed source project; the CLI sends the full saved project to the **local** server. `--share-text` and `--share-frames` control optional media evidence, not text the operator types into the brief. Starts and provider retries may use subscription quota. A partial, cancelled, failed, expired, unsaved-source or no-change job cannot be saved by this workflow. Start another job after correcting the issue; the CLI never does that automatically.

## What actually runs

* **Tool call:** REST `POST /editor/tools/:name` invokes a registered deterministic handler; MCP and `pnpm cutroom call` expose the same registry. `get_project`, `analyze_silence`, `preview_edit_plan` and `save_edit_plan` are real calls. Crew plan/start/status are application routes, **not** registered provider tools. Workflow output labels each executed request `tool` or `route`, with scoped arguments, results or errors. `get_project` receipts intentionally omit raw captions and media data.
* **Provider proposal:** the crew asks each specialist for JSON `{summary,commands}`. The separate shorts ranker asks for `{summary,picks}`. These are not OpenAI function calls, Anthropic `tool_use` blocks, shell commands or proof of a saved edit. Role aliases are resolved locally; Cutroom validates against the allowed ops and applies accepted batches in memory. The provider does not get the public tool catalog. No upload operation is exposed on this workflow.
* **Preview:** `preview_edit_plan {project_id,expected_revision,commands}` accepts only `ripple_delete` on the cut path; alternatively provide `crew_job_id` instead of `commands`. Crew previews use the local server’s completed, role-validated proposal; they never trust a project or a role list supplied in a plan file. The displayed details and time/count deltas are evidence of an in-memory result, not a render. The returned `plan/v1` binds source ID, revision and state hash, role/command batch or crew job, and the exact output project hash including the draft title. A crew plan requires its in-memory job on the same server until save.
* **Save:** `save_edit_plan {plan,consent:true,confirm_plan_id}` recompiles, compares the full reviewed plan, checks the source again and stores one new indexed draft at revision 1. It never PUTs to the source. `get_project` on the draft returns `plan_provenance`. Retrying the same unchanged plan returns the same draft. A digest binds bytes; it is not a password, identity check or substitute for a human save decision. Direct low-level `apply_commands` has a separate original override; this workflow never uses it.

## Why the roles and tools have this shape

Vendor pages checked **2026-12-03**. Model-specific prompting guidance and generic interface guidance are different evidence:

* **GPT-6.2 Astra:** [OpenAI’s model guide](https://developers.openai.com/api/docs/guides/latest-model/gpt-6.2-astra) recommends stating the outcome and distinguishing decisions that need user input. Here, missing media is an explicit uncertainty, a no-op finishes the proposal, and spending or saving is a separate application decision. This does not establish that a particular logged-in CLI supports that model.
* **Claude Fable 5.2:** [Anthropic’s model-specific guide](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2) addresses early stopping, bounded approvals and clear final reports; effort should be calibrated on the actual workload. Here completion means a complete validated proposal or an honest scoped no-op; not granting a model write permission. No effort sweep or provider quality comparison is claimed.
* **Generic function interfaces:** [OpenAI Function calling](https://developers.openai.com/api/docs/guides/function-calling) distinguishes the model’s requested call from application execution and the returned result. [Anthropic Tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview) makes the equivalent distinction for client `tool_use` / `tool_result`. These are comparison points, not the protocol the subscription CLI uses.
* **Generic design/evaluation:** [Anthropic, Writing effective tools for AI agents](https://www.anthropic.com/engineering/writing-tools-for-agents) (2025-09-11) recommends task-shaped tools, useful responses, and outcome-based evaluations. Here schemas limit role-specific inputs, errors include corrective hints, and acceptance inspects the actual saved draft and original bytes, not model narration.

## Reproduce acceptance

```sh
pnpm --filter @studio/server exec vitest run test/editor-standalone-plan.test.ts
```

Uses fresh temporary stores, ephemeral loopback ports, a spawned standalone CLI, mock proposal providers and the real validator/project writer. Does not require a running Studio instance, a credential, or subscription use. This verifies transport, consent, scope and persistence, not human editing taste or a particular model’s quality.
