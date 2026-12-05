/** Cutroom v1. All edit points are integer milliseconds, half-open [start,end).
 * Clips and captions reference ORIGINAL media time. Only sequence time ripples when a clip moves. */
import { validProjectMotion, validateEditorGraphics, type EditorGraphic, type ProjectMotion } from './editor-motion.ts';
export type { EditorGraphic, EditorGraphicKind } from './editor-motion.ts';
import { validFraming, type EditorFraming } from './editor-framing.ts';
export type { EditorFraming } from './editor-framing.ts';
import { LOUDNESS_TARGETS, clampFades, validAudio, validMaster, validMusicLevels, type EditorAudio, type EditorMaster, type LoudnessTarget } from './editor-audio.ts';
export type { EditorAudio, EditorAudioClean, EditorAudioComp, EditorAudioFx, EditorMaster, LoudnessTarget } from './editor-audio.ts';
import { validGrade, validLook, validVideoFade, type EditorGrade, type EditorVideoFade } from './editor-grade.ts';
export type { EditorGrade, EditorVideoFade } from './editor-grade.ts';
import { validCaptionStyle, type EditorCaptionStyle } from './editor-captions.ts';
import { validCaptionWords, type WordTime } from './editor-word-alignment.ts';
export type { EditorCaptionStyle } from './editor-captions.ts';
import { GRAPHIC_KINDS, validGraphicStyle, type EditorGraphicKind, type EditorGraphicStyle } from './editor-motion.ts';
export interface EditorAsset {
  id: string;
  name: string;
  width: number;
  height: number;
  durationMs: number;
  hasAudio: boolean;
  mediaUrl: string;
  posterUrl: string;
  frames?: string[];
  peaks?: number[];
  /** Absent = video. Audio items have width 0, height 0, posterUrl '', frames [] and hasAudio true. */
  kind?: 'video' | 'audio';
  /** '/'-separated library folder. Absent = root. */
  folder?: string;
}
export interface EditorClip {
  id: string;
  assetId: string;
  inMs: number;
  outMs: number;
  /** Optional static punch-in/reframe (zoom 1..2.5, anchor x/y 0..1). Absent = untouched frame. */
  framing?: EditorFraming;
  /** Optional gain/mute/fades/fx (contracts/editor-audio.ts). Absent = untouched audio. */
  audio?: EditorAudio;
  /** Optional colour grade (contracts/editor-grade.ts). Absent = untouched picture. */
  grade?: EditorGrade;
  /** Optional named look, one of LOOKS. Absent = none. */
  look?: string;
  /** Optional fade from/to black at the clip's own edges. Absent = none. */
  videoFade?: EditorVideoFade;
}
/** A video clip on an upper video track V2, V3 or V4 (the model keeps the historical name "overlay"). Like
 * music it is placed in SEQUENCE time and does NOT ripple: cutting, splitting, moving or deleting V1 clips never
 * changes it. Whatever runs past the end of the sequence (V1) is not shown (sequenceOverlays).
 * Geometry: with `fit` the clip fills the frame (contain = whole picture, letterboxed; cover = fills, cropped),
 * centred, and x/y/scale are ignored; without `fit` it is a free box (picture-in-picture) at x/y/scale.
 * The upper track wins: V4 is drawn over V3, V3 over V2, V2 over V1. */
