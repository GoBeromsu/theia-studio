import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { cardOverlaps, termLayout } from '../../../contracts/editor-motion.ts';
import { busyness, clearFrameCache, cleanFrameFilters, headBox, MAX_FRAMES, placeOrder, refineTermCommands, type FaceCheckDeps } from '../src/editor/term-face-check.ts';
import type { AddTermCommand } from '../src/editor/glossary-cards.ts';
import type { FaceBox, FaceScan } from '../src/editor/thumbnail-face.ts';

// Synthetic only: no photo, no real project. "Frames" are fake file names; faces are numbers.
const face = (x: number, y: number, w: number, h: number, conf = 0.9): FaceBox => ({ x, y, w, h, conf, rot: 0 });
const project = (extra: Partial<EditorProject> = {}): EditorProject => ({ version: 1, title: 't', aspect: '16:9', muted: false,
  clips: [{ id: 'c', assetId: 'asset', inMs: 1000, outMs: 61_000 }], captions: [], graphics: [], ...extra } as EditorProject);
const card = (i: number, place: AddTermCommand['place'] = 'right', over: Partial<AddTermCommand> = {}): AddTermCommand => ({ op: 'add_graphic', kind: 'term', start_ms: 7000 + i * 6000, end_ms: 11_000 + i * 6000, text: 'Obsidian', def: 'A note app that keeps plain Markdown files on your own computer.', ko: '내 컴퓨터에 마크다운으로 쌓는 노트 앱', icon: 'note', place, ...over });
/** Deps whose "frames" carry a script of faces: every frame of card i gets faces[i]. */
function fake(faces: (FaceBox[] | null)[], log: { extracted: string[]; dirs: Set<string> } = { extracted: [], dirs: new Set() }): FaceCheckDeps & { log: typeof log } {
  return { log, measureEdges: async () => null, statSource: async () => null,
    resolveAsset: () => ({ path: '/synthetic.mp4' }),
    extractFrame: async ({ dir, name }) => { log.dirs.add(dir); log.extracted.push(name); return join(dir, name); },
    detect: async (_root, files) => new Map(files.map((f): [string, FaceScan] => [f, { w: 960, h: 540, faces: faces[Number(/c(\d+)-/.exec(f)![1])] ?? [] }])) };
}
const rectOf = (c: AddTermCommand, aspect: EditorProject['aspect'] = '16:9') => termLayout({ kind: 'term', text: c.text, def: c.def, ...(c.ko ? { ko: c.ko } : {}), icon: c.icon, place: c.place }, aspect).card!.rect;

