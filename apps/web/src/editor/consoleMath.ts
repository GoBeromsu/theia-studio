/** Console maths: the fader law, encoder mapping, meter ballistics and the scope of every strip.
 * Pure functions only (no DOM), unit-tested in consoleMath.test.ts.
 *
 * Fader law: the Behringer X32 / Midas M32 4-segment law (as documented for the console's OSC fader floats in
 * Patrick-Gilles Maillot's "Unofficial X32/M32 OSC Remote Protocol"): position f in 0..1
 *   f >= 0.5      dB = 40 f - 30   (+10 at the top, 0 dB at 0.75, -10 at 0.5)
 *   f >= 0.25     dB = 80 f - 50   (-30 at 0.25)
 *   f >= 0.0625   dB = 160 f - 70  (-60 at 0.0625)
 *   f <  0.0625   dB = 480 f - 90  (-90 = -oo at the bottom)
 * Our clip gain is -60..+12 dB (contracts/editor-audio.ts): the cap stops at -60 (no -oo: silence is MUTE) and values
 * above +10 are reached with the keyboard or a typed value (the cap rests at the top stop). */
import { AUDIO_MAX_DB, AUDIO_MIN_DB, AUDIO_STEP_DB } from '../../../../contracts/editor-audio.ts';
import type { EditorClip, EditorProject } from '../../../../contracts/editor.ts';

export const FADER_TOP_DB = 10;
/** Fader position 0..1 -> dB (X32 law). -Infinity at the very bottom. */
export function faderDb(f: number): number {
  const x = Math.min(1, Math.max(0, Number.isFinite(f) ? f : 0));
  if (x <= 0) return -Infinity;
  if (x >= 0.5) return 40 * x - 30;
  if (x >= 0.25) return 80 * x - 50;
  if (x >= 0.0625) return 160 * x - 70;
  return 480 * x - 90;
}
/** dB -> fader position 0..1 (inverse of faderDb; above +10 clamps to the top). */
export function faderPos(db: number): number {
  if (!Number.isFinite(db)) return db > 0 ? 1 : 0;
  if (db >= FADER_TOP_DB) return 1;
  if (db >= -10) return (db + 30) / 40;
  if (db >= -30) return (db + 50) / 80;
  if (db >= -60) return (db + 70) / 160;
  return Math.max(0, (db + 90) / 480);
}
/** Snap a fader reading to what the clip gain can store: -60..+12 in 0.5 dB steps. */
export function snapGain(db: number): number {
  const v = Number.isFinite(db) ? db : AUDIO_MIN_DB;
  return Math.min(AUDIO_MAX_DB, Math.max(AUDIO_MIN_DB, Math.round(v / AUDIO_STEP_DB) * AUDIO_STEP_DB)) || 0;
}
/** Scale legends printed beside the fader slot (dB), top to bottom; the last one is the -oo end stop. */
export const FADER_SCALE: readonly number[] = [10, 5, 0, -5, -10, -20, -30, -40, -50, -60, -Infinity];
/** New gain after a vertical drag of `dy` px (up = negative) on a slot of `travel` px; `fine` = Shift, a tenth of the speed. */
export function dragFader(startDb: number, dy: number, travel: number, fine: boolean): number {
  const f = faderPos(Math.max(AUDIO_MIN_DB, startDb)) - (dy / Math.max(1, travel)) * (fine ? 0.1 : 1);
  return snapGain(Math.max(AUDIO_MIN_DB, faderDb(Math.max(faderPos(AUDIO_MIN_DB), f))));
}

