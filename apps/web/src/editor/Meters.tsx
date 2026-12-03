import { useEffect, useRef } from 'react';
import { FREQ_GRID, FreqAxis, logPos, posHz } from './EqCurve.tsx';
import { Teach, tokenColor, useFrameLoop } from './inspectKit.tsx';
import type { MonitorTap } from './monitorTap.ts';

/** Output meters fed by the monitor's AnalyserNode (after the clip fx and gain). Everything here is a PREVIEW reading:
 * sample peak (not true peak), and a short-term loudness estimate (BS.1770 K-weighting over the last 3 s of analyser
 * blocks, which overlap or skip a few samples between frames). The export measures for real. */
export const METER_FLOOR_DB = -60;
export const dbOf = (amp: number): number => (amp > 0 ? 20 * Math.log10(amp) : -Infinity);
/** Sample peak of a block in dBFS (-Infinity for silence). */
export function peakDb(block: ArrayLike<number>): number {
  let m = 0;
  for (let i = 0; i < block.length; i++) { const v = Math.abs(block[i]!); if (v > m) m = v; }
  return dbOf(m);
}
export interface Hold { db: number; at: number }
export const HOLD_MS = 1500, HOLD_FALL_DB_PER_S = 20;
/** Peak-hold: a new maximum is kept for HOLD_MS, then falls at HOLD_FALL_DB_PER_S. */
export function holdPeak(prev: Hold, db: number, now: number): Hold {
  if (db >= prev.db) return { db, at: now };
  const over = now - prev.at - HOLD_MS;
  if (over <= 0) return prev;
  const fallen = prev.db - (over / 1000) * HOLD_FALL_DB_PER_S;
  return fallen <= db ? { db, at: now } : { db: fallen, at: prev.at + over };
}
/** Meter travel 0..1 for a level, linear in dB from the floor to 0 dBFS. */
export const meterPos = (db: number): number => Math.min(1, Math.max(0, (db - METER_FLOOR_DB) / -METER_FLOOR_DB));

type Biquad = [b0: number, b1: number, b2: number, a1: number, a2: number];
/** BS.1770 K-weighting for a sample rate: the high shelf (+4 dB above ~1.7 kHz), then the RLB high-pass (38 Hz). */
export function kWeighting(fs: number): [Biquad, Biquad] {
  const k1 = Math.tan((Math.PI * 1681.974450955533) / fs), vh = 10 ** (3.999843853973347 / 20), vb = vh ** 0.4996667741545416, q1 = 0.7071752369554196;
  const d1 = 1 + k1 / q1 + k1 * k1;
  const k2 = Math.tan((Math.PI * 38.13547087602444) / fs), q2 = 0.5003270373238773, d2 = 1 + k2 / q2 + k2 * k2;
  return [
    [(vh + (vb * k1) / q1 + k1 * k1) / d1, (2 * (k1 * k1 - vh)) / d1, (vh - (vb * k1) / q1 + k1 * k1) / d1, (2 * (k1 * k1 - 1)) / d1, (1 - k1 / q1 + k1 * k1) / d1],
    [1, -2, 1, (2 * (k2 * k2 - 1)) / d2, (1 - k2 / q2 + k2 * k2) / d2],
  ];
}
export const SHORT_TERM_MS = 3000;
/** Short-term loudness estimate: K-weighted mean square of the pushed blocks over the last 3 s. */
export class Loudness {
  private readonly k: [Biquad, Biquad];
  private readonly z = [new Float64Array(4), new Float64Array(4)];
  private blocks: { t: number; ms: number; sum: number }[] = [];
  constructor(fs: number) { this.k = kWeighting(fs); }
  private power(x: ArrayLike<number>, z: Float64Array): number {
    const [s, h] = this.k;
    let sum = 0;
    for (let i = 0; i < x.length; i++) {
      // Transposed direct form II, two stages.
      const v = x[i]!, a = s[0] * v + z[0]!;
      z[0] = s[1] * v - s[3] * a + z[1]!; z[1] = s[2] * v - s[4] * a;
      const b = h[0] * a + z[2]!;
      z[2] = h[1] * a - h[3] * b + z[3]!; z[3] = h[2] * a - h[4] * b;
      sum += b * b;
    }
    return sum / Math.max(1, x.length);
  }
  /** One block per channel, `ms` long, taken at `now` (ms). */
  push(left: ArrayLike<number>, right: ArrayLike<number>, now: number, ms: number): void {
    this.blocks.push({ t: now, ms, sum: this.power(left, this.z[0]!) + this.power(right, this.z[1]!) });
    while (this.blocks.length && now - this.blocks[0]!.t > SHORT_TERM_MS) this.blocks.shift();
  }
  /** LUFS, -Infinity for silence, null until 400 ms have been heard. */
  shortTerm(): number | null {
    let ms = 0, acc = 0;
    for (const b of this.blocks) { ms += b.ms; acc += b.sum * b.ms; }
    if (ms < 400) return null;
    const mean = acc / ms;
    return mean > 1e-12 ? -0.691 + 10 * Math.log10(mean) : -Infinity;
  }
}