export interface EditorOverlay {
  id: string;
  assetId: string;
  /** 2 = V2, 3 = V3, 4 = V4 (higher draws on top). No two overlays overlap on one lane. */
  lane: 2 | 3 | 4;
  /** SEQUENCE ms where the overlay starts. */
  startMs: number;
  /** ORIGINAL media ms of the overlay asset, half-open [inMs, outMs). */
  inMs: number;
  outMs: number;
  /** Centre of the overlay as a proportion of the frame, 0..1. */
  x: number;
  y: number;
  /** Width as a proportion of the frame width, 0.05..1; the height follows the asset's aspect. */
  scale: number;
  /** 0..1. Absent = 1. */
  opacity?: number;
  /** Linear fades of the picture (and its sound) from the overlay's own edges, integer ms, each
   * 0..min(10000, length), together <= length. */
  fadeInMs?: number;
  fadeOutMs?: number;
  /** True = the overlay's own sound is not mixed in. Absent = false. */
  muted?: boolean;
  /** Full-frame placement: 'contain' (whole picture inside the frame) or 'cover' (fills the frame, cropped).
   * Absent = the free x/y/scale box (picture-in-picture). */
  fit?: OverlayFit;
}
export type OverlayFit = 'contain' | 'cover';
export const OVERLAY_FITS = ['contain', 'cover'] as const;
export const MAX_OVERLAYS = 64;
export const OVERLAY_LANES = [2, 3, 4] as const;
/** Track ids, top to bottom as the timeline draws them (V1 is the magnetic storyline, A1 is its sound). */
export const VIDEO_TRACKS = ['V4', 'V3', 'V2', 'V1'] as const;
export const AUDIO_TRACKS = ['A1', 'A2', 'A3'] as const;
export const TRACK_IDS = [...VIDEO_TRACKS, ...AUDIO_TRACKS] as const;
export type VideoTrackId = (typeof VIDEO_TRACKS)[number];
export type AudioTrackId = (typeof AUDIO_TRACKS)[number];
export type TrackId = (typeof TRACK_IDS)[number];
/** One track's switches. Only `true` is stored. Video tracks take hidden/locked, audio tracks muted/solo/locked.
 *  - hidden: the track's clips (picture and their own sound) are left out of the preview and the export;
 *  - locked: no edit command may change the track's clips and drops are refused;
 *  - muted: the track is silent in the preview and the export;
 *  - solo: preview only (the export ignores it): while any audio track is soloed only soloed tracks are heard. */
export interface EditorTrackState { hidden?: true; locked?: true; muted?: true; solo?: true }
export type EditorTracks = Partial<Record<TrackId, EditorTrackState>>;
export const VIDEO_TRACK_FLAGS = ['hidden', 'locked'] as const;
export const AUDIO_TRACK_FLAGS = ['muted', 'solo', 'locked'] as const;
export const isVideoTrack = (t: TrackId): t is VideoTrackId => t[0] === 'V';
/** The switches of one track; absent = all off. */
export function trackState(p: Pick<EditorProject, 'tracks'>, t: TrackId): EditorTrackState {
  const s = obj(p.tracks) ? p.tracks[t] : undefined;
  return obj(s) ? s : {};
}
/** Track id of an upper video lane or a music lane. */
export const overlayTrack = (lane: number): VideoTrackId => (`V${lane}` as VideoTrackId);
export const musicTrack = (m: Pick<EditorMusicClip, 'lane'>): AudioTrackId => (m.lane === 3 ? 'A3' : 'A2');
/** Replace one track's switches; false/undefined flags, empty entries and the empty map are omitted. */
export function withTrack<P extends EditorProject>(p: P, t: TrackId, s: Partial<Record<keyof EditorTrackState, boolean>>): P {
  const next: EditorTrackState = {};
  for (const k of ['hidden', 'locked', 'muted', 'solo'] as const) if (s[k]) next[k] = true;
  const all: EditorTracks = { ...(p.tracks ?? {}) };
  if (Object.keys(next).length) all[t] = next;
  else delete all[t];
  const ordered = Object.fromEntries(TRACK_IDS.flatMap((id) => (all[id] ? [[id, all[id]]] : []))) as EditorTracks;
  if (Object.keys(ordered).length) return { ...p, tracks: ordered };
  const { tracks: _old, ...rest } = p;
  return rest as P;
}
function validTracks(v: unknown): v is EditorTracks {
  if (!obj(v) || Object.getPrototypeOf(v) !== Object.prototype) return false;
  for (const [t, s] of Object.entries(v)) {
    if (!(TRACK_IDS as readonly string[]).includes(t) || !obj(s) || Object.getPrototypeOf(s) !== Object.prototype || !Object.keys(s).length) return false;
    const allowed: readonly string[] = isVideoTrack(t as TrackId) ? VIDEO_TRACK_FLAGS : AUDIO_TRACK_FLAGS;
    if (!Object.entries(s).every(([k, x]) => allowed.includes(k) && x === true)) return false;
  }
  return true;
}
/** What the export renders: hidden upper tracks and muted music tracks are left out, a muted A1 silences the V1
 * clips' own sound. Solo is preview-only and ignored here. A project without `tracks` is returned as it is (same
 * object), so old projects render byte for byte as before. V1 hidden is read by the renderer from `tracks`. */
