# Changelog

Versions follow [Semantic Versioning](https://semver.org). Until 1.0, a minor version may change project or command formats; the notes say so when it does.

## 0.11.0 - 2026-12-06

- **Native editor agent.** Senpi (`2026.11.21-2`) is embedded by default. Select upstream Pi (`1.8.0`) with `THEIA_AGENT_RUNTIME=pi`. Both use the same host-controlled tools and a locally configured LM Studio or Ollama model. Neither requires a model CLI or logs in to a provider. Requests are scoped and proposals are reviewed before applying. [Runtime and migration](docs/theia-agent-runtime.md).
- **Optional accounts.** Settings can connect Claude Console or an eligible ChatGPT plan on this Mac. Connecting an account does not route inference to it, charge for a model call, or share a project. [Setup and limitations](docs/provider-accounts.md).
- **Editing workspace.** A blank session starts in Chat. Switch between **Chat** and **Workbench** in the top bar without opening a different session. In Workbench, the layout setting separately controls panel arrangement. Group sessions without copying media. Drop local video, audio and SRT/WebVTT together in chat; review and explicitly apply subtitles before they replace captions. [Workbench guide](docs/cutroom-workbench.md).
- **Upgrade from 0.10.** Use Node 24 or newer; select native connections for previously assigned subscription roles. New production databases use separate Theia work and verification roles. Existing assignments are not silently migrated. Manual editing and export still work without a model. This release contains source, not a signed desktop binary or bundled model.

## 0.10.0 - 2026-12-05

### Added
- One shared interface contract in [DESIGN.md](DESIGN.md): 20 color roles per theme and scales for text, spacing, corners and control heights. Run `pnpm design:sync` to generate CSS, `pnpm lint:design` to verify it, and `pnpm design:audit --all` to see the remaining intentional pixel values.
- A build and CI gate for token drift, contrast, CSS usage and official shadcn lint rules. Reviewed instrument and media pixels are scoped to their selectors rather than exempting whole UI directories.

### Changed
- Selected panels use a neutral surface; keyboard focus has an independent outline; the playhead keeps its time color. Dark and Grey remain editor choices even on a light desktop. The operations console follows the operating system.
- Opaque navigation replaces the decorative backdrop in the operations console. Regular buttons and single-line controls share a height; the order form fits narrow screens. Video, caption and timeline coordinate formats are unchanged.

### Fixed
- Insight charts and long text inputs fit a 320px viewport without changing the charts' data coordinates.
- The tool checker now waits for queued render cleanup before hashing the next operation. A read-only tool that actually writes a file still fails the check.
- On FFmpeg 9.1, a CleanShot composite no longer stalls when a late camera supplies the microphone. The workaround only changes that AAC encoder path; track timing, bitrate and the other offset cases are unchanged.
- Switching between graphic types no longer changes React hook order. The complete editor and operations application now passes one TypeScript check in CI.
- A fresh public clone can exercise the operations console and preview files using synthetic fixtures. `pnpm test` prepares missing mock role data without replacing an existing set. The release CI checks the required FFmpeg filters and treats failures of the offline tool scorecard as blocking.

## 0.9.0 - 2026-12-03

### Added
- Multi-track timeline. V1 stays the magnetic storyline; V2, V3, V4 hold freely placed video clips (no ripple, gaps allowed) and the upper track covers what is below. A clip dropped on V2..V4 is full frame (`fit` contain; cover and the 30 % corner picture-in-picture are clip-menu presets). A2 and A3 hold free audio clips, including the sound of a video asset. Project format: optional `overlays[].fit`, `overlays[].lane` 4, `music[].lane` 3 and `tracks`; old projects load and export byte for byte as before.
- Track headers always visible (V4..V1, A1..A3, empty tracks thin): eye, lock, M, S and a level readout, stored with `set_track`. Hidden and muted tracks are left out of the preview and the export; solo is preview-only. A locked track refuses every edit and drop.
- Commands `split_overlay`, `duplicate_overlay`, `set_track`; error code `track_locked`. Tools `place_clips` (read-only planner) and `list_tracks`; skill `/배치` (`/arrange`).
- Media bin multi-select (⌘/Ctrl or Shift click): dragging one carries all of them onto a track end to end. Console A2/A3 strips with M and S.

- `pnpm theia tools check`: one scorecard for every tool (contract, behaviour, safety, coverage); see docs/tool-quality.md.

## 0.8.0 - 2026-12-03

### Added
- Audio console (X32-style): CLIP, A1, A2 strips for parts of the programme and a separate MAIN LR strip for the whole video, each labelled with its scope. Faders, encoders, real meters from the preview chain, measured numbers when stopped.
- Recommendations: the thumbnail tab shows three different concepts with measured reasons and "Use this"; the shorts tab ranks recommended segments with a score breakdown and makes one short per row. Tools `recommend_thumbnails`, `recommend_shorts`, `use_thumbnail`.
- Motion: `place` for every graphic kind, `set_graphic`, project `motion` (calm, standard, lively) with a numbered chapter card, and `plan_graphic_placement`, which measures the face locally and moves graphics off it. `review_edit` warns with `graphic_covers_face`. Skill `/motion`.

### Fixed
- Graphic text no longer breaks in the middle of a Latin word when a space is available.

## 0.7.0 - 2026-12-03

### Added
- Chat panel on the right (default tab). One input with `/` skills and `@` mentions of clips, captions and ranges; each run shows its steps as collapsible rows, with the tool name and arguments one click away; a finished draft arrives as a card with Open draft. Cmd+K or `/` focuses it.
- Skills: named recipes that only call registered tools, on a new draft, never on the source project. `auto-edit`, `silence`, `captions`, `loudness`, `glossary`, `review`, `shorts`, `thumbnails`, `audio-check`. Routes under `/editor/skills`, tools `list_skills` / `run_skill` / `skill_status`, and `pnpm theia skill <id> <project>`. See docs/skills.md.
- Audio tools (FFmpeg, no model): `analyze_audio_quality`, `compare_audio`, and `enhance_audio`, which refuses a result whose energy above 6 kHz rose by more than 1 dB.
- Cut planning tools: `plan_silence_cut` (padding, word-edge guard, `threshold_db`), `plan_captions`, and `plan_cuts_external` for an installed auto-editor.
- Auto-edit fits the pause threshold to the measured noise floor, so outdoor recordings are not judged against a studio threshold.

### Changed
- Timeline lanes draw by level of detail: captions too narrow to read merge into one calm bar per run ("자막 488") instead of hundreds of slivers; short video clips become a filmstrip with cut marks; graphics cluster into counted chips; gain badges appear only where they fit.
- The centre prompt row is gone; the monitor uses that space.
- `analyze_audio_quality` measures projects of any clip count.

### Removed
- PromptComposer (replaced by the chat panel).

## 0.6.1 (2026-12-03)

### Fixed
- `theia audio enhance` distorted stereo recordings whose left and right differ (wind, room tone). It derived one gain per sample from the mono sum and applied it to both channels, which added energy above 6 kHz (up to +10.5 dB on a 26-minute outdoor recording). Each channel is now cleaned on its own and blended with its own original; on the same recording no 5-second window gains high-band energy. The command also warns when the result has more high-band energy than the input.
- The editor preview hard-clipped clips with a positive gain, because a boosted clip went straight to the browser output. A safety limiter now sits at the end of the preview chain. Exports were not affected: they normalise and limit.
- A combined request such as "trim silence and add English captions" no longer runs only the local silence trim; it goes to the crew.

### Changed
- The prompt composer is one message box with a send button. Role chips, models, presets and the call count are behind "⋯".

## 0.6.0 (2026-12-03)

First release under the name Theia (formerly Cutroom).

### Added
- Prompt composer in the centre of the workbench (`⌘K`): one request is routed to the cut, audio, caption, motion, colour and translate roles, with the reason shown.
- Agent connections in Settings: status, re-check, connect and disconnect per provider, and a switch for external agents (MCP and CLI).
- `pnpm theia` CLI: `start`, `doctor`, `tools`, `call`, `workflow`, `mcp-config`, `audio enhance`, `audio diarize`.
- `review_edit`: a read-only finishing check for flash cuts, caption reading speed, an opening card that repeats the title, limiter ceiling and more, each with the basis of its limit.
- 32-band master graphic EQ, the same in preview and export. Command: `set_master` with `geq_bands`.
- Resizable side panels and timeline, context menus on timeline items, Ripple trim and Slip tools, a thumbnails result tab, grade presets, prompt presets.
- Term cards measure faces and busy areas on real frames and switch to a full-frame explainer when no place is clear (`display: "full"`).
- Korean and English interface.

### Changed
- Agents and the CLI identify as `x-studio-client: agent`. That identity can call tools and is refused on every publishing route. A live public switch also needs a native macOS confirmation.
- The exported file's true peak is measured after the AAC encode. If it is above the ceiling, the audio alone is lowered and encoded again.
- Accent colour is crimson; yellow accents are gone from graphics, thumbnails and the timeline.

### Fixed
- A local agent could reach the public-visibility route with the web client header.
- The finished export was hashed again on every public review.
- A stale thumbnail request could land on a different project.
