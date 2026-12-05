# Historical subscription editing routes (0.10 and earlier)

These CLI-backed routes are not editor inference options in 0.11. Use the [native agent guide](agents.md) for editing and [optional account settings](provider-accounts.md) for sign-in. The rest of this document is the 2026-12-03 audit of the former integration.

The name in the picker identifies a subscription and an execution route. An entry in a model catalog is not proof of entitlement, authentication, or remaining quota. The settings page never starts a model or changes a login. No inference or media was sent as part of this audit.

| Route | Headless text | Still frame | Native video | Access boundary |
| --- | --- | --- | --- | --- |
| ChatGPT via GJC 0.22.3 | Print + JSON events | Explicit local JPEG attachment; exact model row must say `yes` | No | Exact `openai-codex` OAuth credential and model only; a missing/ambiguous login, missing ID, unsupported effort, tool event or substitution stops the run. |
| ChatGPT via official Codex | `codex exec` | `--image` | No | Existing tool-blocking/version checks remain. Installed 0.173.0 is not the validated 0.172.x route. |
| Claude via Claude Code 2.1.334 | `-p` | A base64 image block in stream-json stdin, not the user's media file | No | `claude.ai` subscription route; no API/console credentials. Fable is a real model family; account access and included usage are different. See below. |
| Google Antigravity CLI 1.5.22 | Official `agy -p`; **not enabled in this adapter** | Official interactive clipboard supports images; bounded headless media not established | Interactive prompt accepts MP4, MOV, WebM, AVI; this is not proof of a native-video headless transport | Official Google CLI uses its own shared authentication; no documented single-run consumer-OAuth-only/no-tools/no-model-fallback combination established. Never invoke for automatic editing. |

### Exact Astra, not a guessed alias

