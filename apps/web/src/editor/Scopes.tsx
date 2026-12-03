import { useRef } from 'react';
import { gradeMatrix, LUMA_709, type EditorGrade } from '../../../../contracts/editor-grade.ts';
import { Button } from './ui/index.ts';
import { Teach, tokenColor, useFrameLoop, useStored } from './inspectKit.tsx';
import type { MonitorFrameSource, MonitorTap } from './monitorTap.ts';

/** Video scopes. The monitor hands out its raw frame element; the frame is drawn 256 px wide into an offscreen
 * canvas, graded with the contract's 8-bit reference maths (the same numbers as the preview filter and the export)
 * and binned. At most 10 times a second, never while the section is closed or the tab is hidden. */
export const SCOPE_W = 256, SCOPE_H = 128, SCOPE_FPS = 10, VECTOR_SIZE = 128;
export type ScopeKind = 'waveform' | 'parade' | 'vector' | 'histogram';
type Pixels = ArrayLike<number>;

const to8 = (v: number) => Math.min(255, Math.max(0, Math.round(v)));
/** Applies grade + look to RGBA pixels in place, stage by stage in 8 bits like `applyGradeToRgb`. */
export function gradePixels(data: Uint8ClampedArray | Uint8Array, grade?: EditorGrade | null, look?: string | null): void {
  const x = gradeMatrix(grade, look);
  if (x.identity) return;
  const gain = [0, 1, 2].map((c) => Uint8Array.from({ length: 256 }, (_, v) => to8(v * x.gain[c]!)));
  const curve = [0, 1, 2].map((c) => Uint8Array.from({ length: 256 }, (_, v) => to8(255 * (x.slope[c]! * (v / 255) ** x.gamma[c]! + x.offset[c]!))));
  const m = x.matrix;
  for (let i = 0; i < data.length; i += 4) {
    const r = gain[0]![data[i]!]!, g = gain[1]![data[i + 1]!]!, b = gain[2]![data[i + 2]!]!;
    data[i] = curve[0]![to8(Math.round(m[0]! * r) + Math.round(m[1]! * g) + Math.round(m[2]! * b))]!;
    data[i + 1] = curve[1]![to8(Math.round(m[5]! * r) + Math.round(m[6]! * g) + Math.round(m[7]! * b))]!;
    data[i + 2] = curve[2]![to8(Math.round(m[10]! * r) + Math.round(m[11]! * g) + Math.round(m[12]! * b))]!;
  }
}
export const luma = (r: number, g: number, b: number): number => to8(LUMA_709[0] * r + LUMA_709[1] * g + LUMA_709[2] * b);
/** Waveform: for each of `columns` picture columns, how many pixels sit at each level 0..255. Index = column * 256 + level.
 * `channel` 0/1/2 = R/G/B, 'y' = Rec.709 luma. */
export function waveformBins(data: Pixels, width: number, height: number, channel: 0 | 1 | 2 | 'y', columns = width): Uint32Array {
  const out = new Uint32Array(columns * 256);
  for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) {
    const i = (py * width + px) * 4, level = channel === 'y' ? luma(data[i]!, data[i + 1]!, data[i + 2]!) : data[i + channel]!;
    out[Math.min(columns - 1, Math.floor((px * columns) / width)) * 256 + level]!++;
  }
  return out;
}
/** Histogram: pixel counts per level for R, G, B and luma. */
export function histogramBins(data: Pixels): { r: Uint32Array; g: Uint32Array; b: Uint32Array; y: Uint32Array } {
  const r = new Uint32Array(256), g = new Uint32Array(256), b = new Uint32Array(256), y = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) { r[data[i]!]!++; g[data[i + 1]!]!++; b[data[i + 2]!]!++; y[luma(data[i]!, data[i + 1]!, data[i + 2]!)]!++; }
  return { r, g, b, y };
}
/** Rec.709 colour difference of a pixel: Cb, Cr in -0.5..0.5 (0, 0 = no colour). */
export function chroma(r: number, g: number, b: number): [cb: number, cr: number] {
  const y = (LUMA_709[0] * r + LUMA_709[1] * g + LUMA_709[2] * b) / 255;
  return [(b / 255 - y) / 1.8556, (r / 255 - y) / 1.5748];
}
/** Where a chroma pair lands on a `size` x `size` vectorscope: Cb to the right, Cr up, neutral in the centre. */
export const vectorCell = (cb: number, cr: number, size = VECTOR_SIZE): [x: number, y: number] =>
  [Math.min(size - 1, Math.max(0, Math.floor((cb + 0.5) * size + 1e-6))), Math.min(size - 1, Math.max(0, Math.floor((0.5 - cr) * size + 1e-6)))];
