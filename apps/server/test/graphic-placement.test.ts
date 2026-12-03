import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { GRAPHIC_PLACES, OUTPUT_SIZE, graphicLayout, graphicRect, type EditorGraphic } from '../../../contracts/editor-motion.ts';
import { applyCommands } from '../../../contracts/editor-commands.ts';
import {
  area, candidatesFor, choose, clearPlacementCache, faceCover, intersect, judge, longestRun, placementForReview, planGraphicPlacement, protectedPx, sampleTimes, score,
  type PlacementDeps, type Rect,
} from '../src/editor/graphic-placement.ts';
import { editLintTools, faceFindings } from '../src/editor/edit-lint.ts';
import { headBox } from '../src/editor/term-face-check.ts';
import type { FaceBox, FaceScan } from '../src/editor/thumbnail-face.ts';

// Synthetic: frames are fake file names that carry their source time; the "detector" returns a face whose position is a
// function of time (a speaker walking across the frame with a handheld camera).
const W = 1920, H = 1080;
const project = (graphics: EditorGraphic[], extra: Partial<EditorProject> = {}): EditorProject => ({ version: 1, title: 't', aspect: '16:9', muted: false,
  clips: [{ id: 'c', assetId: 'asset', inMs: 0, outMs: 60_000 }], captions: [], graphics, ...extra });
const g = (id: string, kind: EditorGraphic['kind'], startMs: number, endMs: number, more: Partial<EditorGraphic> = {}): EditorGraphic => ({ id, clipId: 'c', kind, text: kind === 'chapter' ? '02 시작하기' : '여기를 보세요 지금', startMs, endMs, ...more });
function fake(faceAt: (ms: number) => FaceBox[], log: { frames: number; detects: number } = { frames: 0, detects: 0 }): PlacementDeps & { log: typeof log } {
  return { log, statSource: async () => 'synthetic-id', resolveAsset: () => ({ path: '/synthetic.mp4' }),
    extractFrame: async ({ dir, sourceMs }) => { log.frames++; return join(dir, `t${sourceMs}.png`); },
    detect: async (_root, files) => { log.detects++; return new Map(files.map((f): [string, FaceScan] => [f, { w: 960, h: 540, faces: faceAt(Number(/t(\d+)\.png/.exec(f)![1])) }])); } };
}
const face = (x: number, y: number, w = 0.12, h = 0.22, conf = 0.9): FaceBox => ({ x, y, w, h, conf, rot: 0 });
const headPx = (f: FaceBox) => protectedPx(headBox(f), W, H);
beforeEach(() => clearPlacementCache());

