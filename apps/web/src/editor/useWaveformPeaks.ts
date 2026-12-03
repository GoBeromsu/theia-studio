import { useEffect, useMemo, useState } from 'react';
import type { EditorAsset } from '../../../../contracts/editor.ts';

const TILE = 512, MAX_VISIBLE_BINS = 4096;
type Query = { id: string; duration: number; from: number; to: number; bins: number };
export type WaveTile = Query & { fingerprint: string; min: Int16Array; max: Int16Array };
export type WaveView = { from: number; to: number; tiles: Query[] };
const clip01 = (n: number) => Math.min(1, Math.max(0, n));

/** Fractions are the virtualized part of this sequence clip. Only *source* ms enter the API.
 * Align queries to source tiles so neighboring cuts and slow pans reuse the same requests. */
export function waveView(id: string, duration: number, inMs: number, outMs: number, from: number, to: number, width: number): WaveView {
  const len = outMs - inMs, a = inMs + clip01(from) * len, b = inMs + clip01(to) * len;
  const tiles: Query[] = [], view = { from: a, to: b, tiles };
  if (!(width > 0 && Number.isFinite(width) && b > a && a >= 0 && b <= duration && len > 0 && duration <= 3_600_000 && /^[a-zA-Z0-9][\w-]{0,95}$/.test(id))) return view;
  const step = 2 ** Math.max(0, Math.floor(Math.log2(len / width)), Math.ceil(Math.log2((b - a) / MAX_VISIBLE_BINS)));
  const span = TILE * step;
  for (let start = Math.floor(a / span) * span; start < b; start += span) {
    const end = Math.min(start + span, duration);
    tiles.push({ id, duration, from: start, to: end, bins: Math.ceil((end - start) / step) });
  }
  return view;
}

const keyOf = (q: Query) => `${q.id}:${q.duration}:${q.from}:${q.to}:${q.bins}`;
const tiles = new Map<string, { tile: WaveTile; until: number }>();
const isS16 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= -32768 && v <= 32767;
async function load(q: Query): Promise<WaveTile> {
  if (typeof location === 'undefined' || !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || !['http:', 'https:'].includes(location.protocol)) throw Error('not local');
  // Resolve against location.origin, never an asset URL or a document <base>.
  const url = new URL(`/api/editor/media/${encodeURIComponent(q.id)}/waveform`, location.origin);
  for (const k of ['from', 'to', 'bins'] as const) url.searchParams.set(k, String(q[k]));
  const previous = [...tiles.values()].find(c => c.tile.id === q.id)?.tile.fingerprint;
  if (previous) url.searchParams.set('fingerprint', previous);
  const options: RequestInit = { mode: 'same-origin', redirect: 'error', cache: 'no-store' };
  let r = await fetch(url, options);
  if (r.status === 409 && previous) {
    for (const [key, entry] of tiles) if (entry.tile.id === q.id && entry.tile.fingerprint === previous) tiles.delete(key);
    url.searchParams.delete('fingerprint'); r = await fetch(url, options);
  }
  if (!r.ok) throw Error('no measurement');
  const v = await r.json();
  if (v?.version !== 1 || v.assetId !== q.id || v.durationMs !== q.duration || v.encoding !== 's16' || v.from !== q.from || v.to !== q.to || v.bins !== q.bins ||
      typeof v.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(v.fingerprint) || !Array.isArray(v.min) || !Array.isArray(v.max) || v.min.length !== q.bins || v.max.length !== q.bins ||
      !v.min.every((lo: unknown, i: number) => isS16(lo) && isS16(v.max[i]) && lo <= v.max[i])) throw Error('stale or invalid measurement');
  return { ...q, fingerprint: v.fingerprint, min: Int16Array.from(v.min), max: Int16Array.from(v.max) };
}

