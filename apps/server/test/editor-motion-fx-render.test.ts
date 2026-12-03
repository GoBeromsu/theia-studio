import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { fxFor, fxLayout, fxStateAt, motionAtFrame, isFxFrame } from '../../../contracts/editor-motion-fx.ts';
import { PROJECT_MOTIONS, sequenceGraphics, type EditorGraphicKind } from '../../../contracts/editor-motion.ts';
import { evalFf } from '../../../contracts/tests/ff-expr.ts';
import { fxBoxFilters, fxTextFilter, motionFilters } from '../src/editor/render-motion.ts';

const KINDS = ['title', 'lower-third', 'callout', 'hook', 'quote', 'chapter', 'cta'] as const satisfies readonly EditorGraphicKind[];
const parseBox = (f: string) => {
  const m = /^drawbox=x=(-?\d+):y=(-?\d+):w=(\d+):h=(\d+):color=0x([0-9A-Fa-f]{6})@([\d.]+):t=fill:enable='between\(n,(\d+),(\d+)\)'$/.exec(f)!;
  return { x: +m[1]!, y: +m[2]!, w: +m[3]!, h: +m[4]!, color: `#${m[5]}`, a: +m[6]!, from: +m[7]!, to: +m[8]! };
};
const field = (f: string, k: string) => new RegExp(`:${k}='([^']*)'`).exec(f)![1]!;

describe('project motion: export filters match the preview state frame by frame', () => {
  it('drawbox runs reproduce every box piece state; drawtext x/y/alpha expressions equal the preview values', () => {
    for (const m of PROJECT_MOTIONS) for (const kind of KINDS) for (const style of [undefined, 'box'] as const) for (const frames of [75, 16]) {
      const fx = fxLayout({ kind, text: kind === 'chapter' ? '3. 결론' : '평범함이 쌓이면 비범함이 된다 정말로', ...(style ? { style } : {}) }, '16:9', m, frames, 3), lo = 40;
      const boxes = fxBoxFilters(fx, lo).map(parseBox);
      for (let k = 0; k < frames; k++) {
        const want = fxStateAt(fx, k).filter((s) => s.piece.type === 'box').flatMap((s) => {
          const a = Math.round((s.piece as { alpha: number }).alpha * s.opacity * 1000) / 1000; return s.rect!.w >= 1 && s.rect!.h >= 1 && a > 0 ? [{ ...s.rect!, a }] : [];
        });
        const got = boxes.filter((b) => b.from <= lo + k && lo + k <= b.to).map(({ x, y, w, h, a }) => ({ x, y, w, h, a }));
        expect(got, `${m} ${kind} ${style} k=${k}`).toEqual(want);
      }
      for (const [i, p] of fx.pieces.entries()) {
        if (p.type !== 'text') continue;
        const f = fxTextFilter(p, `t${i}.txt`, lo, frames, 'Apple SD Gothic Neo');
        for (let k = 0; k < frames; k++) {
          const s = fxStateAt(fx, k)[i]!, n = lo + k, tw = 0;
          expect(evalFf(field(f, 'x'), { n, tw }), `${m} ${kind} x k=${k}`).toBeCloseTo((p.align === 'left' ? p.x : p.x) + s.dx, 6);
          expect(evalFf(field(f, 'y'), { n }), `${m} ${kind} y`).toBeCloseTo(p.top + s.dy, 6);
          expect(Math.min(1, Math.max(0, evalFf(field(f, 'alpha'), { n }))), `${m} ${kind} alpha`).toBeCloseTo(s.opacity, 6);
        }
        expect(f).toContain(`enable='between(n,${lo},${lo + frames - 1})'`);
      }
    }
  });
  it('motionFilters uses fx only when the project has motion, writes each text run to its own data file, and the preview helper agrees', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fx-render-'));
    try {
      const p: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 6000 }], captions: [],
        graphics: [{ id: 'q', clipId: 'c', kind: 'quote', text: '가'.repeat(40), startMs: 500, endMs: 4000 }] };
      const legacy = await motionFilters(p, p.clips[0]!, 0, dir, 0);
      const fx = await motionFilters({ ...p, motion: 'standard' }, p.clips[0]!, 0, dir, 0);
      expect(legacy.join('\n')).not.toEqual(fx.join('\n'));
      const seq = sequenceGraphics(p), lay = fxFor(seq[0]!, { ...p, motion: 'standard' }, seq)!;
      const texts = lay.pieces.flatMap((x, i) => (x.type === 'text' ? [[i, x.lines.join('\n')] as const] : []));
      expect(texts.length).toBeGreaterThanOrEqual(2);
      for (const [i, body] of texts) expect(readFileSync(join(dir, `graphic-0-0-${i}.txt`), 'utf8')).toBe(body);
      const f = motionAtFrame({ ...p, motion: 'standard' }, seq[0]!.startFrame + 30)[0]!;
      expect(isFxFrame(f) && f.states).toEqual(fxStateAt(lay, 30));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
