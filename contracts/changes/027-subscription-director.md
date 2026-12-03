# 027 · Subscription director and source-bound motion overlays

The loopback editor can use a deliberately selected subscription CLI to choose source cuts and graphics. A new asynchronous /editor/director namespace exposes status, start, get and cancellation. Opening a project, polling and rendering never trigger an inference. This is separate from a YouTube upload or permission for an engine card.

Cutroom v1 project files gain an optional graphics array. Each overlay uses an existing clip instance and integer, half-open original media time; old files with no graphics are unchanged. The monitor and FFmpeg renderer consume the same motion layout/timing contract in contracts/editor-motion.ts. Edits must crop/remap graphics like captions; SRT remains for subtitles only.

Provider output is a validated edit decision list with zero-based source/output indices, not code. Source segments use original media times; new graphics/captions are relative to their chosen output segment. Client requests cannot select a shell, binary, model endpoint or input file path. Original media is never an attachment. See docs/cutroom-director.md for user controls and limits.
