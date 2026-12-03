# 028 · Non-destructive cut workbench and per-clip framing

The version-1 local editor JSON stays readable. The only optional saved property is `clips[].framing` (`{ zoom, x, y }`); zoom is 1–2.5, normalised anchors x and y are 0–1, and no other keys are accepted. An untouched clip or a reset omits this property. Zoom crops the composed output after contain/pad, before captions and graphics. The preview and encoder use the same even-pixel crop. This is **static framing per clip**, not a keyframed camera move.

In/Out marks, transcript search, blade/snap controls, viewport zoom and focus are transient local UI state. A ripple edit changes only the sequence and its source-anchored captions/graphics; an invalid or entire-sequence deletion cannot partially apply. A split or range removal preserves a clip instance’s own framing, even if two clips use the same asset. Every edit participates in the existing undo, autosave and version-conflict paths. The director still receives no new media/text by default. No changes to OAuth/account choice, publication or fees.

Tests: `contracts/tests/editor-framing.test.ts`, `apps/server/test/editor-framing-render.test.ts`, `apps/web/src/editor/{rangeCut,timelineSnap,CutDesk}.test.*`, and `apps/web/editor-e2e/workbench.spec.ts`. See [cut workbench](../../docs/cutroom-workbench.md).

## Shared 30fps edit clock

`contracts/editor-clock.ts` gives output frame k one integer-millisecond stamp, `ceil(k*100/3)` (0, 34, 67, 100, …). The monitor, range cuts, caption ranges, graphic frames and the exporter all read this table. The only behaviour change is `frameAt` at stamps that are not multiples of 100 ms: 34 ms is frame 1, not frame 2. Before this, removing [34, 67) exported the wrong source frame after the cut; `apps/server/test/editor-range-cut-render.test.ts` decodes real FFmpeg frames to pin the fix.
