/** Real console meters: every frame (requestAnimationFrame via useFrameLoop) the analysers of the preview graph are read,
 * run through consoleMath ballistics and written straight into the static ladder DOM (data-on per segment). The loop only
 * runs while the console is open AND the programme plays (and the tab is visible); otherwise every ladder is dark. */
import { useEffect, useRef, type RefObject } from 'react';
import { Loudness } from './Meters.tsx';
import { useFrameLoop } from './inspectKit.tsx';
import { blockLevels, litCount, meterStep, silentBallistics, type Ballistics } from './consoleMath.ts';
import { GR_DB, fmtDb } from './ConsoleControls.tsx';
import type { MonitorTap } from './monitorTap.ts';

export interface LoudPoint { t: number; lufs: number }
export interface MeterSink { history: LoudPoint[]; shortTerm: number | null }
type Split = { node: AnalyserNode; l: AnalyserNode; r: AnalyserNode; close: () => void };
function split(node: AnalyserNode): Split {
  try {
    const ctx = node.context, sp = ctx.createChannelSplitter(2), l = ctx.createAnalyser(), r = ctx.createAnalyser();
    l.fftSize = r.fftSize = 2048; node.connect(sp); sp.connect(l, 0); sp.connect(r, 1);
    return { node, l, r, close: () => { try { node.disconnect(sp); sp.disconnect(); } catch { /* closed */ } } };
  } catch { return { node, l: node, r: node, close: () => {} }; }
}
const ladders = (root: HTMLElement | null, id: string) => root?.querySelector<HTMLElement>(`[data-meter="${id}"]`) ?? null;
function paint(el: HTMLElement | null, b: Ballistics | null) {
  if (!el) return;
  const segs = el.children, rms = b ? litCount(b.rms) : 0, peak = b ? litCount(b.peak) : 0, hold = b ? litCount(b.hold) : 0;
  el.dataset.live = String(!!b && peak > 0);
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i] as HTMLElement, on = i < rms ? 'rms' : i < peak ? 'peak' : hold > 0 && i === hold - 1 ? 'hold' : '';
    if ((s.dataset.on ?? '') !== on) { if (on) s.dataset.on = on; else delete s.dataset.on; }
  }
}
function paintGr(el: HTMLElement | null, db: number | null) {
  if (!el) return;
  el.dataset.live = String(db !== null && db < -0.5);
  const segs = el.children;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i] as HTMLElement, on = db !== null && db <= GR_DB[i]! + 0.5 ? 'gr' : '';
    if ((s.dataset.on ?? '') !== on) { if (on) s.dataset.on = on; else delete s.dataset.on; }
  }
}
const read = (root: HTMLElement | null, id: string, text: string) => { root?.querySelectorAll<HTMLElement>(`[data-read="${id}"]`).forEach((el) => { if (el.textContent !== text) el.textContent = text; }); };