export function renderedProject<P extends EditorProject>(p: P): P {
  if (!obj(p.tracks)) return p;
  let out: P = p;
  const hiddenLane = (lane: number) => !!trackState(p, overlayTrack(lane)).hidden;
  if (p.overlays?.some((o) => hiddenLane(o.lane))) out = withOverlays(out, p.overlays.filter((o) => !hiddenLane(o.lane)));
  if (p.music?.some((m) => trackState(p, musicTrack(m)).muted)) out = withMusic(out, p.music.filter((m) => !trackState(p, musicTrack(m)).muted)) as P;
  if (trackState(p, 'A1').muted) out = { ...out, clips: out.clips.map((c) => ({ ...c, audio: { ...(c.audio ?? {}), muted: true } })) };
  return out;
}
export const OVERLAY_MIN_SCALE = 0.05;
/** Caption translation languages (BCP 47 primary subtags). */
export const CAPTION_LANGS = ['en', 'ko', 'ja', 'zh', 'es', 'de', 'fr', 'vi', 'id', 'pt'] as const;
export type CaptionLang = (typeof CAPTION_LANGS)[number];
export const validCaptionLang = (v: unknown): v is CaptionLang => typeof v === 'string' && (CAPTION_LANGS as readonly string[]).includes(v);
/** Translated caption text by language, then by caption id. A caption without an entry shows its original text. */
export type EditorTranslations = Partial<Record<CaptionLang, Record<string, string>>>;
/** What the motion and edit agents may use; read by agents, never by the renderer. */
export interface EditorStyleProfile {
  /** Graphic kinds the agent may add. Absent = all; [] = none. */
  graphics?: EditorGraphicKind[];
  graphicStyle?: EditorGraphicStyle;
  /** Edit-style glossary ids (lowercase names), at most 12, no repeats. */
  edit?: string[];
  density?: 'sparse' | 'normal' | 'rich';
}
export const STYLE_DENSITIES = ['sparse', 'normal', 'rich'] as const;
export const MAX_STYLE_EDIT = 12;
export interface EditorCaption {
  id: string;
  clipId: string;
  startMs: number;
  endMs: number;
  text: string;
  /** Optional ASR evidence in ORIGINAL asset ms, not sequence or translated-word timing.
   * Splitting a cue may retain evidence on both sides; drawing intersects with its surviving range. */
  words?: WordTime[];
}
/** A named point on a clip instance, anchored like captions: it follows its footage through edits. */
export interface EditorMarker {
  id: string;
  clipId: string;
  /** ORIGINAL media ms inside the clip, half-open: clip.inMs <= atMs < clip.outMs. */
  atMs: number;
  /** 0..80 characters, one line. */
  label: string;
}
/** One piece of background music on the single music lane. Unlike clips, captions and markers it is
 * placed in SEQUENCE time and does NOT ripple: cutting, splitting, moving or deleting video clips
 * never changes it. Whatever runs past the end of the sequence is simply not played (sequenceMusic). */
