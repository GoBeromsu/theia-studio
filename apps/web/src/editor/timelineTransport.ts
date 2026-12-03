import type { EditorAsset, EditorClip, EditorProject } from '../../../../contracts/editor.ts';
import { overlayOpacityAt, type EditorOverlay, type SequencedMusic, type SequencedOverlay } from '../../../../contracts/editor.ts';
import { activeAudio, clipGainAt, DUCK_DB, fxNodes, gainLinear, musicGainAt, type FxNode } from '../../../../contracts/editor-audio.ts';
import { geqNodes } from '../../../../contracts/editor-master-eq.ts';

export const FPS = 30;
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const pad = (n: number) => String(n).padStart(2, '0');
export function timecode(ms: number) {
  const f = Math.max(0, Math.floor(ms * FPS / 1000 + 0.000001));
  return [Math.floor(f / (3600 * FPS)), Math.floor(f / (60 * FPS)) % 60, Math.floor(f / FPS) % 60, f % FPS].map(pad).join(':');
}
/** Clip gain as shown on the audio lane and the inspector: "+3 dB", "−6.5 dB", "0 dB" (true minus sign). */
export function gainLabel(db: number, digits?: number) {
  const v = Number.isFinite(db) ? db : 0, n = digits === undefined ? String(Math.abs(v)) : Math.abs(v).toFixed(digits);
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${n} dB`;
}
export type Span = { clip: EditorClip; asset?: EditorAsset; start: number; end: number };
export function indexSequence(clips: EditorClip[], assets: EditorAsset[]): Span[] {
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const spans: Span[] = [];
  let start = 0;
  for (const clip of clips) {
    const end = start + Math.max(0, clip.outMs - clip.inMs);
    if (end > start) spans.push({ clip, asset: byId.get(clip.assetId), start, end });
    start = end;
  }
  return spans;
}
export const sequenceEnd = (spans: Span[]) => spans.at(-1)?.end ?? 0;
/** The cut belongs to the incoming shot. At the sequence end, hold the outgoing shot. */
export function spanAt(spans: Span[], ms: number) {
  let lo = 0, hi = spans.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ms < spans[mid]!.end) hi = mid; else lo = mid + 1;
  }
  return spans[lo];
}
export function cutBoundary(spans: Span[], time: number, direction: -1 | 1) {
  return direction === 1 ? spans.find(s => s.end > time + 0.5)?.end ?? sequenceEnd(spans)
    : spans.findLast(s => s.start < time - 0.5)?.start ?? 0;
}
export function trimmed(clip: EditorClip, edge: 'in' | 'out', deltaMs: number, assetMs: number) {
  const min = Math.min(clip.outMs - clip.inMs, Math.ceil(1000 / FPS));
  const d = Math.round(deltaMs);
  return edge === 'in' ? { inMs: clamp(clip.inMs + d, 0, clip.outMs - min), outMs: clip.outMs }
    : { inMs: clip.inMs, outMs: clamp(clip.outMs + d, clip.inMs + min, assetMs) };
}
export function frameUrls(span: Span, tiles: number) {
  const { asset, clip } = span;
  if (!asset) return [];
  const src = asset.frames?.length ? asset.frames : asset.posterUrl ? [asset.posterUrl] : [];
  if (!src.length) return [];
  return Array.from({ length: tiles }, (_, i) => {
    const ms = clip.inMs + (i + 0.5) / tiles * (clip.outMs - clip.inMs);
    return src[clamp(Math.floor(ms / Math.max(1, asset.durationMs) * src.length), 0, src.length - 1)]!;
  });
}
/** Peak-preserving resampling, restricted to the part of the source present in this edit. */
export function peakPath(span: Span, width: number, from = 0, to = 1) {
  const peaks = span.asset?.peaks;
  if (!peaks?.length || !span.asset) return '';
  const n = clamp(Math.ceil(width / 3), 1, 1100);
  const ratio = peaks.length / Math.max(1, span.asset.durationMs), whole = (span.clip.outMs - span.clip.inMs) * ratio;
  // `from..to` (0..1 of the clip) draws only that part, `width` px wide: a long clip at a deep zoom keeps its detail.
  const start = span.clip.inMs * ratio + whole * clamp(from, 0, 1), len = whole * Math.max(0, clamp(to, 0, 1) - clamp(from, 0, 1));
  const path: string[] = [];
  for (let i = 0; i < n; i++) {
    const lo = clamp(Math.floor(start + i / n * len), 0, peaks.length - 1);
    const hi = clamp(Math.ceil(start + (i + 1) / n * len), lo + 1, peaks.length);
    let h = 0;
    for (let j = lo; j < hi; j++) h = Math.max(h, Math.abs(peaks[j] ?? 0));
    h = clamp(h, 0, 1) * 12;
    path.push(`M${((i + 0.5) * width / n).toFixed(2)} ${(13 - h).toFixed(2)}v${(h * 2).toFixed(2)}`);
  }
  return path.join(' ');
}

export type ProposalChange = 'new' | 'trimmed' | 'moved' | 'edited';
export type ProposalMark = { kinds: ProposalChange[]; detail: string };

/** Compare ORIGINAL media coordinates: a ripple in sequence time is not a trim,
 * move, or caption edit. Rank only IDs present in both versions for reorder marks. */
export function proposalMarks(proposal: EditorProject, baseline: EditorProject) {
  const clips = new Map<string, ProposalMark>();
  const captions = new Map<string, ProposalMark>();
  const counts: Record<ProposalChange, number> = { new: 0, trimmed: 0, moved: 0, edited: 0 };
  const beforeClips = new Map(baseline.clips.map(c => [c.id, c]));
  const afterIds = new Set(proposal.clips.map(c => c.id));
  const oldRank = new Map(baseline.clips.filter(c => afterIds.has(c.id)).map((c, i) => [c.id, i]));
  const beforeCaptions = new Map(baseline.captions.map(c => [c.id, c]));
  function add(target: Map<string, ProposalMark>, id: string, kinds: ProposalChange[], notes: string[]) {
    if (!kinds.length) return;
    target.set(id, { kinds, detail: notes.join(' · ') });
    for (const kind of kinds) counts[kind]++;
  }
  let rank = 0;
  for (const c of proposal.clips) {
    const original = beforeClips.get(c.id);
    if (!original) { add(clips, c.id, ['new'], ['새 클립']); continue; }
    const kinds: ProposalChange[] = [], notes: string[] = [];
    if (c.assetId !== original.assetId) { kinds.push('edited'); notes.push('원본 미디어 교체'); }
    if (c.inMs !== original.inMs || c.outMs !== original.outMs) {
      kinds.push('trimmed'); notes.push(`원본 구간 ${original.inMs}–${original.outMs}ms → ${c.inMs}–${c.outMs}ms`);
    }
    const prior = oldRank.get(c.id)!;
    if (rank !== prior) { kinds.push('moved'); notes.push(`남은 클립 중 ${prior + 1}번째 → ${rank + 1}번째`); }
    rank++; add(clips, c.id, kinds, notes);
  }
  let survivingCaptions = 0;
  for (const c of proposal.captions) {
    const original = beforeCaptions.get(c.id);
    if (!original) { add(captions, c.id, ['new'], ['새 자막']); continue; }
    survivingCaptions++;
    const notes: string[] = [];
    if (c.clipId !== original.clipId) notes.push('대상 클립 변경');
    if (c.text !== original.text) notes.push('자막 문구 수정');
    if (c.startMs !== original.startMs || c.endMs !== original.endMs) notes.push(`자막 구간 ${original.startMs}–${original.endMs}ms → ${c.startMs}–${c.endMs}ms`);
    if (notes.length) add(captions, c.id, ['edited'], notes);
  }
  return { clips, captions, counts, removedClips: beforeClips.size - oldRank.size, removedCaptions: beforeCaptions.size - survivingCaptions };
}

/** Minimal Web Audio surface the preview needs (injectable for tests). The fx members are optional:
 * a context without them still gets the plain gain path. */
type Param = { value: number };
type GraphNode = { connect: (to: unknown) => unknown; disconnect?: () => void };
export type AudioGraphContext = {
  state: string; destination: unknown; resume?: () => Promise<unknown>;
  createGain: () => GraphNode & { gain: Param };
  createMediaElementSource: (el: HTMLMediaElement) => GraphNode;
  createBiquadFilter?: () => GraphNode & { type: string; frequency: Param; Q: Param; gain: Param };
  createDynamicsCompressor?: () => GraphNode & { threshold: Param; ratio: Param; knee: Param; attack: Param; release: Param; reduction: number };
  createAnalyser?: () => GraphNode & { fftSize: number };
};
type Route = {
  ctx: AudioGraphContext; source?: GraphNode; gain?: GraphNode & { gain: Param }; analyser?: GraphNode; dead?: boolean;
  /** The fx nodes between source and gain, by stage id, and the structure they were built for. */
  chain?: { id: string; node: GraphNode }[]; shape?: string; comp?: { reduction: number };
  /** Console taps: A1 after the clip gain (before the master), the master input bus, the master GEQ nodes
   * between bus and limiter, the limiter itself, and the music element (A2) summed into the bus. */
  a1?: GraphNode; bus?: GraphNode; master?: { id: string; node: GraphNode }[]; mshape?: string;
  limiter?: GraphNode & Record<string, { value: number } | number | undefined>; music?: { el: object; source: GraphNode; analyser?: GraphNode };
};
/** Threshold of the always-on preview safety limiter when the project has no master limiter (dBFS). */
export const PREVIEW_SAFETY_DB = -3;
/** One context and at most one MediaElementAudioSourceNode per element, for the page's lifetime:
 * createMediaElementSource throws when called twice for the same element (also across remounts). */
const routes = new WeakMap<object, Route>();
const musicRouted = new WeakSet<object>();
function defaultContext(): AudioGraphContext | null {
  const g = globalThis as { AudioContext?: new () => AudioGraphContext; webkitAudioContext?: new () => AudioGraphContext };
  const C = g.AudioContext ?? g.webkitAudioContext;
  return C ? new C() : null;
}
/** Per-clip preview gain. Up to 0 dB the element volume is exact and is all we touch. A boost needs
 * a GainNode: the context is created on the first play (a user gesture) and the element is routed
 * through it only once the context is really running, so a blocked or suspended context can never
 * silence playback: we stay on element.volume = min(1, gain). */
export class PreviewAudio {
  private applied = -1;
  private routed = false;
  private media: HTMLVideoElement;
  private make: () => AudioGraphContext | null;
  private fx: unknown = undefined;
  private nodes: FxNode[] = [];
  private exportOnly: string[] = [];
  private bypass = false;
  private wanted = false;
  constructor(media: HTMLVideoElement, make: () => AudioGraphContext | null = defaultContext) { this.media = media; this.make = make; }
  /** Call on a user-initiated play. Never throws. */
  arm() {
    let r = routes.get(this.media);
    if (!r) {
      try { const ctx = this.make(); if (!ctx) return; r = { ctx }; routes.set(this.media, r); }
      catch { return; }
    }
    if (r.ctx.state !== 'running') { try { void r.ctx.resume?.().then(() => { this.applied = -1; }, () => {}); } catch { /* blocked: element volume */ } }
  }
  private node(need: boolean) {
    const r = routes.get(this.media);
    if (!r || r.dead) return null;
    if (r.gain) return r.gain;
    if (!need || r.ctx.state !== 'running' || !this.sameOrigin()) return null;
    try {
      const source = r.ctx.createMediaElementSource(this.media), gain = r.ctx.createGain();
      source.connect(gain);
      // source -> [clip fx] -> gain -> bus -> [master GEQ] -> limiter -> analyser -> destination: meters read what is heard.
      // The A1 console meter taps the clip gain (before the master); the music element (A2) joins at the bus.
      // A boosted clip (+6 dB on a recording that already peaks near full scale) would otherwise be hard-clipped by the
      // browser output, which the export never does (it normalises and limits). The limiter only acts near full scale,
      // or at the project's master limiter ceiling when one is set (setLimiter).
      const bus = r.ctx.createGain();
      gain.connect(bus);
      const a1 = r.ctx.createAnalyser?.();
      if (a1) { a1.fftSize = 2048; gain.connect(a1); r.a1 = a1; }
      let tail: GraphNode = bus;
      const limiter = r.ctx.createDynamicsCompressor?.() as (GraphNode & Record<string, { value: number } | undefined>) | undefined;
      if (limiter?.threshold && limiter.ratio && limiter.knee && limiter.attack && limiter.release) {
        limiter.threshold.value = this.ceiling ?? PREVIEW_SAFETY_DB; limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.002; limiter.release.value = 0.12;
        bus.connect(limiter); tail = limiter; r.limiter = limiter;
      }
      const analyser = r.ctx.createAnalyser?.();
      if (analyser) { analyser.fftSize = 2048; tail.connect(analyser); analyser.connect(r.ctx.destination); r.analyser = analyser; }
      else tail.connect(r.ctx.destination);
      r.source = source; r.gain = gain; r.bus = bus; r.shape = ''; r.mshape = '';
      return gain;
    } catch { r.dead = true; return null; }
  }
  /** A cross-origin source without CORS plays as silence through Web Audio: keep those on the element. */
  private sameOrigin() {
    const src = this.media.currentSrc || this.media.src;
    if (!src || typeof location === 'undefined') return true;
    try { return new URL(src, location.href).origin === location.origin; } catch { return false; }
  }
  /** The clip's fx chain (clip.audio.fx) and the A/B bypass. Cheap when nothing changed; a changed value moves the
   * existing nodes' parameters, a changed set of stages re-plugs the chain. Playback is never touched. */
  private geq: unknown;
  setFx(fx: unknown, bypass = false, geq?: unknown) {
    if (fx === this.fx && bypass === this.bypass && geq === this.geq) return;
    this.fx = fx; this.bypass = bypass; this.geq = geq;
    const d = fxNodes(fx);
    // The master graphic EQ follows the clip chain, as in the export (after width, before loudness). The clip A/B bypass does not bypass the master.
    const master = geqNodes(geq).map((n, i): FxNode => ({ ...n, id: `geq${i}` as never }));
    this.nodes = [...(bypass ? [] : d.nodes), ...master]; this.exportOnly = d.exportOnly;
    this.applied = -1;
    this.plug();
    this.describe(d.nodes.length > 0);
  }
  private describe(hasFx: boolean) {
    try {
      const data = this.media.dataset, r = routes.get(this.media);
      if (!data) return;
      data.fxPreview = r?.chain?.map(c => c.id).join(' ') ?? '';
      data.fxExportOnly = this.exportOnly.join(' ');
      if (this.bypass && hasFx) data.fxBypass = 'true'; else delete data.fxBypass;
    } catch { /* dataset is a convenience */ }
  }
  private plug() {
    const r = routes.get(this.media);
    if (!r?.gain || !r.source) return;
    const ctx = r.ctx, usable = this.nodes.filter(n => n.type === 'gain' || (n.type === 'biquad' ? !!ctx.createBiquadFilter : !!ctx.createDynamicsCompressor));
    // Clip stages sit between source and clip gain; the master GEQ between the bus and the limiter (when the graph has a bus).
    const isMaster = (n: FxNode) => !!r.bus && String(n.id).startsWith('geq');
    const clip = usable.filter(n => !isMaster(n)), master = usable.filter(isMaster);
    const shape = clip.map(n => n.id).join(' '), mshape = master.map(n => n.id).join(' ');
    const make = (n: FxNode) => (n.type === 'biquad' ? ctx.createBiquadFilter!() : n.type === 'compressor' ? ctx.createDynamicsCompressor!() : ctx.createGain());
    try {
      if (shape !== r.shape) {
        r.source.disconnect?.(); r.chain?.forEach(c => c.node.disconnect?.());
        r.chain = clip.map(n => ({ id: n.id, node: make(n) }));
        let from: GraphNode = r.source;
        for (const c of r.chain) { from.connect(c.node); from = c.node; }
        from.connect(r.gain);
        r.shape = shape; r.comp = undefined;
      }
      if (r.bus && mshape !== r.mshape) {
        const end: GraphNode = r.limiter ?? (r.analyser as GraphNode | undefined) ?? (r.ctx.destination as GraphNode);
        r.bus.disconnect?.(); r.master?.forEach(c => c.node.disconnect?.());
        r.master = master.map(n => ({ id: n.id, node: make(n) }));
        let from: GraphNode = r.bus;
        for (const c of r.master) { from.connect(c.node); from = c.node; }
        from.connect(end);
        r.mshape = mshape;
      }
      const set = (n: FxNode, at: GraphNode) => {
        const node = at as unknown as Record<string, Param & string>;
        if (n.type === 'biquad') { (node as unknown as { type: string }).type = n.filter; node.frequency!.value = n.frequency; node.Q!.value = n.q; node.gain!.value = n.gainDb; }
        else if (n.type === 'compressor') { node.threshold!.value = n.thresholdDb; node.ratio!.value = n.ratio; node.knee!.value = n.kneeDb; node.attack!.value = n.attackS; node.release!.value = n.releaseS; r.comp = node as unknown as { reduction: number }; }
        else node.gain!.value = gainLinear(n.gainDb);
      };
      clip.forEach((n, i) => set(n, r.chain![i]!.node));
      master.forEach((n, i) => set(n, r.master![i]!.node));
    } catch { /* a refused node leaves the dry path: source -> gain was connected first */ }
  }
  private ceiling: number | undefined;
  /** The project's master limiter ceiling (dBFS) for the preview limiter; undefined = the -3 dB safety limiter. */
  setLimiter(ceilingDb: number | undefined) {
    const c = typeof ceilingDb === 'number' && Number.isFinite(ceilingDb) ? ceilingDb : undefined;
    if (c === this.ceiling) return;
    this.ceiling = c;
    const l = routes.get(this.media)?.limiter, t = l?.threshold as Param | undefined;
    try { if (t) t.value = c ?? PREVIEW_SAFETY_DB; } catch { /* best effort */ }
  }
  /** Master limiter gain reduction in dB (<= 0), only while the project HAS a master limiter; null otherwise. */
  limiterReduction(): number | null {
    const l = routes.get(this.media)?.limiter;
    if (this.ceiling === undefined || !l) return null;
    return Math.min(0, Number(l.reduction) || 0);
  }
  /** Sum the music element (A2) into the master bus, with its own console tap. Only once the console asks (wanted) and the
   * program graph runs; an element is routed at most once for its lifetime (createMediaElementSource rule). Never throws. */
  attachMusic(el: HTMLMediaElement | null) {
    const r = routes.get(this.media);
    if (!el || !r?.bus || !this.wanted || r.ctx.state !== 'running' || r.music?.el === el || musicRouted.has(el)) return;
    try {
      const src = el.currentSrc || el.src;
      if (src && typeof location !== 'undefined' && new URL(src, location.href).origin !== location.origin) return;
      const source = r.ctx.createMediaElementSource(el);
      musicRouted.add(el);
      source.connect(r.bus);
      const analyser = r.ctx.createAnalyser?.();
      if (analyser) { analyser.fftSize = 2048; source.connect(analyser); }
      r.music = { el, source, analyser };
    } catch { /* music stays on its element */ }
  }
  /** Console analysers: A1 (dialogue after clip gain), A2 (music element, when routed) and the main output. */
  taps(): { a1: AnalyserNode | null; a2: AnalyserNode | null; main: AnalyserNode | null } {
    if (!this.wanted) { this.wanted = true; this.applied = -1; }
    const r = routes.get(this.media);
    return { a1: (r?.a1 as AnalyserNode | undefined) ?? null, a2: (r?.music?.analyser as AnalyserNode | undefined) ?? null, main: (r?.analyser as AnalyserNode | undefined) ?? null };
  }
  /** Meters ask for the analyser: from then on the element is routed through Web Audio once the context runs. */
  analyser(): AnalyserNode | null { this.wanted = true; this.applied = -1; return (routes.get(this.media)?.analyser as AnalyserNode | undefined) ?? null; }
  /** Compressor gain reduction in dB (<= 0); null without a previewed compressor. */
  reduction(): number | null { const c = routes.get(this.media)?.comp; return c && !this.bypass ? Math.min(0, Number(c.reduction) || 0) : null; }
  /** Stage ids the preview applies right now. */
  previewed(): string[] { return routes.get(this.media)?.chain?.map(c => c.id) ?? []; }
  /** Linear gain for what is playing right now (0 = silent, 1 = untouched, up to ~4 for +12 dB). */
  set(gain: number) {
    const g = Number.isFinite(gain) ? Math.max(0, gain) : 1;
    const fresh = !routes.get(this.media)?.gain;
    const node = this.node(g > 1 || this.nodes.length > 0 || this.wanted);
    if (node && fresh) { this.plug(); this.describe(this.nodes.length > 0 || this.bypass); }
    if (Math.abs(g - this.applied) < 1e-4 && this.routed === !!node) return;
    this.applied = g; this.routed = !!node;
    try {
      if (node) { node.gain.value = g; if (this.media.volume !== 1) this.media.volume = 1; }
      else this.media.volume = Math.min(1, g);
      const data = this.media.dataset;
      if (data) { data.gain = g.toFixed(3); data.audioPath = node ? 'webaudio' : 'element'; }
    } catch { /* volume is best effort; playback continues */ }
  }
}
export type LoopRange = { startMs: number; endMs: number };
type ClockInput = {
  spans: Span[]; time: number; playing: boolean; muted: boolean; stopAtMs?: number;
  /** Shuttle speed for forward playback, 0.25..4 (default 1). The program clock follows the media clock. */
  playbackRate?: number;
  /** Wrap instead of stopping: over `loopRange` (sequence ms) or the whole sequence. `stopAtMs` is ignored while looping. */
  loop?: boolean; loopRange?: LoopRange | null;
  /** A/B: play the clip without its audio fx. */
  bypassFx?: boolean;
  /** Master graphic EQ (project.master.geq), heard after the clip chain. */
  masterGeq?: unknown;
  /** Master limiter ceiling (project.master.limiterDb): the preview limiter follows it. Absent = -3 dB safety only. */
  masterLimiterDb?: number;
  onTime: (ms: number) => void; onPlaying: (playing: boolean) => void;
};
const rateOf = (p: ClockInput) => (typeof p.playbackRate === 'number' && Number.isFinite(p.playbackRate) ? clamp(p.playbackRate, 0.25, 4) : 1);
/** Loop bounds in sequence ms, or null when not looping. An unusable range falls back to the whole sequence. */
export function loopBounds(p: Pick<ClockInput, 'loop' | 'loopRange' | 'spans'>): LoopRange | null {
  const total = sequenceEnd(p.spans);
  if (!p.loop || total <= 0) return null;
  const r = p.loopRange;
  if (r && Number.isFinite(r.startMs) && Number.isFinite(r.endMs)) {
    const startMs = clamp(Math.round(r.startMs), 0, total), endMs = clamp(Math.round(r.endMs), 0, total);
    if (endMs - startMs >= 34) return { startMs, endMs };
  }
  return { startMs: 0, endMs: total };
}
/** One decoder and one clock. An acknowledgement of a decoder tick is NOT a new seek.
 * Loading/seeking/buffering never advances the program clock on its own. */
export class ProgramTransport {
  private media: HTMLVideoElement;
  private props?: ClockInput;
  private span?: Span;
  private url = '';
  private pending: number | null = null;
  private emitted: number | undefined;
  private awaitingAcknowledgement: number | undefined;
  private running = false;
  private generation = 0;
  private playRequest = false;
  private retriedUrl = '';

  private audio: PreviewAudio;
  constructor(media: HTMLVideoElement, audioContext?: () => AudioGraphContext | null) { this.media = media; this.audio = new PreviewAudio(media, audioContext); }
  private rate() {
    const rate = this.props ? rateOf(this.props) : 1;
    // load() resets playbackRate to the default, so both are kept in step.
    if (this.media.defaultPlaybackRate !== rate) this.media.defaultPlaybackRate = rate;
    if (this.media.playbackRate !== rate) this.media.playbackRate = rate;
  }
  /** Clip gain (dB, mute, fades) at the source time being heard. */
  private level(span: Span | undefined, sourceMs: number) {
    this.audio.setFx(span?.clip.audio?.fx, !!this.props?.bypassFx, this.props?.masterGeq);
    this.audio.setLimiter(this.props?.masterLimiterDb);
    this.audio.set(span ? clipGainAt(span.clip, sourceMs) : 1);
  }
  /** What the meters and the inspector read: the analyser after the chain, the compressor's reduction, the previewed stages. */
  readonly tap = { analyser: () => this.audio.analyser(), reduction: () => this.audio.reduction(), previewed: () => this.audio.previewed(),
    taps: () => this.audio.taps(), limiterReduction: () => this.audio.limiterReduction(), attachMusic: (el: HTMLMediaElement | null) => this.audio.attachMusic(el) };
  sync(p: ClockInput) {
    const prev = this.props;
    this.props = p;
    this.media.muted = p.muted;
    this.rate();
    let ms = clamp(p.time, 0, sequenceEnd(p.spans));
    const began = p.playing && !prev?.playing;
    if (began) this.audio.arm();
    if (!prev || prev.playing !== p.playing) this.running = p.playing;
    if (began && ms > 0 && ms === sequenceEnd(p.spans)) ms = 0;
    const here = spanAt(p.spans, ms);
    const changed = !prev || p.time !== prev.time;
    const external = changed && p.time !== this.awaitingAcknowledgement;
    if (changed) this.awaitingAcknowledgement = undefined;
    if (external) this.emitted = undefined;
    const edit = prev?.spans !== p.spans && (this.span?.clip.id !== here?.clip.id || this.span?.start !== here?.start || this.span?.end !== here?.end || this.span?.clip.inMs !== here?.clip.inMs || this.url !== (here?.asset?.mediaUrl ?? ''));
    if (!prev || began || external || edit || ms !== p.time) this.position(here, ms);
    // Retain the new asset/clip references even after metadata-only updates.
    else if (here?.clip.id === this.span?.clip.id) this.span = here;
    // An inspector edit (gain, mute, fade) reaches the ear without waiting for the next decoder tick.
    if (this.span && this.pending === null) this.level(this.span, this.media.currentTime * 1000);
    if (ms !== p.time) this.emit(ms);
    if ((!here?.asset || ms === sequenceEnd(p.spans)) && this.running) this.stop();
    if (!p.playing && !this.media.paused) this.media.pause();
    this.ready();
  }
  private emit(ms: number) {
    this.emitted = ms;
    this.awaitingAcknowledgement = ms;
    this.props?.onTime(ms);
  }
  private stop() {
    this.running = false;
    this.media.pause();
    this.props?.onPlaying(false);
  }
  private position(span: Span | undefined, ms: number) {
    this.span = span;
    const next = span?.asset?.mediaUrl ?? '';
    this.pending = span ? clamp(span.clip.inMs + ms - span.start, span.clip.inMs, Math.max(span.clip.inMs, span.clip.outMs - 1)) / 1000 : null;
    this.level(span, (this.pending ?? 0) * 1000);
    if (next !== this.url) {
      if (this.url && this.url !== next) this.retriedUrl = '';
      this.generation++;
      this.playRequest = false;
      this.url = next;
      this.media.pause();
      if (next) this.media.src = next; else this.media.removeAttribute('src');
      this.media.load();
    }
    this.ready();
  }
  ready = () => {
    if (!this.url || this.media.readyState < 1) return;
    if (this.pending !== null) {
      // Paused stepping (frame keys, reverse shuttle): let the decoder finish the seek in flight and
      // then go straight to the LATEST target, instead of aborting every seek before it shows a frame.
      if (!this.running && this.media.seeking) return;
      const t = Math.min(this.pending, Number.isFinite(this.media.duration) ? Math.max(0, this.media.duration - 0.001) : this.pending);
      if (Math.abs(this.media.currentTime - t) > 0.0004) this.media.currentTime = t;
      this.pending = null;
    }
    this.rate();
    if (this.running && this.media.paused && !this.playRequest) {
      const generation = this.generation;
      this.playRequest = true;
      void this.media.play().then(() => {
        if (this.generation === generation) this.playRequest = false;
      }, (error: unknown) => {
        if (this.generation !== generation) return;
        this.playRequest = false;
        if (this.running && !(error instanceof DOMException && error.name === 'AbortError')) this.stop();
      });
    }
  };
  tick = () => {
    const p = this.props, span = this.span;
    if (!p || !span || !this.running || this.pending !== null || this.media.readyState < 2 || this.media.seeking) return;
    const sourceMs = this.media.currentTime * 1000;
    const loop = loopBounds(p);
    if (loop) {
      // Same media-clock rule as the OUT below: wrap when the source reaches the loop end inside this clip.
      const inside = loop.endMs > span.start && loop.endMs <= span.end;
      const lastClip = span.end >= sequenceEnd(p.spans);
      if ((inside && (sourceMs >= span.clip.inMs + loop.endMs - span.start || this.media.ended)) ||
          (lastClip && (sourceMs >= span.clip.outMs || this.media.ended))) {
        this.position(spanAt(p.spans, loop.startMs), loop.startMs); this.emit(loop.startMs); return;
      }
    }
    const limit = loop ? undefined : p.stopAtMs;
    // Enforce the OUT in the media clock, before moving to the next source. No wall timer.
    if (limit!==undefined && Number.isFinite(limit) && limit>=span.start && limit<=span.end &&
        (sourceMs>=span.clip.inMs+limit-span.start || this.media.ended)) {
      this.stop();this.position(spanAt(p.spans,limit),limit);this.emit(limit);return;
    }
    if (sourceMs >= span.clip.outMs || this.media.ended) {
      const next = spanAt(p.spans, span.end);
      if (span.end >= sequenceEnd(p.spans) || !next) {
        this.stop();
        this.position(span, span.end);
        this.emit(span.end);
      } else {
        // A contiguous split has no decoder discontinuity. A removed gap (even in the
        // SAME source) does: seek the incoming in-point rather than playing the deleted part.
        if (span.asset?.mediaUrl === next.asset?.mediaUrl && span.clip.outMs === next.clip.inMs && sourceMs < next.clip.outMs && !this.media.ended) this.span = next;
        else this.position(next, next.start);
        this.emit(next.start);
        if (!next.asset) this.stop();
      }
      return;
    }
    this.level(span, sourceMs);
    const ms = clamp(Math.floor(span.start + sourceMs - span.clip.inMs), span.start, span.end - 1);
    if (this.emitted !== ms) this.emit(ms);
  };
  retry() { if (this.props) { this.url = ""; this.position(this.span, this.props.time); } }

  /** A local server restart can invalidate a byte range even when the movie is fine.
   * Retry that network read ONCE at the same sequence time, never on a codec/format error. */
  failed = (): boolean => {
    if (this.url && this.media.error?.code === 2 && this.retriedUrl !== this.url) {
      this.retriedUrl = this.url;
      this.retry();
      return true;
    }
    if (this.running && this.media.error) this.stop();
    return false;
  };
  dispose() { this.generation++; this.running = false; this.media.pause(); }
}

// ---------------------------------------------------------------------------------------------
// Music lane preview: one extra media element that FOLLOWS the program clock (never drives it).

/** Silence per dialogue clip in SEQUENCE ms (server analysis `ClipSilence`). */
export type SilenceData = readonly { clipId: string; ranges: readonly { startMs: number; endMs: number }[] }[];
/** Is someone (probably) speaking at `ms`? Inside an audible dialogue clip and outside every known silence range.
 * Without silence data the answer is unknown: null (no ducking preview). */
export function speechAt(spans: Span[], silence: SilenceData | undefined, ms: number): boolean | null {
  if (!silence) return null;
  const span = spans.length ? spanAt(spans, ms) : undefined;
  if (!span || ms < span.start || ms >= span.end || span.asset?.hasAudio === false || activeAudio(span.clip)?.muted) return false;
  const row = silence.find(s => s.clipId === span.clip.id);
  return !row?.ranges.some(r => ms >= r.startMs && ms < r.endMs);
}
/** The music clip sounding at sequence time `ms`, if any. */
export function musicAt<T extends SequencedMusic>(items: readonly T[], ms: number): T | undefined {
  return items.find(m => ms >= m.seqStartMs && ms < m.seqEndMs);
}
/** Preview gain of a music clip at sequence time `ms`: gain x fades, x -DUCK_DB under speech when it ducks. Capped at 1 (element volume). */
export function musicLevel(item: SequencedMusic, ms: number, speech: boolean | null) {
  const g = musicGainAt(item, item.inMs + ms - item.seqStartMs) * (item.duck && speech ? gainLinear(-DUCK_DB) : 1);
  return clamp(Number.isFinite(g) ? g : 0, 0, 1);
}
export type MusicItem = SequencedMusic & { url: string };
type MusicInput = { items: readonly MusicItem[]; spans: Span[]; time: number; playing: boolean; muted: boolean; playbackRate?: number; silence?: SilenceData };
/** How far the music may drift from the program clock before it is re-seeked, seconds. */
export const MUSIC_DRIFT_S = 0.25;
/** Drives one hidden <audio>. Every call is best effort: a failing element never reaches the dialogue transport. */
export class MusicPreview {
  private url = '';
  private wasPlaying = false;
  private lastTime = -1;
  private media: HTMLMediaElement;
  constructor(media: HTMLMediaElement) { this.media = media; }
  sync(p: MusicInput) {
    try { this.run(p); } catch { /* music is an extra: playback of the program continues */ }
  }
  private run(p: MusicInput) {
    const m = this.media, item = musicAt(p.items, p.time), data = m.dataset;
    const jumped = Math.abs(p.time - this.lastTime) > 400 || p.time < this.lastTime;
    this.lastTime = p.time;
    if (!item || !item.url) {
      if (!m.paused) m.pause();
      if (data) { delete data.musicId; data.gain = '0'; delete data.ducked; }
      this.wasPlaying = false;
      return;
    }
    if (item.url !== this.url) { this.url = item.url; m.src = item.url; m.load(); }
    const rate = typeof p.playbackRate === 'number' && Number.isFinite(p.playbackRate) ? clamp(p.playbackRate, 0.25, 4) : 1;
    if (m.defaultPlaybackRate !== rate) m.defaultPlaybackRate = rate;
    if (m.playbackRate !== rate) m.playbackRate = rate;
    m.muted = p.muted;
    const speech = speechAt(p.spans, p.silence, p.time), level = musicLevel(item, p.time, speech);
    if (Math.abs(m.volume - level) > 1e-3) m.volume = level;
    if (data) { data.musicId = item.id; data.gain = level.toFixed(3); if (item.duck && speech) data.ducked = 'true'; else delete data.ducked; }
    const want = (item.inMs + p.time - item.seqStartMs) / 1000;
    const started = p.playing && !this.wasPlaying;
    // Paused = scrubbing: follow exactly. Playing: only correct real drift (seek, loop wrap, clip change).
    if (m.readyState >= 1 && (!p.playing ? Math.abs(m.currentTime - want) > 0.01 : started || jumped || Math.abs(m.currentTime - want) > MUSIC_DRIFT_S * rate)) m.currentTime = want;
    else if (m.readyState < 1) this.pending = want;
    if (p.playing && m.paused) void m.play()?.catch?.(() => {});
    else if (!p.playing && !m.paused) m.pause();
    this.wasPlaying = p.playing;
  }
  private pending: number | null = null;
  /** loadedmetadata: land on the time asked for while the file was still loading. */
  ready = () => {
    try { if (this.pending !== null && this.media.readyState >= 1) { this.media.currentTime = this.pending; this.pending = null; } } catch { /* ignore */ }
  };
  dispose() { try { this.media.pause(); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------------------------------------
// Overlay preview (V2/V3): extra <video> elements that FOLLOW the program clock, like the music.
export type OverlayItem = SequencedOverlay & { url: string };
/** Overlays showing at sequence time `ms`, V2 first then V3, then V4 (a higher track draws on top). At most `max`. */
export function overlaysAt<T extends SequencedOverlay>(items: readonly T[], ms: number, max = 3): T[] {
  return items.filter(o => ms >= o.seqStartMs && ms < o.seqEndMs).sort((a, b) => a.lane - b.lane).slice(0, max);
}
/** Picture opacity and sound level of an overlay at sequence time `ms` (the fades apply to both). */
export function overlayLevels(o: SequencedOverlay, ms: number) {
  const opacity = overlayOpacityAt(o, o.inMs + ms - o.seqStartMs), base = typeof o.opacity === 'number' ? clamp(o.opacity, 0, 1) : 1;
  return { opacity, volume: o.muted ? 0 : base > 0 ? clamp(opacity / base, 0, 1) : 0 };
}
type OverlayInput = { item?: OverlayItem; time: number; playing: boolean; muted: boolean; playbackRate?: number };
/** Drives one overlay <video>. Best effort, never reaches the dialogue transport. */
export class OverlayPreview {
  private url = '';
  private wasPlaying = false;
  private lastTime = -1;
  private pending: number | null = null;
  private media: HTMLMediaElement;
  constructor(media: HTMLMediaElement) { this.media = media; }
  sync(p: OverlayInput) { try { this.run(p); } catch { /* an overlay is an extra */ } }
  private run(p: OverlayInput) {
    const m = this.media, item = p.item;
    const jumped = Math.abs(p.time - this.lastTime) > 400 || p.time < this.lastTime;
    this.lastTime = p.time;
    if (!item || !item.url) { if (!m.paused) m.pause(); this.wasPlaying = false; return; }
    if (item.url !== this.url) { this.url = item.url; m.src = item.url; m.load(); }
    const rate = typeof p.playbackRate === 'number' && Number.isFinite(p.playbackRate) ? clamp(p.playbackRate, 0.25, 4) : 1;
    if (m.defaultPlaybackRate !== rate) m.defaultPlaybackRate = rate;
    if (m.playbackRate !== rate) m.playbackRate = rate;
    const level = overlayLevels(item, p.time);
    m.muted = p.muted || level.volume === 0;
    if (Math.abs(m.volume - level.volume) > 1e-3) m.volume = level.volume;
    const want = (item.inMs + p.time - item.seqStartMs) / 1000, started = p.playing && !this.wasPlaying;
    if (m.readyState >= 1 && (!p.playing ? Math.abs(m.currentTime - want) > 0.01 : started || jumped || Math.abs(m.currentTime - want) > MUSIC_DRIFT_S * rate)) m.currentTime = want;
    else if (m.readyState < 1) this.pending = want;
    if (p.playing && m.paused) void m.play()?.catch?.(() => {});
    else if (!p.playing && !m.paused) m.pause();
    this.wasPlaying = p.playing;
  }
  ready = () => { try { if (this.pending !== null && this.media.readyState >= 1) { this.media.currentTime = this.pending; this.pending = null; } } catch { /* ignore */ } };
  dispose() { try { this.media.pause(); } catch { /* ignore */ } }
}
/** Free sequence room around an overlay on its lane: [end of the previous one, start of the next one). */
export function overlayRoom(list: readonly EditorOverlay[], o: Pick<EditorOverlay, 'id' | 'lane' | 'startMs'>, lane: EditorOverlay['lane'] = o.lane) {
  const others = list.filter(x => x.id !== o.id && x.lane === lane);
  return { prevEnd: Math.max(0, ...others.filter(x => x.startMs <= o.startMs).map(x => x.startMs + x.outMs - x.inMs)), nextStart: Math.min(Infinity, ...others.filter(x => x.startMs > o.startMs).map(x => x.startMs)) };
}
/** Where a dropped overlay of `lengthMs` fits at `atMs` on `lane`: its start and out point, or null when the lane is taken there. */
export function overlaySlot(list: readonly EditorOverlay[], lane: EditorOverlay['lane'], atMs: number, lengthMs: number, total: number) {
  const others = list.filter(x => x.lane === lane);
  if (atMs >= total || others.some(x => atMs >= x.startMs && atMs < x.startMs + x.outMs - x.inMs)) return null;
  const next = Math.min(total, ...others.filter(x => x.startMs > atMs).map(x => x.startMs));
  const len = Math.min(lengthMs, next - atMs);
  return len >= 100 ? { startMs: atMs, outMs: Math.floor(len) } : null;
}
/** Default placement of a new overlay: bottom-right, 30 % wide, a 16 px margin at 1080p (as a share of the frame). */
export function overlayDefault(asset: { width: number; height: number } | undefined, aspect: EditorProject['aspect']) {
  const frame = aspect === '9:16' ? { w: 1080, h: 1920 } : aspect === '1:1' ? { w: 1080, h: 1080 } : { w: 1920, h: 1080 };
  const scale = 0.3, w = scale * frame.w, h = asset && asset.width > 0 && asset.height > 0 ? w * asset.height / asset.width : w * frame.h / frame.w;
  const m = 16 * frame.h / 1080, r4 = (n: number) => Math.round(n * 10000) / 10000;
  return { scale, x: r4(clamp(1 - (w / 2 + m) / frame.w, 0, 1)), y: r4(clamp(1 - (h / 2 + m) / frame.h, 0, 1)) };
}

// ---------------------------------------------------------------------------------------------
// Tiny shared stores (no provider needed): the overlay selection is shared by the timeline and the monitor,
// the preview patch by the inspector and the monitor.
export function createStore<T>(initial: T) {
  let value = initial; const subs = new Set<() => void>();
  return { get: () => value, set(next: T) { if (Object.is(next, value)) return; value = next; subs.forEach(f => f()); }, subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; } };
}
export const overlaySelection = createStore<string | null>(null);
/** Unsaved values the monitor shows instead of the clip's own while a control is dragged. A present key replaces that
 * clip field (undefined = as if absent); `bypassFx` plays the clip without its audio fx. */
export type ClipPreviewPatch = Partial<Pick<EditorClip, 'audio' | 'grade' | 'look' | 'videoFade' | 'framing'>> & { bypassFx?: boolean };
export const monitorPreview = createStore<{ clipId: string; patch: ClipPreviewPatch } | null>(null);
/** `useStudio().previewPatch` / `tap.previewPatch`: call on every drag tick, null on release. Never saved, never pauses. */
export function previewPatch(clipId: string, patch: ClipPreviewPatch | null) { monitorPreview.set(patch ? { clipId, patch } : null); }
/** The clips the monitor plays: the previewed clip carries the patch. Same array when there is nothing to apply. */
export function applyPreview(clips: EditorClip[], preview: { clipId: string; patch: ClipPreviewPatch } | null): EditorClip[] {
  if (!preview || !clips.some(c => c.id === preview.clipId)) return clips;
  const { bypassFx: _b, ...fields } = preview.patch;
  return clips.map(c => {
    if (c.id !== preview.clipId) return c;
    const next = { ...c, ...fields } as EditorClip & Record<string, unknown>;
    for (const k of Object.keys(fields)) if ((fields as Record<string, unknown>)[k] === undefined) delete next[k];
    return next;
  });
}

// ---------------------------------------------------------------------------------------------
// Timeline view maths: zoom, wheel, visible window, row packing.
/** Deepest zoom: one frame is about this wide. */
export const MAX_FRAME_PX = 12;
export const maxZoom = (fitScale: number) => Math.max(1, MAX_FRAME_PX * FPS / 1000 / Math.max(1e-9, fitScale));
export type WheelIntent = { type: 'zoom'; factor: number } | { type: 'pan'; dx: number } | { type: 'lanes' };
/** ⌘/Ctrl+wheel and trackpad pinch (a wheel with ctrlKey) zoom; Shift+wheel and a sideways swipe pan; the rest scrolls the lanes. */
export function wheelIntent(e: { deltaX: number; deltaY: number; deltaMode?: number; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }): WheelIntent {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1, dx = e.deltaX * unit, dy = e.deltaY * unit;
  // Exponential: equal wheel travel = equal ratio at any zoom. A mouse notch (±100) is capped so one click is about 1.35x.
  if (e.ctrlKey || e.metaKey) return { type: 'zoom', factor: Math.exp(-clamp(dy, -50, 50) * 0.006) };
  if (e.shiftKey) return { type: 'pan', dx: dx || dy };
  if (Math.abs(dx) > Math.abs(dy)) return { type: 'pan', dx };
  return { type: 'lanes' };
}
/** Zoom by `factor` keeping the sequence time under `pointerPx` (px from the viewport's left edge) in place. */
export function zoomAround(v: { zoom: number; scrollLeft: number; fitScale: number }, factor: number, pointerPx: number, max = maxZoom(v.fitScale)) {
  const zoom = clamp(v.zoom * factor, 1, max), ms = (v.scrollLeft + pointerPx) / (v.fitScale * v.zoom);
  return { zoom, scrollLeft: zoom === 1 ? 0 : Math.max(0, ms * v.fitScale * zoom - pointerPx) };
}
/** The part of the sequence to keep in the DOM: the viewport plus one viewport either side, on a half-viewport grid
 * (so scrolling re-renders only when it crosses a grid line). */
export function viewWindow(scrollLeft: number, width: number, scale: number): { fromMs: number; toMs: number } {
  if (!(scale > 0) || !(width > 0)) return { fromMs: 0, toMs: Infinity };
  // The grid is a power of two in ms (about half a viewport), so the window also stays put while the zoom moves within an octave.
  const grid = 2 ** Math.ceil(Math.log2(width / 2 / scale));
  return { fromMs: Math.max(0, (Math.floor(scrollLeft / scale / grid) - 1) * grid), toMs: (Math.ceil((scrollLeft + width) / scale / grid) + 1) * grid };
}
/** A scale rounded to a power of 2^(1/steps): detail that is costly to rebuild (waveforms, thumbnails, chips) follows this, not every zoom tick. */
export const stepScale = (scale: number, steps = 1) => (scale > 0 ? 2 ** (Math.round(Math.log2(scale) * steps) / steps) : scale);
/** Pack timed items into as few rows as their overlaps need (first fit, in start order). `row` of the input is replaced. */
export function packRows<T extends { seqStartMs: number; seqEndMs: number }>(items: readonly T[], minMs = 0): { items: (T & { row: number })[]; rows: number } {
  const ends: number[] = [];
  const out = [...items].sort((a, b) => a.seqStartMs - b.seqStartMs || a.seqEndMs - b.seqEndMs).map(g => {
    let row = ends.findIndex(end => end <= g.seqStartMs);
    if (row < 0) row = ends.length;
    // `minMs`: the least room an item takes when it is drawn wider than its time (a marker chip).
    ends[row] = Math.max(g.seqEndMs, g.seqStartMs + minMs);
    return { ...g, row };
  });
  return { items: out, rows: ends.length };
}
/** Move or trim a graphic by sequence-ms deltas of its two edges; it stays inside its clip, keeps at least `minMs`
 * and may not overlap another graphic of the same kind. Returns the same project when nothing can change. */
export function retimeGraphic(project: EditorProject, id: string, dStart: number, dEnd: number, minMs = 200): EditorProject {
  const g = project.graphics?.find(v => v.id === id), clip = g && project.clips.find(c => c.id === g.clipId);
  if (!g || !clip || !project.graphics) return project;
  const a0 = Math.max(g.startMs, clip.inMs), b0 = Math.min(g.endMs, clip.outMs);
  let a = Math.round(a0 + dStart), b = Math.round(b0 + dEnd);
  if (dStart === dEnd) { const len = b0 - a0; a = clamp(a, clip.inMs, clip.outMs - len); b = a + len; }
  else { a = clamp(a, clip.inMs, b0 - minMs); b = clamp(b, a + minMs, clip.outMs); }
  if (b - a < Math.min(minMs, b0 - a0) || (a === g.startMs && b === g.endMs)) return project;
  if (project.graphics.some(o => o.id !== id && o.kind === g.kind && o.clipId === g.clipId && a < o.endMs && o.startMs < b)) return project;
  return { ...project, graphics: project.graphics.map(v => v.id === id ? { ...v, startMs: a, endMs: b } : v) };
}