describe('geometry', () => {
  it('intersect / area / faceCover', () => {
    const a = { x: 0, y: 0, w: 100, h: 100 }, b = { x: 50, y: 50, w: 100, h: 100 };
    expect(intersect(a, b)).toEqual({ x: 50, y: 50, w: 50, h: 50 }); expect(area(intersect(a, b))).toBe(2500);
    expect(area(intersect(a, { x: 100, y: 0, w: 10, h: 10 }))).toBe(0);   // touching edges do not overlap
    expect(faceCover(a, [b])).toBe(0.25); expect(faceCover(a, [{ x: 0, y: 0, w: 50, h: 50 }, b])).toBe(1); expect(faceCover(a, [])).toBe(0);
  });
  it('protectedPx grows by the margin and stays in frame', () => {
    expect(protectedPx({ x: 0.5, y: 0.5, w: 0.1, h: 0.1 }, 1000, 1000, 0.05)).toEqual({ x: 450, y: 450, w: 200, h: 200 });
    expect(protectedPx({ x: 0, y: 0.95, w: 0.1, h: 0.1 }, 1000, 1000, 0.05)).toEqual({ x: 0, y: 900, w: 150, h: 100 });
  });
  it('exhaustive: for a grid of face positions, a place judged clear never intersects the protected head, and one judged blocked always does', () => {
    const none = { captionAt: () => null, othersAt: () => [] };
    for (const kind of ['callout', 'quote', 'chapter', 'lower-third', 'hook', 'title', 'cta', 'term'] as const) {
      const gr = g('x', kind, 0, 3000, kind === 'term' ? { text: 'RAG', def: 'Retrieval-augmented generation', place: 'left' } : {});
      const { all } = candidatesFor(gr, '16:9');
      expect(all.length).toBe(kind === 'term' ? 6 : GRAPHIC_PLACES.length + 1);
      for (let fx = 0; fx <= 0.88; fx += 0.08) for (let fy = 0; fy <= 0.78; fy += 0.13) {
        const head = headPx(face(fx, fy));
        for (const c of all) {
          const [v] = judge(c, [{ t: 0, heads: [head] }], none);
          expect(v!.clear).toBe(area(intersect(c.rect, head)) === 0);
          expect(v!.faceCover).toBeCloseTo(area(intersect(c.rect, head)) / area(head), 3);
        }
      }
    }
  });
  it('captions and other graphics block a place only while they are on screen', () => {
    const c = { place: 'lower' as const, rect: { x: 100, y: 700, w: 500, h: 200 } }, band: Rect = { x: 0, y: 800, w: W, h: 200 };
    const v = judge(c, [{ t: 0, heads: [] }, { t: 1000, heads: [] }, { t: 2000, heads: null }], { captionAt: (t) => (t === 1000 ? band : null), othersAt: (t) => (t === 0 ? [{ x: 0, y: 0, w: 10, h: 10 }] : []) });
    expect(v.map((x) => [x.clear, x.caption, x.graphic, x.measured])).toEqual([[true, false, false, true], [false, true, false, true], [false, false, false, false]]);
    const v2 = judge(c, [{ t: 0, heads: [] }], { captionAt: () => null, othersAt: () => [{ x: 550, y: 850, w: 100, h: 100 }] });
    expect(v2[0]).toMatchObject({ clear: false, graphic: true });
  });
  it('choose: current when clear; else nearest clear; else most clear samples then least cover', () => {
    const r = (x: number): Rect => ({ x, y: 0, w: 10, h: 10 }), cands = [{ place: 'default' as const, rect: r(0) }, { place: 'left' as const, rect: r(500) }, { place: 'right' as const, rect: r(100) }];
    const s = (clearShare: number, maxCover: number, place: 'default' | 'left' | 'right') => ({ place, clearAll: clearShare === 1, clearShare, maxCover, meanCover: maxCover / 2, blockedBy: [] });
    expect(choose(cands[0]!, cands, [s(1, 0, 'default'), s(1, 0, 'left'), s(1, 0, 'right')]).pick.place).toBe('default');
    expect(choose(cands[0]!, cands, [s(0.5, 0.2, 'default'), s(1, 0, 'left'), s(1, 0, 'right')]).pick.place).toBe('right');
    const worst = choose(cands[0]!, cands, [s(0.5, 0.2, 'default'), s(0.66, 0.4, 'left'), s(0.66, 0.1, 'right')]);
    expect([worst.pick.place, worst.clear]).toEqual(['right', false]);
  });
  it('longestRun and sampleTimes', () => {
    const v = (bits: string) => [...bits].map((b, t) => ({ t, measured: true, faceCover: 0, caption: false, graphic: false, clear: b === '1' }));
    expect(longestRun(v('0110111'))).toEqual([4, 6]); expect(longestRun(v('000'))).toBeNull(); expect(longestRun(v('1'))).toEqual([0, 0]);
    expect(sampleTimes(0, 1000)).toEqual([167, 500, 833]); expect(sampleTimes(0, 10_000)).toHaveLength(6); expect(sampleTimes(0, 3500)).toHaveLength(5);
  });
});