export function vectorBins(data: Pixels, size = VECTOR_SIZE): Uint32Array {
  const out = new Uint32Array(size * size);
  for (let i = 0; i < data.length; i += 4) { const [x, y] = vectorCell(...chroma(data[i]!, data[i + 1]!, data[i + 2]!), size); out[y * size + x]!++; }
  return out;
}
/** Angle of the skin-tone line (the +I axis), degrees counter-clockwise from +Cb: between red and yellow. */
export const SKIN_TONE_DEG = 123;

const TABS: { id: ScopeKind; label: string; tip: string }[] = [
  { id: 'waveform', label: '파형', tip: '화면 가로 위치별 밝기를 보여 주어 날아간 하이라이트와 뭉개진 그림자를 찾습니다.' },
  { id: 'parade', label: '퍼레이드', tip: 'R·G·B 높이를 나란히 비교해 한 색으로 쏠린 화이트 밸런스를 찾습니다.' },
  { id: 'vector', label: '벡터스코프', tip: '색상과 채도를 원으로 보여 주며 얼굴 색은 스킨톤 선 위에 모여야 자연스럽습니다.' },
  { id: 'histogram', label: '히스토그램', tip: '밝기 분포를 보여 주어 양끝이 벽에 붙으면 노출이 넘치거나 모자란 것입니다.' },
];
export const SCOPE_TIPS = TABS;

function rgbOf(ctx: CanvasRenderingContext2D, css: string): [number, number, number] {
  ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return [d[0]!, d[1]!, d[2]!];
}
/** Paints waveform bins (level axis up) into `img` between x0 and x0 + columns. */
function paintWave(img: ImageData, bins: Uint32Array, columns: number, x0: number, rgb: [number, number, number], rows: number): void {
  const full = Math.max(1, rows * 0.06);
  for (let c = 0; c < columns; c++) for (let level = 0; level < 256; level++) {
    const n = bins[c * 256 + level]!;
    if (!n) continue;
    const y = SCOPE_H - 1 - (level >> 1), i = (y * SCOPE_W + x0 + c) * 4, a = Math.min(255, Math.round(255 * Math.min(1, n / full) ** 0.5));
    if (a > img.data[i + 3]!) { img.data[i] = rgb[0]; img.data[i + 1] = rgb[1]; img.data[i + 2] = rgb[2]; img.data[i + 3] = a; }
  }
}
function source(el: MonitorFrameSource): { el: CanvasImageSource; w: number; h: number; key: string } | null {
  if (!el) return null;
  if (el instanceof HTMLVideoElement) return el.readyState >= 2 && el.videoWidth ? { el, w: el.videoWidth, h: el.videoHeight, key: `${el.currentSrc}|${el.currentTime}` } : null;
  return el.width ? { el, w: el.width, h: el.height, key: '' } : null;
}
/** The monitor frame, `width` px wide, graded: RGBA pixels, or null when there is no readable frame. */
export function readFrame(work: HTMLCanvasElement, frame: MonitorFrameSource, width: number, grade?: EditorGrade | null, look?: string | null): { data: Uint8ClampedArray; w: number; h: number; key: string } | null {
  const src = source(frame);
  if (!src) return null;
  const w = width, h = Math.max(2, Math.round((width * src.h) / src.w));
  if (work.width !== w || work.height !== h) { work.width = w; work.height = h; }
  const ctx = work.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(src.el, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    gradePixels(img.data, grade, look);
    return { data: img.data, w, h, key: src.key };
  } catch { return null; } // cross-origin frame: unreadable
}