export const SPECTRUM_MIN_DB = -96, SPECTRUM_MAX_DB = -12;
/** Analyser bins (dB) -> one level 0..1 per pixel column on the log axis; a column takes the loudest bin it covers. */
export function spectrumColumns(bins: ArrayLike<number>, sampleRate: number, columns: number): Float32Array {
  const out = new Float32Array(columns), hzPerBin = sampleRate / 2 / bins.length;
  for (let x = 0; x < columns; x++) {
    const lo = posHz(x / columns) / hzPerBin, hi = posHz((x + 1) / columns) / hzPerBin;
    let db = -Infinity;
    const a = Math.floor(lo), b = Math.min(bins.length - 1, Math.max(a, Math.ceil(hi) - 1));
    if (b <= a) { const f = lo - a, v0 = bins[Math.min(bins.length - 1, a)]!, v1 = bins[Math.min(bins.length - 1, a + 1)]!; db = v0 + (v1 - v0) * f; }
    else for (let i = a; i <= b; i++) if (bins[i]! > db) db = bins[i]!;
    out[x] = Math.min(1, Math.max(0, (db - SPECTRUM_MIN_DB) / (SPECTRUM_MAX_DB - SPECTRUM_MIN_DB)));
  }
  return out;
}

const show = (db: number | null): string => (db === null ? '–' : !Number.isFinite(db) || db < -99 ? '−∞' : db.toFixed(1).replace('-', '−'));
interface Graph { source: AnalyserNode; left: AnalyserNode; right: AnalyserNode; close: () => void }
/** L and R analysers hung off the monitor's node (it passes the programme through); nothing reaches the destination. */
function split(source: AnalyserNode): Graph {
  try {
    const ctx = source.context, splitter = ctx.createChannelSplitter(2), left = ctx.createAnalyser(), right = ctx.createAnalyser();
    left.fftSize = right.fftSize = 2048;
    source.connect(splitter); splitter.connect(left, 0); splitter.connect(right, 1);
    return { source, left, right, close: () => { try { source.disconnect(splitter); splitter.disconnect(); } catch { /* context closed */ } } };
  } catch {
    return { source, left: source, right: source, close: () => {} };
  }
}