describe('planGraphicPlacement (synthetic moving face)', () => {
  it('moves a callout off a face that walks into the top right, keeps the rest, and the command clears it', async () => {
    // The face drifts from the centre to the upper right during the callout (2-6 s), where the callout's default sits.
    const walk = (ms: number) => [face(0.42 + Math.min(1, Math.max(0, (ms - 2000) / 4000)) * 0.36, 0.06)];
    const p = project([g('co', 'callout', 2000, 6000), g('lt', 'lower-third', 10_000, 14_000)]);
    const deps = fake(walk), r = await planGraphicPlacement('/root', p, {}, deps);
    const co = r.graphics.find((x) => x.id === 'co')!, lt = r.graphics.find((x) => x.id === 'lt')!;
    expect(co).toMatchObject({ status: 'moved', current_place: 'default', clear: true, samples: 6, measured: 6, frames_with_faces: 6 });
    expect(co.current_overlap.max).toBeGreaterThan(0); expect(co.current_overlap.frames).toBeGreaterThan(0);
    expect(lt).toMatchObject({ status: 'ok', best_place: 'default', commands: [] });
    expect(r.commands).toEqual([{ op: 'set_graphic', graphic_id: 'co', place: co.best_place }]);
    // Applying the command really clears every sampled head.
    const done = applyCommands(p, r.commands, { assets: { asset: { durationMs: 60_000 } } });
    if (!done.ok) throw new Error(JSON.stringify(done.error));
    const box = graphicRect(graphicLayout(done.project.graphics!.find((x) => x.id === 'co')!, '16:9'));
    for (let t = 2000; t < 6000; t += 100) expect(area(intersect(box, headPx(walk(t)[0]!)))).toBe(0);
    expect(deps.log.detects).toBe(1);   // one detector call for every frame
  });
  it('two graphics on screen together never get the same spot, and both avoid the caption band while captions show', async () => {
    const p = project([g('a', 'callout', 1000, 5000, { place: 'lower-left' }), g('b', 'quote', 1000, 5000, { place: 'lower-left' })],
      { captions: [{ id: 'cap', clipId: 'c', startMs: 0, endMs: 9000, text: '자막' }], captionStyle: { position: 'lower' } as EditorProject['captionStyle'] });
    const r = await planGraphicPlacement('/root', p, {}, fake(() => [face(0.44, 0.1)]));
    const boxes = r.graphics.map((x) => graphicRect(graphicLayout({ ...p.graphics!.find((y) => y.id === x.id)!, ...(x.best_place === 'default' ? { place: undefined } : { place: x.best_place }) }, '16:9')));
    expect(r.graphics.every((x) => x.clear)).toBe(true);
    expect(area(intersect(boxes[0]!, boxes[1]!))).toBe(0);
    for (const b of boxes) expect(area(intersect(b, { x: 0, y: 0.62 * H, w: W, h: 0.28 * H }))).toBe(0);
  });
  it('no clear place: proposes the least bad place and a time shift inside the same clip where it is clear', async () => {
    // A face filling the frame from 0 to 8 s, then the speaker leaves the middle of the frame.
    const p = project([g('q', 'quote', 5000, 7000)], { clips: [{ id: 'c', assetId: 'asset', inMs: 0, outMs: 12_000 }] });
    const r = await planGraphicPlacement('/root', p, {}, fake((ms) => (ms < 8000 ? [face(0.1, 0.05, 0.8, 0.6)] : [face(0.44, 0.1)])));
    const q = r.graphics[0]!;
    expect(q.status).toBe('no_clear_place'); expect(q.clear).toBe(false);
    expect(q.shift).toBeDefined(); expect(q.shift!.start_ms).toBeGreaterThanOrEqual(7000); expect(q.shift!.end_ms - q.shift!.start_ms).toBe(2000); expect(q.shift!.end_ms).toBeLessThanOrEqual(12_000);
    expect(q.commands).toEqual([expect.objectContaining({ op: 'set_graphic', graphic_id: 'q', start_ms: q.shift!.start_ms, end_ms: q.shift!.end_ms })]);
    expect(applyCommands(p, q.commands, { assets: { asset: { durationMs: 12_000 } } }).ok).toBe(true);
    expect(q.reason).toMatch(/least bad/);
  });
  it('no clear place and no clear shift: proposes a shorter duration on the longest clear stretch', async () => {
    // The clip is exactly the graphic, so no shift is possible; the face covers everything for the first 1.5 s only.
    const p = project([g('h', 'hook', 0, 4000)], { clips: [{ id: 'c', assetId: 'asset', inMs: 0, outMs: 4000 }] });
    const r = await planGraphicPlacement('/root', p, {}, fake((ms) => (ms < 1500 ? [face(0.02, 0.02, 0.9, 0.7)] : [face(0.44, 0.1)])));
    const h = r.graphics[0]!;
    expect(h.status).toBe('no_clear_place'); expect(h.shift).toBeUndefined();
    expect(h.shorten!.start_ms).toBeGreaterThanOrEqual(1000); expect(h.shorten!.end_ms).toBe(4000); expect(h.shorten!.end_ms - h.shorten!.start_ms).toBeGreaterThanOrEqual(1500);
  });
  it('no detector: a face_detector_unavailable error with a hint, never a guess', async () => {
    const deps = { ...fake(() => []), detect: async () => null };
    await expect(planGraphicPlacement('/root', project([g('a', 'callout', 0, 3000)]), {}, deps)).rejects.toMatchObject({ status: 503, code: 'face_detector_unavailable', message: expect.stringMatching(/xcode-select --install/) });
  });
  it('ids limits the graphics; unreadable source = unmeasured, unchanged; frames are cached between calls', async () => {
    const p = project([g('a', 'callout', 0, 3000), g('b', 'chapter', 5000, 8000)]);
    const deps = fake(() => [face(0.44, 0.3)]);
    const one = await planGraphicPlacement('/root', p, { ids: ['b'] }, deps);
    expect(one.graphics.map((x) => x.id)).toEqual(['b']);
    const before = deps.log.frames; await planGraphicPlacement('/root', p, { ids: ['b'] }, deps);
    expect(deps.log.frames).toBe(before);
    clearPlacementCache();
    const blind = await planGraphicPlacement('/root', p, {}, { ...fake(() => []), extractFrame: async () => null });
    expect(blind.graphics.map((x) => x.status)).toEqual(['unmeasured', 'unmeasured']); expect(blind.commands).toEqual([]);
  });
});

