import { describe, expect, it, vi } from 'vitest';
import type { EditorClip, EditorOverlay, EditorProject } from '../../../../contracts/editor.ts';
import { sequenceOverlays } from '../../../../contracts/editor.ts';
import { applyPreview, maxZoom, MAX_FRAME_PX, overlayDefault, overlayLevels, overlayRoom, overlaysAt, overlaySlot, packRows, PreviewAudio, retimeGraphic, stepScale, viewWindow, wheelIntent, zoomAround, type AudioGraphContext } from './timelineTransport.ts';
import { roleLane, stepLabel } from './agentPresenceSchedule.ts';

describe('timeline zoom and scroll', () => {
  it('reads ⌘/Ctrl+wheel and pinch as zoom, Shift+wheel and sideways swipes as pan, the rest as lane scroll', () => {
    expect(wheelIntent({ deltaX: 0, deltaY: 30 })).toEqual({ type: 'lanes' });
    expect(wheelIntent({ deltaX: 0, deltaY: 30, shiftKey: true })).toEqual({ type: 'pan', dx: 30 });
    expect(wheelIntent({ deltaX: 24, deltaY: 3 })).toEqual({ type: 'pan', dx: 24 });
    const zin = wheelIntent({ deltaX: 0, deltaY: -10, ctrlKey: true }), zout = wheelIntent({ deltaX: 0, deltaY: 10, metaKey: true });
    expect(zin.type === 'zoom' && zin.factor > 1).toBe(true);
    // Exponential: the same travel in and out returns exactly to where it started.
    expect(zin.type === 'zoom' && zout.type === 'zoom' && zin.factor * zout.factor).toBeCloseTo(1, 12);
    // A mouse notch is capped (about 1.35x), a line-mode wheel is converted to pixels.
    const notch = wheelIntent({ deltaX: 0, deltaY: -100, ctrlKey: true }), line = wheelIntent({ deltaX: 0, deltaY: -3, deltaMode: 1, ctrlKey: true });
    expect(notch.type === 'zoom' && notch.factor).toBeCloseTo(Math.exp(0.3), 6);
    expect(line.type === 'zoom' && line.factor).toBeCloseTo(Math.exp(48 * 0.006), 6);
  });
  it('keeps the time under the pointer in place and stays between fit and one frame at 12 px', () => {
    const fitScale = 0.001, v = { zoom: 4, scrollLeft: 1000, fitScale };
    const ms = (v.scrollLeft + 300) / (fitScale * v.zoom), next = zoomAround(v, 1.5, 300);
    expect(next.zoom).toBe(6);
    expect((next.scrollLeft + 300) / (fitScale * next.zoom)).toBeCloseTo(ms, 6);
    expect(zoomAround(v, 0.01, 300)).toEqual({ zoom: 1, scrollLeft: 0 });
    const top = zoomAround(v, 1e9, 300).zoom;
    expect(top).toBe(maxZoom(fitScale));
    expect(fitScale * top * (1000 / 30)).toBeCloseTo(MAX_FRAME_PX, 6);
    expect(maxZoom(10)).toBe(1); // a sequence shorter than the deepest zoom never zooms out past fit
  });
  it('keeps one viewport either side in the DOM on a grid that survives small zoom and scroll changes', () => {
    const a = viewWindow(5000, 1000, 0.01);
    expect(a.fromMs).toBeLessThanOrEqual(500_000 - 50_000);
    expect(a.toMs).toBeGreaterThanOrEqual(600_000 + 50_000);
    expect(viewWindow(5040, 1000, 0.0101)).toEqual(a);
    expect(viewWindow(0, 1000, 0.01).fromMs).toBe(0);
    expect(viewWindow(0, 0, 0.01)).toEqual({ fromMs: 0, toMs: Infinity });
    expect(stepScale(0.011)).toBe(stepScale(0.009));
    expect(stepScale(0.03, 2)).not.toBe(stepScale(0.02, 2));
  });
});