/** Stereo peak with peak-hold, short-term loudness and a spectrum analyser. Quiet (dashes, empty bars) until the monitor has audio. */
export function Meters({ tap }: { tap: Pick<MonitorTap, 'analyser'> }) {
  const root = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null);
  const bars = useRef<(HTMLElement | null)[]>([]), holds = useRef<(HTMLElement | null)[]>([]), peakText = useRef<HTMLOutputElement>(null), lufsText = useRef<HTMLOutputElement>(null);
  const st = useRef<{ graph: Graph | null; loud: Loudness | null; hold: Hold[]; buf: Float32Array<ArrayBuffer>[]; bins: Float32Array<ArrayBuffer> | null; textAt: number }>(
    { graph: null, loud: null, hold: [{ db: -Infinity, at: 0 }, { db: -Infinity, at: 0 }], buf: [], bins: null, textAt: 0 });
  useEffect(() => () => { st.current.graph?.close(); st.current.graph = null; }, []);
  useFrameLoop((now) => {
    const s = st.current, el = root.current;
    if (!el) return;
    const node = tap.analyser();
    if (node !== (s.graph?.source ?? null)) {
      s.graph?.close();
      s.graph = node ? split(node) : null;
      s.loud = node ? new Loudness(node.context.sampleRate) : null;
      s.hold = [{ db: -Infinity, at: now }, { db: -Infinity, at: now }];
    }
    el.dataset.live = String(!!node);
    const g = s.graph, peaks: number[] = [-Infinity, -Infinity];
    if (g) {
      [g.left, g.right].forEach((a, i) => {
        const buf = s.buf[i]?.length === a.fftSize ? s.buf[i]! : (s.buf[i] = new Float32Array(a.fftSize));
        a.getFloatTimeDomainData(buf);
        peaks[i] = peakDb(buf);
      });
      // A frame is ~33 ms; feed the newest samples of that length so blocks barely overlap.
      const fs = g.source.context.sampleRate, n = Math.min(s.buf[0]!.length, Math.round(fs / 30));
      s.loud?.push(s.buf[0]!.subarray(s.buf[0]!.length - n), s.buf[1]!.subarray(s.buf[1]!.length - n), now, (n / fs) * 1000);
    }
    peaks.forEach((db, i) => {
      s.hold[i] = holdPeak(s.hold[i]!, db, now);
      const bar = bars.current[i], hold = holds.current[i];
      if (bar) bar.style.clipPath = `inset(0 ${(100 - meterPos(db) * 100).toFixed(1)}% 0 0)`;
      if (hold) { hold.style.left = `${(meterPos(s.hold[i]!.db) * 100).toFixed(1)}%`; hold.style.opacity = Number.isFinite(s.hold[i]!.db) && s.hold[i]!.db > METER_FLOOR_DB ? '1' : '0'; hold.dataset.over = String(s.hold[i]!.db > -1); }
    });
    if (now - s.textAt > 200) {
      s.textAt = now;
      if (peakText.current) peakText.current.textContent = show(g ? Math.max(s.hold[0]!.db, s.hold[1]!.db) : null);
      if (lufsText.current) lufsText.current.textContent = show(g ? s.loud?.shortTerm() ?? null : null);
    }
    const c = canvas.current, ctx = c?.getContext?.('2d');
    if (!c || !ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = tokenColor(c, '--c-line'); ctx.lineWidth = 1;
    for (const hz of FREQ_GRID) { const x = Math.round(logPos(hz) * w) + 0.5; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    if (!g) return;
    const bins = s.bins?.length === g.source.frequencyBinCount ? s.bins : (s.bins = new Float32Array(g.source.frequencyBinCount));
    g.source.getFloatFrequencyData(bins);
    const cols = spectrumColumns(bins, g.source.context.sampleRate, Math.min(w, 240));
    ctx.beginPath(); ctx.moveTo(0, h);
    for (let x = 0; x < cols.length; x++) ctx.lineTo(((x + 0.5) / cols.length) * w, h - cols[x]! * h);
    ctx.lineTo(w, h); ctx.closePath();
    ctx.globalAlpha = 0.25; ctx.fillStyle = tokenColor(c, '--c-accent'); ctx.fill();
    ctx.globalAlpha = 1; ctx.strokeStyle = tokenColor(c, '--c-accent'); ctx.lineWidth = dpr; ctx.stroke();
  }, true, 30);
  return <div className="ed-meters" ref={root} data-testid="meters" data-live="false">
    <Teach name="피크 미터" tip="좌우 채널의 순간 최대 레벨을 보여 주며 0 dB에 닿으면 소리가 찌그러집니다." side="right">
      <div className="ed-meter-rows" role="group" aria-label="피크 미터">
        {['L', 'R'].map((ch, i) => <div key={ch} className="ed-meter-row">
          <span>{ch}</span>
          <div className="ed-meter"><i ref={(e) => { bars.current[i] = e; }}/><b ref={(e) => { holds.current[i] = e; }}/></div>
        </div>)}
      </div>
    </Teach>
    <div className="ed-meter-reads">
      <Teach name="피크 홀드" tip="최근에 찍힌 가장 큰 피크이며 −1 dB 아래로 두면 변환 뒤에도 안전합니다." side="right">
        <span className="ed-meter-read"><span>피크</span><output ref={peakText} data-testid="meter-peak">–</output><span>dB</span></span>
      </Teach>
      <Teach name="단기 음량 (미리보기 추정)" tip="최근 3초의 체감 음량을 브라우저에서 어림한 값이며 내보낼 때 정확히 다시 잽니다." side="right">
        <span className="ed-meter-read"><span>음량 S</span><output ref={lufsText} data-testid="meter-lufs">–</output><span>LUFS</span></span>
      </Teach>
    </div>
    <Teach name="스펙트럼" tip="어느 주파수에 소리가 몰려 있는지 보여 주어 EQ로 깎거나 올릴 곳을 찾습니다." side="right">
      <div className="ed-spectrum"><canvas ref={canvas} role="img" aria-label="스펙트럼 분석기" data-testid="spectrum"/><FreqAxis/></div>
    </Teach>
  </div>;
}

/** Compressor gain reduction while the clip plays: 0..-20 dB, right to left. Empty without a compressor in the monitor graph. */
export function ReductionMeter({ tap }: { tap: Pick<MonitorTap, 'reduction'> }) {
  const bar = useRef<HTMLElement>(null), text = useRef<HTMLOutputElement>(null), at = useRef(0);
  useFrameLoop((now) => {
    const r = tap.reduction(), db = r === null ? 0 : Math.min(0, r);
    if (bar.current) bar.current.style.width = `${Math.min(100, (-db / 20) * 100).toFixed(1)}%`;
    if (now - at.current > 150 && text.current) { at.current = now; text.current.textContent = r === null ? '–' : show(db); }
  }, true, 30);
  return <Teach name="게인 리덕션" tip="컴프레서가 지금 얼마나 누르는지 보여 주며 대사는 3~6 dB가 자연스럽습니다." side="right">
    <div className="ed-gr" data-testid="comp-gr">
      <span>GR</span>
      <div className="ed-gr-bar"><i ref={bar}/></div>
      <output ref={text}>–</output><span>dB</span>
    </div>
  </Teach>;
}