describe('review_edit graphic_covers_face', () => {
  const p = project([g('co', 'callout', 2000, 6000)]);
  const faceTopRight = () => [face(0.78, 0.06)];
  it('warns when the current place covers the face, with the measured share; cached per revision', async () => {
    const deps = fake(faceTopRight);
    const [tool] = editLintTools(() => ({ id: 'p1', revision: 3, project: p }), '/root', deps);
    const r1 = await tool!.handler({ project_id: 'p1' }) as { findings: { rule: string; severity: string; id?: string; message: string }[] };
    const f = r1.findings.find((x) => x.rule === 'graphic_covers_face')!;
    expect(f).toMatchObject({ severity: 'warning', id: 'co' }); expect(f.message).toMatch(/covers up to \d+% of the speaker's face/);
    const frames = deps.log.frames; await tool!.handler({ project_id: 'p1' });
    expect(deps.log.frames).toBe(frames);   // same revision: no new frames
  });
  it('a missing detector reports a skipped note, not a warning', async () => {
    const [tool] = editLintTools(() => ({ id: 'p2', revision: 1, project: p }), '/root', { ...fake(faceTopRight), detect: async () => null });
    const r = await tool!.handler({ project_id: 'p2' }) as { findings: { rule: string; severity: string }[] };
    expect(r.findings.filter((x) => x.rule.startsWith('graphic_'))).toEqual([expect.objectContaining({ rule: 'graphic_face_check_skipped', severity: 'note' })]);
    expect(faceFindings(null, project([]))).toEqual([]);
    expect(await placementForReview('/root', { id: 'p2', revision: 1, project: p }, { ...fake(faceTopRight), detect: async () => null })).toBeNull();
  });
  it('a clear graphic gives no warning', async () => {
    const [tool] = editLintTools(() => ({ id: 'p3', revision: 1, project: p }), '/root', fake(() => [face(0.1, 0.4)]));
    const r = await tool!.handler({ project_id: 'p3' }) as { findings: { rule: string }[] };
    expect(r.findings.some((x) => x.rule === 'graphic_covers_face')).toBe(false);
  });
});
void OUTPUT_SIZE;
