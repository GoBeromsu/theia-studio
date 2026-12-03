import { useId } from 'react';
import { RotateCcw } from 'lucide-react';
import type { EditorClip } from '../../../../contracts/editor.ts';
import {
  FRAMING_ANCHORS, FRAMING_MAX_ZOOM, FRAMING_MIN_ZOOM, FRAMING_PRESETS, activeFraming, clampFraming, type EditorFraming,
} from '../../../../contracts/editor-framing.ts';
import { Button } from './ui/index.ts';
import { Teach } from './inspectKit.tsx';
import './audio-inspector.css';
import './frame-inspector.css';

const anchorNames = ['왼쪽 위', '위', '오른쪽 위', '왼쪽', '가운데', '오른쪽', '왼쪽 아래', '아래', '오른쪽 아래'] as const;
const pct = (zoom: number) => `${Math.round(zoom * 100)}%`;

/** Static per-clip punch-in. Emits a valid framing, or null for the untouched frame (zoom 100%).
 * The anchor is the point of the frame that stays put while zooming, e.g. top-left for a toolbar. */
export function FrameInspector({ clip, onChange, disabled = false }: {
  clip: Pick<EditorClip, 'framing'>;
  onChange: (framing: EditorFraming | null) => void;
  disabled?: boolean;
}) {
  const label = useId(), slider = useId();
  const current = activeFraming(clip) ?? { zoom: FRAMING_MIN_ZOOM, x: 0.5, y: 0.5 };
  const set = (next: Partial<EditorFraming>) => {
    const f = clampFraming({ ...current, ...next });
    onChange(f.zoom > FRAMING_MIN_ZOOM ? f : null);
  };
  const zoomed = current.zoom > FRAMING_MIN_ZOOM;
  return <section className="ed-frame" aria-labelledby={label} data-testid="frame-inspector">
    <header className="ed-frame-head">
      <span id={label}>화면 확대</span>
      <output className="ed-frame-value" htmlFor={slider} aria-live="polite">{pct(current.zoom)}</output>
      <Teach name="원래대로" tip="확대를 풀어 원래 화면으로 돌아갑니다." side="right">
        <Button variant="ghost" size="icon" aria-label="원래대로" disabled={disabled || !zoomed} onClick={() => onChange(null)}><RotateCcw /></Button>
      </Teach>
    </header>
    <div className="ed-frame-body">
      <Teach name="화면 확대" tip="화면을 확대해 말을 강조하거나 점프 컷의 어색함을 가립니다." side="right"><div className="ed-frame-zoom">
        <div className="ed-frame-presets" role="group" aria-label="확대 비율">
          {FRAMING_PRESETS.map(z => <Button variant="ghost" key={z} disabled={disabled} className="px-0"
            aria-pressed={Math.abs(current.zoom - z) < 1e-9} onClick={() => set({ zoom: z })}>{pct(z)}</Button>)}
        </div>
        <input id={slider} type="range" className="ed-range" aria-label="확대 비율 세부 조정"
          min={FRAMING_MIN_ZOOM} max={FRAMING_MAX_ZOOM} step={0.05} value={current.zoom} disabled={disabled}
          aria-valuetext={pct(current.zoom)} onChange={e => set({ zoom: Number(e.currentTarget.value) })}/>
      </div></Teach>
      <Teach name="고정할 위치" tip="확대할 때 화면에서 움직이지 않을 기준점을 골라 보여 줄 곳을 정합니다." side="right">
      <div className="ed-frame-anchors" role="radiogroup" aria-label="고정할 위치" aria-disabled={disabled || !zoomed}>
        {FRAMING_ANCHORS.map((a, i) => {
          const on = a.x === current.x && a.y === current.y;
          return <button key={i} type="button" data-ui="anchor" role="radio" aria-checked={on} aria-label={anchorNames[i]} title={anchorNames[i]}
            disabled={disabled || !zoomed} className="ed-frame-anchor" onClick={() => set({ x: a.x, y: a.y })}><span/></button>;
        })}
      </div></Teach>
    </div>
  </section>;
}