describe('refineTermCommands (synthetic faces)', () => {
  it('keeps a card the measured head does not touch and certifies it', async () => {
    const r = await refineTermCommands('/root', project(), [card(0, 'right')], fake([[face(0.3, 0.2, 0.1, 0.2)]]));
    expect(r.commands[0]!.place).toBe('right'); expect(r.skipped).toEqual([]);
    expect(r.checks[0]).toMatchObject({ status: 'certified', from: 'right', to: 'right', faces: 3 });   // one face in each of 3 frames
  });
  it('moves the card to the mirror side when the head is where the planned side is (the off-centre selfie)', async () => {
    const f = face(0.72, 0.25, 0.1, 0.2), c = card(0, 'right');
    expect(cardOverlaps(rectOf(c), 1920, 1080, headBox(f), 0.02)).toBe(true);   // the bug the default central model allowed
    const r = await refineTermCommands('/root', project(), [c], fake([[f]]));
    expect(r.commands[0]!.place).toBe('left'); expect(r.checks[0]).toMatchObject({ status: 'moved', from: 'right', to: 'left' });
    expect(cardOverlaps(rectOf(r.commands[0]!), 1920, 1080, headBox(f), 0.02)).toBe(false);
  });
  it('protects every face, including a second person, over all frames', async () => {
    const r = await refineTermCommands('/root', project(), [card(0, 'right')], fake([[face(0.72, 0.25, 0.08, 0.16), face(0.12, 0.3, 0.08, 0.16, 0.5)]]));
    // heads on both sides: the side panels are out, and nothing else clears -> full-frame explainer rather than a card over either person
    expect(r.checks[0]!.faces).toBe(6);
    const heads = [face(0.72, 0.25, 0.08, 0.16), face(0.12, 0.3, 0.08, 0.16, 0.5)].map(headBox);
    for (const c of r.commands.filter((c) => c.display !== 'full')) for (const h of heads) expect(cardOverlaps(rectOf(c), 1920, 1080, h, 0.02)).toBe(false);
    expect(r.commands.length + r.skipped.length).toBe(1);
  });
  it('turns the card into a full-frame explainer when no position is clear, and never invents a card place', async () => {
    const r = await refineTermCommands('/root', project(), [card(0, 'right'), card(1, 'left')], fake([[face(0.05, 0.05, 0.9, 0.9)], [face(0.4, 0.3, 0.1, 0.2)]]));
    expect(r.commands.map((c) => [c.start_ms, c.display ?? 'card'])).toEqual([[7000, 'full'], [13_000, 'card']]); expect(r.skipped).toEqual([]);
    expect(r.checks.map((c) => c.status)).toEqual(['full', 'certified']);
  });
  it('keeps clear of the caption lane whatever the face says', async () => {
    const p = project({ captionStyle: { position: 'middle' } as never });
    const r = await refineTermCommands('/root', p, [card(0, 'left')], fake([[face(0.45, 0.1, 0.08, 0.15)]]));
    // 16:9 side cards sit across the middle band; only a position outside 0.38..0.62 survives (or none).
    for (const c of r.commands.filter((c) => c.display !== 'full')) { const q = rectOf(c); expect(q.y + q.h <= 0.38 * 1080 || q.y >= 0.62 * 1080).toBe(true); }
  });
  it('is explicit about what it could not measure: no detector, no frame, no face -> unknown, planned place kept', async () => {
    const base = fake([[face(0.4, 0.3, 0.1, 0.2)]]);
    const noDetector = await refineTermCommands('/root', project(), [card(0)], { ...base, detect: async () => null });
    const noFrame = await refineTermCommands('/root', project(), [card(0)], { ...base, extractFrame: async () => null });
    const noFace = await refineTermCommands('/root', project(), [card(0)], fake([[]]));
    const lowFace = await refineTermCommands('/root', project(), [card(0)], fake([[face(0.5, 0.2, 0.1, 0.2, 0.1)]]));
    for (const r of [noDetector, noFrame, noFace, lowFace]) { expect(r.commands[0]!.place).toBe('right'); expect(r.skipped).toEqual([]); expect(r.checks[0]!.status).toBe('unknown'); expect(r.checks[0]!.reason).toMatch(/not certified safe/); }
  });
  it('measures at most 8 cards and 24 frames; the rest stay as planned and are marked unchecked', async () => {
    const d = fake(Array.from({ length: 10 }, () => [face(0.3, 0.2, 0.1, 0.2)]));
    const r = await refineTermCommands('/root', project(), Array.from({ length: 10 }, (_, i) => card(i)), d);
    expect(d.log.extracted).toHaveLength(MAX_FRAMES); expect(r.checks.filter((c) => c.status === 'unchecked').map((c) => c.index)).toEqual([8, 9]);
    expect(r.commands).toHaveLength(10);
  });
  it('passes other commands and non-term graphics through untouched, never mutates its input, and removes its temp frames', async () => {
    const other = { op: 'add_graphic', kind: 'callout', start_ms: 1, end_ms: 2000, text: 'x' } as unknown as AddTermCommand;
    const input = [other, card(0)], before = JSON.stringify(input), d = fake([[], [face(0.7, 0.2, 0.1, 0.2)]]);
    const r = await refineTermCommands('/root', project(), input, d);
    expect(JSON.stringify(input)).toBe(before); expect(r.commands[0]).toBe(other); expect(r.checks.map((c) => c.index)).toEqual([1]);
    for (const dir of d.log.dirs) expect(existsSync(dir)).toBe(false);
  });
  it('maps card time to ORIGINAL media time of its clip (sequence start + clip.inMs)', async () => {
    const seen: number[] = [], d = fake([[]]);
    await refineTermCommands('/root', project(), [card(0)], { ...d, extractFrame: async (a) => { seen.push(a.sourceMs); return join(a.dir, a.name); } });
    expect(seen).toEqual([1000 + 8000, 1000 + 9000, 1000 + 10_000]);   // card 7000..11000 on a clip starting at media 1000 / sequence 0
  });
  it('place order is planned first, mirror second', () => { expect(placeOrder('right').slice(0, 2)).toEqual(['right', 'left']); expect(placeOrder('upper-left')[1]).toBe('upper-right'); });
});

