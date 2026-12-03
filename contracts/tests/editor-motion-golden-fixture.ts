import { graphicLayout, graphicsAtFrame, sequenceGraphics, type EditorGraphic, type EditorGraphicKind, type EditorGraphicStyle } from '../editor-motion.ts';

/** Every kind x style x aspect as saved BEFORE graphic places and project motion existed (no `place`, no `motion`).
 * The snapshot was written from b7a68db; any change to it means an existing project would render differently. */
const KINDS = ['title', 'lower-third', 'callout', 'hook', 'quote', 'chapter', 'cta'] as const satisfies readonly EditorGraphicKind[];
const TEXTS = ['짧은 문장', 'Cutroom 모션 タイトル 標題 — a longer line that wraps across the frame', '가'.repeat(60)];
export function legacyGoldens() {
  const out: Record<string, unknown> = {};
  for (const aspect of ['16:9', '9:16', '1:1'] as const) for (const kind of KINDS) for (const style of [undefined, 'bold', 'box'] as (EditorGraphicStyle | undefined)[]) {
    for (const [i, text] of TEXTS.entries()) out[`${aspect} ${kind} ${style ?? 'clean'} ${i}`] = graphicLayout({ kind, text, ...(style ? { style } : {}) }, aspect);
    const graphics: EditorGraphic[] = [{ id: 'g', clipId: 'c', kind, text: TEXTS[1]!, startMs: 100, endMs: 2100, ...(style ? { style } : {}) }];
    const p = { aspect, clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 2400 }], graphics };
    const seq = sequenceGraphics(p);
    out[`${aspect} ${kind} ${style ?? 'clean'} frames`] = Array.from({ length: 66 }, (_, f) => graphicsAtFrame(p, f, seq).map((v) => ({ f, state: v.state, offset: v.offset, rule: v.rule ?? null })));
  }
  return out;
}