describe('graphic rows', () => {
  const g = (id: string, a: number, b: number) => ({ id, seqStartMs: a, seqEndMs: b });
  it('packs by time into as few rows as overlaps need; a chip takes its drawn width', () => {
    const r = packRows([g('a', 0, 1000), g('b', 500, 800), g('c', 1000, 1200), g('d', 900, 950)]);
    expect(r.rows).toBe(2);
    expect(r.items.map(x => [x.id, x.row])).toEqual([['a', 0], ['b', 1], ['d', 1], ['c', 0]]);
    // At fit zoom three short graphics 2 s apart are chips 20 s wide: they stack instead of covering each other.
    const chips = packRows([g('a', 0, 100), g('b', 2000, 2100), g('c', 4000, 4100), g('d', 30_000, 30_100)], 20_000);
    expect(chips.items.map(x => x.row)).toEqual([0, 1, 2, 0]);
    expect(chips.rows).toBe(3);
  });
  const project: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, captions: [],
    clips: [{ id: 'c1', assetId: 'a', inMs: 1000, outMs: 5000 }, { id: 'c2', assetId: 'a', inMs: 0, outMs: 2000 }],
    graphics: [{ id: 'g1', clipId: 'c1', kind: 'title', text: '가', startMs: 2000, endMs: 3000 }, { id: 'g2', clipId: 'c1', kind: 'title', text: '나', startMs: 3500, endMs: 4000 }, { id: 'g3', clipId: 'c1', kind: 'callout', text: '다', startMs: 3200, endMs: 3400 }] };
  const of = (p: EditorProject, id: string) => { const x = p.graphics!.find(v => v.id === id)!; return [x.startMs, x.endMs]; };
  it('moves and trims a graphic inside its clip, never over another of its kind', () => {
    expect(of(retimeGraphic(project, 'g1', 300, 300), 'g1')).toEqual([2300, 3300]);
    expect(of(retimeGraphic(project, 'g1', -5000, -5000), 'g1')).toEqual([1000, 2000]); // clamped to the clip's in point
    expect(of(retimeGraphic(project, 'g2', 9000, 9000), 'g2')).toEqual([4500, 5000]);   // and its out point
    expect(of(retimeGraphic(project, 'g1', 0, 400), 'g1')).toEqual([2000, 3400]);       // a callout in the way is another kind
    expect(retimeGraphic(project, 'g1', 0, 700)).toBe(project);                          // would run into the next title
    expect(of(retimeGraphic(project, 'g1', 950, 0), 'g1')).toEqual([2800, 3000]);       // keeps 200 ms
    expect(retimeGraphic(project, 'g1', 0, 0)).toBe(project);
    expect(retimeGraphic(project, 'nope', 10, 10)).toBe(project);
  });
});

describe('overlays', () => {
  const ov = (id: string, lane: 2 | 3, startMs: number, len: number, extra: Partial<EditorOverlay> = {}): EditorOverlay => ({ id, assetId: 'b', lane, startMs, inMs: 0, outMs: len, x: 0.5, y: 0.5, scale: 0.3, ...extra });
  const list = [ov('a', 2, 0, 2000), ov('b', 2, 5000, 1000), ov('c', 3, 1000, 3000, { opacity: 0.5, fadeInMs: 1000 })];
  it('finds room on a lane and the default bottom-right placement', () => {
    expect(overlayRoom(list, list[1]!)).toEqual({ prevEnd: 2000, nextStart: Infinity });
    expect(overlayRoom(list, list[0]!, 3)).toEqual({ prevEnd: 0, nextStart: 1000 });
    expect(overlaySlot(list, 2, 3000, 10_000, 20_000)).toEqual({ startMs: 3000, outMs: 2000 });
    expect(overlaySlot(list, 2, 1000, 10_000, 20_000)).toBeNull();
    expect(overlaySlot(list, 3, 19_000, 10_000, 20_000)).toEqual({ startMs: 19_000, outMs: 1000 });
    const d = overlayDefault({ width: 1920, height: 1080 }, '16:9');
    expect(d.scale).toBe(0.3);
    // 16 px from the right and bottom edges of a 1920x1080 frame.
    expect((1 - d.x) * 1920 - 0.3 * 1920 / 2).toBeCloseTo(16, 0);
    expect((1 - d.y) * 1080 - 0.3 * 1080 / 2).toBeCloseTo(16, 0);
  });
  it('shows at most two at a time, V2 under V3, with opacity and sound following the fades', () => {
    const p = { clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 10_000 }] as EditorClip[], overlays: list };
    const seq = sequenceOverlays(p);
    expect(overlaysAt(seq, 1500).map(o => o.id)).toEqual(['a', 'c']);
    expect(overlaysAt(seq, 4500)).toEqual([]);
    const c = seq.find(o => o.id === 'c')!;
    expect(overlayLevels(c, 1500)).toEqual({ opacity: 0.25, volume: 0.5 });
    expect(overlayLevels(c, 3000)).toEqual({ opacity: 0.5, volume: 1 });
    expect(overlayLevels({ ...c, muted: true }, 3000).volume).toBe(0);
  });
});