describe('clean frames are in output (display) coordinates: real FFmpeg on a synthetic clip', () => {
  const work = mkdtempSync(join(tmpdir(), 'face-synth-')), video = join(work, 'synthetic.mp4');
  afterAll(() => rmSync(work, { recursive: true, force: true }));
  // 1280x720 grey picture with a white block at x 70..80 %, y 25..50 %: stands in for a head.
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x404040:s=1280x720:r=30:d=3,drawbox=x=896:y=180:w=128:h=180:color=white:t=fill,format=yuv420p', video]);
  const blob = async (_root: string, files: readonly string[]) => new Map(await Promise.all(files.map(async (f): Promise<[string, FaceScan]> => {
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 50_000_000 }), size = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', f]).toString().trim().split(',').map(Number);
    const [w, h] = size as [number, number]; let x0 = w, x1 = -1, y0 = h, y1 = -1;
    for (let i = 0; i < raw.length; i++) if (raw[i]! > 200) { const x = i % w, y = Math.floor(i / w); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    return [f, { w, h, faces: x1 < 0 ? [] : [{ x: x0 / w, y: y0 / h, w: (x1 - x0 + 1) / w, h: (y1 - y0 + 1) / h, conf: 0.9, rot: 0 }] }];
  })));
  const seen: FaceBox[][] = [];
  const run = async (aspect: EditorProject['aspect'], framing?: { zoom: number; x: number; y: number }) => {
    const p = project({ aspect, clips: [{ id: 'c', assetId: 'asset', inMs: 0, outMs: 3000, ...(framing ? { framing } : {}) }] });
    const spy: FaceCheckDeps = { resolveAsset: () => ({ path: video }), detect: async (r, f) => { const m = await blob(r, f); seen.push([...m.values()].flatMap((s) => s.faces)); return m; } };
    return refineTermCommands('/root', p, [card(0, 'right', { start_ms: 400, end_ms: 2800 })], spy);
  };
  it('16:9: the block lands where it is in the source (x .70-.80, y .25-.50), three frames sampled', async () => {
    const r = await run('16:9'); const f = seen.at(-1)!;
    expect(f).toHaveLength(3); expect(f[0]!.x).toBeCloseTo(0.7, 1); expect(f[0]!.w).toBeCloseTo(0.1, 1); expect(f[0]!.y).toBeCloseTo(0.25, 1);
    expect(r.checks[0]!.status).toBe('moved');   // head at .70-.80 covers the planned right side
  }, 60_000);
  it('9:16: fit + pad puts the block in the letterboxed band of the OUTPUT frame', async () => {
    await run('9:16'); const f = seen.at(-1)![0]!;   // 1280x720 into 1080x1920: 608 px high, padded 656 px top
    expect(f.x).toBeCloseTo(0.7, 1); expect(f.y).toBeCloseTo((656 + 0.25 * 608) / 1920, 1); expect(f.h).toBeCloseTo((0.25 * 608) / 1920, 1);
  }, 60_000);
  it('framing: a 2x punch-in is applied before the measurement, like the renderer', async () => {
    await run('16:9', { zoom: 2, x: 0.5, y: 0.5 }); const f = seen.at(-1)![0]!;   // point p -> (p - 0.25) * 2 : x .70-.80 -> .90-1.00, y .25-.50 -> 0-.50
    expect(f.x).toBeCloseTo(0.9, 1); expect(f.y).toBeCloseTo(0, 1); expect(f.h).toBeCloseTo(0.5, 1);
    expect(cleanFrameFilters({ id: 'c', assetId: 'a', inMs: 0, outMs: 1, framing: { zoom: 2, x: 0.5, y: 0.5 } }, '16:9').join(',')).toContain('crop=');
  }, 60_000);
});
void dirname;

describe('partial evidence is not certification', () => {
  it('1 of 3 frames with a face: planned place that clears it is `partial`, never `certified`; frames and frames-with-detections are separate', async () => {
    const d = fake([[face(0.3, 0.2, 0.1, 0.2)]]);
    const onlyFirst: FaceCheckDeps = { ...d, detect: async (_r, files) => new Map(files.map((f): [string, FaceScan] => [f, { w: 9, h: 9, faces: f.endsWith('-0.png') ? [face(0.3, 0.2, 0.1, 0.2)] : [] }])) };
    const r = await refineTermCommands('/root', project(), [card(0, 'right')], onlyFirst);
    expect(r.checks[0]).toMatchObject({ status: 'partial', coverage: 'partial', frames: 3, framesWithFaces: 1, to: 'right' }); expect(r.checks[0]!.reason).toMatch(/NOT certified/);
  });
  it('partial evidence still moves a card off a seen head, but only to a place that also clears the typical-speaker area, else skips', async () => {
    const f = face(0.72, 0.25, 0.1, 0.2), once: FaceCheckDeps = { ...fake([[f]]), detect: async (_r, files) => new Map(files.map((x): [string, FaceScan] => [x, { w: 9, h: 9, faces: x.endsWith('-1.png') ? [f] : [] }])) };
    const moved = await refineTermCommands('/root', project(), [card(0, 'right')], once);
    expect(moved.checks[0]).toMatchObject({ status: 'moved', coverage: 'partial', framesWithFaces: 1, to: 'left' });
    const wide = face(0.1, 0.1, 0.8, 0.8), skip = await refineTermCommands('/root', project(), [card(0, 'right')], { ...once, detect: async (_r, files) => new Map(files.map((x): [string, FaceScan] => [x, { w: 9, h: 9, faces: x.endsWith('-0.png') ? [wide] : [] }])) });
    expect(skip.skipped).toHaveLength(0); expect(skip.commands).toMatchObject([{ display: 'full' }]); expect(skip.checks[0]!.status).toBe('full');
  });
  it('fewer than 3 frames made = partial even when every frame had a face', async () => {
    const d = fake([[face(0.3, 0.2, 0.1, 0.2)]]); let k = 0;
    const r = await refineTermCommands('/root', project(), [card(0, 'right')], { ...d, extractFrame: async (a) => (++k === 2 ? null : join(a.dir, a.name)) });
    expect(r.checks[0]).toMatchObject({ status: 'partial', frames: 2, framesWithFaces: 2 });
  });
});