`gjc --help` documents `--list-models` and the single, strict `--credential` selector, distinct from `--prefer-credential` (quota fallback). The installed `gjc --list-models openai-codex` showed both `openai-codex/gpt-6-astra` and **`openai-codex/gpt-6.2-astra`**. The latter's provider row reported `low,medium,high,xhigh,max` and `images: yes`. The picker stores `gpt-6.2-astra`; execution sends the fully qualified ID. Each run checks the literal row before sending a prompt or frames; GJC itself documents fuzzy matching, which is not acceptable for a pinned edit. [OpenAI's subscription model guide](https://developers.openai.com/codex/models) independently documents the exact versioned ID. Catalog verification does not certify that an account's current allowance can execute it. Selecting a model for one role does not migrate another role or the default.

### Claude/Fable is not a universal subscription entitlement

[Anthropic's Claude Code model configuration](https://code.claude.com/docs/en/model-config) and local `claude --help` document the `fable` alias; `claude-fable-5-2` is the explicit ID. [The Fable plan table](https://support.claude.com/en/articles/15424964-claude-fable-5-on-your-plan) says Max/Ultra and eligible premium seats have some included Fable usage; Pro and standard seats use metered credits. An authenticated `claude.ai` status is insufficient to prove included Fable usage or that credit overage is disabled. `--max-budget-usd` is an API-spend option, and `DISABLE_EXTRA_USAGE_COMMAND` only hides a purchase command. This adapter keeps automatic Fable editing off rather than silently trying another model or risking paid credit use. Other existing Claude routes retain their existing connection checks; no claim is made about a seat's balance or live inference.

[Anthropic's dated change notice](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) says the proposed changes to Agent SDK and `claude -p` subscription usage were **paused June 15, 2026** and confirms that behavior October 7. This does not make every Fable model free or lift Google/OpenAI restrictions. [Claude headless documentation](https://code.claude.com/docs/en/headless) distinguishes OAuth print mode from API-key `--bare` mode.

### What Google actually permits, and why the automated route stays off

Current [Google Antigravity Additional Terms §6](https://antigravity.google/terms) and the [official FAQ](https://antigravity.google/docs/faq) expressly permit an unmodified harness through supported interfaces, including ACP, headless CLI and invocation as a tool/subagent. They **prohibit** direct reuse of the OAuth credentials, bypassing the runtime, repurposing it as a raw model proxy, and sharing/pooling/reselling entitlements. The permission is product-specific; not a wholesale lifting of restrictions. The [product lead's clarification](https://x.com/_mohansolo/status/2127598572006744189) identifies the updated terms; the currently published terms and FAQ above are the operative evidence.

[Authentication](https://antigravity.google/docs/install?tab=cli) describes personal Google OAuth, Cloud-project PAYG/enterprise and ADC; headless can reuse an existing local profile. [CLI reference](https://antigravity.google/docs/cli/reference), `agy --help`, `agy help models` and `agy help usage` document `--settings` (per-session, never saved), `--model`, `--sandbox`, `models` and quota metadata. `useG1Credits:false` blocks a consumer credit fallback, **not** a preselected Cloud billing route. `agy usage`/`agy models` metadata is not an OAuth method lock. [Headless permissions](https://antigravity.google/docs/cli/headless) can auto-allow reads/edits/commands; `--sandbox` applies to terminals, `--disable-slash-commands` is not a tool deny-all, and explicit deny lists are not proof of no implicit workspace context, hooks or tools. No personal account, Google quota, OAuth token, login or API endpoint was accessed for this check. We do not advertise any Google model alias or recommend AGY as a fallback.

[Interactive CLI attachments](https://antigravity.google/docs/cli/prompting) prove clipboard image/video support **only in the official interactive surface**. The manual launcher verifies the signed Google macOS app, passes no media/project/prompt, and is distinct from a validated edit-plan roundtrip. It does not report successful model access.

### Connecting and disconnecting

This section describes legacy CLI-backed agent connections, not the current editor’s [Settings → Accounts](provider-accounts.md). A Claude Console or ChatGPT account connected in that panel is not an editor-agent model assignment.

Settings > Agents > Connections lists every route with one status word: connected, login needed, not installed, disconnected, or blocked. Theia never logs in for you. It calls the CLI you already installed and signed into, and shows the terminal command to run yourself (`codex login`, `claude auth login`, `gjc auth-broker login openai-codex`, or the install command when the CLI is missing). "Check again" re-runs only that route's status command (`accounts list`, `login status`, `auth status`) with a 10 second limit. It never sends a prompt and never spends usage.

The switch on a row disconnects that route. The choice is stored in `agent-settings.json` under `connections.disconnected`; a file without the key means everything is connected. A disconnected route is refused on the server with `409 provider_disconnected` when the director, a role job, a crew or a shorts run tries to use it, including when it is the recommended route for a role with no saved assignment. Nothing switches to another route: reconnect it or assign a different one. A role assigned to a disconnected route shows a warning in the role table.

"External agents (MCP · CLI)" is the inbound switch. When it is off, any request carrying `x-studio-client: agent` gets `403 agents_disconnected` on `/mcp` and `/editor/tools`, reads included. Last seen time and the tool-call count are kept in memory and reset when the server restarts. Publishing stays closed to agents either way, and the connection routes refuse the agent identity (`403 owner_only`), so an agent cannot reconnect itself. This is an identity header on a loopback server, not authentication: a local process can still claim to be the editor.

| Route | Purpose |
| --- | --- |
| `GET /editor/agents/connections` | `{ providers: [{ id, label, subscription, via, installed, available, enabled, detail, login_hint, checked_at, state }], inbound: { enabled, last_seen_at, calls, mcp_url } }` |
| `POST /editor/agents/connections/:id/check` | Probe one route now; returns its row |
| `PUT /editor/agents/connections/:id` `{ enabled }` | Connect or disconnect a route; returns the full view |
| `PUT /editor/agents/connections/inbound` `{ enabled }` | Allow or refuse external agents; returns the full view |
