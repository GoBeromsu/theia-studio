import { GEQ_BANDS_HZ, GEQ_PRESETS, GEQ_RANGE_DB, GEQ_STEP_DB, clampGeq, flatGeq, type EditorMasterEq } from '../../../../contracts/editor-master-eq.ts';
import { useTheiaLocale } from './theiaLocale.ts';
import './MasterGeqBank.css';

const label = (hz: number) => (hz >= 1000 ? `${hz / 1000}k` : String(hz));
/** Fader caption: short enough for sixteen faders in a narrow inspector (31.5 -> 31, 1250 -> 1.2k, 12500 -> 12k). The exact value stays in the accessible name. */
function shortLabel(hz: number): string {
  if (hz < 1000) return String(Math.floor(hz));
  const k = hz / 1000;
  return `${k >= 10 ? Math.floor(k) : Math.floor(k * 10) / 10}k`;
}
/** 32-band master graphic EQ (X32 GEQ style): vertical sliders, arrow keys step 0.5 dB, PageUp/Down 3 dB,
 * double-click/Delete resets a band. `onChange(null)` = flat (field omitted). No meters are drawn. */
export function MasterGeqBank({ value, onChange }: { value: EditorMasterEq | undefined; onChange: (v: EditorMasterEq | null) => void }) {
  const { t } = useTheiaLocale();
  const bands = value?.bands ?? flatGeq();
  const set = (next: number[], bypass = value?.bypass) => onChange(clampGeq({ bands: next, bypass }));
  const setBand = (i: number, g: number) => set(bands.map((b, j) => (j === i ? g : b)));
  const hint = t('1/3옥타브 32밴드로 전체 음색을 다듬고 내보내기에도 같게 적용합니다.', 'Shapes the whole mix in 32 third-octave bands; export matches.');
  return (
    <section className="geq" title={hint} data-tip={hint} aria-label={t('32밴드 그래픽 EQ (마스터)', '32-band graphic EQ (master)')}>
      <header className="geq-head">
        <strong>{t('마스터 GEQ', 'Master GEQ')}</strong>
        <label title={t('끄면 설정은 남기고 소리에서만 뺍니다 (A/B 비교)', 'Keeps the settings but removes them from the sound (A/B)')}>
          <input type="checkbox" checked={!!value?.bypass} disabled={!value} onChange={(e) => set(bands, e.target.checked)} /> {t('바이패스', 'Bypass')}
        </label>
        <select aria-label={t('프리셋', 'Preset')} value="" onChange={(e) => { const p = GEQ_PRESETS.find((x) => x.id === e.target.value); if (p) set([...p.bands], false); }}>
          <option value="">{t('프리셋…', 'Preset…')}</option>
          {GEQ_PRESETS.map((p) => <option key={p.id} value={p.id}>{t(p.ko, p.en)}</option>)}
        </select>
        <button type="button" onClick={() => onChange(null)}>{t('초기화', 'Reset')}</button>
      </header>
      <div className={`geq-bank${value?.bypass ? ' is-bypassed' : ''}`} role="group">
        {GEQ_BANDS_HZ.map((hz, i) => (
          <label key={hz} className="geq-band">
            <span className="geq-db">{bands[i]! > 0 ? '+' : ''}{bands[i]}</span>
            <input type="range" min={GEQ_RANGE_DB[0]} max={GEQ_RANGE_DB[1]} step={GEQ_STEP_DB} value={bands[i]}
              aria-label={`${label(hz)} Hz`} aria-valuetext={`${label(hz)} Hz ${bands[i]} dB`}
              onChange={(e) => setBand(i, Number(e.target.value))} onDoubleClick={() => setBand(i, 0)}
              onKeyDown={(e) => { if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); setBand(i, 0); } }} />
            <span className="geq-hz">{shortLabel(hz)}</span>
          </label>
        ))}
      </div>
    </section>
  );
}