export interface EditorMusicClip {
  id: string;
  assetId: string;
  /** SEQUENCE ms where the music starts. */
  startMs: number;
  /** ORIGINAL media ms of the music asset, half-open [inMs, outMs). */
  inMs: number;
  outMs: number;
  /** Gain in dB, -60..12 in steps of 0.5. Absent = 0 dB. */
  gainDb?: number;
  /** Linear fades from the music clip's own edges, integer ms, each 0..min(10000, length), together <= length. */
  fadeInMs?: number;
  fadeOutMs?: number;
  /** True = lowered by DUCK_DB under speech at export. Absent = false. */
  duck?: boolean;
  /** Audio track: 2 = A2, 3 = A3. Absent = A2 (writers omit 2). No two music clips overlap on one track. */
  lane?: 2 | 3;
}
export const MAX_MUSIC = 32;
export const MAX_MARKERS = 200;
export const MAX_MARKER_LABEL = 80;
export interface EditorProject {
  version: 1;
  title: string;
  /** Optional project this edit session belongs to (sessions sidebar group, max 60 chars, trimmed). Absent = not grouped. */
  collection?: string;
  aspect: '16:9' | '9:16' | '1:1';
  muted: boolean;
  clips: EditorClip[];
  captions: EditorCaption[];
  /** Optional motion graphics (max 32), anchored to source clip time like captions. */
  graphics?: EditorGraphic[];
  /** Optional markers (max 200). Absent = none; writers omit the key when the list is empty. */
  markers?: EditorMarker[];
  /** Optional export-time loudness normalisation target. Absent = off. */
  loudness?: { targetLufs: LoudnessTarget };
  /** Optional background music (max 32) on one lane, no overlaps. Absent = none; writers omit the key when empty. */
  music?: EditorMusicClip[];
  /** Optional master bus: limiter ceiling and stereo width (contracts/editor-audio.ts). Absent = untouched. */
  master?: EditorMaster;
  /** Optional overlay videos (max 64) on lanes V2/V3. Absent = none; writers omit the key when empty. */
  overlays?: EditorOverlay[];
  /** Optional caption look (contracts/editor-captions.ts). Absent = the default look. */
  captionStyle?: EditorCaptionStyle;
  /** Optional caption translations. Absent = none; writers omit empty languages and the empty map. */
  translations?: EditorTranslations;
  /** Which language the burn-in and the preview show. Absent = the original text. */
  captionLang?: CaptionLang;
  /** Optional style profile for agents. Absent = no restrictions. */
  style?: EditorStyleProfile;
  /** Optional motion of the graphics: calm | standard | lively (contracts/editor-motion-fx.ts). Absent = the v1 motion. */
  motion?: ProjectMotion;
  /** Optional track switches (eye, lock, mute, solo). Absent = every track visible, unlocked, unmuted. */
  tracks?: EditorTracks;
}
export interface EditorRender {
  id: string;
  status: 'queued' | 'rendering' | 'ready' | 'failed';
  progress: number;
  videoUrl?: string;
  srtUrl?: string;
  error?: string;
}
export interface ProjectFile {
  id: string;
  revision: number;
  updatedAt: string;
  project: EditorProject;
}
export type ProjectRow = Pick<ProjectFile, 'id' | 'revision' | 'updatedAt'> & { title: string; collection?: string };
export const MAX_COLLECTION = 60;
export const validCollection = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v === v.trim() && v.length <= MAX_COLLECTION;
export const durationOf = (p: Pick<EditorProject, 'clips'>) => p.clips.reduce((t, c) => t + c.outMs - c.inMs, 0);
export function clipAt(p: Pick<EditorProject, 'clips'>, timeMs: number) {
  if (!Number.isFinite(timeMs)) return null;
  const t = Math.max(0, timeMs);
  let offsetMs = 0;
  for (const [index, clip] of p.clips.entries()) {
    const end = offsetMs + clip.outMs - clip.inMs;
    if (t < end || index === p.clips.length - 1)
      return { clip, index, offsetMs, sourceMs: Math.min(clip.outMs, clip.inMs + Math.max(0, t - offsetMs)) };
    offsetMs = end;
  }
  return null;
}
/** Captions in sequence time, sorted. With `lang`, a caption that has a translation in that language
 * gets the translated `text` and keeps the source text as `original`; the others fall back to their
 * original text unchanged. Without `lang` the output is exactly what it always was. Pass
 * `project.captionLang` to get what the burn-in shows. */