describe('clean-space measurement and cache', () => {
  // Grid 48x27 with a busy left half (edges) and a calm right half.
  const grid = (busyLeft: boolean) => { const w = 48, h = 27, data = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = (x < 24) === busyLeft ? 200 : 5; return { w, h, data }; };
  it('busyness averages the cells under a rectangle', () => {
    expect(busyness(grid(true), { x: 0, y: 0, w: 960, h: 1080 }, 1920, 1080)).toBeCloseTo(200 / 255, 3);
    expect(busyness(grid(true), { x: 960, y: 0, w: 960, h: 1080 }, 1920, 1080)).toBeCloseTo(5 / 255, 3);
  });
  it('prefers the calmest place that clears heads and captions, and reports busy per place', async () => {
    const d = { ...fake([[face(0.45, 0.2, 0.08, 0.16)]]), measureEdges: async () => grid(true) };
    const r = await refineTermCommands('/root', project(), [card(0, 'left')], d);
    expect(r.checks[0]!.busy!.left!).toBeGreaterThan(r.checks[0]!.busy!.right!);
    expect(r.commands[0]!.place).not.toBe('left'); expect(r.checks[0]!.status).toBe('moved'); expect(r.checks[0]!.reason).toMatch(/busier/);
  });
  it('caches per-frame faces and edges by source stat, framing and time: the second plan decodes nothing', async () => {
    clearFrameCache();
    let edges = 0; const d = { ...fake([[face(0.3, 0.2, 0.1, 0.2)]]), statSource: async () => 'src|1|2|3', measureEdges: async () => { edges++; return grid(false); } };
    const a = await refineTermCommands('/root', project(), [card(0, 'right')], d);
    expect(a.cache).toEqual({ hits: 0, misses: 3 }); expect(d.log.extracted).toHaveLength(3);
    const b = await refineTermCommands('/root', project(), [card(0, 'right')], d);
    expect(b.cache).toEqual({ hits: 3, misses: 0 }); expect(d.log.extracted).toHaveLength(3); expect(edges).toBe(3);
    expect(b.checks[0]).toMatchObject({ status: a.checks[0]!.status, faces: 3 });
    // A different framing is a different question.
    const c = await refineTermCommands('/root', project({ clips: [{ id: 'c', assetId: 'asset', inMs: 1000, outMs: 61_000, framing: { zoom: 1.2, x: 0, y: 0 } }] as never }), [card(0, 'right')], d);
    expect(c.cache!.misses).toBe(3);
    clearFrameCache();
  });
});

describe.skipIf(!existsSync('/opt/homebrew/bin/ffmpeg') && !process.env.PATH?.includes('ffmpeg'))('real edge measurement (local ffmpeg)', () => {
  it('a textured left half is busier than a flat right half, and the default path reads it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edges-')), src = join(dir, 'src.png');
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'mandelbrot=s=480x540:end_pts=1,noise=alls=60', '-f', 'lavfi', '-i', 'color=c=gray:s=480x540:d=1', '-filter_complex', 'hstack', '-frames:v', '1', src]);
      const d = { ...fake([[face(0.45, 0.2, 0.08, 0.16)]]), measureEdges: undefined, extractFrame: async () => src, detect: async (_r: string, files: readonly string[]) => new Map(files.map((x): [string, FaceScan] => [x, { w: 960, h: 540, faces: [face(0.45, 0.2, 0.08, 0.16)] }])) };
      const r = await refineTermCommands('/root', project(), [card(0, 'left')], d as FaceCheckDeps);
      expect(r.checks[0]!.busy!.left!).toBeGreaterThan(r.checks[0]!.busy!.right! + 0.02);
      expect(r.commands[0]!.place).toBe('right');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
