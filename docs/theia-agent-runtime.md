# Theia's native agent runtime

Theia Studio 0.11.0 runs Theia as the editor and Studio's production-card agent. Its default tool loop is the pinned Senpi SDK (`@code-yeongyu/senpi@2026.11.21-2`); the comparison engine is upstream Pi (`@earendil-works/pi-coding-agent@1.8.0`). Neither launches a model CLI. Theia supplies the model connection, tools, permissions and job state.

## Run with a local model

Use Node 24+ and `pnpm install --frozen-lockfile`. Start one of these local servers yourself with a model you already have. The native editing runtime does not download models or log into accounts. [Settings → Accounts](provider-accounts.md) is a separate, user-initiated flow and never changes the editing runtime. In the terminal that starts Theia:

```sh
# LM Studio on 127.0.0.1:1234; replace the value with the exact locally listed model ID.
export THEIA_LMSTUDIO_MODEL='YOUR_LOCAL_MODEL_ID'
# Alternatively: set THEIA_OLLAMA_MODEL to an installed model on 127.0.0.1:11434.
# With both configured, choose THEIA_NATIVE_DEFAULT=lmstudio-local or ollama-local
# for jobs without a per-role assignment and for Studio orders.
pnpm theia start
```

To compare, stop only the Theia server you own, keep the project, sharing and model unchanged, and start it with `THEIA_AGENT_RUNTIME=pi pnpm theia start`. Unset the selector or set it to `senpi` to switch back. Unsupported selectors, missing SDKs, unavailable models and refused tools do not trigger a fallback. The local control command (`pnpm theia`) and optional inbound MCP clients are not model transports. Built-in commands and rendering work without a model server.

**Settings → Agents** shows the native connections and their status. An exact model must be advertised locally before an ordinary job runs. LM Studio uses `/v1/models` and `/v1/chat/completions`; Ollama uses `/api/tags` and `/api/chat`. No auth headers, arbitrary endpoint, redirects, external discovery or model pull. Use a trusted local daemon: Theia controls its own connections, not another program's network policy. A listed model does not prove quality or vision support. For prepared stills, enable `THEIA_LMSTUDIO_VISION=1` or `THEIA_OLLAMA_VISION=1` only for a model that accepts them. Editor frame sharing also needs per-job consent. A required image is never silently stripped to continue text-only.

Previously saved subscription role assignments and old order worker IDs stay readable. Choose a native connection explicitly. Startup does not migrate old model choices or rewrite projects. No API key, subscription CLI, login or global Senpi/Pi package is required.

## What an edit can do

1. Choose a role, model and sharing scope. Theia creates a project-scoped job. The SDK worker has no built-in shell/filesystem tools, extensions, MCP discovery or account credentials.
2. An ordinary role makes one model decision per prepared window. A per-job option permits **up to two**: select a permitted read, inspect that result, and return a proposal. The first selection request contains no prepared frames or caption text. A disconnected model, cancellation or exhausted budget stops further decisions. A direct handoff takes only one call. Shorts ranking stays at one; deterministic candidate selection uses none.
3. `read_timeline_summary` and `read_sharing_policy` describe this scope. `read_caption_window` returns only text authorized for the role and window. `read_clip_window` returns existing aliases and sequence bounds for whole clips inside the packet, not file names, source IDs, partial clips or unrestricted media. `read_edit_evidence` selects the already prepared packet; `submit_proposal` returns a candidate, not a save or publish instruction.
4. The host validates the proposal against the source, allowed commands, scope and revision. The editor previews it. Explicit new-project/save operations are separate. The model cannot grant itself a tool, change sharing, approve an order or publish. The auxiliary context defaults to 4 KiB, 1 KiB per read and 8 KiB cumulative; the existing provider packet and attachments have independent ceilings.

## Add a tool without changing the SDK

Use `createTheiaReadRegistry()` from `apps/server/src/theia-agent/tools.ts`. Add a trusted read and pass it when building your server. Both SDKs use the same definition:

```ts
const reads = createTheiaReadRegistry();
reads.register({
  name: 'read_duration_band', description: 'Return the duration of this caption window in seconds.',
  roles: ['caption'], scopes: ['sequence', 'window'], projection: 'summary',
  args: { unit: { type: 'string', enum: ['seconds'] } },
  read: ({ summary }) => ({ roundedSeconds: summary.durationSecondsCeil ?? null }),
});
const app = await buildServer(deps, { theiaReadRegistry: reads });
```

The host validates arguments, grants, role and UTF-8 limits; a read receives a frozen projection. Registration is not accepted through JSON or project files. A custom read is reported as `trusted_read` in the fixed metadata journal. For a **mutating** editing operation, add a deterministic edit command, validator and review/apply boundary to Theia. Do not convert the read registry into an arbitrary shell. The SDK is trusted application code, not an OS sandbox for hostile JavaScript.