export function sequenceCaptions(p: Pick<EditorProject, 'clips' | 'captions' | 'translations'>, lang?: string | null) {
  const words = lang && validCaptionLang(lang) && obj(p.translations) ? p.translations[lang] : undefined;
  const said = (v: EditorCaption): EditorCaption & { original?: string } => {
    const t = obj(words) && Object.hasOwn(words, v.id) ? words[v.id] : undefined;
    return typeof t === 'string' && t.trim() ? { ...v, text: t, original: v.text } : v;
  };
  let offset = 0;
  const spans = new Map(
    p.clips.map((c) => {
      const at = offset;
      offset += c.outMs - c.inMs;
      return [c.id, { c, at }] as const;
    }),
  );
  return p.captions
    .flatMap((v) => {
      const s = spans.get(v.clipId);
      if (!s) return [];
      const a = Math.max(v.startMs, s.c.inMs),
        b = Math.min(v.endMs, s.c.outMs);
      return a < b ? [{ ...said(v), seqStartMs: s.at + a - s.c.inMs, seqEndMs: s.at + b - s.c.inMs }] : [];
    })
    .sort((a, b) => a.seqStartMs - b.seqStartMs || a.seqEndMs - b.seqEndMs);
}
/** Markers in sequence time, sorted; orphaned markers and markers outside their clip's kept range are dropped. */
export function sequenceMarkers(p: Pick<EditorProject, 'clips' | 'markers'>) {
  let offset = 0;
  const spans = new Map(
    p.clips.map((c) => {
      const at = offset;
      offset += c.outMs - c.inMs;
      return [c.id, { c, at }] as const;
    }),
  );
  return (p.markers ?? [])
    .flatMap((m) => {
      const s = spans.get(m.clipId);
      return s && m.atMs >= s.c.inMs && m.atMs < s.c.outMs ? [{ ...m, seqMs: s.at + m.atMs - s.c.inMs }] : [];
    })
    .sort((a, b) => a.seqMs - b.seqMs || a.id.localeCompare(b.id));
}
/** A music clip as it plays: `seqStartMs..seqEndMs` on the timeline, with `outMs` and the fades
 * already clamped to what is heard (fade-in first, fade-out to what is left). */
export interface SequencedMusic extends EditorMusicClip {
  seqStartMs: number;
  seqEndMs: number;
}
/** Music in sequence time, sorted by start. Each clip is clamped to the sequence end: a clip that
 * starts at or after the end is dropped, one that runs past it is shortened (its fade-out then ends
 * at the sequence end). Default fades are omitted. */
export function sequenceMusic(p: Pick<EditorProject, 'clips' | 'music'>): SequencedMusic[] {
  const total = durationOf(p);
  return (p.music ?? [])
    .flatMap((m) => {
      const seqEndMs = Math.min(total, m.startMs + m.outMs - m.inMs);
      if (seqEndMs <= m.startMs) return [];
      const { fadeInMs: _in, fadeOutMs: _out, ...rest } = m;
      return [{ ...rest, outMs: m.inMs + seqEndMs - m.startMs, ...clampFades(m.fadeInMs, m.fadeOutMs, seqEndMs - m.startMs), seqStartMs: m.startMs, seqEndMs }];
    })
    .sort((a, b) => a.seqStartMs - b.seqStartMs || a.id.localeCompare(b.id));
}
/** Replace the music list; the key is omitted when the list is empty. An existing key keeps its position. */
export function withMusic(p: EditorProject, music: readonly EditorMusicClip[] | undefined): EditorProject {
  if (music?.length) return { ...p, music: [...music] };
  const { music: _old, ...rest } = p;
  return rest;
}
/** An overlay as it plays: `seqStartMs..seqEndMs` on the timeline, `outMs` and the fades clamped to what is shown. */
export interface SequencedOverlay extends EditorOverlay {
  seqStartMs: number;
  seqEndMs: number;
}
/** Overlays in sequence time, sorted by start, then lane (V2 before V3), then id. Each is clamped to
 * the sequence end like music: one that starts at or after the end is dropped, one that runs past it
 * is shortened and its fades clamped (fade-in first). */
export function sequenceOverlays(p: Pick<EditorProject, 'clips' | 'overlays'>): SequencedOverlay[] {
  const total = durationOf(p);
  return (p.overlays ?? [])
    .flatMap((o) => {
      const seqEndMs = Math.min(total, o.startMs + o.outMs - o.inMs);
      if (seqEndMs <= o.startMs) return [];
      const { fadeInMs: _in, fadeOutMs: _out, ...rest } = o;
      return [{ ...rest, outMs: o.inMs + seqEndMs - o.startMs, ...clampFades(o.fadeInMs, o.fadeOutMs, seqEndMs - o.startMs), seqStartMs: o.startMs, seqEndMs }];
    })
    .sort((a, b) => a.seqStartMs - b.seqStartMs || a.lane - b.lane || a.id.localeCompare(b.id));
}
/** Replace the overlay list; the key is omitted when the list is empty. An existing key keeps its position. */
export function withOverlays<P extends EditorProject>(p: P, overlays: readonly EditorOverlay[] | undefined): P {
  if (overlays?.length) return { ...p, overlays: [...overlays] };
  const { overlays: _old, ...rest } = p;
  return rest as P;
}
const even = (n: number) => 2 * Math.round(n / 2);
/** The overlay's rectangle in output pixels for an asset of `asset.w x asset.h`: even width
 * `scale * frame.w` (at least 2), even height from the asset's aspect, centred on (x, y). It may
 * reach past the frame; the preview and the export both clip it there. */
