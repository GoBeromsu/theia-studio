// Full-frame explainer ('term' display 'full'): layout, validation and a real FFmpeg burn of the same geometry the preview uses.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { CAPTION_BANDS, graphicLayout, MOTION_ACCENT, sequenceGraphics, validateEditorGraphics, type EditorGraphic } from '../../../contracts/editor-motion.ts';
import { applyCommands } from '../../../contracts/editor-commands.ts';
import { motionFilters } from '../src/editor/render-motion.ts';

const term = (over: Partial<EditorGraphic> = {}): EditorGraphic => ({ id: 'g', clipId: 'c', kind: 'term', text: 'Embedding', def: 'Text turned into numbers so similar meanings sit close together.', ko: '뜻이 비슷한 글을 가깝게 두는 숫자 표현', icon: 'vector', startMs: 0, endMs: 1500, ...over });
const project = (g: EditorGraphic[], aspect: EditorProject['aspect'] = '16:9'): EditorProject => ({ version: 1, title: 't', aspect, muted: false, clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 2000 }], captions: [], graphics: g } as EditorProject);

describe('term display: full', () => {
  it.each(['16:9', '9:16', '1:1'] as const)('%s: plate covers the frame, stack is centred and stays above the bottom caption lane', (aspect) => {
    const l = graphicLayout(term({ display: 'full' }), aspect), c = l.card!;
    expect(c.rect).toEqual({ x: 0, y: 0, w: l.width, h: l.height }); expect(l.slide).toBe(0);
    expect(Math.abs(c.tile.x + c.tile.size / 2 - l.width / 2)).toBeLessThanOrEqual(1);
    for (const t of c.texts) { expect(t.align).toBe('center'); expect(t.x).toBe(Math.round(l.width / 2)); }
    const last = c.texts.at(-1)!; expect(last.top + last.lines.length * last.lineHeight).toBeLessThanOrEqual(CAPTION_BANDS.bottom[0] * l.height);
    expect(c.tile.color).toBe(MOTION_ACCENT);
  });
  it('absent display = exactly the old card; display only on term; card is never stored', () => {
    expect(graphicLayout(term(), '16:9')).toEqual(graphicLayout(term({ display: 'card' }), '16:9'));
    const p = project([]);
    expect(validateEditorGraphics([term({ display: 'full' })], new Map(p.clips.map((c) => [c.id, c])) as never)).toBe(true);
    expect(validateEditorGraphics([term({ display: 'wide' as never })], new Map(p.clips.map((c) => [c.id, c])) as never)).toBe(false);
    expect(validateEditorGraphics([{ id: 'g', clipId: 'c', kind: 'title', text: 'x', startMs: 0, endMs: 900, display: 'full' } as EditorGraphic], new Map(p.clips.map((c) => [c.id, c])) as never)).toBe(false);
    const add = (display?: string) => applyCommands(p, [{ op: 'add_graphic', kind: 'term', start_ms: 0, end_ms: 1500, text: 'QMD', def: 'Local search over Markdown notes.', ...(display ? { display } : {}) } as never], { assets: {} } as never);
    const full = add('full'), card = add('card'), none = add();
    expect(full.ok && full.project.graphics![0]!.display).toBe('full');
    expect(card.ok && 'display' in card.project.graphics![0]!).toBe(false);
    expect(none.ok && 'display' in none.project.graphics![0]!).toBe(false);
    const bad = applyCommands(p, [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 1500, text: 'x', display: 'full' } as never], { assets: {} } as never);
    expect(bad.ok).toBe(false);
  });
  it('real FFmpeg: dark plate over the whole frame, crimson tile and white term centred (same geometry as the preview)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'term-full-'));
    try {
      const p = project([term({ display: 'full' })]), l = graphicLayout(p.graphics![0]!, '16:9'), W = l.width, H = l.height;
      const filters = await motionFilters(p, p.clips[0]!, 0, dir, 0, sequenceGraphics(p));
      expect(filters.join(',')).toMatch(/text_align=C/);
      const n = 22; // hold frame
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=0xB0B0B0:s=${W}x${H}:r=30:d=1`, '-vf', `${filters.join(',')},select=eq(n\\,${n})`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { cwd: dir, maxBuffer: 64_000_000 });
      const px = (x: number, y: number): [number, number, number] => { const i = (y * W + x) * 3; return [raw[i]!, raw[i + 1]!, raw[i + 2]!]; };
      for (const [x, y] of [[4, 4], [W - 5, 4], [4, H - 5], [W - 5, H - 5]] as const) expect(Math.max(...px(x, y))).toBeLessThan(40);   // plate covers corners
      const c = l.card!, tc = px(c.tile.x + 2, c.tile.y + 2); expect(tc[0]! - tc[1]!).toBeGreaterThan(70);   // crimson tile corner
      const t = c.texts[0]!; let n2 = 0, sx = 0;
      for (let y = t.top; y < t.top + t.lineHeight * t.lines.length; y++) for (let x = 0; x < W; x++) { const q = px(x, y); if (q[0]! > 215 && q[1]! > 215 && q[2]! > 215) { n2++; sx += x; } }
      expect(n2).toBeGreaterThan(t.fontSize * 4); expect(Math.abs(sx / n2 - W / 2)).toBeLessThan(W * 0.03);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