/** Rotary encoder: value <-> 0..1 travel, linear or logarithmic (frequencies, times). */
export interface EncoderSpec { min: number; max: number; step: number; log?: boolean }
export function encoderPos(v: number, s: EncoderSpec): number {
  const x = Math.min(s.max, Math.max(s.min, v));
  if (s.log && s.min > 0) return Math.log(x / s.min) / Math.log(s.max / s.min);
  return (x - s.min) / (s.max - s.min || 1);
}
export function encoderValue(p: number, s: EncoderSpec): number {
  const x = Math.min(1, Math.max(0, p));
  const raw = s.log && s.min > 0 ? s.min * (s.max / s.min) ** x : s.min + x * (s.max - s.min);
  return snapStep(raw, s);
}
export function snapStep(v: number, s: EncoderSpec): number {
  const n = Math.round((Math.min(s.max, Math.max(s.min, v)) - s.min) / s.step) * s.step + s.min;
  const d = Math.max(0, -Math.floor(Math.log10(s.step)) + 1);
  return Number(Math.min(s.max, Math.max(s.min, n)).toFixed(d)) || 0;
}
/** Encoder drag: 200 px of travel for the whole range (2000 px with Shift). */
export const ENCODER_TRAVEL_PX = 200;
export function dragEncoder(start: number, dy: number, s: EncoderSpec, fine: boolean): number {
  return encoderValue(encoderPos(start, s) - (dy / ENCODER_TRAVEL_PX) * (fine ? 0.1 : 1), s);
}
/** LED collar: how many of `n` ring LEDs are lit, and whether the ring is bipolar (lit from the centre). */
export function collar(v: number, s: EncoderSpec, n: number, bipolar: boolean): { from: number; to: number } {
  const at = Math.round(encoderPos(v, s) * (n - 1));
  if (!bipolar) return { from: 0, to: at };
  const mid = Math.round(encoderPos(0, s) * (n - 1));
  return { from: Math.min(mid, at), to: Math.max(mid, at) };
}

// ---- Meter ballistics ---------------------------------------------------------------------------------------------
/** Ladder: 0 dBFS at the top, METER_LADDER_FLOOR at the bottom; segment thresholds in dBFS, bottom to top. */
export const METER_LADDER_FLOOR = -60;
export const LADDER_DB: readonly number[] = [-60, -54, -48, -42, -36, -30, -27, -24, -21, -18, -15, -12, -9, -6, -4, -3, -2, -1, 0];
/** Zone of a segment: teal up to -18 dBFS (the export's dialogue home), warm to -6, red above. */
export const ledZone = (db: number): 'ok' | 'warm' | 'hot' => (db > -6 ? 'hot' : db > -18 ? 'warm' : 'ok');
/** Number of lit segments for a level (0 = dark). */
export function litCount(db: number, ladder: readonly number[] = LADDER_DB): number {
  if (!Number.isFinite(db)) return 0;
  let n = 0;
  for (const t of ladder) if (db >= t) n++;
  return n;
}
/** Peak release after the hold: 20 dB/s (fast digital-console meter). Attack is instant. */
export const PEAK_FALL_DB_PER_S = 20;
/** RMS integration time constant (VU-like 300 ms on power). */
export const RMS_TAU_MS = 300;
/** Peak hold time before the held segment falls. */
export const PEAK_HOLD_MS = 1500;
export interface Ballistics { peak: number; rms: number; hold: number; holdAt: number; at: number }
export const silentBallistics = (now = 0): Ballistics => ({ peak: -Infinity, rms: -Infinity, hold: -Infinity, holdAt: now, at: now });
const db10 = (p: number) => (p > 1e-12 ? 10 * Math.log10(p) : -Infinity);
/** One meter step: `peakDb` and `meanSquare` of the newest block measured at `now` (ms). Instant peak attack,
 * PEAK_FALL_DB_PER_S release; exponential RMS with RMS_TAU_MS; hold for PEAK_HOLD_MS, then falls at the same rate. */