## Studio production cards

Fresh production databases assign `api-theia-work` and `api-theia-verify`. They are separate **roles**, not a promise of different model providers. A phase receives `read_order_evidence` and `submit_order_proposal`, one bounded local inference, then the existing C3 schema checks. The host stamps verifier identity; unavailable token counts are not a price estimate. Verification reads the active attempt and checks the digests of its declared outputs. Thumbnail verification requires all three rendered candidate stills; caption style and motion candidate verification use their scoped stills. These require an explicitly enabled vision-capable local model and fail before inference if a required image is missing or cannot fit. Review work covers the sampled proxy frames and thumbnails. A candidate still is not motion playback or whole-delivery QC: the Shorts verifier checks its supplied window and machine facts, and no audio is claimed heard. Evidence that cannot be represented safely is not grounds for clearance. Deterministic media processing and human approval/publication stay separate. Fake adapters are fixtures. Stored Claude/Codex IDs are not aliases. The ordinary IC2/IC3 commands cannot start old real-account checks; legacy code remains outside production composition.

## What survives a restart

- The private local ledger is `<editorRoot>/agent/agent.db`. It owns the installation's stable Theia identity, scoped job states, and a bounded journal of event types and tool names. It is **not** a transcript or a copy of the video library. New editors start it lazily. Existing projects, renders, and account settings are not moved.
- Project-bound, validated director/role/crew proposals may be kept separately inside the database for local review (up to 4 MiB each, 32 retained, seven days). They can contain the edit's text and are **not** included in status/list responses or future model context. Shorts retain job metadata, not the ranked payload. Active jobs owned by another live server are not misidentified as dead; an abandoned call becomes `interrupted`. Opening history consumes no model usage and never continues an interrupted model request by itself.
- **Chat → Details → Past runs** lists this project's recent jobs. A deliberate preview checks a SHA-256 fingerprint of the full original editor state, calculated locally in the browser before the request. It must still match, even if someone changed private text that was not shared with the model. The fingerprint never goes to the model. A changed/missing baseline, partial result, expired or oversized snapshot cannot be replayed as a complete edit. The browser checks again that the same project is current before preview. No automatically applied result, even after restart.
- `GET /editor/agent/runs?projectId=…` is metadata only. After restart, polling or cancelling an old job also reads metadata only, never a proposal payload; another live server's job cannot be cancelled from this one. `POST /editor/agent/runs/:id/review {projectId,baseFingerprint}` is a read-only review; it is not an approval. The existing confirmed `save_edit_plan` workflow writes **new drafts**, rechecks the saved source revision and content hash, and reuses the receipt for the exact reviewed plan. Separate local disk/SQLite owners are not a global cross-process editing transaction.

## What the comparison establishes

Senpi and stock Pi use different SDK model-registration APIs. Theia adapts both to the same host callback and in-memory sessions instead of inheriting either coding agent's local settings. With a synthetic HTTP responder and fresh server processes, both sent byte-identical requests for the same caption job, executed `read_caption_window` and `submit_proposal`, and produced the same validated preview in two model calls. A separate route test registered a new `read_duration_band` callback in trusted host code and exercised it on **both** real SDKs; request-side registration was rejected. An unregistered save and unsolicited model-side tool calls executed no tools. Reviewing a saved job across engines returned 200 for the original source, 409 for a changed fingerprint and 404 for another project, without further inference. This is a tool, permission and recovery comparison, **not a benchmark** of real editing quality, speed, cost or long-run reliability. Senpi is the default by choice, not because this test ranks it above Pi.

## Reproduce

- `node scripts/test-theia-native-comparison.mjs` runs the registered editor path on both SDKs. It must own 127.0.0.1:1234 before starting. It does not use or stop an existing LM Studio instance. Use a separate test machine if the port is occupied.
- `pnpm --filter @studio/server exec vitest run theia- order-workers` covers SDK tools, jobs and recovery. `pnpm --filter @studio/web test` covers model choices and consent.
- `CUTROOM_DIRECTOR_OFF=1` disables director/roles/crew/shorts inference. It is not a global order-engine switch. See [the simple-command planner](../apps/server/src/editor/assist.md) for its opt-in and legacy local-only alias.
- Source: [runtime](../apps/server/src/theia-agent/runtime.mjs), [tools](../apps/server/src/theia-agent/tools.ts), [native HTTP](../apps/server/src/theia-agent/native-provider.ts), [order workers](../apps/server/src/order-workers.ts). [Senpi](https://registry.npmjs.org/@code-yeongyu/senpi/2026.11.21-2) and [upstream Pi](https://registry.npmjs.org/@earendil-works/pi-coding-agent/1.8.0) are separately pinned. An executable named `pi` installed by Senpi does not exercise stock Pi.
