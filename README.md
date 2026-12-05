# Theia

English · [한국어](README.ko.md) · [Landing page](https://theia-studio.vercel.app)

Theia is a video editing workbench that runs on your Mac. You cut on a real timeline with a monitor, captions, graphics, colour and a channel strip. An agent can do the same edits through the same commands, and you review the result before anything is saved or uploaded. Theia is named after the Greek goddess of sight and light.

Nothing runs in the cloud. Your footage, projects and exports stay in a folder on your Mac.

## Run it

You need macOS, Node 22.18 or newer, pnpm 10, and FFmpeg with `drawtext` and `libass` for thumbnails and captions. If your existing FFmpeg passes `pnpm theia doctor`, keep it. On a new Homebrew install, use `brew install node pnpm ffmpeg-full` and put the full build first on your PATH: `export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"`.

```sh
pnpm install --frozen-lockfile
pnpm theia doctor     # checks FFmpeg, encoders, optional models and agent CLIs, and says how to fix what is missing
pnpm theia start      # opens the editor at http://localhost:5173
```

For development, `pnpm test` prepares missing role data from the mock workers; `pnpm test:fixtures` does just that step. No footage, accounts or private material need to be copied into the checkout. The separate real-recording and external-model checks require their own inputs and are not covered by a mock run. The native transcription integration also checks the exact versions in the [transcription contract](contracts/schemas/tools/transcribe.in.schema.json), including FFmpeg 9.0.2. The editor and its FFmpeg 9.1 regression tests do not use that model pin.

The first run opens an empty project. The built-in example is in the project menu under **Example**. Drop a video on the media panel to import it.

## Interface changes

[DESIGN.md](DESIGN.md) is the shared interface contract for Theia and the operations console. Change its tokens, run `pnpm design:sync`, then `pnpm lint:design`. The [UI audit](docs/design-system/audit.md) records which differences were defects and which are intentional.

## Edit

- **Layout.** Left is preparation (media, captions, style, clip). The centre is the monitor. Right is results (edit, crew, shorts, thumbnails). Drag the panel edges and the top of the timeline to resize; double-click resets.
- **Timeline.** Tools: Select `V`, Blade `C`, Ripple trim `R`, Slip `Y`; `⌘B` splits at the playhead. Right-click a clip, caption or graphic for its actions. `Space` plays, `I` / `O` mark a range, `⇧Space` plays it, `⌘Z` undoes. Every edit is a checked command, and **History** restores earlier versions.
- **Sound.** Per clip: gain, fades, high-pass, EQ, de-esser, gate, noise reduction and a compressor. Master: stereo width, a 32-band graphic EQ, loudness target and a true-peak limiter. Export measures the finished file and holds the true peak at the ceiling you set.
- **Captions and graphics.** Two-language captions with the spoken word highlighted, term cards that are placed clear of faces, and a finishing pass that proposes caption corrections for you to accept or reject.
- **Export.** H.264 / AAC MP4 with SRT and VTT. Unchanged clips are reused from a cache, so a second export is much faster.

## Ask an agent

Press `⌘K` (or `/`) to focus the prompt bar between the monitor and the timeline, and type what should change, for example “cut pauses longer than a second and add English captions”. Theia shows which roles the request goes to and why, how many subscription calls it will make, and waits for your consent. The agent's work comes back as a proposal on a draft. You compare it with the current cut and apply or discard it.

Theia does not sell or proxy models. It uses the agent CLI you already installed and logged into with your own plan:

| Connection | Route |
| --- | --- |
| Claude plan | Claude Code |
| ChatGPT plan | Codex or GJC |
| Local | built-in tools, no model |

**Settings → Agents** lists each connection with its status (connected, login needed, not installed, disconnected), a re-check button, a switch to connect or disconnect, and the command to log in. A disconnected provider is refused by the server, and Theia never falls back to a different provider or to paid API billing on its own. Details: [docs/agents.md](docs/agents.md).

## Use it from a terminal or your own agent

```sh
pnpm theia tools                                   # the editing tools and their input schemas
pnpm theia call review_edit '{"project_id":"…"}'   # finishing check before export
pnpm theia workflow --help                         # plan, review, save a new draft
pnpm theia mcp-config                              # connect Claude Code, Codex or any MCP client
pnpm theia audio enhance in.wav out.wav --wet 0.7  # local noise reduction; listen before you use the result
```

The UI, the CLI and MCP use one tool registry, so an edit made by an agent is the same edit you would make by hand. Tools reference: [docs/cutroom-tools.md](docs/cutroom-tools.md). Tool quality check (`pnpm theia tools check`): [docs/tool-quality.md](docs/tool-quality.md).

## Who decides what

| | |
| --- | --- |
| **Tools** | apply edit commands, measure silence, loudness, faces and free space, render, run the finishing review |
| **Model** | proposes commands for a draft; dry-run first, undo after |
| **You** | consent to subscription use, what is shared with a model, editing an original, uploading, choosing a thumbnail, going public |

Uploading and switching a video to public are confirmed by you in the editor. Agents and the CLI are refused on those routes, and the public switch also asks in a native macOS dialog.

## Status

Theia is a source project under active development (version 0.10.0, see [CHANGELOG.md](CHANGELOG.md)). There is no packaged desktop app yet. It is built and tested on Apple silicon Macs. The older names Cutroom and YouTube Agent Studio remain in some file names.

Not included: music and voice stem separation, automatic dubbing, brand logos as icons, and a hosted service.

## License

MIT. See [LICENSE](LICENSE). Bundled fonts keep their own licences (SIL Open Font License) in `apps/server/fonts/*/`.