describe('monitor preview patch and audio fx graph', () => {
  it('replaces the patched fields of one clip and leaves the array alone otherwise', () => {
    const clips: EditorClip[] = [{ id: 'a', assetId: 'x', inMs: 0, outMs: 1000, look: 'warm' }, { id: 'b', assetId: 'x', inMs: 0, outMs: 1000 }];
    expect(applyPreview(clips, null)).toBe(clips);
    expect(applyPreview(clips, { clipId: 'zz', patch: { look: 'cool' } })).toBe(clips);
    const next = applyPreview(clips, { clipId: 'a', patch: { grade: { exposure: 1 }, look: undefined, bypassFx: true } });
    expect(next[0]).toEqual({ id: 'a', assetId: 'x', inMs: 0, outMs: 1000, grade: { exposure: 1 } });
    expect(next[1]).toBe(clips[1]);
  });
  function graph() {
    const made: { kind: string; node: Record<string, unknown> }[] = [];
    const node = (kind: string, extra: Record<string, unknown> = {}) => { const n = { kind, connect: vi.fn(), disconnect: vi.fn(), ...extra }; made.push({ kind, node: n }); return n; };
    const v = () => ({ value: 0 });
    const ctx = { state: 'running', destination: { kind: 'out' }, resume: vi.fn(async () => {}),
      createGain: () => node('gain', { gain: { value: 1 } }), createMediaElementSource: () => node('source'),
      createBiquadFilter: () => node('biquad', { type: '', frequency: v(), Q: v(), gain: v() }),
      createDynamicsCompressor: () => node('comp', { threshold: v(), ratio: v(), knee: v(), attack: v(), release: v(), reduction: -4.2 }),
      createAnalyser: () => node('analyser', { fftSize: 0 }) } as unknown as AudioGraphContext;
    const media = { volume: 1, dataset: {} as Record<string, string>, currentSrc: '', src: '' };
    const audio = new PreviewAudio(media as unknown as HTMLVideoElement, () => ctx);
    return { made, media, audio };
  }
  const fx = { hpfHz: 80, presenceDb: 3, gateDb: -40, comp: { thresholdDb: -20, ratio: 4, attackMs: 5, releaseMs: 100, makeupDb: 2 } };
  it('builds source -> fx -> gain -> analyser -> out, says which stages are previewed, and A/B bypasses without rebuilding the source', () => {
    const { made, media, audio } = graph();
    audio.arm(); audio.setFx(fx); audio.set(1);
    expect(media.dataset.audioPath).toBe('webaudio');
    expect(audio.previewed()).toEqual(['hpf', 'presence', 'comp', 'makeup']);
    expect(media.dataset.fxPreview).toBe('hpf presence comp makeup');
    expect(media.dataset.fxExportOnly).toBe('gate');
    expect(audio.reduction()).toBe(-4.2);
    // Two analysers: the A1 console tap after the clip gain (made first) and the main output analyser.
    const analysers = made.filter(m => m.kind === 'analyser').map(m => m.node);
    expect(analysers).toHaveLength(2);
    expect(audio.analyser()).toBe(analysers[1]);
    expect(audio.taps()).toEqual({ a1: analysers[0], a2: null, main: analysers[1] });
    const hpf = made.find(m => m.kind === 'biquad')!.node as { type: string; frequency: { value: number } };
    expect([hpf.type, hpf.frequency.value]).toEqual(['highpass', 80]);
    // Two dynamics nodes: the output safety limiter (made with the route, 20:1 near full scale) and the clip's own compressor.
    const dynamics = made.filter(m => m.kind === 'comp').map(m => m.node as { ratio: { value: number }; attack: { value: number }; threshold: { value: number } });
    const limiter = dynamics.find(d => d.ratio.value === 20)!, comp = dynamics.find(d => d.ratio.value === 4)!;
    expect([limiter.threshold.value, limiter.attack.value]).toEqual([-3, 0.002]);
    expect([comp.ratio.value, comp.attack.value]).toEqual([4, 0.005]);
    // A value change moves parameters on the same nodes.
    const count = made.length;
    audio.setFx({ ...fx, hpfHz: 120 }); expect(made.length).toBe(count); expect(hpf.frequency.value).toBe(120);
    // Bypass: nothing previewed, no reduction, one source for the element's lifetime.
    audio.setFx({ ...fx, hpfHz: 120 }, true);
    expect(audio.previewed()).toEqual([]); expect(audio.reduction()).toBeNull(); expect(media.dataset.fxBypass).toBe('true');
    expect(made.filter(m => m.kind === 'source')).toHaveLength(1);
    audio.setFx({ ...fx, hpfHz: 120 }, false);
    expect(audio.previewed()).toEqual(['hpf', 'presence', 'comp', 'makeup']); expect(media.dataset.fxBypass).toBeUndefined();
  });
  it('console: the preview limiter follows the master ceiling and reports reduction only while the project has one', () => {
    const { made, audio } = graph();
    audio.arm(); audio.setFx(undefined); audio.taps(); audio.set(1);
    const limiter = made.filter(m => m.kind === 'comp').map(m => m.node as { threshold: { value: number }; ratio: { value: number } }).find(d => d.ratio.value === 20)!;
    expect(limiter.threshold.value).toBe(-3);
    expect(audio.limiterReduction()).toBeNull();
    audio.setLimiter(-1); expect(limiter.threshold.value).toBe(-1); expect(audio.limiterReduction()).toBe(-4.2);
    audio.setLimiter(undefined); expect(limiter.threshold.value).toBe(-3); expect(audio.limiterReduction()).toBeNull();
  });
  it('console: the master GEQ sits between the bus and the limiter, after the clip gain', () => {
    const { made, audio } = graph();
    audio.arm(); audio.setFx(undefined, false, { bands: Array.from({ length: 32 }, (_, i) => (i === 10 ? 3 : 0)) }); audio.set(1);
    const gains = made.filter(m => m.kind === 'gain').map(m => m.node as { connect: ReturnType<typeof vi.fn> });
    const [clipGain, bus] = gains, eq = made.find(m => m.kind === 'biquad')!.node;
    expect(clipGain!.connect).toHaveBeenCalledWith(bus);
    expect(bus!.connect).toHaveBeenCalledWith(eq);
    expect(audio.previewed()).toEqual([]);
  });
  it('stays on the element volume when there is no fx, no boost and nobody reads the meters', () => {
    const { made, media, audio } = graph();
    audio.arm(); audio.setFx(undefined); audio.set(0.5);
    expect(media.dataset.audioPath).toBe('element'); expect(media.volume).toBe(0.5); expect(made).toHaveLength(0);
    expect(audio.analyser()).toBeNull(); audio.set(0.5);
    expect(media.dataset.audioPath).toBe('webaudio'); expect(audio.analyser()).not.toBeNull();
  });
});

describe('agent presence: stage 4 steps', () => {
  it('names the new tools on the cursor tag and sends the new roles to their lanes', () => {
    const word = (op: string, summary = '') => stepLabel({ op, summary }).word;
    expect(word('set_grade', '대비 +10 · 채도 −5')).toBe('색 보정');
    expect(word('set_look')).toBe('룩');
    expect(word('set_video_fade')).toBe('페이드');
    expect(word('set_audio_fx', 'EQ: 프레즌스 +3 dB')).toBe('EQ');
    expect(word('set_audio_fx', '컴프 4:1')).toBe('컴프');
    expect(word('set_master', '리미터 −1 dB')).toBe('리미터');
    expect(word('set_translations', '영어 12줄')).toBe('번역');
    expect(word('add_overlay')).toBe('오버레이');
    expect(stepLabel({ op: 'set_overlay', summary: '오버레이: 1.0초로 이동' }).kind).toBe('move');
    expect(stepLabel({ op: 'delete_overlays', summary: '' }).kind).toBe('delete');
    expect([roleLane('translate'), roleLane('color'), roleLane('audio')]).toEqual(['caption', 'video', 'audio']);
  });
});
