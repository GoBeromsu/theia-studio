# Connecting agents

Theia can ask a local model for an edit, or an external client can ask Theia to use its tools. These are separate connections in **Settings → Agents**. This guide describes the 0.11.0 source release.

## 1. Theia asks a local model (outbound)

The API server embeds **Senpi `2026.11.21-2`** by default. Set `THEIA_AGENT_RUNTIME=pi` before starting the server to use embedded Pi (`@earendil-works/pi-coding-agent` `1.8.0`) instead. The runtime dispatches Theia's allowed tools. The model supplies structured replies over direct loopback HTTP; it does not run those tools. Neither runtime starts a subscription CLI or accepts a cloud API key. [Runtime, call limits and recovery](theia-agent-runtime.md).

Start one of these local servers with a model that supports structured output. Pin the exact local model ID in **Theia's server environment**, then start or restart Theia:

| Provider ID | Model ID variable | Fixed local address |
| --- | --- | --- |
| `lmstudio-local` | `THEIA_LMSTUDIO_MODEL` | `127.0.0.1:1234` |
| `ollama-local` | `THEIA_OLLAMA_MODEL` | `127.0.0.1:11434` |

When exactly one provider is configured and available, no default setting is needed. If both are configured, explicitly select a provider for the job or role, or set `THEIA_NATIVE_DEFAULT` to one of the provider IDs above. The standalone command planner and production order workers do not accept per-role choices: with both providers configured, set `THEIA_NATIVE_DEFAULT` on the server. If neither is configured, the deterministic editing tools still work without a model. Theia never substitutes another provider, model or runtime if the chosen one fails.

**Re-check** reads the server's model list; it does not send a prompt or verify vision quality. A missing model needs setup, and a disconnected provider is refused by the server. Old subscription role assignments remain visible as unavailable; Theia neither uses them nor migrates them automatically. In **Settings → Agents**, explicitly assign a local provider to the affected role before relying on its saved setting.

You consent to each editor model job. The prompt and authorized editing evidence go to the selected local model; caption text and frames are off by default and are separate choices. To send frames, the model must support images, its provider must have `THEIA_LMSTUDIO_VISION=1` or `THEIA_OLLAMA_VISION=1`, and you must enable frame sharing for that job. The setting alone is not permission, and Theia does not silently retry without the images.

## 2. Your agent uses Theia (inbound)

The CLI or an MCP client can control the editor while it is running. Neither is required for Theia's own agent, and neither supplies model inference. For example, a CLI workflow can plan without a model; starting a crew job requires `--consent-provider` and uses the server's chosen local model. To configure an optional MCP client:

```sh
pnpm theia mcp-config     # prints the snippets; writes nothing
```

Inbound agents identify themselves with the header `x-studio-client: agent`. They can read projects, plan and apply edit commands to drafts, render, and run the finishing review. They cannot upload, publish a thumbnail, switch a video to public, or change connections. The **External agents** switch in Settings turns all inbound access off; the panel shows when an agent last called and how many calls it made.

## What an agent can and cannot decide

- Tools own everything that changes state or must be repeatable: applying commands, measuring, rendering.
- A model proposes commands for a draft. It never picks a provider, a sharing level or a publishing action.
- You decide consent, sharing, edits to an original, upload and going public. Consent to inference is not approval to save or publish.
- In the production order system, `api-theia-work` proposes card outputs and `api-theia-verify` proposes a verification verdict. Neither grants approval or automatically publishes. Historical worker IDs do not turn into native assignments; select the new adapters explicitly.