export function overlayRect(o: Pick<EditorOverlay, 'x' | 'y' | 'scale'> & { fit?: OverlayFit }, asset: { w: number; h: number }, frame: { w: number; h: number }) {
  if (o.fit === 'contain' || o.fit === 'cover') {
    const aw = asset.w > 0 && asset.h > 0 ? asset.w : frame.w, ah = asset.w > 0 && asset.h > 0 ? asset.h : frame.h;
    const k = o.fit === 'contain' ? Math.min(frame.w / aw, frame.h / ah) : Math.max(frame.w / aw, frame.h / ah);
    const width = Math.max(2, even(aw * k)), height = Math.max(2, even(ah * k));
    return { width, height, left: Math.round((frame.w - width) / 2), top: Math.round((frame.h - height) / 2) };
  }
  const width = Math.max(2, even(o.scale * frame.w));
  const height = Math.max(2, even(asset.w > 0 && asset.h > 0 ? (width * asset.h) / asset.w : (width * frame.h) / frame.w));
  return { width, height, left: Math.round(o.x * frame.w - width / 2), top: Math.round(o.y * frame.h - height / 2) };
}
/** Opacity 0..1 of an overlay at ORIGINAL media time `sourceMs` of its asset: opacity x linear fades.
 * Pass an item from sequenceOverlays so the fades match what is exported. */
export function overlayOpacityAt(o: Pick<EditorOverlay, 'inMs' | 'outMs' | 'opacity' | 'fadeInMs' | 'fadeOutMs'>, sourceMs: number): number {
  const length = o.outMs - o.inMs;
  const f = clampFades(o.fadeInMs, o.fadeOutMs, length);
  const t = Math.min(o.outMs, Math.max(o.inMs, Number.isFinite(sourceMs) ? sourceMs : o.inMs));
  let g = typeof o.opacity === 'number' && Number.isFinite(o.opacity) ? Math.min(1, Math.max(0, o.opacity)) : 1;
  if (f.fadeInMs && t - o.inMs < f.fadeInMs) g *= (t - o.inMs) / f.fadeInMs;
  if (f.fadeOutMs && o.outMs - t < f.fadeOutMs) g *= (o.outMs - t) / f.fadeOutMs;
  return g;
}
/** Translations after an edit: entries are copied to captions that were derived from a translated
 * caption (`copies`: new caption id -> the id it came from), entries of captions that no longer
 * exist are dropped, empty languages and the empty map are omitted. A project without
 * `translations` is returned as it is; an existing key keeps its position. */
