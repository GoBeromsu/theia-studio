# Term card face check

`refineTermCommands(root, project, commands) -> Promise<{ commands, skipped, checks }>` (apps/server/src/editor/term-face-check.ts)
runs on the `add_graphic` commands of `planExplainers` (glossary-cards.ts) before they are applied. It is local and bounded; it never
writes a project, never calls a provider, and keeps no image (temporary PNGs are deleted before it returns).

## What it measures
- For each `term` command (first 8; later ones are `unchecked`) it takes 3 CLEAN frames at 25 / 50 / 75 % of the card's time (max 24 frames).
  Clean = no graphics, no captions: source time = clip.inMs + (sequence time - clip start), then the exporter's own picture steps
  (scale to fit, pad, `framingFilters` static punch-in), so face boxes are in OUTPUT/display coordinates. ffmpeg runs with one thread.
- Faces: `detectFaces` (Apple Vision via thumbnail-face.ts, local). Every face with score >= 0.3, in every sample, becomes a protected head
  (hair above, ears and chin below; turned heads get the far side), so a second person is protected too.
- The card rectangle comes from the same `termLayout` the preview and export draw. It must stay in frame, off every protected head
  (+2 % margin for head movement) and off the caption lane of `project.captionStyle.position`.

## Decision
1. The planned `place` is tried first, then its mirror, then the other places.
2. Clear place found: `certified` (planned one, ONLY when all 3 sampled frames were made and each had a detection), `partial` (planned one kept on partial evidence: fewer than 3 frames made, or some frames without a detection; NOT certified) or `moved` (another place; the command's `place` is replaced, nothing else changes).
   Frame counts are separate facts: `frames` = clean frames measured (of 3), `framesWithFaces` = how many of them had a detection, `coverage` = full | partial | none.
   On partial evidence a candidate place must ALSO clear the typical-speaker box (the planner's conservative default), because a head may sit in the unmeasured frames.
3. None clear: the command is dropped and listed in `skipped` (`no_safe_position`). No position is invented.
4. Could not measure (no Vision/`swiftc`, no frame, no face found in any sample, 9th+ card): the command is returned unchanged, with `checks[i].status`
   `unknown` or `unchecked` and a reason saying "not certified safe". Only `certified` means fully measured-clear; `moved` was clear on what was measured (check `coverage`); `partial`, `unknown` and `unchecked` are never "safe". A UI or report
   must show `unknown`/`unchecked` differently from `certified` (e.g. a muted "not checked" badge) and must not call them safe.

## Integration (finish-pass.ts or any caller)
```ts
const plan = planExplainers(project, opts);
const refined = await refineTermCommands(root, project, plan.commands);
// apply refined.commands; report refined.skipped and refined.checks next to plan.skipped
```
Tests: apps/server/test/term-face-check.test.ts (synthetic faces; one real-FFmpeg test on a generated clip that checks pad/framing coordinates).
Limits: no photo or real project fixture; Vision is macOS only; a face the detector misses looks like "no face" and stays `unknown`.

## Wiring (finish pass, finish dialog, planning tool)
- **finish-pass.ts**: `registerFinishPass(app, root, align?, refine = refineTermCommands)` (the 4th argument is the test seam). When "첫 등장 용어 설명" is on, the background job plans cards on the aligned project and measures them (`cardPlan`) after the word step, so the **preview** shows the final place and status per card. A failing helper never fails the job: cards keep the planned place and show `unknown`.
- **Save** plans cards on the FINAL captions (accepted patches applied). If `termPlanKey` (aspect, caption lane, clips incl. framing, planned commands) equals the preview's, the preview's measurement is reused (no second sampling); otherwise it measures again and saves exactly that answer. The saved draft gets `refined.commands` only; skipped cards are not saved. The 201 body adds `cardChecks` (count per status) and `cardsSkipped`.
- **Races**: a job is claimed (`phase: 'saving'`) before the first `await`, so a second save of the same job gets 409; a failed save returns the job to `ready`. The source is re-read synchronously inside `saveNewEditorDraft`: a revision saved while measuring is a 409 `stale_revision` and creates no draft. Nothing is ever written to the source project.
- **plan_glossary_graphics** stays read-only. `refine_faces: true` (default false) runs the same local measurement and returns `face_check { checks, skipped, note }` and refined `commands`. The handler is now async: the tools.ts wrapper that maps errors must `await` it (`handler: async (a) => { try { return await t.handler(a); } catch (e) { ... } }`).
- **Dialog** (FinishDialog.tsx): per card the Korean place plus 확인됨 / 위치 이동 / 일부만 측정 / 미확인 / 미검사 with a tooltip "샘플 N장 중 M장에서 얼굴 감지"; a line "카드마다 샘플 3장 기준 · 연속 확인 아님"; skipped cards with reason (예: 안전한 자리 없음).
- Privacy: everything is local (ffmpeg + Apple Vision), frames live in a temp folder deleted before returning, responses contain no paths, no remote call.
- Tests: apps/server/test/finish-cards-face.test.ts, term-face-check.test.ts, apps/web/src/editor/finish-dialog-cards.test.tsx.