export function meterStep(prev: Ballistics, peakDb: number, meanSquare: number, now: number): Ballistics {
  const dt = Math.max(0, Math.min(1000, now - prev.at));
  const fell = Number.isFinite(prev.peak) ? prev.peak - (dt / 1000) * PEAK_FALL_DB_PER_S : -Infinity;
  const peak = peakDb >= fell ? peakDb : fell < METER_LADDER_FLOOR - 6 ? -Infinity : fell;
  const prevPow = Number.isFinite(prev.rms) ? 10 ** (prev.rms / 10) : 0, k = 1 - Math.exp(-dt / RMS_TAU_MS);
  const pow = prevPow + (Math.max(0, meanSquare) - prevPow) * k;
  const rms = db10(pow) < METER_LADDER_FLOOR - 6 ? -Infinity : db10(pow);
  let hold = prev.hold, holdAt = prev.holdAt;
  if (peak >= hold) { hold = peak; holdAt = now; }
  else if (now - holdAt > PEAK_HOLD_MS) {
    hold = Math.max(peak, hold - ((now - holdAt - PEAK_HOLD_MS) / 1000) * PEAK_FALL_DB_PER_S);
    if (hold < METER_LADDER_FLOOR - 6) hold = -Infinity;
    if (hold === peak) holdAt = now;
  }
  return { peak, rms, hold, holdAt, at: now };
}
/** Peak (dBFS) and mean square of a time-domain block. */
export function blockLevels(block: ArrayLike<number>): { peakDb: number; meanSquare: number } {
  let m = 0, s = 0;
  for (let i = 0; i < block.length; i++) { const v = block[i]!; const a = Math.abs(v); if (a > m) m = a; s += v * v; }
  return { peakDb: m > 0 ? 20 * Math.log10(m) : -Infinity, meanSquare: block.length ? s / block.length : 0 };
}

// ---- Scope mapping ------------------------------------------------------------------------------------------------
export type StripId = 'clip' | 'a1' | 'a2' | 'a3' | 'main';
export type ScopeKind = 'clip' | 'track' | 'programme';
export interface StripScope { id: StripId; kind: ScopeKind; label: { ko: string; en: string }; name: string; scope: { ko: string; en: string }; controls: string[] }
/** Which strips the console shows and what each one may change. The control ids name the command they write:
 * `set_audio.*`, `set_audio_fx.*`, `set_master.*`, `set_sequence.*`, `set_track.*`. Tracks have no level in the project
 * model (no track fader); their M and S keys are the track switches (set_track muted / solo, solo is preview-only). */
export function consoleScopes(project: Pick<EditorProject, 'clips' | 'music'>, selected: Pick<EditorClip, 'id'> | null): StripScope[] {
  const strips: StripScope[] = [];
  strips.push({ id: 'clip', kind: 'clip', name: selected ? 'CLIP' : '—', label: { ko: '선택 클립', en: 'Selected clip' }, scope: { ko: '이 클립만', en: 'This clip only' },
    controls: selected ? ['set_audio.gain_db', 'set_audio.muted', 'set_audio.fade_in_ms', 'set_audio.fade_out_ms', 'set_audio_fx.gate_db', 'set_audio_fx.hpf_hz', 'set_audio_fx.low_shelf_db', 'set_audio_fx.presence_db', 'set_audio_fx.air_db', 'set_audio_fx.de_ess', 'set_audio_fx.denoise', 'set_audio_fx.comp_*'] : [] });
  const sw = ['set_track.muted', 'set_track.solo'];
  strips.push({ id: 'a1', kind: 'track', name: 'A1', label: { ko: '목소리', en: 'Voice' }, scope: { ko: 'A1 전체', en: 'All of A1' }, controls: sw });
  if (project.music?.some((m) => m.lane !== 3)) strips.push({ id: 'a2', kind: 'track', name: 'A2', label: { ko: '음악', en: 'Music' }, scope: { ko: 'A2 전체', en: 'All of A2' }, controls: sw });
  if (project.music?.some((m) => m.lane === 3)) strips.push({ id: 'a3', kind: 'track', name: 'A3', label: { ko: '오디오', en: 'Audio' }, scope: { ko: 'A3 전체', en: 'All of A3' }, controls: sw });
  strips.push({ id: 'main', kind: 'programme', name: 'MAIN LR', label: { ko: '메인', en: 'Main' }, scope: { ko: '영상 전체', en: 'Whole video' },
    controls: ['set_master.limiter_db', 'set_master.width_pct', 'set_master.geq_bands', 'set_master.geq_bypass', 'set_sequence.loudness_lufs', 'set_sequence.muted'] });
  return strips;
}
/** The strip a command changes, for the console's "what did this touch" check. */
export function scopeOfCommand(op: string): ScopeKind | null {
  if (op === 'set_audio' || op === 'set_audio_fx') return 'clip';
  if (op === 'set_master' || op === 'set_sequence') return 'programme';
  return null;
}