export function useConsoleMeters(root: RefObject<HTMLElement | null>, tap: Pick<MonitorTap, 'taps' | 'limiterReduction' | 'reduction'>, active: boolean, o: { clipGr: boolean; fps: number; sink: MeterSink }) {
  const st = useRef<{ b: Record<string, Ballistics>; buf: Record<string, Float32Array<ArrayBuffer>>; main: Split | null; loud: Loudness | null; textAt: number; histAt: number }>(
    { b: {}, buf: {}, main: null, loud: null, textAt: 0, histAt: 0 });
  const opts = useRef(o); opts.current = o;
  const levels = (id: string, a: AnalyserNode) => {
    const s = st.current, buf = s.buf[id]?.length === a.fftSize ? s.buf[id]! : (s.buf[id] = new Float32Array(a.fftSize));
    a.getFloatTimeDomainData(buf);
    // ~one frame of the newest samples: blocks barely overlap, so RMS integrates real time, not repeated windows.
    const n = Math.min(buf.length, Math.round(a.context.sampleRate / opts.current.fps));
    return { buf, ...blockLevels(buf.subarray(buf.length - n)) };
  };
  const dark = () => {
    const s = st.current, el = root.current;
    s.b = {}; s.loud = null; opts.current.sink.shortTerm = null;
    for (const id of ['clip', 'a1', 'a2', 'mainL', 'mainR']) paint(ladders(el, id), null);
    paintGr(ladders(el, 'gr'), null); paintGr(ladders(el, 'clipgr'), null);
    for (const id of ['a1', 'a2', 'main', 'lufs', 'gr', 'clip']) read(el, id, '–');
  };
  useEffect(() => { if (!active) dark(); }, [active]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { st.current.main?.close(); st.current.main = null; }, []);
  useFrameLoop((now) => {
    const s = st.current, el = root.current;
    if (!el || !tap.taps) return;
    const t = tap.taps();
    const step = (id: string, a: AnalyserNode | null) => {
      if (!a) { paint(ladders(el, id), null); delete s.b[id]; return null; }
      const { peakDb, meanSquare } = levels(id, a);
      const b = s.b[id] = meterStep(s.b[id] ?? silentBallistics(now), peakDb, meanSquare, now);
      paint(ladders(el, id), b);
      return b;
    };
    const a1 = step('a1', t.a1), a2 = step('a2', t.a2);
    // The SELECTED CLIP strip shows A1 only while that clip is the one under the playhead.
    if (opts.current.clipGr) { s.b.clip = a1 ?? silentBallistics(now); paint(ladders(el, 'clip'), a1); } else paint(ladders(el, 'clip'), null);
    if (t.main !== (s.main?.node ?? null)) { s.main?.close(); s.main = t.main ? split(t.main) : null; s.loud = t.main ? new Loudness(t.main.context.sampleRate) : null; }
    let mainPeak = -Infinity;
    if (s.main) {
      const l = levels('L', s.main.l), r = levels('R', s.main.r);
      const bl = s.b.mainL = meterStep(s.b.mainL ?? silentBallistics(now), l.peakDb, l.meanSquare, now);
      const br = s.b.mainR = meterStep(s.b.mainR ?? silentBallistics(now), r.peakDb, r.meanSquare, now);
      paint(ladders(el, 'mainL'), bl); paint(ladders(el, 'mainR'), br);
      mainPeak = Math.max(bl.hold, br.hold);
      const n = Math.min(l.buf.length, Math.round(s.main.node.context.sampleRate / opts.current.fps));
      s.loud?.push(l.buf.subarray(l.buf.length - n), r.buf.subarray(r.buf.length - n), now, (n / s.main.node.context.sampleRate) * 1000);
    } else { paint(ladders(el, 'mainL'), null); paint(ladders(el, 'mainR'), null); }
    const gr = tap.limiterReduction?.() ?? null;
    paintGr(ladders(el, 'gr'), gr);
    const cgr = opts.current.clipGr ? tap.reduction() : null;
    paintGr(ladders(el, 'clipgr'), cgr);
    const st3 = s.loud?.shortTerm() ?? null, sink = opts.current.sink;
    sink.shortTerm = st3;
    if (st3 !== null && Number.isFinite(st3) && now - s.histAt > 500) { s.histAt = now; sink.history.push({ t: now, lufs: st3 }); if (sink.history.length > 240) sink.history.shift(); }
    if (now - s.textAt > 200) {
      s.textAt = now;
      read(el, 'a1', a1 ? fmtDb(a1.hold) : '–'); read(el, 'a2', a2 ? fmtDb(a2.hold) : '–');
      read(el, 'clip', opts.current.clipGr && a1 ? fmtDb(a1.hold) : '–');
      read(el, 'main', s.main ? fmtDb(mainPeak) : '–');
      read(el, 'lufs', st3 === null ? '–' : fmtDb(st3));
      read(el, 'gr', gr === null ? '–' : fmtDb(gr));
    }
  }, active, o.fps);
}
