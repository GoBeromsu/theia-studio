# Theia

English · [한국어](README.ko.md) · [Landing page](https://theia-studio.vercel.app)

Theia is a video editing workbench that runs on your Mac. You cut on a real timeline with a monitor, captions, graphics, colour and a channel strip. An agent can do the same edits through the same commands, and you review the result before anything is saved or uploaded. Theia is named after the Greek goddess of sight and light.

Your footage, projects and exports stay on your Mac. The editor agent uses embedded **Senpi `2026.11.21-2`** by default. To select embedded Pi (`@earendil-works/pi-coding-agent` `1.8.0`), start the server with `THEIA_AGENT_RUNTIME=pi`. Both runtimes use the same local model connections and editing permissions. [Agent runtime, tools, call limits and recovery](docs/theia-agent-runtime.md).

## Run it

You need macOS, Node 24 or newer (the embedded Senpi runtime requires Node 24), pnpm 10, and FFmpeg with `drawtext` and `libass` for thumbnails and captions. If your existing FFmpeg passes `pnpm theia doctor`, keep it. On a new Homebrew install, use `brew install node pnpm ffmpeg-full` and put the full build first on your PATH: `export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"`.

```sh
pnpm install --frozen-lockfile
pnpm theia doctor     # checks FFmpeg, encoders, optional tools and local model configuration; does not run a model
pnpm theia start      # opens the editor at http://localhost:5173
```

For development, `pnpm test` prepares missing role data from the mock workers; `pnpm test:fixtures` does just that step. No footage, accounts or private material need to be copied into the checkout. Checks using real recordings or a running local model require their own inputs and are not covered by a mock run. The native transcription integration also checks the exact versions in the [transcription contract](contracts/schemas/tools/transcribe.in.schema.json), including FFmpeg 9.0.2. The editor and its FFmpeg 9.1 regression tests do not use that model pin.

A blank session opens in **Chat**. Use **Chat / Workbench** in the top bar to change views of the same session; Workbench shows its monitor and timeline. The separate layout choice in Settings changes the Workbench panel arrangement. The built-in example is in the project menu under **Example**. Drop a video on the media panel to import it.

**Optional provider sign-in:** open **Settings → Accounts**, or `/editor/accounts` on the local editor. Connect a Claude Console API account or, for eligible accounts, a ChatGPT plan. Neither action changes the editor model or sends a project. [Sign-in, setup and disconnect](docs/provider-accounts.md).

## Interface changes

[DESIGN.md](DESIGN.md) is the shared interface contract for Theia and the operations console. Change its tokens, run `pnpm design:sync`, then `pnpm lint:design`. The [UI audit](docs/design-system/audit.md) records which differences were defects and which are intentional.

## Edit

- **Layout.** In Workbench, the default panel layout keeps sessions on the left, chat in the centre and the video on the right. Group sessions by project without copying media. Switch to the editing layout in Settings for the classic monitor and results panels. Drag the panel edges and the top of the timeline to resize; double-click resets.
- **Timeline.** Tools: Select `V`, Blade `C`, Ripple trim `R`, Slip `Y`; `⌘B` splits at the playhead. Right-click a clip, caption or graphic for its actions. `Space` plays, `I` / `O` mark a range, `⇧Space` plays it, `⌘Z` undoes. Every edit is a checked command, and **History** restores earlier versions.
- **Sound.** Per clip: gain, fades, high-pass, EQ, de-esser, gate, noise reduction and a compressor. Master: stereo width, a 32-band graphic EQ, loudness target and a true-peak limiter. Export measures the finished file and holds the true peak at the ceiling you set.
- **Captions and graphics.** Two-language captions with the spoken word highlighted, term cards that are placed clear of faces, and a finishing pass that proposes caption corrections for you to accept or reject.
- **Export.** H.264 / AAC MP4 with SRT and VTT. Unchanged clips are reused from a cache, so a second export is much faster.

Attach or drop a mix of local video, audio, SRT and WebVTT files in chat. Video enters the timeline; audio enters the library. Captions appear in a preview first. Applying them replaces existing captions and their linked translations. Attaching a file does not grant permission to send it to a model.

## Ask an agent

Open the session chat and type what should change, for example “cut pauses longer than a second and add English captions”. Theia shows which roles the request goes to and why, estimates the number of local model calls, and waits for your consent. The agent's work comes back as a proposal on a draft. You compare it with the current cut and apply or discard it.

To enable model-assisted edits, run a local model server and set its exact local model ID in Theia's server environment before starting Theia. No subscription, agent CLI, sign-in or API key is used for inference.

| Connection | Pin the model with | Where Theia sends the request |
| --- | --- | --- |
| `lmstudio-local` | `THEIA_LMSTUDIO_MODEL` | LM Studio on `127.0.0.1:1234` |
| `ollama-local` | `THEIA_OLLAMA_MODEL` | Ollama on `127.0.0.1:11434` |

With exactly one provider configured, it can be the default if available. With both configured, choose one explicitly in the editor or set `THEIA_NATIVE_DEFAULT` to `lmstudio-local` or `ollama-local`. **Settings → Agents** checks whether the pinned model is listed without running it. An unavailable model, a disconnected provider or an old subscription mapping is not replaced automatically; change the assignment yourself. Manual editing, deterministic tools and export need no model.

Caption text and frames are separate choices for each job. Frames also require a vision-capable model and `THEIA_LMSTUDIO_VISION=1` or `THEIA_OLLAMA_VISION=1` for that provider. The flag does not grant consent. [Connection setup and migration](docs/agents.md).

## Use it from a terminal or your own agent

```sh
pnpm theia tools                                   # the editing tools and their input schemas
pnpm theia call review_edit '{"project_id":"…"}'   # finishing check before export
pnpm theia workflow --help                         # plan, review, save a new draft
pnpm theia mcp-config                              # print config for an optional external MCP client
pnpm theia audio enhance in.wav out.wav --wet 0.7  # local noise reduction; listen before you use the result
```

The CLI and MCP are optional inbound controls, not model providers. They use the same editing commands as the UI. A workflow client can request a crew run with separate consent; the server still owns inference. Tools reference: [docs/cutroom-tools.md](docs/cutroom-tools.md). Tool quality check (`pnpm theia tools check`): [docs/tool-quality.md](docs/tool-quality.md).

## Who decides what

| | |
| --- | --- |
| **Tools** | apply edit commands, measure silence, loudness, faces and free space, render, run the finishing review |
| **Model** | proposes commands for a draft; dry-run first, undo after |
| **You** | consent to each model job and its shared inputs, edit an original, upload, choose a thumbnail, go public |

Uploading and switching a video to public are confirmed by you in the editor. Agents and the CLI are refused on those routes, and the public switch also asks in a native macOS dialog.

For production orders, `api-theia-work` and `api-theia-verify` return structured proposals against the card's evidence. They cannot approve an order or publish it automatically. Old saved worker assignments require an explicit change in Settings. When both model providers are configured, orders and the optional command planner need `THEIA_NATIVE_DEFAULT`; they have no per-role provider picker.

## Status

Version 0.11.0 is distributed as source only. There is no packaged desktop app, bundled model or installer. See the [changelog](CHANGELOG.md) for migration notes. It is built and tested on Apple silicon Macs. The older names Cutroom and YouTube Agent Studio remain in some file names.

Not included: music and voice stem separation, automatic dubbing, brand logos as icons, and a hosted service.

## License

MIT. See [LICENSE](LICENSE). Bundled fonts keep their own licences (SIL Open Font License) in `apps/server/fonts/*/`.