type Job = { refs: number; promise: Promise<WaveTile>; run: () => Promise<void> };
const jobs = new Map<string, Job>(), queue: Job[] = []; let running = 0;
function pump() {
  while (running < 3 && queue.length) { const job = queue.shift()!; running++; void job.run().finally(() => { running--; pump(); }); }
}
function acquire(q: Query) {
  const key = keyOf(q), hit = tiles.get(key);
  if (hit && hit.until > Date.now()) { tiles.delete(key); tiles.set(key, hit); return { promise: Promise.resolve(hit.tile), release() {} }; }
  let job = jobs.get(key);
  if (!job) {
    const { promise, resolve, reject } = deferred<WaveTile>();
    const item: Job = { refs: 0, promise, run: async () => {
      try {
        if (!item.refs) throw Error('left viewport');
        const tile = await load(q); tiles.set(key, { tile, until: Date.now() + 30_000 });
        if (tiles.size > 96) tiles.delete(tiles.keys().next().value!);
        resolve(tile);
      } catch (e) { reject(e); } finally { jobs.delete(key); }
    } };
    job = item; jobs.set(key, item); queue.push(item); queueMicrotask(pump);
  }
  job.refs++;
  return { promise: job.promise, release() { job.refs--; } };
}
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

/** Visual gain is linear below unity. Boost approaches full-scale monotonically instead of
 * cropping the top of every loud transient with CSS scaleY. The SVG has 1.5 units of headroom. */
export function waveY(value: number, gain: number) {
  const a = clip01(Math.abs(value)), g = Number.isFinite(gain) ? Math.max(0, gain) : 1;
  return 13 - Math.sign(value) * 11.5 * (g <= 1 ? a * g : a * g / (1 + (g - 1) * a));
}

/** A filled step for each measured interval; no minimum bar height, interpolation, or randomized signal. */
export function waveformPath(view: WaveView, detail: readonly WaveTile[] | null, peaks: readonly number[] | undefined, duration: number, width: number, gain: number) {
  const out: string[] = [], { from, to } = view;
  if (!(to > from && width > 0)) return '';
  const x = (ms: number) => ((ms - from) / (to - from) * width).toFixed(2);
  function add(a: number, b: number, lo: number, hi: number) {
    if (b <= from || a >= to || !Number.isFinite(lo) || !Number.isFinite(hi) || lo === hi) return;
    const l = x(Math.max(a, from)), r = x(Math.min(b, to));
    out.push(`M${l} ${waveY(hi, gain).toFixed(2)}H${r}V${waveY(lo, gain).toFixed(2)}H${l}Z`);
  }
  if (detail) {
    for (const t of detail) for (let i = 0; i < t.bins; i++) {
      const a = t.from + Math.floor(i * (t.to - t.from) / t.bins), b = t.from + Math.floor((i + 1) * (t.to - t.from) / t.bins);
      // A partial bin may contain a spike OUTSIDE the cut. Leave its sub-pixel edge empty.
      if (a >= from - 1e-6 && b <= to + 1e-6) add(a, b, t.min[i]! / 32768, t.max[i]! / 32768);
    }
  } else if (peaks?.length) {
    const step = duration / peaks.length;
    for (let i = Math.max(0, Math.floor(from / step)); i < Math.min(peaks.length, Math.ceil(to / step)); i++) {
      const v = Math.abs(peaks[i]!); add(i * step, (i + 1) * step, -v, v);
    }
  }
  return out.join('');
}

export function useWaveformPeaks(asset: EditorAsset | undefined, inMs: number, outMs: number, from: number, to: number, width: number, gain: number) {
  const id = asset?.id ?? '', duration = asset?.durationMs ?? 0, hasAudio = !!asset?.hasAudio;
  const view = useMemo(() => waveView(id, duration, inMs, outMs, from, to, width), [id, duration, inMs, outMs, from, to, width]);
  const [result, setResult] = useState<{ view: WaveView; data: WaveTile[] } | null>(null);
  useEffect(() => {
    if (!hasAudio || !view.tiles.length) return;
    const requests = view.tiles.map(acquire); let current = true;
    void Promise.all(requests.map(r => r.promise)).then(data => {
      if (current && data.every(t => t.fingerprint === data[0]!.fingerprint)) setResult({ view, data });
    }, () => { /* Keep the measured overview (or empty state) on old servers/failed requests. */ });
    return () => { current = false; requests.forEach(r => r.release()); };
  }, [view, hasAudio]);
  const data = result?.view === view ? result.data : null, part = Math.max(1, width * (to - from));
  const path = useMemo(() => waveformPath(view, data, asset?.peaks, duration, part, gain), [view, data, asset?.peaks, duration, part, gain]);
  return { part, path, kind: data ? 'pcm' : asset?.peaks?.length ? 'overview' : 'none', sourceFrom: view.from, sourceTo: view.to };
}