export function Scopes({ tap, grade, look }: { tap: Pick<MonitorTap, 'frame'>; grade?: EditorGrade | null; look?: string | null }) {
  const [kind, setKind] = useStored<ScopeKind>('scope', 'waveform');
  const canvas = useRef<HTMLCanvasElement>(null), work = useRef<HTMLCanvasElement | null>(null), last = useRef('');
  useFrameLoop(() => {
    const c = canvas.current, ctx = c?.getContext?.('2d', { willReadFrequently: true });
    if (!c || !ctx) return;
    work.current ??= document.createElement('canvas');
    const f = readFrame(work.current, tap.frame(), SCOPE_W, grade, look);
    c.dataset.live = String(!!f);
    const trace = tokenColor(c, '--c-text-2'), key = `${kind}|${f?.key ?? 'none'}|${JSON.stringify(grade ?? null)}|${look ?? ''}|${trace}`;
    if (f?.key && key === last.current) return; // paused on the same frame: nothing new to draw
    last.current = key;
    const line = tokenColor(c, '--c-line-2');
    const red = rgbOf(ctx, tokenColor(c, '--c-danger')), green = rgbOf(ctx, tokenColor(c, '--c-ok')), blue = rgbOf(ctx, tokenColor(c, '--c-accent')), white = rgbOf(ctx, trace);
    ctx.clearRect(0, 0, SCOPE_W, SCOPE_H);
    const img = ctx.createImageData(SCOPE_W, SCOPE_H);
    if (f && kind === 'waveform') paintWave(img, waveformBins(f.data, f.w, f.h, 'y'), SCOPE_W, 0, white, f.h);
    if (f && kind === 'parade') ([red, green, blue] as const).forEach((rgb, ch) => paintWave(img, waveformBins(f.data, f.w, f.h, ch as 0 | 1 | 2, 84), 84, ch * 86, rgb, f.h * 3));
    if (f && kind === 'vector') {
      const bins = vectorBins(f.data), x0 = (SCOPE_W - VECTOR_SIZE) / 2, full = Math.max(1, (f.w * f.h) / 600);
      for (let y = 0; y < VECTOR_SIZE; y++) for (let x = 0; x < VECTOR_SIZE; x++) {
        const n = bins[y * VECTOR_SIZE + x]!;
        if (!n) continue;
        const i = (y * SCOPE_W + x0 + x) * 4;
        img.data[i] = white[0]; img.data[i + 1] = white[1]; img.data[i + 2] = white[2]; img.data[i + 3] = Math.round(255 * Math.min(1, n / full) ** 0.4);
      }
    }
    ctx.putImageData(img, 0, 0);
    ctx.strokeStyle = line; ctx.lineWidth = 1;
    if (kind === 'vector') {
      const cx = SCOPE_W / 2, cy = SCOPE_H / 2, r = VECTOR_SIZE / 2 - 1, a = (SKIN_TONE_DEG * Math.PI) / 180;
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.moveTo(cx - 4, cy); ctx.lineTo(cx + 4, cy); ctx.moveTo(cx, cy - 4); ctx.lineTo(cx, cy + 4); ctx.stroke();
      ctx.strokeStyle = tokenColor(c, '--c-warn'); ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a) * r, cy - Math.sin(a) * r); ctx.stroke();
    } else if (kind === 'histogram') {
      if (f) {
        const h = histogramBins(f.data), peak = Math.max(1, ...[h.r, h.g, h.b].map((b) => Math.max(...Array.from(b.subarray(2, 254)))));
        ([[h.r, red], [h.g, green], [h.b, blue], [h.y, white]] as const).forEach(([bins, rgb], n) => {
          ctx.beginPath(); ctx.moveTo(0, SCOPE_H);
          for (let v = 0; v < 256; v++) ctx.lineTo(v + 0.5, SCOPE_H - Math.min(1, bins[v]! / peak) * (SCOPE_H - 2));
          ctx.lineTo(SCOPE_W, SCOPE_H); ctx.closePath();
          ctx.fillStyle = ctx.strokeStyle = `rgb(${rgb.join(' ')})`;
          if (n < 3) { ctx.globalAlpha = 0.35; ctx.fill(); } else { ctx.globalAlpha = 0.9; ctx.stroke(); }
        });
        ctx.globalAlpha = 1;
      }
    } else {
      ctx.beginPath();
      for (const y of [0.5, SCOPE_H / 2 + 0.5, SCOPE_H - 0.5]) { ctx.moveTo(0, y); ctx.lineTo(SCOPE_W, y); }
      ctx.stroke();
    }
  }, true, SCOPE_FPS);
  return <div className="ed-scopes" data-testid="scopes">
    <div className="ed-scope-tabs" role="tablist" aria-label="스코프">
      {TABS.map((t) => <Teach key={t.id} name={t.label} tip={t.tip} side="top">
        <Button variant="ghost" role="tab" aria-selected={kind === t.id} aria-pressed={kind === t.id} data-testid={`scope-${t.id}`} className="flex-1 px-1" onClick={() => setKind(t.id)}>{t.label}</Button>
      </Teach>)}
    </div>
    <canvas ref={canvas} className="ed-scope" width={SCOPE_W} height={SCOPE_H} role="img" aria-label="스코프" data-testid="scope-canvas" data-kind={kind} data-live="false"/>
  </div>;
}
