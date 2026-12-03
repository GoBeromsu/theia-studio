import { graphicLayout, graphicsAtFrame, sequenceGraphics, type EditorGraphic } from '../editor-motion.ts';

const TEXTS = { title: 'Cutroom 모션 タイトル 標題', 'lower-third': '고범수 · Beomsu Koh — 서비스를 만들고 일과 삶을 기록합니다 Building software', callout: '구독 Subscribe 登録' } as const;
const LONG = ['가'.repeat(60), 'Subscribe for more weekly deep dives on agents and editors!', 'x'];
/** Layout + per-frame motion of the three original kinds with no `style` (what the preview draws). */
export function v1Layouts() {
  const out: Record<string, unknown> = {};
  for (const aspect of ['16:9', '9:16', '1:1'] as const) {
    for (const kind of ['title', 'lower-third', 'callout'] as const) {
      for (const [i, text] of [TEXTS[kind], ...LONG].entries()) out[`${aspect} ${kind} ${i}`] = graphicLayout({ kind, text }, aspect);
      const graphics: EditorGraphic[] = [{ id: 'g', clipId: 'c', kind, text: TEXTS[kind], startMs: 100, endMs: 1100 }];
      const p = { aspect, clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 1200 }], graphics };
      const seq = sequenceGraphics(p);
      out[`${aspect} ${kind} frames`] = Array.from({ length: 36 }, (_, f) => graphicsAtFrame(p, f, seq).map(v => ({ f, enter: v.state.enter, opacity: v.state.opacity, offset: v.offset, rule: v.rule ?? null })));
    }
  }
  return out;
}