export function carryTranslations<P extends EditorProject>(p: P, copies?: ReadonlyMap<string, string>): P {
  if (!obj(p.translations)) return p;
  const alive = new Set(p.captions.map((c) => c.id));
  const next: Record<string, Record<string, string>> = {};
  let changed = false;
  for (const [lang, words] of Object.entries(p.translations)) {
    if (!obj(words)) continue;
    const kept: Record<string, string> = {};
    for (const [id, text] of Object.entries(words)) {
      if (alive.has(id)) kept[id] = text as string;
      else changed = true;
    }
    for (const [to, from] of copies ?? [])
      if (alive.has(to) && !Object.hasOwn(kept, to) && Object.hasOwn(words, from)) {
        kept[to] = words[from] as string;
        changed = true;
      }
    if (Object.keys(kept).length) next[lang] = kept;
    else changed = true;
  }
  if (!changed) return p;
  if (Object.keys(next).length) return { ...p, translations: next };
  const { translations: _old, ...rest } = p;
  return rest as P;
}
const OVERLAY_KEYS = ['id', 'assetId', 'lane', 'startMs', 'inMs', 'outMs', 'x', 'y', 'scale', 'opacity', 'fadeInMs', 'fadeOutMs', 'muted', 'fit'];
const STYLE_KEYS = ['graphics', 'graphicStyle', 'edit', 'density'];
const STYLE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const unit = (v: unknown, lo = 0): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= 1;
const distinct = (v: readonly unknown[]) => new Set(v).size === v.length;
/** Strict: a plain object with only the four optional keys. */
export function validStyleProfile(v: unknown): v is EditorStyleProfile {
  if (!obj(v) || Object.getPrototypeOf(v) !== Object.prototype || !Object.keys(v).every((k) => STYLE_KEYS.includes(k))) return false;
  if (v.graphics !== undefined && !(Array.isArray(v.graphics) && distinct(v.graphics) && v.graphics.every((k) => GRAPHIC_KINDS.includes(k as EditorGraphicKind)))) return false;
  if (v.graphicStyle !== undefined && !validGraphicStyle(v.graphicStyle)) return false;
  if (v.edit !== undefined && !(Array.isArray(v.edit) && v.edit.length <= MAX_STYLE_EDIT && distinct(v.edit) && v.edit.every((k) => typeof k === 'string' && STYLE_NAME.test(k)))) return false;
  return v.density === undefined || (STYLE_DENSITIES as readonly unknown[]).includes(v.density);
}
/** Caption translation text: a non-blank string of at most 2000 characters. */
export const validTranslationText = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 2000;
const MUSIC_KEYS = ['id', 'assetId', 'startMs', 'inMs', 'outMs', 'gainDb', 'fadeInMs', 'fadeOutMs', 'duck', 'lane'];
const MARKER_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** Marker label: 0..80 code points, one line, no control or bidi-override characters. */
export function validMarkerLabel(v: unknown): v is string {
  return typeof v === 'string' && !MARKER_CONTROL.test(v) && Array.from(v).length <= MAX_MARKER_LABEL;
}
const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(v);
const ms = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 86_400_000;
export function validateEditorProjectShape(v: unknown): v is EditorProject {
  if (
    !obj(v) ||
    v.version !== 1 ||
    typeof v.title !== 'string' ||
    !v.title.trim() ||
    v.title.length > 160 ||
    !['16:9', '9:16', '1:1'].includes(String(v.aspect)) ||
    typeof v.muted !== 'boolean' ||
    !Array.isArray(v.clips) ||
    v.clips.length > 500 ||
    !Array.isArray(v.captions) ||
    v.captions.length > 5000
  )
    return false;
  const cs = new Map<string, { inMs: number; outMs: number }>();
  let duration = 0;
  for (const c of v.clips) {
    if (!obj(c) || !id(c.id) || cs.has(c.id) || !id(c.assetId) || !ms(c.inMs) || !ms(c.outMs) || c.outMs <= c.inMs ||
      (c.framing !== undefined && !validFraming(c.framing)) ||
      (c.audio !== undefined && !validAudio(c.audio, c.outMs - c.inMs)) ||
      (c.grade !== undefined && !validGrade(c.grade)) ||
      (c.look !== undefined && !validLook(c.look)) ||
      (c.videoFade !== undefined && !validVideoFade(c.videoFade, c.outMs - c.inMs)))
      return false;
    cs.set(c.id, { inMs: c.inMs, outMs: c.outMs });
    duration += c.outMs - c.inMs;
  }
  if (duration > 86_400_000) return false;
  if (v.collection !== undefined && !validCollection(v.collection)) return false;
  const ids = new Set<string>();
  for (const c of v.captions) {
    if (
      !obj(c) ||
      !id(c.id) ||
      ids.has(c.id) ||
      !id(c.clipId) ||
      !ms(c.startMs) ||
      !ms(c.endMs) ||
      c.endMs <= c.startMs ||
      typeof c.text !== 'string' ||
      !c.text.trim() ||
      c.text.length > 2000 ||
      (c.words !== undefined && !validCaptionWords(c.words))
    )
      return false;
    const clip = cs.get(c.clipId);
    if (!clip || c.startMs < clip.inMs || c.endMs > clip.outMs) return false;
    ids.add(c.id);
  }
  if (v.markers !== undefined) {
    if (!Array.isArray(v.markers) || v.markers.length > MAX_MARKERS) return false;
    const seen = new Set<string>();
    for (const m of v.markers as unknown[]) {
      if (!obj(m) || !id(m.id) || seen.has(m.id) || !id(m.clipId) || !ms(m.atMs) || !validMarkerLabel(m.label)) return false;
      const clip = cs.get(m.clipId);
      if (!clip || m.atMs < clip.inMs || m.atMs >= clip.outMs) return false;
      seen.add(m.id);
    }
  }
  if (v.loudness !== undefined) {
    const l = v.loudness;
    if (!obj(l) || Object.keys(l).length !== 1 || !(LOUDNESS_TARGETS as readonly unknown[]).includes(l.targetLufs)) return false;
  }
  if (v.music !== undefined) {
    if (!Array.isArray(v.music) || v.music.length > MAX_MUSIC) return false;
    const seen = new Set<string>();
    const spans: [lane: number, start: number, end: number][] = [];
    for (const m of v.music as unknown[]) {
      if (!obj(m) || !Object.keys(m).every((k) => MUSIC_KEYS.includes(k)) || !id(m.id) || seen.has(m.id) || cs.has(m.id) || !id(m.assetId) ||
        !ms(m.startMs) || !ms(m.inMs) || !ms(m.outMs) || m.outMs <= m.inMs || !validMusicLevels(m, m.outMs - m.inMs) ||
        (m.lane !== undefined && m.lane !== 2 && m.lane !== 3))
        return false;
      seen.add(m.id);
      spans.push([m.lane === 3 ? 3 : 2, m.startMs, m.startMs + m.outMs - m.inMs]);
    }
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (spans.some((s, i) => i > 0 && s[0] === spans[i - 1]![0] && s[1] < spans[i - 1]![2])) return false;
  }
  if (v.master !== undefined && !validMaster(v.master)) return false;
  if (v.overlays !== undefined) {
    if (!Array.isArray(v.overlays) || v.overlays.length > MAX_OVERLAYS) return false;
    const seen = new Set<string>();
    const musicIds = new Set(Array.isArray(v.music) ? (v.music as { id: string }[]).map((m) => m.id) : []);
    const spans: [lane: number, start: number, end: number][] = [];
    for (const o of v.overlays as unknown[]) {
      if (!obj(o) || !Object.keys(o).every((k) => OVERLAY_KEYS.includes(k)) || !id(o.id) || seen.has(o.id) || cs.has(o.id) || musicIds.has(o.id) || !id(o.assetId) ||
        (o.lane !== 2 && o.lane !== 3 && o.lane !== 4) || (o.fit !== undefined && !(OVERLAY_FITS as readonly unknown[]).includes(o.fit)) || !ms(o.startMs) || !ms(o.inMs) || !ms(o.outMs) || o.outMs <= o.inMs ||
        !unit(o.x) || !unit(o.y) || !unit(o.scale, OVERLAY_MIN_SCALE) || (o.opacity !== undefined && !unit(o.opacity)) ||
        (o.muted !== undefined && typeof o.muted !== 'boolean') ||
        !validMusicLevels({ fadeInMs: o.fadeInMs, fadeOutMs: o.fadeOutMs }, o.outMs - o.inMs))
        return false;
      seen.add(o.id);
      spans.push([o.lane, o.startMs, o.startMs + o.outMs - o.inMs]);
    }
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (spans.some((s, i) => i > 0 && s[0] === spans[i - 1]![0] && s[1] < spans[i - 1]![2])) return false;
  }
  if (v.captionStyle !== undefined && !validCaptionStyle(v.captionStyle)) return false;
  if (v.translations !== undefined) {
    // Entries for captions that no longer exist are tolerated (an edit outside the commands may leave
    // them); sequenceCaptions ignores them and every command prunes them.
    if (!obj(v.translations) || Object.getPrototypeOf(v.translations) !== Object.prototype) return false;
    for (const [lang, words] of Object.entries(v.translations)) {
      if (!validCaptionLang(lang) || !obj(words) || Object.getPrototypeOf(words) !== Object.prototype) return false;
      const entries = Object.entries(words);
      if (entries.length > 5000 || !entries.every(([k, t]) => id(k) && validTranslationText(t))) return false;
    }
  }
  if (v.captionLang !== undefined && !validCaptionLang(v.captionLang)) return false;
  if (v.style !== undefined && !validStyleProfile(v.style)) return false;
  if (v.motion !== undefined && !validProjectMotion(v.motion)) return false;
  if (v.tracks !== undefined && !validTracks(v.tracks)) return false;
  return validateEditorGraphics(v.graphics, cs);
}
