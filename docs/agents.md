# Connecting agents

Theia has two kinds of agent connection. Both are visible and switchable in **Settings → Agents**.

## 1. Theia uses your agent (outbound)

When you send a prompt, Theia starts an agent CLI that is already installed on your Mac and logged in with your own subscription. Theia does not hold your credentials and does not log in for you.

| Connection | CLI it runs | To log in |
| --- | --- | --- |
| Claude plan | `claude` (Claude Code) | run `claude` once and sign in |
| ChatGPT plan | `codex` or `gjc` | `codex login`, or log in to GJC |
| Local | none | nothing to connect |

Each row in Settings shows one of: **connected**, **login needed**, **not installed**, **disconnected** (you switched it off) or **blocked** (Theia could not prove the route stays inside your subscription, so it will not run it). **Re-check** probes the CLI again without calling a model. The switch connects or disconnects the provider. A disconnected provider is refused by the server, not just hidden, and a role assigned to it shows a warning before you send anything.

What an agent receives is decided per request: by default the project title is hidden and no caption text or frames are sent. Sharing caption text or still frames is a separate, explicit choice next to the prompt. Each run needs your consent because it spends subscription usage.

## 2. Your agent uses Theia (inbound)

Any MCP client or script can call Theia's editing tools while the editor is running:

```sh
pnpm theia mcp-config     # prints the snippets; writes nothing
```

Inbound agents identify themselves with the header `x-studio-client: agent`. They can read projects, plan and apply edit commands to drafts, render, and run the finishing review. They cannot upload, publish a thumbnail, switch a video to public, or change connections. The **External agents** switch in Settings turns all inbound access off; the panel shows when an agent last called and how many calls it made.

## What an agent can and cannot decide

- Tools own everything that changes state or must be repeatable: applying commands, measuring, rendering.
- A model proposes commands for a draft. It never picks a provider, a sharing level or a publishing action.
- You decide consent, sharing, edits to an original, upload and going public.
