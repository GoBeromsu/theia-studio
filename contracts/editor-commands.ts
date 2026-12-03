/** Cutroom edit commands v1: the ONE deterministic edit vocabulary for keyboard actions, tools,
 * the CLI/MCP surface and role agents. Pure: no I/O, no randomness, no Date.
 *
 * `applyCommands(project, commands, ctx)` validates and applies the WHOLE batch or nothing:
 *  - the input project and the commands are never mutated;
 *  - the same input always gives the same output, ids included. New ids are derived from existing
 *    ids and the command index: a split tail is `<id>_c<sourceMs>` (the range-cut rule), a duplicate
 *    is `<id>_d<index>`, a brand-new item is `<kind>_n<index>` (clip, caption, graphic, marker, music, overlay); `_2`, `_3`... is appended on collision;
 *  - nothing is clamped, rounded or guessed. A bad command returns ONE error
 *    `{ index, op, code, path, hint }` whose hint says how to fix it;
 *  - every intermediate and final project passes validateEditorProjectShape.
 *
 * Time: `*_ms` values are integer milliseconds. They are SEQUENCE time (the edited timeline) except
 * `trim_clip.in_ms/out_ms` and `add_clip.in_ms/out_ms`, which are ORIGINAL media time of the asset,
 * `add_music/set_music.in_ms/out_ms` (ORIGINAL media time of the music asset) and the fade lengths,
 * `add_overlay/set_overlay.in_ms/out_ms` (ORIGINAL media time of the overlay asset) and the fade lengths,
 * which are durations. Music and overlays sit at a fixed sequence time: no cut, split, move or delete
 * of video clips ever changes them. Ranges are half-open [start, end).
 * Stage 4 (audio fx, master, colour, overlays, caption style, translations, style profile): patch
 * commands keep what they do not name; a `clear` list names the fields to put back to their default,
 * and naming a field both ways is an error (`conflicting_fields`). After every command, translation
 * entries of captions that no longer exist are dropped.
 * Optional fields may be omitted or null (null = omitted), except `set_sequence.loudness_lufs`,
 * where null turns loudness normalisation off. */
import { GEQ_BAND_COUNT, GEQ_RANGE_DB, GEQ_STEP_DB, clampGeq } from './editor-master-eq.ts';
import {
  carryTranslations, clipAt, durationOf, validateEditorProjectShape, validMarkerLabel, withMusic, withOverlays,
  CAPTION_LANGS, MAX_MARKERS, MAX_MUSIC, MAX_OVERLAYS, MAX_STYLE_EDIT, OVERLAY_MIN_SCALE, STYLE_DENSITIES,
  type CaptionLang, type EditorCaption, type EditorClip, type EditorGraphic, type EditorGraphicKind, type EditorMarker, type EditorMusicClip,
  type EditorOverlay, type EditorProject, type EditorStyleProfile,
  OVERLAY_FITS, TRACK_IDS, AUDIO_TRACK_FLAGS, VIDEO_TRACK_FLAGS, isVideoTrack, musicTrack, overlayTrack, trackState, withTrack, type OverlayFit, type TrackId,
} from './editor.ts';
import {
  AUDIO_CLEAN, AUDIO_FX_PRESETS, AUDIO_MAX_DB, AUDIO_MAX_FADE_MS, AUDIO_MIN_DB, AUDIO_STEP_DB, COMP_DEFAULT, COMP_RANGE, DUCK_DB, FX_RANGE, LOUDNESS_TARGETS, MASTER_RANGE,
  clampFades, validAudio, withAudio, withMaster, type EditorAudioClean, type EditorAudioComp, type EditorAudioFx, type EditorMaster, type LoudnessTarget,
} from './editor-audio.ts';
import { GRADE_KEYS, GRADE_RANGE, LOOKS, LOOK_IDS, VIDEO_FADE_MAX_MS, validGrade, validVideoFade, withGrade, withLook, withVideoFade, type EditorGrade } from './editor-grade.ts';
import {
  CAPTION_BACKGROUNDS, CAPTION_DEFAULT_PRESET, CAPTION_POSITIONS, CAPTION_PRESETS, CAPTION_PRESET_IDS, CAPTION_RANGE, activeCaptionStyle, validCaptionStyle,
  type CaptionBackground, type CaptionPosition,
} from './editor-captions.ts';
import { FRAMING_MAX_ZOOM, FRAMING_MIN_ZOOM, withFraming } from './editor-framing.ts';
import { EXPLAINER_ICON_IDS, EXPLAINER_PLACES, GRAPHIC_PLACES, PROJECT_MOTIONS, TERM_DISPLAYS, placesFor, GRAPHIC_KINDS, GRAPHIC_STYLES, MAX_GRAPHICS, MAX_GRAPHIC_TEXT, MAX_TERM_DEF, MAX_TERM_KO, validCardLine, validGraphicText } from './editor-motion.ts';
import { MIN_CLIP_MS, clipStart, duplicateClip, moveClip, removeClip, splitAt, trimClip, withMarkers, type MakeId } from './editor-edit.ts';
import { MIN_OVERLAY_FRAGMENT_MS, cutRange } from './editor-range.ts';

export type EditorCommand =
  | { op: 'split_clip'; at_ms: number }
  | { op: 'ripple_delete'; start_ms: number; end_ms: number }
  | { op: 'ripple_trim'; edge: 'start' | 'end'; at_ms: number }
  | { op: 'trim_clip'; clip_id: string; in_ms: number; out_ms: number }
  | { op: 'delete_clips'; clip_ids: string[] }
  | { op: 'move_clip'; clip_id: string; to_index: number }
  | { op: 'duplicate_clip'; clip_id: string }
  | { op: 'add_clip'; asset_id: string; in_ms?: number; out_ms?: number; index?: number }
  | { op: 'set_transform'; clip_id: string; zoom: number; x: number; y: number }
  | { op: 'set_audio'; clip_id: string; gain_db?: number; muted?: boolean; fade_in_ms?: number; fade_out_ms?: number; clean?: 'off' | EditorAudioClean }
  | { op: 'add_music'; asset_id: string; start_ms: number; in_ms?: number; out_ms?: number; gain_db?: number; duck?: boolean; lane?: 2 | 3 }
  | { op: 'set_music'; music_id: string; start_ms?: number; in_ms?: number; out_ms?: number; gain_db?: number; fade_in_ms?: number; fade_out_ms?: number; duck?: boolean; lane?: 2 | 3 }
  | { op: 'delete_music'; music_ids: string[] }
  | { op: 'add_caption'; start_ms: number; end_ms: number; text: string }
  | { op: 'edit_caption'; caption_id: string; text?: string; start_ms?: number; end_ms?: number }
  | { op: 'delete_captions'; caption_ids: string[] }
  | { op: 'add_graphic'; kind: EditorGraphicKind; start_ms: number; end_ms: number; text: string; style?: string; font?: string; def?: string; ko?: string; icon?: string; place?: string; display?: string }
  | { op: 'delete_graphics'; graphic_ids: string[] }
  | { op: 'set_graphic'; graphic_id: string; place?: string; start_ms?: number; end_ms?: number; clear?: string[] }
  | { op: 'set_marker'; at_ms: number; label: string; marker_id?: string }
  | { op: 'delete_markers'; marker_ids: string[] }
  | {
      op: 'set_audio_fx'; clip_id: string; preset?: string; hpf_hz?: number; low_shelf_db?: number; presence_db?: number; air_db?: number; de_ess?: number; denoise?: number; gate_db?: number;
      comp?: boolean; comp_threshold_db?: number; comp_ratio?: number; comp_attack_ms?: number; comp_release_ms?: number; comp_makeup_db?: number; clear?: string[];
    }
  | { op: 'set_master'; limiter_db?: number; width_pct?: number; geq_bands?: number[]; geq_bypass?: boolean; clear?: string[] }
  | { op: 'set_grade'; clip_id: string; exposure?: number; contrast?: number; saturation?: number; temperature?: number; tint?: number; lift?: number }
  | { op: 'set_look'; clip_id: string; look: string }
  | { op: 'set_video_fade'; clip_id: string; fade_in_ms?: number; fade_out_ms?: number }
  | { op: 'add_overlay'; asset_id: string; lane: 2 | 3 | 4; start_ms: number; in_ms?: number; out_ms?: number; x?: number; y?: number; scale?: number; opacity?: number; muted?: boolean; fit?: OverlayFit }
  | {
      op: 'set_overlay'; overlay_id: string; lane?: 2 | 3 | 4; start_ms?: number; in_ms?: number; out_ms?: number; x?: number; y?: number; scale?: number; opacity?: number;
      fade_in_ms?: number; fade_out_ms?: number; muted?: boolean; fit?: OverlayFit | 'none';
    }
  | { op: 'delete_overlays'; overlay_ids: string[] }
  | { op: 'split_overlay'; overlay_id: string; at_ms: number }
  | { op: 'duplicate_overlay'; overlay_id: string; start_ms?: number; lane?: 2 | 3 | 4 }
  | { op: 'set_track'; track: TrackId; hidden?: boolean; locked?: boolean; muted?: boolean; solo?: boolean }
  | {
      op: 'set_caption_style'; preset?: string; font?: string; size_pct?: number; position?: CaptionPosition; max_chars_per_line?: number; lines?: 1 | 2; background?: CaptionBackground;
      stroke?: number; color?: string; accent?: string; uppercase?: boolean; clear?: string[];
    }
  | { op: 'set_translations'; lang: CaptionLang; entries: { caption_id: string; text: string }[] }
  | { op: 'set_caption_lang'; lang: CaptionLang | 'original' }
  | { op: 'set_style'; graphics?: EditorGraphicKind[]; graphic_style?: string; edit?: string[]; density?: 'sparse' | 'normal' | 'rich'; clear?: string[] }
  | { op: 'set_sequence'; title?: string; aspect?: '16:9' | '9:16' | '1:1'; muted?: boolean; loudness_lufs?: LoudnessTarget | null; motion?: 'calm' | 'standard' | 'lively' | 'off' };
export type CommandOp = EditorCommand['op'];
export type CommandDomain = 'cut' | 'audio' | 'caption' | 'motion' | 'color' | 'project';
export const COMMAND_DOMAINS: readonly CommandDomain[] = ['cut', 'audio', 'caption', 'motion', 'color', 'project'];
export type JsonSchema = { [key: string]: unknown };
export interface CommandSpec {
  domain: CommandDomain;
  /** Korean, short (menus, palettes, summaries). */
  title: string;
  /** English, one sentence, written for an agent. */
  description: string;
  /** Strict JSON Schema of the command object: additionalProperties false, optional keys not required. */
  schema: JsonSchema;
  /** True when the command removes footage or items. */
  destructive: boolean;
  /** A command that validates against `schema`. */
  example: EditorCommand;
}
export interface CommandContext {
  /** Media lengths by asset id (video and audio assets alike); needed by add_clip, add_music and to
   * lengthen a clip or a music clip. */
  assets: Record<string, { durationMs: number }>;
  /** Optional allow-list (e.g. one role's domain). A command outside it fails with `op_not_allowed`. */
  allow?: readonly CommandOp[];
}
export type CommandError = { index: number; op: string; code: string; path: string; hint: string };
export type CommandResult =
  | { ok: true; project: EditorProject; created: { index: number; ids: string[] }[]; summary: string[] }
  | { ok: false; error: CommandError };

export const MAX_COMMANDS = 200;
export const MAX_CAPTION_TEXT = 2000;
/** Every `code` applyCommands can return. Batch-level errors use index -1 and op ''. */
export const COMMAND_ERROR_CODES = [
  'not_array', 'too_many_commands', 'invalid_project',
  'not_object', 'unknown_op', 'op_not_allowed', 'unknown_key', 'missing_key', 'wrong_type', 'out_of_range', 'invalid_text', 'duplicate_id', 'empty_patch',
  'unknown_clip', 'unknown_caption', 'unknown_graphic', 'unknown_marker', 'unknown_asset', 'unknown_music', 'unknown_overlay', 'invalid_style', 'conflicting_fields',
  'invalid_range', 'outside_timeline', 'whole_timeline', 'too_close_to_edge', 'nothing_to_trim', 'outside_source', 'too_short',
  'crosses_clips', 'overlap', 'invalid_fades', 'limit', 'invalid_result', 'track_locked',
] as const;
export type CommandErrorCode = (typeof COMMAND_ERROR_CODES)[number];

// ---------------------------------------------------------------------------------------------
// Field table: one description drives the JSON Schema AND the runtime validation of each command.
type Kind =
  | { k: 'int'; min: number; max: number }
  | { k: 'num'; min: number; max: number; step?: number }
  | { k: 'bool' }
  | { k: 'id' }
  /** A short lowercase name such as a graphic style: a-z, 0-9 and -, 1..32 characters. */
  | { k: 'name' }
  | { k: 'ids'; max: number }
  /** Exactly `count` numbers, each within min..max in steps of `step`. */
  | { k: 'nums'; count: number; min: number; max: number; step: number }
  | { k: 'enum'; values: readonly (string | number | null)[] }
  /** A list of distinct values from a fixed set; may be empty. */
  | { k: 'enums'; values: readonly string[] }
  /** A list of at most `max` distinct lowercase names (a-z, 0-9 and -). */
  | { k: 'names'; max: number }
  /** '#rrggbb'; stored in lower case. */
  | { k: 'color' }
  /** Translations: 1..`max` objects { caption_id, text }; text '' removes the entry. */
  | { k: 'entries'; max: number }
  /** caption: 1..2000 chars, line breaks allowed. line: validGraphicText. label: 0..80, one line. title: 1..160, one line. */
  | { k: 'text'; mode: 'caption' | 'line' | 'label' | 'title' | 'def' | 'gloss' };
type Field = Kind & { d: string; opt?: true };
const DAY = 86_400_000;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const seqMs = (d: string): Field => ({ k: 'int', min: 0, max: DAY, d: `${d} Integer milliseconds on the edited timeline (sequence time).` });
const srcMs = (d: string, opt?: true): Field => ({ k: 'int', min: 0, max: DAY, d: `${d} Integer milliseconds of the ORIGINAL media.`, ...(opt ? { opt } : {}) });
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const gainDb = (d: string): Field => ({ k: 'num', min: AUDIO_MIN_DB, max: AUDIO_MAX_DB, step: AUDIO_STEP_DB, opt: true, d });
const fadeMs = (d: string): Field => ({ k: 'int', min: 0, max: AUDIO_MAX_FADE_MS, opt: true, d });
const idOf = (what: string, opt?: true): Field => ({ k: 'id', d: `Id of ${what}.`, ...(opt ? { opt } : {}) });
const idsOf = (what: string, max: number): Field => ({ k: 'ids', max, d: `Ids of ${what}, no repeats.` });
const optional = (f: Field): Field => ({ ...f, opt: true });
const optNum = (range: readonly [number, number], d: string): Field => ({ k: 'num', min: range[0], max: range[1], opt: true, d });
const unit = (d: string, min = 0): Field => ({ k: 'num', min, max: 1, opt: true, d });
const clearOf = (names: readonly string[]): Field => ({ k: 'enums', values: names, opt: true, d: 'Fields to put back to their default; a field may not be both set and cleared in one command.' });
const MAX_TRANSLATION_ENTRIES = 500;
const FX_FIELDS = { hpf_hz: 'hpfHz', low_shelf_db: 'lowShelfDb', presence_db: 'presenceDb', air_db: 'airDb', de_ess: 'deEss', denoise: 'denoise', gate_db: 'gateDb' } as const;
const COMP_FIELDS = { comp_threshold_db: 'thresholdDb', comp_ratio: 'ratio', comp_attack_ms: 'attackMs', comp_release_ms: 'releaseMs', comp_makeup_db: 'makeupDb' } as const;
const STYLE_FIELDS = { font: 'font', size_pct: 'sizePct', position: 'position', max_chars_per_line: 'maxCharsPerLine', lines: 'lines', background: 'background', stroke: 'stroke', color: 'color', accent: 'accent', uppercase: 'uppercase' } as const;
const PROFILE_FIELDS = { graphics: 'graphics', graphic_style: 'graphicStyle', edit: 'edit', density: 'density' } as const;
const keysOf = <T extends object>(o: T) => Object.keys(o) as (keyof T & string)[];

interface Def {
  domain: CommandDomain; title: string; description: string; destructive: boolean; example: EditorCommand;
  fields: Record<string, Field>;
  /** At least one optional field must be given. */
  patch?: true;
}
const DEFS: Record<CommandOp, Def> = {
  split_clip: {
    domain: 'cut', title: '클립 분할', destructive: false,
    description: 'Split the clip under at_ms into two clips at that point; nothing is removed.',
    fields: { at_ms: seqMs('Where to cut; at least 34 ms from both edges of the clip under it.') },
    example: { op: 'split_clip', at_ms: 2000 },
  },
  ripple_delete: {
    domain: 'cut', title: '구간 삭제', destructive: true,
    description: 'Remove the sequence range [start_ms, end_ms) and close the gap so everything after it moves earlier.',
    fields: { start_ms: seqMs('Start of the removed range (inclusive).'), end_ms: seqMs('End of the removed range (exclusive).') },
    example: { op: 'ripple_delete', start_ms: 1000, end_ms: 1500 },
  },
  ripple_trim: {
    domain: 'cut', title: '앞뒤 잘라내기', destructive: true,
    description: 'Remove the part of the clip under at_ms before it (edge start) or after it (edge end) and close the gap.',
    fields: {
      edge: { k: 'enum', values: ['start', 'end'], d: 'start removes clip start..at_ms, end removes at_ms..clip end.' },
      at_ms: seqMs('Point strictly inside a clip.'),
    },
    example: { op: 'ripple_trim', edge: 'start', at_ms: 500 },
  },
  trim_clip: {
    domain: 'cut', title: '클립 길이 조정', destructive: true,
    description: 'Set which part of the original media a clip shows; captions, graphics and markers outside it are cropped or dropped.',
    fields: { clip_id: idOf('the clip'), in_ms: srcMs('New source start.'), out_ms: srcMs('New source end (exclusive), at most the media length.') },
    example: { op: 'trim_clip', clip_id: 'a', in_ms: 1200, out_ms: 3800 },
  },
  delete_clips: {
    domain: 'cut', title: '클립 삭제', destructive: true,
    description: 'Delete whole clips with their captions, graphics and markers; later clips move earlier.',
    fields: { clip_ids: idsOf('the clips to delete', 500) },
    example: { op: 'delete_clips', clip_ids: ['b'] },
  },
  move_clip: {
    domain: 'cut', title: '클립 이동', destructive: false,
    description: 'Move a clip to a new zero-based position in the sequence; its captions, graphics and markers follow.',
    fields: { clip_id: idOf('the clip'), to_index: { k: 'int', min: 0, max: 499, d: 'Zero-based position after the move, below the clip count.' } },
    example: { op: 'move_clip', clip_id: 'b', to_index: 0 },
  },
  duplicate_clip: {
    domain: 'cut', title: '클립 복제', destructive: false,
    description: 'Insert a copy of a clip right after it, with its captions, graphics, markers, audio and framing.',
    fields: { clip_id: idOf('the clip') },
    example: { op: 'duplicate_clip', clip_id: 'a' },
  },
  add_clip: {
    domain: 'cut', title: '클립 추가', destructive: false,
    description: 'Add a clip from a media asset, optionally a sub-range of it, at a position (default: the end).',
    fields: {
      asset_id: idOf('a media asset from list_media'),
      in_ms: srcMs('Source start, default 0.', true), out_ms: srcMs('Source end (exclusive), default the media length.', true),
      index: { k: 'int', min: 0, max: 500, opt: true, d: 'Zero-based position to insert at, at most the clip count; default the end.' },
    },
    example: { op: 'add_clip', asset_id: 'aa', in_ms: 0, out_ms: 1500, index: 1 },
  },
  set_transform: {
    domain: 'motion', title: '화면 확대', destructive: false,
    description: 'Set a clip’s static punch-in: zoom 1 to 2.5 around the anchor point x,y (0..1); zoom 1 clears it.',
    fields: {
      clip_id: idOf('the clip'),
      zoom: { k: 'num', min: FRAMING_MIN_ZOOM, max: FRAMING_MAX_ZOOM, d: 'Magnification; 1 = untouched frame.' },
      x: { k: 'num', min: 0, max: 1, d: 'Anchor, 0 = left edge, 0.5 = centre, 1 = right edge.' },
      y: { k: 'num', min: 0, max: 1, d: 'Anchor, 0 = top edge, 0.5 = centre, 1 = bottom edge.' },
    },
    example: { op: 'set_transform', clip_id: 'a', zoom: 1.5, x: 0.5, y: 0.25 },
  },
  set_audio: {
    domain: 'audio', title: '클립 오디오', destructive: false, patch: true,
    description: 'Change a clip’s gain, mute, fades or voice clean-up; fields left out keep their current value.',
    fields: {
      clip_id: idOf('the clip'),
      gain_db: { k: 'num', min: AUDIO_MIN_DB, max: AUDIO_MAX_DB, step: AUDIO_STEP_DB, opt: true, d: 'Gain in dB in steps of 0.5; 0 = unchanged level.' },
      muted: { k: 'bool', opt: true, d: 'True silences this clip.' },
      fade_in_ms: { k: 'int', min: 0, max: AUDIO_MAX_FADE_MS, opt: true, d: 'Linear fade-in length in ms from the clip start; 0 removes it.' },
      fade_out_ms: { k: 'int', min: 0, max: AUDIO_MAX_FADE_MS, opt: true, d: 'Linear fade-out length in ms to the clip end; fade-in plus fade-out may not exceed the clip length.' },
      clean: { k: 'enum', values: ['off', ...AUDIO_CLEAN], opt: true, d: 'Voice clean-up at export: light = rumble filter, de-esser, denoise and gentle compression; strong adds harder compression and a limiter; off removes it.' },
    },
    example: { op: 'set_audio', clip_id: 'a', gain_db: -3, fade_in_ms: 200 },
  },
  add_music: {
    domain: 'audio', title: '음악 추가', destructive: false,
    description: 'Place background music from a media asset on the music lane at start_ms; music keeps its timeline position when video clips are cut or moved and stops at the end of the timeline.',
    fields: {
      asset_id: idOf('a media asset with sound from list_media (audio or video)'),
      start_ms: seqMs('Where the music starts, before the end of the timeline; it may not overlap other music.'),
      in_ms: srcMs('Source start inside the music asset, default 0.', true), out_ms: srcMs('Source end (exclusive), default the asset length.', true),
      gain_db: gainDb('Gain in dB in steps of 0.5, default 0; background music under speech usually sits around -18.'),
      duck: { k: 'bool', opt: true, d: `True lowers this music by ${DUCK_DB} dB while someone speaks.` },
      lane: { k: 'enum', values: [2, 3], opt: true, d: 'Audio track: 2 = A2 (default), 3 = A3; clips may not overlap on one track.' },
    },
    example: { op: 'add_music', asset_id: 'bb', start_ms: 4000, in_ms: 0, out_ms: 3000, gain_db: -18, duck: true },
  },
  set_music: {
    domain: 'audio', title: '음악 조정', destructive: false, patch: true,
    description: 'Move, trim or change the gain, fades or ducking of one music clip; fields left out keep their current value.',
    fields: {
      music_id: idOf('the music clip'),
      start_ms: optional(seqMs('New start, before the end of the timeline.')),
      in_ms: srcMs('New source start inside the music asset.', true), out_ms: srcMs('New source end (exclusive), at most the asset length.', true),
      gain_db: gainDb('Gain in dB in steps of 0.5; 0 = unchanged level.'),
      fade_in_ms: fadeMs('Linear fade-in length in ms from the music start; 0 removes it.'),
      fade_out_ms: fadeMs('Linear fade-out length in ms to the music end; fade-in plus fade-out may not exceed the music length.'),
      duck: { k: 'bool', opt: true, d: `True lowers this music by ${DUCK_DB} dB while someone speaks; false plays it at a constant level.` },
      lane: { k: 'enum', values: [2, 3], opt: true, d: 'Move to audio track 2 = A2 or 3 = A3.' },
    },
    example: { op: 'set_music', music_id: 'mu1', gain_db: -20, fade_out_ms: 1500 },
  },
  delete_music: {
    domain: 'audio', title: '음악 삭제', destructive: true,
    description: 'Delete music clips by id.',
    fields: { music_ids: idsOf('the music clips to delete', MAX_MUSIC) },
    example: { op: 'delete_music', music_ids: ['mu1'] },
  },
  add_caption: {
    domain: 'caption', title: '자막 추가', destructive: false,
    description: 'Add a caption over [start_ms, end_ms); the range must lie inside one clip and not overlap another caption.',
    fields: { start_ms: seqMs('Caption start.'), end_ms: seqMs('Caption end (exclusive), at least 34 ms after the start.'), text: { k: 'text', mode: 'caption', d: 'Caption text, 1 to 2000 characters.' } },
    example: { op: 'add_caption', start_ms: 100, end_ms: 400, text: '안녕하세요' },
  },
  edit_caption: {
    domain: 'caption', title: '자막 수정', destructive: false, patch: true,
    description: 'Change a caption’s text and/or its start and end; fields left out keep their current value.',
    fields: {
      caption_id: idOf('the caption'),
      text: optional({ k: 'text', mode: 'caption', d: 'New caption text, 1 to 2000 characters.' }),
      start_ms: optional(seqMs('New start.')), end_ms: optional(seqMs('New end (exclusive).')),
    },
    example: { op: 'edit_caption', caption_id: 'cap1', text: '고친 자막' },
  },
  delete_captions: {
    domain: 'caption', title: '자막 삭제', destructive: true,
    description: 'Delete captions by id.',
    fields: { caption_ids: idsOf('the captions to delete', 5000) },
    example: { op: 'delete_captions', caption_ids: ['cap1'] },
  },
  add_graphic: {
    domain: 'motion', title: '그래픽 추가', destructive: false,
    description: 'Add a motion graphic of a kind and optional style over [start_ms, end_ms); the range must lie inside one clip and not overlap a graphic of the same kind.',
    fields: {
      kind: { k: 'enum', values: GRAPHIC_KINDS, d: 'Graphic template.' },
      start_ms: seqMs('Graphic start.'), end_ms: seqMs('Graphic end (exclusive), at least 34 ms after the start.'),
      text: { k: 'text', mode: 'line', d: `On-screen text, one line, 1 to ${MAX_GRAPHIC_TEXT} characters.` },
      style: { k: 'name', opt: true, d: `Look of the template, one of: ${GRAPHIC_STYLES.join(', ')}; leave out for the default look.` },
      font: idOf('a font from the font library; leave out for the template’s font', true),
      def: { k: 'text', mode: 'def', opt: true, d: `kind term only (required there): short English definition, one line, 1 to ${MAX_TERM_DEF} characters.` },
      ko: { k: 'text', mode: 'gloss', opt: true, d: `kind term only: Korean gloss under the definition, one line, 1 to ${MAX_TERM_KO} characters.` },
      icon: { k: 'enum', values: EXPLAINER_ICON_IDS, opt: true, d: 'kind term only: built-in icon; leave out for info. No other artwork exists.' },
      place: { k: 'enum', values: GRAPHIC_PLACES, opt: true, d: `Where the graphic sits. kind term: one of ${EXPLAINER_PLACES.join(', ')} (leave out for left). Other kinds: a safe anchor clear of the caption band; leave out for the kind's usual position.` },
      display: { k: 'enum', values: TERM_DISPLAYS, opt: true, d: 'kind term only: card (default) or full = full-frame explainer cutaway over the picture while audio and captions continue; use full only when no card place is clear of the speaker.' },
    },
    example: { op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 1500, text: '오프닝' },
  },
  delete_graphics: {
    domain: 'motion', title: '그래픽 삭제', destructive: true,
    description: 'Delete graphics by id.',
    fields: { graphic_ids: idsOf('the graphics to delete', MAX_GRAPHICS) },
    example: { op: 'delete_graphics', graphic_ids: ['g1'] },
  },
  set_graphic: {
    domain: 'motion', title: '그래픽 위치·시간', destructive: false, patch: true,
    description: 'Move one graphic to another place and/or change its start and end (inside the same clip); fields left out keep their current value. clear: ["place"] puts it back at the kind\'s usual position.',
    fields: {
      graphic_id: idOf('the graphic'),
      place: { k: 'enum', values: GRAPHIC_PLACES, opt: true, d: `New place. kind term: one of ${EXPLAINER_PLACES.join(', ')}; other kinds: any listed anchor.` },
      start_ms: optional(seqMs('New start.')), end_ms: optional(seqMs('New end (exclusive).')),
      clear: clearOf(['place']),
    },
    example: { op: 'set_graphic', graphic_id: 'g1', place: 'upper-left' },
  },
  set_marker: {
    domain: 'project', title: '마커', destructive: false,
    description: 'Add a marker at at_ms, or move and relabel an existing one when marker_id is given.',
    fields: {
      at_ms: seqMs('Marker position, before the end of the timeline.'),
      label: { k: 'text', mode: 'label', d: 'Marker name, one line, 0 to 80 characters.' },
      marker_id: idOf('an existing marker to move and relabel', true),
    },
    example: { op: 'set_marker', at_ms: 1500, label: '인트로 끝' },
  },
  delete_markers: {
    domain: 'project', title: '마커 삭제', destructive: true,
    description: 'Delete markers by id.',
    fields: { marker_ids: idsOf('the markers to delete', MAX_MARKERS) },
    example: { op: 'delete_markers', marker_ids: ['m1'] },
  },
  set_audio_fx: {
    domain: 'audio', title: '오디오 효과', destructive: false, patch: true,
    description: 'Shape a clip’s sound with a high-pass filter, three EQ bands, de-esser, denoiser, gate and compressor; fields left out keep their current value and preset replaces the whole chain first.',
    fields: {
      clip_id: idOf('the clip'),
      preset: { k: 'enum', values: AUDIO_FX_PRESETS.map((x) => x.id), opt: true, d: 'Start from a preset (raw = no effects); other fields in the same command are applied on top.' },
      hpf_hz: optNum(FX_RANGE.hpfHz, 'High-pass corner in Hz (12 dB/octave); removes rumble, wind and handling noise below it. Speech: 70 to 120.'),
      low_shelf_db: optNum(FX_RANGE.lowShelfDb, 'Low shelf at 120 Hz in dB; negative thins a boomy voice, positive adds body.'),
      presence_db: optNum(FX_RANGE.presenceDb, 'Bell at 3.5 kHz (Q 1) in dB; positive makes speech clearer, negative softens harshness.'),
      air_db: optNum(FX_RANGE.airDb, 'High shelf at 10 kHz in dB; positive adds brightness, negative tames hiss.'),
      de_ess: optNum(FX_RANGE.deEss, 'De-esser intensity 0 to 1; lowers sharp s and sh sounds. 0 turns it off.'),
      denoise: optNum(FX_RANGE.denoise, 'Noise reduction 0 to 1 (6 to 24 dB); steady background noise such as fans or air conditioning. 0 turns it off.'),
      gate_db: optNum(FX_RANGE.gateDb, 'Gate threshold in dBFS; sound quieter than this is lowered by 24 dB. Set it just above the measured noise floor.'),
      comp: { k: 'bool', opt: true, d: `True turns the compressor on (threshold ${COMP_DEFAULT.thresholdDb} dB, ratio ${COMP_DEFAULT.ratio}, attack ${COMP_DEFAULT.attackMs} ms, release ${COMP_DEFAULT.releaseMs} ms unless given); false removes it.` },
      comp_threshold_db: optNum(COMP_RANGE.thresholdDb, 'Compressor threshold in dBFS; sound louder than this is reduced.'),
      comp_ratio: optNum(COMP_RANGE.ratio, 'Compression ratio n:1; 2 to 4 evens out speech.'),
      comp_attack_ms: optNum(COMP_RANGE.attackMs, 'Compressor attack in ms.'),
      comp_release_ms: optNum(COMP_RANGE.releaseMs, 'Compressor release in ms.'),
      comp_makeup_db: optNum(COMP_RANGE.makeupDb, 'Make-up gain in dB after compression.'),
      clear: clearOf([...keysOf(FX_FIELDS), 'comp']),
    },
    example: { op: 'set_audio_fx', clip_id: 'a', hpf_hz: 80, presence_db: 2, comp_threshold_db: -20, comp_ratio: 3 },
  },
  set_master: {
    domain: 'audio', title: '마스터', destructive: false, patch: true,
    description: 'Set the master limiter ceiling, stereo width and the 32-band graphic EQ of the whole export; fields left out keep their current value. Order: width, graphic EQ, loudness, limiter.',
    fields: {
      limiter_db: optNum(MASTER_RANGE.limiterDb, 'Limiter ceiling in dBFS; -1 keeps peaks safe for streaming.'),
      width_pct: { k: 'int', min: MASTER_RANGE.widthPct[0], max: MASTER_RANGE.widthPct[1], opt: true, d: 'Stereo width in percent: 0 = mono, 100 = unchanged, 200 = widest.' },
      geq_bands: { k: 'nums', count: GEQ_BAND_COUNT, min: GEQ_RANGE_DB[0], max: GEQ_RANGE_DB[1], step: GEQ_STEP_DB, opt: true, d: '32 gains in dB for the 1/3-octave bands 16 Hz .. 20 kHz (ISO centres), each -12..12 in steps of 0.5. All zero = flat.' },
      geq_bypass: { k: 'bool', opt: true, d: 'True keeps the EQ settings but leaves them out of the sound (A/B).' },
      clear: clearOf(['limiter_db', 'width_pct', 'geq']),
    },
    example: { op: 'set_master', limiter_db: -1 },
  },
  set_grade: {
    domain: 'color', title: '색 보정', destructive: false, patch: true,
    description: 'Adjust a clip’s exposure, contrast, saturation, temperature, tint and lift; fields left out keep their current value and 0 resets one.',
    fields: {
      clip_id: idOf('the clip'),
      exposure: optNum(GRADE_RANGE.exposure, 'Exposure in stops; +1 doubles the light.'),
      contrast: optNum(GRADE_RANGE.contrast, 'Contrast around mid grey; positive deepens shadows and lifts highlights.'),
      saturation: optNum(GRADE_RANGE.saturation, 'Colour intensity; -100 is black and white.'),
      temperature: optNum(GRADE_RANGE.temperature, 'White balance; negative is cooler (blue), positive warmer (orange).'),
      tint: optNum(GRADE_RANGE.tint, 'White balance; negative is greener, positive more magenta.'),
      lift: optNum(GRADE_RANGE.lift, 'Raises black for a faded film look; 0 keeps true black.'),
    },
    example: { op: 'set_grade', clip_id: 'a', exposure: 0.3, contrast: 10, temperature: -8 },
  },
  set_look: {
    domain: 'color', title: '룩', destructive: false,
    description: 'Give a clip one of the named looks, or remove it with none; the clip’s own grade is added on top of the look.',
    fields: { clip_id: idOf('the clip'), look: { k: 'enum', values: [...LOOK_IDS, 'none'], d: 'Look name; none removes the look.' } },
    example: { op: 'set_look', clip_id: 'a', look: 'warm-film' },
  },
  set_video_fade: {
    domain: 'color', title: '화면 페이드', destructive: false, patch: true,
    description: 'Fade a clip’s picture in from black and/or out to black; fields left out keep their current value and 0 removes a fade.',
    fields: {
      clip_id: idOf('the clip'),
      fade_in_ms: { k: 'int', min: 0, max: VIDEO_FADE_MAX_MS, opt: true, d: 'Fade from black at the clip start, in ms.' },
      fade_out_ms: { k: 'int', min: 0, max: VIDEO_FADE_MAX_MS, opt: true, d: 'Fade to black at the clip end, in ms; both fades together may not exceed the clip length.' },
    },
    example: { op: 'set_video_fade', clip_id: 'a', fade_in_ms: 500 },
  },
  add_overlay: {
    domain: 'cut', title: '오버레이 추가', destructive: false,
    description: 'Place a video from a media asset on upper video track V2, V3 or V4 at start_ms (the upper track covers what is below); like music it keeps its timeline position when V1 clips are cut or moved. fit contain/cover makes it full frame; without fit it is a picture-in-picture box at x/y/scale.',
    fields: {
      asset_id: idOf('a media asset from list_media'),
      lane: { k: 'enum', values: [2, 3, 4], d: 'Video track: 2 = V2, 3 = V3, 4 = V4 (a higher track draws on top).' },
      start_ms: seqMs('Where the overlay starts, before the end of the timeline; it may not overlap another overlay on the same lane.'),
      in_ms: srcMs('Source start inside the asset, default 0.', true), out_ms: srcMs('Source end (exclusive), default the asset length.', true),
      x: unit('Horizontal centre, 0 = left edge, 1 = right edge; default 0.5.'),
      y: unit('Vertical centre, 0 = top edge, 1 = bottom edge; default 0.5.'),
      scale: unit('Width as a fraction of the frame width, 0.05 to 1; default 0.35.', OVERLAY_MIN_SCALE),
      opacity: unit('Opacity 0 to 1; default 1.'),
      muted: { k: 'bool', opt: true, d: 'True leaves the overlay’s own sound out of the mix.' },
      fit: { k: 'enum', values: OVERLAY_FITS, opt: true, d: 'Full frame, centred: contain shows the whole picture (letterboxed when the aspect differs), cover fills the frame (cropped). Not together with x, y or scale.' },
    },
    example: { op: 'add_overlay', asset_id: 'bb', lane: 3, start_ms: 500, in_ms: 0, out_ms: 2000, x: 0.8, y: 0.2, scale: 0.3 },
  },
  set_overlay: {
    domain: 'cut', title: '오버레이 조정', destructive: false, patch: true,
    description: 'Move, trim, resize or fade one overlay; fields left out keep their current value.',
    fields: {
      overlay_id: idOf('the overlay'),
      lane: { k: 'enum', values: [2, 3, 4], opt: true, d: 'Video track: 2 = V2, 3 = V3, 4 = V4 (a higher track draws on top).' },
      start_ms: optional(seqMs('New start, before the end of the timeline.')),
      in_ms: srcMs('New source start inside the asset.', true), out_ms: srcMs('New source end (exclusive), at most the asset length.', true),
      x: unit('Horizontal centre, 0 = left edge, 1 = right edge.'), y: unit('Vertical centre, 0 = top edge, 1 = bottom edge.'),
      scale: unit('Width as a fraction of the frame width, 0.05 to 1.', OVERLAY_MIN_SCALE),
      opacity: unit('Opacity 0 to 1.'),
      fade_in_ms: fadeMs('Linear fade-in of picture and sound in ms; 0 removes it.'),
      fade_out_ms: fadeMs('Linear fade-out of picture and sound in ms; both fades together may not exceed the overlay length.'),
      muted: { k: 'bool', opt: true, d: 'True leaves the overlay’s own sound out of the mix.' },
      fit: { k: 'enum', values: [...OVERLAY_FITS, 'none'], opt: true, d: 'contain or cover = full frame (x, y and scale are reset to the centre and 1); none = back to the free x/y/scale box. Giving x, y or scale without fit also turns full frame off.' },
    },
    example: { op: 'set_overlay', overlay_id: 'ov1', x: 0.25, scale: 0.4, fade_in_ms: 200 },
  },
  delete_overlays: {
    domain: 'cut', title: '오버레이 삭제', destructive: true,
    description: 'Delete overlays by id.',
    fields: { overlay_ids: idsOf('the overlays to delete', MAX_OVERLAYS) },
    example: { op: 'delete_overlays', overlay_ids: ['ov1'] },
  },
  split_overlay: {
    domain: 'cut', title: '트랙 클립 분할', destructive: false,
    description: 'Split one clip on an upper video track at the sequence time at_ms into two clips on the same track; nothing ripples.',
    fields: { overlay_id: idOf('the overlay'), at_ms: seqMs('Where to cut; at least 34 ms from both edges of the clip.') },
    example: { op: 'split_overlay', overlay_id: 'ov1', at_ms: 200 },
  },
  duplicate_overlay: {
    domain: 'cut', title: '트랙 클립 복제', destructive: false,
    description: 'Copy one upper-track clip with all its settings; default right after it on the same track, or at start_ms / on lane when given; it may not overlap a clip on that track.',
    fields: {
      overlay_id: idOf('the overlay'),
      start_ms: optional(seqMs('Where the copy starts; default the end of the original.')),
      lane: { k: 'enum', values: [2, 3, 4], opt: true, d: 'Video track of the copy; default the same track.' },
    },
    example: { op: 'duplicate_overlay', overlay_id: 'ov1', start_ms: 1000 },
  },
  set_track: {
    domain: 'project', title: '트랙 설정', destructive: false, patch: true,
    description: 'Switch a track’s eye (hidden, video tracks), lock, mute or solo (audio tracks); hidden and muted tracks are left out of the preview and the export, solo is preview-only, a locked track refuses every edit.',
    fields: {
      track: { k: 'enum', values: TRACK_IDS, d: 'Track: V1 (main storyline), V2, V3, V4, A1 (sound of V1), A2, A3.' },
      hidden: { k: 'bool', opt: true, d: 'Video tracks only: true hides the track in the preview and the export.' },
      locked: { k: 'bool', opt: true, d: 'True refuses every edit of the track’s clips.' },
      muted: { k: 'bool', opt: true, d: 'Audio tracks only: true silences the track in the preview and the export.' },
      solo: { k: 'bool', opt: true, d: 'Audio tracks only, preview only: while any track is soloed only soloed tracks are heard.' },
    },
    example: { op: 'set_track', track: 'V2', hidden: true },
  },
  set_caption_style: {
    domain: 'caption', title: '자막 스타일', destructive: false, patch: true,
    description: 'Choose the caption preset and override its font, size, position, line length, background, outline or colours; preset drops earlier overrides and fields left out keep their current value.',
    fields: {
      preset: { k: 'enum', values: CAPTION_PRESET_IDS, opt: true, d: 'Caption look; choosing one removes the overrides set before.' },
      font: idOf('a font from the font library', true),
      size_pct: optNum(CAPTION_RANGE.sizePct, 'Font size in percent of the frame height.'),
      position: { k: 'enum', values: CAPTION_POSITIONS, opt: true, d: 'Where the caption block sits inside the safe area.' },
      max_chars_per_line: { k: 'int', min: CAPTION_RANGE.maxCharsPerLine[0], max: CAPTION_RANGE.maxCharsPerLine[1], opt: true, d: 'Soft line length in characters; longer text breaks into two balanced lines.' },
      lines: { k: 'enum', values: [1, 2], opt: true, d: 'Lines per caption.' },
      background: { k: 'enum', values: CAPTION_BACKGROUNDS, opt: true, d: 'Shape behind the text.' },
      stroke: optNum(CAPTION_RANGE.stroke, 'Outline width in pixels at 1080p; 0 = none.'),
      color: { k: 'color', opt: true, d: 'Text colour as #rrggbb.' },
      accent: { k: 'color', opt: true, d: 'Accent colour as #rrggbb (the pill fill).' },
      uppercase: { k: 'bool', opt: true, d: 'True draws Latin text in capitals.' },
      clear: clearOf(keysOf(STYLE_FIELDS)),
    },
    example: { op: 'set_caption_style', preset: 'creator-bold', size_pct: 6 },
  },
  set_translations: {
    domain: 'caption', title: '자막 번역', destructive: false,
    description: 'Store translated text for captions in one language; captions without an entry keep showing their original text and an empty text removes an entry.',
    fields: {
      lang: { k: 'enum', values: CAPTION_LANGS, d: 'Language of the translated text.' },
      entries: { k: 'entries', max: MAX_TRANSLATION_ENTRIES, d: `1 to ${MAX_TRANSLATION_ENTRIES} translations, one per caption id.` },
    },
    example: { op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1', text: 'Across the middle' }] },
  },
  set_caption_lang: {
    domain: 'caption', title: '자막 언어', destructive: false,
    description: 'Choose which language the burned-in captions and the preview show; original shows the captions as written.',
    fields: { lang: { k: 'enum', values: [...CAPTION_LANGS, 'original'], d: 'A translation language, or original.' } },
    example: { op: 'set_caption_lang', lang: 'en' },
  },
  set_style: {
    domain: 'project', title: '스타일 프로필', destructive: false, patch: true,
    description: 'Set the style profile agents follow: which graphic kinds they may add, the graphic look, edit-style glossary ids and how dense the graphics are.',
    fields: {
      graphics: { k: 'enums', values: GRAPHIC_KINDS, opt: true, d: 'Graphic kinds agents may add; an empty list allows none.' },
      graphic_style: { k: 'enum', values: GRAPHIC_STYLES, opt: true, d: 'Look agents give new graphics.' },
      edit: { k: 'names', max: MAX_STYLE_EDIT, opt: true, d: `Up to ${MAX_STYLE_EDIT} edit-style glossary ids, for example jump-cut.` },
      density: { k: 'enum', values: STYLE_DENSITIES, opt: true, d: 'How many graphics agents add.' },
      clear: clearOf(keysOf(PROFILE_FIELDS)),
    },
    example: { op: 'set_style', graphics: ['title', 'lower-third'], density: 'sparse' },
  },
  set_sequence: {
    domain: 'project', title: '시퀀스 설정', destructive: false, patch: true,
    description: 'Change the project title, aspect ratio, whole-timeline mute, export loudness target or graphics motion; fields left out keep their current value.',
    fields: {
      title: optional({ k: 'text', mode: 'title', d: 'Project title, one line, 1 to 160 characters.' }),
      aspect: { k: 'enum', values: ['16:9', '9:16', '1:1'], opt: true, d: 'Output aspect ratio.' },
      muted: { k: 'bool', opt: true, d: 'True exports without any audio.' },
      loudness_lufs: { k: 'enum', values: [...LOUDNESS_TARGETS, null], opt: true, d: 'Export loudness target in LUFS; null turns normalisation off.' },
      motion: { k: 'enum', values: [...PROJECT_MOTIONS, 'off'], opt: true, d: 'Motion of the graphics: calm, standard or lively (chapter cards, pops, staggered lines, exits); off keeps the original simple slide and fade.' },
    },
    example: { op: 'set_sequence', title: '새 제목', loudness_lufs: -14 },
  },
};

const TEXT_MAX = { caption: MAX_CAPTION_TEXT, line: MAX_GRAPHIC_TEXT, label: 80, title: 160, def: MAX_TERM_DEF, gloss: MAX_TERM_KO } as const;
function fieldSchema(f: Field, allRequired: boolean): JsonSchema {
  const nullable = allRequired && f.opt === true;
  const type = (t: string) => (nullable ? [t, 'null'] : t);
  const idSchema = { type: 'string', pattern: ID.source };
  switch (f.k) {
    case 'int': return { type: type('integer'), minimum: f.min, maximum: f.max, description: f.d };
    case 'num': return { type: type('number'), minimum: f.min, maximum: f.max, ...(f.step ? { multipleOf: f.step } : {}), description: f.d };
    case 'bool': return { type: type('boolean'), description: f.d };
    case 'id': return { ...idSchema, type: type('string'), description: f.d };
    case 'name': return { type: type('string'), pattern: NAME.source, description: f.d };
    case 'ids': return { type: 'array', minItems: 1, maxItems: f.max, items: idSchema, description: f.d };
    case 'nums': return { type: type('array'), minItems: f.count, maxItems: f.count, items: { type: 'number', minimum: f.min, maximum: f.max, multipleOf: f.step }, description: f.d };
    case 'text': return { type: type('string'), ...(f.mode === 'label' ? {} : { minLength: 1 }), maxLength: TEXT_MAX[f.mode], description: f.d };
    case 'enums': return { type: type('array'), maxItems: f.values.length, uniqueItems: true, items: { type: 'string', enum: [...f.values] }, description: f.d };
    case 'names': return { type: type('array'), maxItems: f.max, uniqueItems: true, items: { type: 'string', pattern: NAME.source }, description: f.d };
    case 'color': return { type: type('string'), pattern: COLOR.source, description: f.d };
    case 'entries': return {
      type: 'array', minItems: 1, maxItems: f.max, description: f.d,
      items: {
        type: 'object', additionalProperties: false, required: ['caption_id', 'text'],
        properties: { caption_id: { ...idSchema, description: 'Id of the caption.' }, text: { type: 'string', maxLength: MAX_CAPTION_TEXT, description: 'Translated text, 1 to 2000 characters; an empty string removes the translation.' } },
      },
    };
    case 'enum': {
      const values = nullable && !f.values.includes(null) ? [...f.values, null] : [...f.values];
      const types = [...new Set(values.map((v) => (v === null ? 'null' : typeof v === 'number' ? 'integer' : 'string')))];
      return { type: types.length === 1 ? types[0] : types, enum: values, description: f.d };
    }
  }
}
function commandSchema(op: CommandOp, allRequired = false): JsonSchema {
  const def = DEFS[op];
  const names = Object.keys(def.fields);
  return {
    type: 'object',
    description: def.description,
    additionalProperties: false,
    properties: { op: { type: 'string', enum: [op] }, ...Object.fromEntries(names.map((n) => [n, fieldSchema(def.fields[n]!, allRequired)])) },
    required: ['op', ...names.filter((n) => allRequired || !def.fields[n]!.opt)],
  };
}
const OPS = Object.keys(DEFS) as CommandOp[];
/** The command registry: domain, Korean title, agent-facing description, strict schema, example. */
export const COMMANDS: Record<CommandOp, CommandSpec> = Object.fromEntries(
  OPS.map((op) => {
    const { domain, title, description, destructive, example } = DEFS[op];
    return [op, { domain, title, description, schema: commandSchema(op), destructive, example }];
  }),
) as Record<CommandOp, CommandSpec>;
/** Ops of one domain in registry order; 'all' = every op. */
export function commandsForDomain(d: CommandDomain | 'all'): CommandOp[] {
  return OPS.filter((op) => d === 'all' || DEFS[op].domain === d);
}
/** JSON Schema for a batch limited to `ops`: `{ type: 'array', maxItems: 200, items: { anyOf: [...] } }`.
 * With `allRequired` every key is required and optional ones become nullable (null = omitted), the
 * shape strict structured-output providers need; applyCommands accepts both forms. */
export function commandListSchema(ops: readonly CommandOp[], options: { allRequired?: boolean } = {}): JsonSchema {
  const list = OPS.filter((op) => ops.includes(op));
  if (!list.length) return { type: 'array', maxItems: 0 };
  return { type: 'array', maxItems: MAX_COMMANDS, items: { anyOf: list.map((op) => commandSchema(op, options.allRequired === true)) } };
}

// ---------------------------------------------------------------------------------------------
class Fail extends Error {
  readonly code: CommandErrorCode;
  readonly path: string;
  readonly hint: string;
  constructor(code: CommandErrorCode, path: string, hint: string) {
    super(code);
    this.code = code;
    this.path = path;
    this.hint = hint;
  }
}
const fail = (code: CommandErrorCode, path: string, hint: string) => new Fail(code, path, hint);
const plain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const listed = (ids: readonly string[]) => (ids.length ? `${ids.slice(0, 20).join(', ')}${ids.length > 20 ? `, ... (${ids.length} in total)` : ''}` : '(none)');
// Control characters, bidi overrides/isolates and zero-width characters are rejected, not stripped.
const BAD_TEXT = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u;
function cleanText(v: string, mode: keyof typeof TEXT_MAX, path: string): string {
  const s = v.trim().normalize('NFC');
  const max = TEXT_MAX[mode];
  const bad = BAD_TEXT.test(s) || (mode !== 'caption' && s.includes('\n')) || (mode !== 'label' && !s) ||
    (mode === 'caption' || mode === 'title' ? s.length > max : Array.from(s).length > max) ||
    (mode === 'line' && !validGraphicText(s)) || ((mode === 'def' || mode === 'gloss') && !validCardLine(s, max)) || (mode === 'label' && !validMarkerLabel(s));
  if (bad)
    throw fail('invalid_text', path, `${path} must be ${mode === 'label' ? 0 : 1} to ${max} characters of plain text${mode === 'caption' ? '' : ' on one line'}, without control or invisible characters`);
  return s;
}
function parseField(f: Field, v: unknown, path: string): unknown {
  const wrong = (want: string) => fail('wrong_type', path, `${path} must be ${want}`);
  switch (f.k) {
    case 'int':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw wrong('an integer');
      if (!Number.isSafeInteger(v)) throw wrong('a whole number of milliseconds without a fraction');
      if (v < f.min || v > f.max) throw fail('out_of_range', path, `${path} must be between ${f.min} and ${f.max}`);
      return v;
    case 'num':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw wrong('a finite number');
      if (v < f.min || v > f.max || (f.step !== undefined && !Number.isInteger(v / f.step)))
        throw fail('out_of_range', path, `${path} must be between ${f.min} and ${f.max}${f.step !== undefined ? ` in steps of ${f.step}` : ''}`);
      return v;
    case 'bool':
      if (typeof v !== 'boolean') throw wrong('true or false');
      return v;
    case 'id':
      if (typeof v !== 'string' || !ID.test(v)) throw wrong('an id string (letters, digits, _ and -, at most 96 characters)');
      return v;
    case 'name':
      if (typeof v !== 'string') throw wrong('a string');
      if (!NAME.test(v)) throw fail('out_of_range', path, `${path} must be a lowercase name of 1 to 32 characters (a-z, 0-9 and -)`);
      return v;
    case 'nums': {
      if (!Array.isArray(v) || v.length !== f.count) throw wrong(`an array of exactly ${f.count} numbers`);
      v.forEach((x, i) => {
        if (typeof x !== 'number' || !Number.isFinite(x)) throw fail('wrong_type', `${path}[${i}]`, `${path}[${i}] must be a finite number`);
        if (x < f.min || x > f.max || !Number.isInteger(x / f.step)) throw fail('out_of_range', `${path}[${i}]`, `${path}[${i}] must be between ${f.min} and ${f.max} in steps of ${f.step}`);
      });
      return [...(v as number[])];
    }
    case 'ids': {
      if (!Array.isArray(v)) throw wrong('an array of id strings');
      if (v.length < 1 || v.length > f.max) throw fail('out_of_range', path, `${path} must list between 1 and ${f.max} ids`);
      const seen = new Set<string>();
      v.forEach((x, i) => {
        if (typeof x !== 'string' || !ID.test(x)) throw fail('wrong_type', `${path}[${i}]`, `${path}[${i}] must be an id string`);
        if (seen.has(x)) throw fail('duplicate_id', `${path}[${i}]`, `${path} lists the same id twice; list each id once`);
        seen.add(x);
      });
      return [...(v as string[])];
    }
    case 'enum':
      if (!f.values.includes(v as string | number | null)) throw fail('out_of_range', path, `${path} must be one of: ${f.values.map((x) => JSON.stringify(x)).join(', ')}`);
      return v;
    case 'enums':
    case 'names': {
      if (!Array.isArray(v)) throw wrong('an array of strings');
      const max = f.k === 'names' ? f.max : f.values.length;
      if (v.length > max) throw fail('out_of_range', path, `${path} must list at most ${max} values`);
      const seen = new Set<unknown>();
      v.forEach((x, i) => {
        if (typeof x !== 'string') throw fail('wrong_type', `${path}[${i}]`, `${path}[${i}] must be a string`);
        if (f.k === 'enums' ? !f.values.includes(x) : !NAME.test(x))
          throw fail('out_of_range', `${path}[${i}]`, f.k === 'enums' ? `${path}[${i}] must be one of: ${f.values.join(', ')}` : `${path}[${i}] must be a lowercase name of 1 to 32 characters (a-z, 0-9 and -)`);
        if (seen.has(x)) throw fail('duplicate_id', `${path}[${i}]`, `${path} lists "${x}" twice; list each value once`);
        seen.add(x);
      });
      return [...(v as string[])];
    }
    case 'color':
      if (typeof v !== 'string') throw wrong('a colour string like #ffcc00');
      if (!COLOR.test(v)) throw fail('out_of_range', path, `${path} must be a colour as #rrggbb, for example #ffcc00`);
      return v.toLowerCase();
    case 'entries': {
      if (!Array.isArray(v)) throw wrong('an array of { caption_id, text } objects');
      if (v.length < 1 || v.length > f.max) throw fail('out_of_range', path, `${path} must list between 1 and ${f.max} translations; send the rest in another set_translations command`);
      const seen = new Set<string>();
      return v.map((x, i) => {
        const at = `${path}[${i}]`;
        if (!plain(x)) throw fail('wrong_type', at, `${at} must be an object like {"caption_id":"cap1","text":"Hello"}`);
        for (const key of Object.keys(x)) if (key !== 'caption_id' && key !== 'text') throw fail('unknown_key', `${at}.${key}`, `${at} does not take "${key}"; allowed keys: caption_id, text`);
        if (x.caption_id === undefined || x.caption_id === null) throw fail('missing_key', `${at}.caption_id`, `${at} needs "caption_id": the id of the caption it translates`);
        if (x.text === undefined || x.text === null) throw fail('missing_key', `${at}.text`, `${at} needs "text": the translated text, or "" to remove the translation`);
        if (typeof x.caption_id !== 'string' || !ID.test(x.caption_id)) throw fail('wrong_type', `${at}.caption_id`, `${at}.caption_id must be an id string`);
        if (typeof x.text !== 'string') throw fail('wrong_type', `${at}.text`, `${at}.text must be a string`);
        if (seen.has(x.caption_id)) throw fail('duplicate_id', `${at}.caption_id`, `${path} names caption ${x.caption_id} twice; give each caption one entry`);
        seen.add(x.caption_id);
        return { caption_id: x.caption_id, text: x.text.trim() ? cleanText(x.text, 'caption', `${at}.text`) : '' };
      });
    }
    case 'text':
      if (typeof v !== 'string') throw wrong('a string');
      return cleanText(v, f.mode, path);
  }
}
/** Shape check of one command against the field table. Returns a clean copy (null optionals removed). */
function parse(raw: unknown, allow: readonly CommandOp[] | undefined): EditorCommand {
  if (!plain(raw)) throw fail('not_object', '', 'each command must be an object like {"op":"split_clip","at_ms":2000}');
  const op = raw.op;
  if (typeof op !== 'string' || !Object.hasOwn(DEFS, op)) throw fail('unknown_op', 'op', `op must be one of: ${(allow ?? OPS).join(', ')}`);
  if (allow && !allow.includes(op as CommandOp)) throw fail('op_not_allowed', 'op', `${op} is not allowed here; use one of: ${allow.join(', ') || '(none)'}`);
  const def = DEFS[op as CommandOp];
  const names = Object.keys(def.fields);
  for (const key of Object.keys(raw))
    if (key !== 'op' && !Object.hasOwn(def.fields, key)) throw fail('unknown_key', key, `${op} does not take "${key}"; allowed keys: op, ${names.join(', ')}`);
  const out: Record<string, unknown> = { op };
  let optionals = 0;
  for (const name of names) {
    const f = def.fields[name]!;
    const v = raw[name];
    const nullMeansValue = f.k === 'enum' && f.values.includes(null);
    if (v === undefined || (v === null && !nullMeansValue)) {
      if (!f.opt) throw fail('missing_key', name, `${op} needs "${name}": ${f.d}`);
      continue;
    }
    out[name] = parseField(f, v, name);
    if (f.opt) optionals++;
  }
  if (def.patch && !optionals)
    throw fail('empty_patch', '', `${op} changes nothing; give at least one of: ${names.filter((n) => def.fields[n]!.opt).join(', ')}`);
  return out as EditorCommand;
}

// ---------------------------------------------------------------------------------------------
const sec = (ms: number) => `${Number((ms / 1000).toFixed(3))}초`;
const MAX_ID = 96;
/** Deterministic id source for one command: `<base><suffix>`, `_2`, `_3`... on collision, base truncated to fit. */
function minter(p: EditorProject) {
  const used = new Set(allIds(p));
  return (base: string, suffix: string) => {
    for (let i = 1; ; i++) {
      const tail = `${suffix}${i === 1 ? '' : `_${i}`}`;
      const id = base.slice(0, MAX_ID - tail.length) + tail;
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    }
  };
}
const allIds = (p: EditorProject) => [...p.clips, ...p.captions, ...(p.graphics ?? []), ...(p.markers ?? []), ...(p.music ?? []), ...(p.overlays ?? [])].map((x) => x.id);
type Applied = { project: EditorProject; summary: string };
type Env = { ctx: CommandContext; index: number; mint: ReturnType<typeof minter> };
const clipOf = (p: EditorProject, id: string, path: string): EditorClip => {
  const c = p.clips.find((x) => x.id === id);
  if (!c) throw fail('unknown_clip', path, `${path} must be one of: ${listed(p.clips.map((x) => x.id))}`);
  return c;
};
const known = (ids: readonly string[], have: readonly { id: string }[], code: CommandErrorCode, path: string) => {
  const set = new Set(have.map((x) => x.id));
  ids.forEach((id, i) => {
    if (!set.has(id)) throw fail(code, `${path}[${i}]`, `${path}[${i}] must be one of: ${listed([...set])}`);
  });
  return new Set(ids);
};
const assetLength = (ctx: CommandContext, assetId: string): number | null => {
  const a = Object.hasOwn(ctx.assets, assetId) ? ctx.assets[assetId] : undefined;
  return a && Number.isSafeInteger(a.durationMs) && a.durationMs > 0 ? a.durationMs : null;
};
/** Clip under a sequence point that must be on the timeline: 0 <= at < total. */
function under(p: EditorProject, at: number, path: string) {
  const total = durationOf(p);
  if (!total) throw fail('outside_timeline', path, 'the timeline is empty; add a clip first');
  const here = at < total ? clipAt(p, at) : null;
  if (!here) throw fail('outside_timeline', path, `${path} must be between 0 and ${total - 1} (the timeline is ${total} ms long)`);
  return { ...here, endMs: here.offsetMs + here.clip.outMs - here.clip.inMs };
}
/** Sequence range -> source range on ONE clip (captions, graphics). */
function place(p: EditorProject, start: number, end: number) {
  if (start >= end) throw fail('invalid_range', 'end_ms', `end_ms must be greater than start_ms (${start})`);
  const total = durationOf(p);
  if (end > total) throw fail('outside_timeline', 'end_ms', total ? `end_ms must be at most ${total} (the timeline length)` : 'the timeline is empty; add a clip first');
  const here = under(p, start, 'start_ms');
  if (end > here.endMs)
    throw fail('crosses_clips', 'end_ms', `the range must stay inside one clip; clip ${here.clip.id} covers ${here.offsetMs}..${here.endMs}, so use end_ms <= ${here.endMs} or add a second item for the next clip`);
  if (end - start < MIN_OVERLAY_FRAGMENT_MS) throw fail('too_short', 'end_ms', `the range must last at least ${MIN_OVERLAY_FRAGMENT_MS} ms (one frame)`);
  return { clip: here.clip, offsetMs: here.offsetMs, startMs: here.clip.inMs + start - here.offsetMs, endMs: here.clip.inMs + end - here.offsetMs };
}
/** A music start must be on the timeline: 0 <= start < total. */
function musicStart(p: EditorProject, start: number) {
  const total = durationOf(p);
  if (!total) throw fail('outside_timeline', 'start_ms', 'the timeline is empty; add a clip first');
  if (start >= total) throw fail('outside_timeline', 'start_ms', `start_ms must be between 0 and ${total - 1} (the timeline is ${total} ms long)`);
}
/** An audio track (A2, A3) holds one piece at a time. */
function musicFree(list: readonly EditorMusicClip[], m: EditorMusicClip) {
  const end = m.startMs + m.outMs - m.inMs, lane = m.lane ?? 2;
  const hit = list.find((x) => x.id !== m.id && (x.lane ?? 2) === lane && x.startMs < end && m.startMs < x.startMs + x.outMs - x.inMs);
  if (!hit) return;
  const a = hit.startMs, b = hit.startMs + hit.outMs - hit.inMs;
  throw fail('overlap', 'start_ms', `the music would cover ${m.startMs}..${end} on A${lane} and overlap music ${hit.id} at ${a}..${b}; end before ${a} (shorten it with out_ms), start at or after ${b}, use lane ${lane === 2 ? 3 : 2}, or change that one first`);
}
/** Which tracks a command edits (set_track is never refused, so a track can always be unlocked). */
const V1_OPS: readonly CommandOp[] = ['split_clip', 'ripple_delete', 'ripple_trim', 'trim_clip', 'delete_clips', 'move_clip', 'duplicate_clip', 'add_clip', 'set_transform', 'set_grade', 'set_look', 'set_video_fade'];
const A1_OPS: readonly CommandOp[] = ['set_audio', 'set_audio_fx'];
function touchedTracks(p: EditorProject, c: EditorCommand): { track: TrackId; path: string }[] {
  const ov = (id: string) => (p.overlays ?? []).find((o) => o.id === id), mu = (id: string) => (p.music ?? []).find((m) => m.id === id);
  if (V1_OPS.includes(c.op)) return [{ track: 'V1', path: 'op' }];
  if (A1_OPS.includes(c.op)) return [{ track: 'A1', path: 'clip_id' }];
  switch (c.op) {
    case 'add_overlay': return [{ track: overlayTrack(c.lane), path: 'lane' }];
    case 'set_overlay': case 'split_overlay': case 'duplicate_overlay': {
      const o = ov(c.overlay_id);
      const to = c.op === 'split_overlay' ? undefined : c.lane;
      return [...(o ? [{ track: overlayTrack(o.lane), path: 'overlay_id' }] : []), ...(to !== undefined ? [{ track: overlayTrack(to), path: 'lane' }] : [])];
    }
    case 'delete_overlays': return c.overlay_ids.flatMap((id, i) => { const o = ov(id); return o ? [{ track: overlayTrack(o.lane), path: `overlay_ids[${i}]` }] : []; });
    case 'add_music': return [{ track: musicTrack(c), path: 'lane' }];
    case 'set_music': { const m = mu(c.music_id); return [...(m ? [{ track: musicTrack(m), path: 'music_id' }] : []), ...(c.lane !== undefined ? [{ track: musicTrack(c), path: 'lane' }] : [])]; }
    case 'delete_music': return c.music_ids.flatMap((id, i) => { const m = mu(id); return m ? [{ track: musicTrack(m), path: `music_ids[${i}]` }] : []; });
    default: return [];
  }
}
function lockCheck(p: EditorProject, c: EditorCommand) {
  if (!p.tracks) return;
  for (const t of touchedTracks(p, c))
    if (trackState(p, t.track).locked) throw fail('track_locked', t.path, `track ${t.track} is locked; unlock it first with {"op":"set_track","track":"${t.track}","locked":false}`);
}
/** A `clear` list may not name a field the same command also sets. */
function cleared(c: { clear?: string[] }, given: (name: string) => boolean): Set<string> {
  (c.clear ?? []).forEach((name, i) => {
    if (given(name)) throw fail('conflicting_fields', `clear[${i}]`, `${name} is both set and cleared; give the value or list it in clear, not both`);
  });
  return new Set(c.clear ?? []);
}
/** One overlay per lane at a time. */
function overlayFree(list: readonly EditorOverlay[], o: EditorOverlay, path: string) {
  const end = o.startMs + o.outMs - o.inMs;
  const hit = list.find((x) => x.id !== o.id && x.lane === o.lane && x.startMs < end && o.startMs < x.startMs + x.outMs - x.inMs);
  if (!hit) return;
  const a = hit.startMs, b = hit.startMs + hit.outMs - hit.inMs;
  const free = ([2, 3, 4] as const).filter((n) => n !== o.lane && !list.some((x) => x.id !== o.id && x.lane === n && x.startMs < end && o.startMs < x.startMs + x.outMs - x.inMs));
  throw fail('overlap', path, `the overlay would cover ${o.startMs}..${end} on lane ${o.lane} and overlap overlay ${hit.id} at ${a}..${b}; end before ${a}, start at or after ${b}${free.length ? `, or use lane ${free.join(' or ')}` : ''}`);
}
const signed = (n: number) => `${n > 0 ? '+' : ''}${n}`;
function noOverlap(items: readonly { id: string; clipId: string; startMs: number; endMs: number }[], at: ReturnType<typeof place>, what: string, skipId?: string) {
  const hit = items.find((x) => x.id !== skipId && x.clipId === at.clip.id && x.startMs < at.endMs && at.startMs < x.endMs);
  if (!hit) return;
  const a = at.offsetMs + hit.startMs - at.clip.inMs, b = at.offsetMs + hit.endMs - at.clip.inMs;
  throw fail('overlap', 'start_ms', `the range overlaps ${what} ${hit.id} at ${a}..${b}; end before ${a}, start at or after ${b}, or change that one first`);
}

const copyFx = (fx: Readonly<EditorAudioFx>): EditorAudioFx => ({ ...fx, ...(fx.comp ? { comp: { ...fx.comp } } : {}) });
/** Drop empty languages (and the empty map) after an edit of the translations themselves. */
function tidyTranslations(p: EditorProject): EditorProject {
  const kept = Object.fromEntries(Object.entries(p.translations ?? {}).filter(([, words]) => Object.keys(words ?? {}).length));
  if (Object.keys(kept).length) return { ...p, translations: kept };
  const { translations: _old, ...rest } = p;
  return rest;
}
const HANDLERS: { [K in CommandOp]: (p: EditorProject, c: Extract<EditorCommand, { op: K }>, env: Env) => Applied } = {
  split_clip(p, c, { mint }) {
    const here = under(p, c.at_ms, 'at_ms');
    if (here.sourceMs - here.clip.inMs < MIN_CLIP_MS || here.clip.outMs - here.sourceMs < MIN_CLIP_MS)
      throw fail('too_close_to_edge', 'at_ms', `at_ms must be between ${here.offsetMs + MIN_CLIP_MS} and ${here.endMs - MIN_CLIP_MS} to split clip ${here.clip.id} (it covers ${here.offsetMs}..${here.endMs}); both parts need ${MIN_CLIP_MS} ms`);
    const makeId: MakeId = (_kind, base, at) => mint(base, `_c${at}`);
    return { project: splitAt(p, c.at_ms, makeId), summary: `${sec(c.at_ms)}에서 클립 분할` };
  },
  ripple_delete(p, c) {
    const total = durationOf(p);
    if (c.start_ms >= c.end_ms) throw fail('invalid_range', 'end_ms', `end_ms must be greater than start_ms (${c.start_ms})`);
    if (c.end_ms > total) throw fail('outside_timeline', 'end_ms', `end_ms must be at most ${total} (the timeline length)`);
    if (c.start_ms === 0 && c.end_ms === total) throw fail('whole_timeline', 'end_ms', 'the range covers the whole timeline; leave some footage or use delete_clips');
    const project = cutRange(p, c.start_ms, c.end_ms);
    if (project === p) throw fail('invalid_result', '', 'the cut would exceed a project limit (500 clips, 5000 captions, 32 graphics); cut at a point that does not divide a graphic or caption');
    return { project, summary: `${sec(c.start_ms)}~${sec(c.end_ms)} 삭제 (${sec(c.end_ms - c.start_ms)} 줄임)` };
  },
  ripple_trim(p, c) {
    const here = under(p, c.at_ms, 'at_ms');
    if (c.at_ms <= here.offsetMs)
      throw fail('nothing_to_trim', 'at_ms', `at_ms is exactly on the start of clip ${here.clip.id}; use a point strictly inside a clip (${here.offsetMs + 1}..${here.endMs - 1}), or delete_clips to remove a whole clip`);
    const [a, b] = c.edge === 'start' ? [here.offsetMs, c.at_ms] : [c.at_ms, here.endMs];
    const project = cutRange(p, a, b);
    if (project === p) throw fail('invalid_result', '', 'the trim could not be applied without breaking a project limit');
    return { project, summary: `클립 ${c.edge === 'start' ? '앞' : '뒤'} ${sec(b - a)} 잘라냄` };
  },
  trim_clip(p, c, { ctx }) {
    const clip = clipOf(p, c.clip_id, 'clip_id');
    if (c.in_ms >= c.out_ms) throw fail('invalid_range', 'out_ms', `out_ms must be greater than in_ms (${c.in_ms})`);
    if (c.out_ms - c.in_ms < MIN_CLIP_MS) throw fail('too_short', 'out_ms', `a clip must last at least ${MIN_CLIP_MS} ms; use out_ms >= ${c.in_ms + MIN_CLIP_MS} or delete_clips`);
    const length = assetLength(ctx, clip.assetId);
    if (length === null && (c.in_ms < clip.inMs || c.out_ms > clip.outMs))
      throw fail('unknown_asset', 'clip_id', `the length of asset ${clip.assetId} is not known here, so clip ${clip.id} can only be shortened within ${clip.inMs}..${clip.outMs}`);
    if (length !== null && c.out_ms > length) throw fail('outside_source', 'out_ms', `out_ms must be at most ${length} (the length of the media)`);
    const project = trimClip(p, clip.id, c.in_ms, c.out_ms, c.out_ms);
    return { project, summary: project === p ? '클립 길이 변경 없음' : `클립 길이 ${sec(clip.outMs - clip.inMs)} → ${sec(c.out_ms - c.in_ms)}` };
  },
  delete_clips(p, c) {
    known(c.clip_ids, p.clips, 'unknown_clip', 'clip_ids');
    return { project: c.clip_ids.reduce(removeClip, p), summary: `클립 ${c.clip_ids.length}개 삭제` };
  },
  move_clip(p, c) {
    clipOf(p, c.clip_id, 'clip_id');
    if (c.to_index >= p.clips.length) throw fail('out_of_range', 'to_index', `to_index must be between 0 and ${p.clips.length - 1}`);
    return { project: moveClip(p, c.clip_id, c.to_index), summary: `클립을 ${c.to_index + 1}번째로 이동` };
  },
  duplicate_clip(p, c, { index, mint }) {
    clipOf(p, c.clip_id, 'clip_id');
    return { project: duplicateClip(p, c.clip_id, (_kind, base) => mint(base, `_d${index}`)), summary: '클립 복제' };
  },
  add_clip(p, c, { ctx, index, mint }) {
    const length = assetLength(ctx, c.asset_id);
    if (length === null) throw fail('unknown_asset', 'asset_id', `asset_id must be one of: ${listed(Object.keys(ctx.assets))}`);
    const inMs = c.in_ms ?? 0, outMs = c.out_ms ?? length;
    if (inMs >= outMs) throw fail('invalid_range', c.out_ms === undefined ? 'in_ms' : 'out_ms', `in_ms (${inMs}) must be less than out_ms (${outMs})`);
    if (outMs > length) throw fail('outside_source', 'out_ms', `out_ms must be at most ${length} (the length of the media)`);
    if (outMs - inMs < MIN_CLIP_MS) throw fail('too_short', 'out_ms', `a clip must last at least ${MIN_CLIP_MS} ms`);
    const at = c.index ?? p.clips.length;
    if (at > p.clips.length) throw fail('out_of_range', 'index', `index must be between 0 and ${p.clips.length}`);
    const clips = [...p.clips];
    clips.splice(at, 0, { id: mint('clip', `_n${index}`), assetId: c.asset_id, inMs, outMs });
    return { project: { ...p, clips }, summary: `클립 추가 (${sec(outMs - inMs)})` };
  },
  set_transform(p, c) {
    const clip = clipOf(p, c.clip_id, 'clip_id');
    const next = withFraming(clip, { zoom: c.zoom, x: c.x, y: c.y });
    return { project: { ...p, clips: p.clips.map((x) => (x === clip ? next : x)) }, summary: c.zoom > FRAMING_MIN_ZOOM ? `화면 ${c.zoom}배 확대` : '화면 확대 해제' };
  },
  set_audio(p, c) {
    const clip = clipOf(p, c.clip_id, 'clip_id');
    const length = clip.outMs - clip.inMs;
    const old = validAudio(clip.audio, length) ? clip.audio : {};
    const audio = {
      gainDb: c.gain_db ?? old.gainDb ?? 0, muted: c.muted ?? old.muted ?? false,
      fadeInMs: c.fade_in_ms ?? old.fadeInMs ?? 0, fadeOutMs: c.fade_out_ms ?? old.fadeOutMs ?? 0,
      clean: c.clean === undefined ? old.clean : c.clean === 'off' ? undefined : c.clean,
      fx: old.fx,
    };
    if (audio.fadeInMs + audio.fadeOutMs > length)
      throw fail('invalid_fades', c.fade_out_ms !== undefined ? 'fade_out_ms' : 'fade_in_ms',
        `fade-in (${audio.fadeInMs}) plus fade-out (${audio.fadeOutMs}) must fit the clip length ${length} ms; shorten one of them`);
    const next = withAudio(clip, audio);
    const parts = [
      ...(c.muted !== undefined ? [c.muted ? '음소거' : '음소거 해제'] : []),
      ...(c.gain_db !== undefined ? [`볼륨 ${c.gain_db > 0 ? '+' : ''}${c.gain_db} dB`] : []),
      ...(c.fade_in_ms !== undefined ? [`페이드 인 ${sec(c.fade_in_ms)}`] : []),
      ...(c.fade_out_ms !== undefined ? [`페이드 아웃 ${sec(c.fade_out_ms)}`] : []),
      ...(c.clean !== undefined ? [`음성 정리 ${{ off: '끔', light: '약하게', strong: '강하게' }[c.clean]}`] : []),
    ];
    return { project: { ...p, clips: p.clips.map((x) => (x === clip ? next : x)) }, summary: `오디오: ${parts.join(' · ')}` };
  },
  add_music(p, c, { ctx, index, mint }) {
    const length = assetLength(ctx, c.asset_id);
    if (length === null) throw fail('unknown_asset', 'asset_id', `asset_id must be one of: ${listed(Object.keys(ctx.assets))}`);
    const list = p.music ?? [];
    if (list.length >= MAX_MUSIC) throw fail('limit', '', `a project holds at most ${MAX_MUSIC} music clips; delete one with delete_music first`);
    const inMs = c.in_ms ?? 0, outMs = c.out_ms ?? length;
    if (inMs >= outMs) throw fail('invalid_range', c.out_ms === undefined ? 'in_ms' : 'out_ms', `in_ms (${inMs}) must be less than out_ms (${outMs})`);
    if (outMs > length) throw fail('outside_source', 'out_ms', `out_ms must be at most ${length} (the length of the media)`);
    if (outMs - inMs < MIN_CLIP_MS) throw fail('too_short', 'out_ms', `music must last at least ${MIN_CLIP_MS} ms`);
    musicStart(p, c.start_ms);
    const music: EditorMusicClip = {
      id: mint('music', `_n${index}`), assetId: c.asset_id, startMs: c.start_ms, inMs, outMs, ...(c.lane === 3 ? { lane: 3 as const } : {}),
      ...(c.gain_db ? { gainDb: c.gain_db } : {}), ...(c.duck ? { duck: true } : {}),
    };
    musicFree(list, music);
    return { project: withMusic(p, [...list, music]), summary: `${sec(c.start_ms)}에 음악 추가 (${sec(outMs - inMs)})` };
  },
  set_music(p, c, { ctx }) {
    const list = p.music ?? [];
    const old = list.find((m) => m.id === c.music_id);
    if (!old) throw fail('unknown_music', 'music_id', `music_id must be one of: ${listed(list.map((m) => m.id))}`);
    const inMs = c.in_ms ?? old.inMs, outMs = c.out_ms ?? old.outMs;
    if (inMs >= outMs) throw fail('invalid_range', c.out_ms === undefined ? 'in_ms' : 'out_ms', `in_ms (${inMs}) must be less than out_ms (${outMs})`);
    if (outMs - inMs < MIN_CLIP_MS) throw fail('too_short', c.out_ms === undefined ? 'in_ms' : 'out_ms', `music must last at least ${MIN_CLIP_MS} ms; use delete_music to remove it`);
    const length = assetLength(ctx, old.assetId);
    if (length === null && (inMs < old.inMs || outMs > old.outMs))
      throw fail('unknown_asset', 'music_id', `the length of asset ${old.assetId} is not known here, so music ${old.id} can only be shortened within ${old.inMs}..${old.outMs}`);
    if (length !== null && outMs > length) throw fail('outside_source', c.out_ms === undefined ? 'in_ms' : 'out_ms', `out_ms must be at most ${length} (the length of the media)`);
    if (c.start_ms !== undefined) musicStart(p, c.start_ms);
    const span = outMs - inMs;
    // Fades named in the command must fit as given; fades that are only inherited are clamped to a shorter length.
    const given = (c.fade_in_ms ?? 0) + (c.fade_out_ms ?? 0);
    const kept = clampFades(c.fade_in_ms ?? old.fadeInMs, c.fade_out_ms ?? old.fadeOutMs, span);
    const fades = c.fade_in_ms !== undefined && c.fade_out_ms === undefined
      ? clampFades(c.fade_in_ms, Math.min(old.fadeOutMs ?? 0, Math.max(0, span - c.fade_in_ms)), span)
      : c.fade_in_ms === undefined && c.fade_out_ms !== undefined
        ? clampFades(Math.min(old.fadeInMs ?? 0, Math.max(0, span - c.fade_out_ms)), c.fade_out_ms, span)
        : kept;
    if (given > span || (c.fade_in_ms ?? 0) > span || (c.fade_out_ms ?? 0) > span)
      throw fail('invalid_fades', c.fade_out_ms !== undefined ? 'fade_out_ms' : 'fade_in_ms',
        `fade-in (${c.fade_in_ms ?? 0}) plus fade-out (${c.fade_out_ms ?? 0}) must fit the music length ${span} ms; shorten one of them`);
    const gain = c.gain_db ?? old.gainDb ?? 0, duck = c.duck ?? old.duck ?? false, lane = c.lane ?? old.lane ?? 2;
    const next: EditorMusicClip = {
      id: old.id, assetId: old.assetId, startMs: c.start_ms ?? old.startMs, inMs, outMs,
      ...(gain ? { gainDb: gain } : {}), ...fades, ...(duck ? { duck: true } : {}), ...(lane === 3 ? { lane: 3 as const } : {}),
    };
    musicFree(list, next);
    const parts = [
      ...(c.start_ms !== undefined ? [`${sec(c.start_ms)}로 이동`] : []),
      ...(c.in_ms !== undefined || c.out_ms !== undefined ? [`길이 ${sec(span)}`] : []),
      ...(c.gain_db !== undefined ? [`볼륨 ${c.gain_db > 0 ? '+' : ''}${c.gain_db} dB`] : []),
      ...(c.fade_in_ms !== undefined ? [`페이드 인 ${sec(c.fade_in_ms)}`] : []),
      ...(c.fade_out_ms !== undefined ? [`페이드 아웃 ${sec(c.fade_out_ms)}`] : []),
      ...(c.duck !== undefined ? [c.duck ? '말소리에 낮춤' : '낮춤 해제'] : []),
      ...(c.lane !== undefined ? [`A${c.lane}`] : []),
    ];
    return { project: withMusic(p, list.map((m) => (m === old ? next : m))), summary: `음악: ${parts.join(' · ')}` };
  },
  delete_music(p, c) {
    const gone = known(c.music_ids, p.music ?? [], 'unknown_music', 'music_ids');
    return { project: withMusic(p, (p.music ?? []).filter((m) => !gone.has(m.id))), summary: `음악 ${gone.size}개 삭제` };
  },
  add_caption(p, c, { index, mint }) {
    const at = place(p, c.start_ms, c.end_ms);
    noOverlap(p.captions, at, 'caption');
    const caption: EditorCaption = { id: mint('caption', `_n${index}`), clipId: at.clip.id, startMs: at.startMs, endMs: at.endMs, text: c.text };
    return { project: { ...p, captions: [...p.captions, caption] }, summary: `${sec(c.start_ms)}에 자막 추가` };
  },
  edit_caption(p, c) {
    const old = p.captions.find((x) => x.id === c.caption_id);
    if (!old) throw fail('unknown_caption', 'caption_id', `caption_id must be one of: ${listed(p.captions.map((x) => x.id))}`);
    let next: EditorCaption = c.text === undefined ? old : { ...old, text: c.text };
    if (c.start_ms !== undefined || c.end_ms !== undefined) {
      const clip = p.clips.find((x) => x.id === old.clipId)!;
      const base = clipStart(p, clip.id) - clip.inMs;
      const at = place(p, c.start_ms ?? base + old.startMs, c.end_ms ?? base + old.endMs);
      noOverlap(p.captions, at, 'caption', old.id);
      next = { ...next, clipId: at.clip.id, startMs: at.startMs, endMs: at.endMs };
      // Word evidence uses original asset time. Never relabel one recording’s evidence as another.
      if (clip.assetId !== at.clip.assetId) delete next.words;
    }
    return { project: { ...p, captions: p.captions.map((x) => (x === old ? next : x)) }, summary: `자막 수정${c.text === undefined ? ' (시간)' : ''}` };
  },
  delete_captions(p, c) {
    const gone = known(c.caption_ids, p.captions, 'unknown_caption', 'caption_ids');
    return { project: { ...p, captions: p.captions.filter((x) => !gone.has(x.id)) }, summary: `자막 ${gone.size}개 삭제` };
  },
  add_graphic(p, c, { index, mint }) {
    const at = place(p, c.start_ms, c.end_ms);
    const graphics = p.graphics ?? [];
    if (graphics.length >= MAX_GRAPHICS) throw fail('limit', '', `a project holds at most ${MAX_GRAPHICS} graphics; delete one with delete_graphics first`);
    noOverlap(graphics.filter((g) => g.kind === c.kind), at, `${c.kind} graphic`);
    const plainGraphic: EditorGraphic = { id: mint('graphic', `_n${index}`), clipId: at.clip.id, kind: c.kind, text: c.text, startMs: at.startMs, endMs: at.endMs };
    // The style is passed through as given; the project validator (editor-motion.ts) decides whether this kind offers it.
    if (c.kind === 'term' ? c.def === undefined : (c.def !== undefined || c.ko !== undefined || c.icon !== undefined || c.display !== undefined))
      throw fail('conflicting_fields', c.kind === 'term' ? 'def' : 'kind', c.kind === 'term' ? 'a term graphic needs def (its short English definition)' : 'def, ko, icon and display belong to kind term only');
    if (c.place !== undefined && !(placesFor(c.kind) as readonly string[]).includes(c.place))
      throw fail('conflicting_fields', 'place', `a ${c.kind} graphic takes place: ${placesFor(c.kind).join(', ')}`);
    const card = c.kind === 'term' ? { def: c.def, ...(c.ko === undefined ? {} : { ko: c.ko }), ...(c.icon === undefined ? {} : { icon: c.icon }), ...(c.place === undefined ? {} : { place: c.place }), ...(c.display === undefined || c.display === 'card' ? {} : { display: c.display }) } : {};
    const placed = c.kind !== 'term' && c.place !== undefined ? { place: c.place } : {};
    const fonted = { ...plainGraphic, ...card, ...placed, ...(c.font === undefined ? {} : { font: c.font }) } as EditorGraphic;
    const graphic = (c.style === undefined ? fonted : { ...fonted, style: c.style }) as EditorGraphic;
    const project = { ...p, graphics: [...graphics, graphic] };
    if (c.style !== undefined && !validateEditorProjectShape(project) && validateEditorProjectShape({ ...p, graphics: [...graphics, fonted] }))
      throw fail('invalid_style', 'style', `style must be one of: ${GRAPHIC_STYLES.join(', ')}; leave it out for the default look`);
    return { project, summary: `${sec(c.start_ms)}에 그래픽 추가 (${c.kind}${c.style === undefined ? '' : ` · ${c.style}`})` };
  },
  delete_graphics(p, c) {
    const gone = known(c.graphic_ids, p.graphics ?? [], 'unknown_graphic', 'graphic_ids');
    return { project: { ...p, graphics: (p.graphics ?? []).filter((x) => !gone.has(x.id)) }, summary: `그래픽 ${gone.size}개 삭제` };
  },
  set_graphic(p, c) {
    const old = (p.graphics ?? []).find((x) => x.id === c.graphic_id);
    if (!old) throw fail('unknown_graphic', 'graphic_id', `graphic_id must be one of: ${listed((p.graphics ?? []).map((x) => x.id))}`);
    const gone = cleared(c, (name) => (c as unknown as Record<string, unknown>)[name] !== undefined);
    if (c.place !== undefined && !(placesFor(old.kind) as readonly string[]).includes(c.place))
      throw fail('conflicting_fields', 'place', `a ${old.kind} graphic takes place: ${placesFor(old.kind).join(', ')}`);
    let next: EditorGraphic = { ...old };
    if (gone.has('place')) delete next.place;
    if (c.place !== undefined) next.place = c.place as EditorGraphic['place'];
    if (c.start_ms !== undefined || c.end_ms !== undefined) {
      const clip = p.clips.find((x) => x.id === old.clipId)!;
      const base = clipStart(p, clip.id) - clip.inMs;
      const at = place(p, c.start_ms ?? base + old.startMs, c.end_ms ?? base + old.endMs);
      noOverlap((p.graphics ?? []).filter((g) => g.kind === old.kind), at, `${old.kind} graphic`, old.id);
      next = { ...next, clipId: at.clip.id, startMs: at.startMs, endMs: at.endMs };
    }
    const parts = [...(c.place !== undefined ? [`위치 ${c.place}`] : []), ...(gone.has('place') ? ['기본 위치'] : []), ...(c.start_ms !== undefined || c.end_ms !== undefined ? ['시간'] : [])];
    return { project: { ...p, graphics: (p.graphics ?? []).map((x) => (x === old ? next : x)) }, summary: `그래픽 수정: ${parts.join(' · ')}` };
  },
  set_marker(p, c, { index, mint }) {
    const list = p.markers ?? [];
    const old = c.marker_id === undefined ? undefined : list.find((m) => m.id === c.marker_id);
    if (c.marker_id !== undefined && !old) throw fail('unknown_marker', 'marker_id', `marker_id must be one of: ${listed(list.map((m) => m.id))}; leave it out to create a marker`);
    const here = under(p, c.at_ms, 'at_ms');
    if (!old && list.length >= MAX_MARKERS) throw fail('limit', '', `a project holds at most ${MAX_MARKERS} markers; delete one with delete_markers first`);
    const marker: EditorMarker = { id: old?.id ?? mint('marker', `_n${index}`), clipId: here.clip.id, atMs: here.sourceMs, label: c.label };
    return { project: withMarkers(p, old ? list.map((m) => (m === old ? marker : m)) : [...list, marker]), summary: `${sec(c.at_ms)}에 마커 ${old ? '이동' : '추가'}` };
  },
  delete_markers(p, c) {
    const gone = known(c.marker_ids, p.markers ?? [], 'unknown_marker', 'marker_ids');
    return { project: withMarkers(p, (p.markers ?? []).filter((m) => !gone.has(m.id))), summary: `마커 ${gone.size}개 삭제` };
  },
  set_audio_fx(p, c) {
    const clip = clipOf(p, c.clip_id, 'clip_id');
    const length = clip.outMs - clip.inMs;
    const old = validAudio(clip.audio, length) ? clip.audio : {};
    const raw = c as unknown as Record<string, number | undefined>;
    const compGiven = keysOf(COMP_FIELDS).filter((k) => raw[k] !== undefined);
    if (c.comp === false && compGiven.length)
      throw fail('conflicting_fields', compGiven[0]!, `comp is false (compressor off) but ${compGiven[0]} sets a compressor value; drop one of them`);
    const gone = cleared(c, (name) => (name === 'comp' ? c.comp === true || compGiven.length > 0 : raw[name] !== undefined));
    const fx: EditorAudioFx = copyFx(c.preset !== undefined ? AUDIO_FX_PRESETS.find((x) => x.id === c.preset)!.fx : old.fx ?? {});
    for (const k of keysOf(FX_FIELDS)) {
      if (gone.has(k)) delete fx[FX_FIELDS[k]];
      else if (raw[k] !== undefined) fx[FX_FIELDS[k]] = raw[k]!;
    }
    if (c.comp === false || gone.has('comp')) delete fx.comp;
    else if (c.comp === true || compGiven.length) {
      const comp: EditorAudioComp = { ...(fx.comp ?? COMP_DEFAULT) };
      for (const k of compGiven) comp[COMP_FIELDS[k]] = raw[k]!;
      fx.comp = comp;
    }
    const next = withAudio(clip, { ...old, fx });
    const count = Object.keys(next.audio?.fx ?? {}).length;
    const preset = c.preset === undefined ? '' : `${AUDIO_FX_PRESETS.find((x) => x.id === c.preset)!.title} · `;
    return { project: { ...p, clips: p.clips.map((x) => (x === clip ? next : x)) }, summary: `오디오 효과: ${preset}${count ? `${count}개 적용` : '모두 끔'}` };
  },
  set_master(p, c) {
    const gone = cleared(c, (name) => (c as unknown as Record<string, unknown>)[name] !== undefined);
    const old = p.master ?? {};
    const oldGeq = old.geq, bands = c.geq_bands ?? oldGeq?.bands;
    const geq = gone.has('geq') || !bands ? null : clampGeq({ bands, bypass: c.geq_bypass ?? oldGeq?.bypass });
    const master: EditorMaster = {
      ...(geq ? { geq } : {}),
      ...(gone.has('limiter_db') ? {} : c.limiter_db !== undefined ? { limiterDb: c.limiter_db } : old.limiterDb !== undefined ? { limiterDb: old.limiterDb } : {}),
      ...(gone.has('width_pct') ? {} : c.width_pct !== undefined ? { widthPct: c.width_pct } : old.widthPct !== undefined ? { widthPct: old.widthPct } : {}),
    };
    const parts = [
      ...(c.limiter_db !== undefined ? [`리미터 ${c.limiter_db} dB`] : []), ...(c.width_pct !== undefined ? [`스테레오 폭 ${c.width_pct}%`] : []),
      ...(gone.has('limiter_db') ? ['리미터 끔'] : []), ...(gone.has('width_pct') ? ['스테레오 폭 기본값'] : []),
      ...(c.geq_bands !== undefined ? ['32밴드 EQ'] : []), ...(c.geq_bypass !== undefined ? [c.geq_bypass ? 'EQ 바이패스' : 'EQ 켬'] : []), ...(gone.has('geq') ? ['EQ 평탄'] : []),
    ];
    return { project: withMaster(p, master), summary: `마스터: ${parts.join(' · ') || '변경 없음'}` };
  },
  set_grade(p, c) {
    const clip = clipOf(p, c.clip_id, 'clip_id');
    const old: EditorGrade = validGrade(clip.grade) ? clip.grade : {};
    const grade: EditorGrade = { ...old };
    for (const k of GRADE_KEYS) if (c[k] !== undefined) grade[k] = c[k];
    const names = { exposure: '노출', contrast: '대비', saturation: '채도', temperature: '색온도', tint: '틴트', lift: '리프트' } as const;
    const parts = GRADE_KEYS.flatMap((k) => (c[k] === undefined ? [] : [`${names[k]} ${signed(c[k]!)}`]));
    const next = withGrade(clip, grade);
    return { project: { ...p, clips: p.clips.map((x) => (x === clip ? next : x)) }, summary: `색 보정: ${parts.join(' · ')}` };
  },
  set_look(p, c) {
    const clip = clipOf(p, c.clip_id, 'clip_id');
    const next = withLook(clip, c.look === 'none' ? null : c.look);
    return { project: { ...p, clips: p.clips.map((x) => (x === clip ? next : x)) }, summary: c.look === 'none' ? '룩 해제' : `룩: ${LOOKS.find((l) => l.id === c.look)!.title}` };
  },
  set_video_fade(p, c) {
    const clip = clipOf(p, c.clip_id, 'clip_id');
    const length = clip.outMs - clip.inMs;
    const old = validVideoFade(clip.videoFade, length) ? clip.videoFade : {};
    const inMs = c.fade_in_ms ?? old.inMs ?? 0, outMs = c.fade_out_ms ?? old.outMs ?? 0;
    if (inMs + outMs > length)
      throw fail('invalid_fades', c.fade_out_ms !== undefined ? 'fade_out_ms' : 'fade_in_ms', `fade-in (${inMs}) plus fade-out (${outMs}) must fit the clip length ${length} ms; shorten one of them`);
    const next = withVideoFade(clip, { inMs, outMs });
    const parts = [...(c.fade_in_ms !== undefined ? [`인 ${sec(c.fade_in_ms)}`] : []), ...(c.fade_out_ms !== undefined ? [`아웃 ${sec(c.fade_out_ms)}`] : [])];
    return { project: { ...p, clips: p.clips.map((x) => (x === clip ? next : x)) }, summary: `화면 페이드: ${parts.join(' · ')}` };
  },
  add_overlay(p, c, { ctx, index, mint }) {
    const length = assetLength(ctx, c.asset_id);
    if (length === null) throw fail('unknown_asset', 'asset_id', `asset_id must be one of: ${listed(Object.keys(ctx.assets))}`);
    const list = p.overlays ?? [];
    if (list.length >= MAX_OVERLAYS) throw fail('limit', '', `a project holds at most ${MAX_OVERLAYS} overlays; delete one with delete_overlays first`);
    const inMs = c.in_ms ?? 0, outMs = c.out_ms ?? length;
    if (inMs >= outMs) throw fail('invalid_range', c.out_ms === undefined ? 'in_ms' : 'out_ms', `in_ms (${inMs}) must be less than out_ms (${outMs})`);
    if (outMs > length) throw fail('outside_source', 'out_ms', `out_ms must be at most ${length} (the length of the media)`);
    if (outMs - inMs < MIN_CLIP_MS) throw fail('too_short', 'out_ms', `an overlay must last at least ${MIN_CLIP_MS} ms`);
    musicStart(p, c.start_ms);
    if (c.fit !== undefined) {
      const box = (['x', 'y', 'scale'] as const).find((k) => c[k] !== undefined);
      if (box) throw fail('conflicting_fields', box, `fit ${c.fit} places the clip full frame; leave out ${box} or leave out fit for a free box`);
    }
    const overlay: EditorOverlay = {
      id: mint('overlay', `_n${index}`), assetId: c.asset_id, lane: c.lane, startMs: c.start_ms, inMs, outMs,
      x: c.fit ? 0.5 : c.x ?? 0.5, y: c.fit ? 0.5 : c.y ?? 0.5, scale: c.fit ? 1 : c.scale ?? 0.35,
      ...(c.opacity !== undefined && c.opacity !== 1 ? { opacity: c.opacity } : {}), ...(c.muted ? { muted: true } : {}), ...(c.fit ? { fit: c.fit } : {}),
    };
    overlayFree(list, overlay, 'start_ms');
    return { project: withOverlays(p, [...list, overlay]), summary: `${sec(c.start_ms)}에 오버레이 추가 (V${c.lane}, ${sec(outMs - inMs)}${c.fit ? ', 전체 화면' : ''})` };
  },
  set_overlay(p, c, { ctx }) {
    const list = p.overlays ?? [];
    const old = list.find((o) => o.id === c.overlay_id);
    if (!old) throw fail('unknown_overlay', 'overlay_id', `overlay_id must be one of: ${listed(list.map((o) => o.id))}`);
    const inMs = c.in_ms ?? old.inMs, outMs = c.out_ms ?? old.outMs;
    if (inMs >= outMs) throw fail('invalid_range', c.out_ms === undefined ? 'in_ms' : 'out_ms', `in_ms (${inMs}) must be less than out_ms (${outMs})`);
    if (outMs - inMs < MIN_CLIP_MS) throw fail('too_short', c.out_ms === undefined ? 'in_ms' : 'out_ms', `an overlay must last at least ${MIN_CLIP_MS} ms; use delete_overlays to remove it`);
    const length = assetLength(ctx, old.assetId);
    if (length === null && (inMs < old.inMs || outMs > old.outMs))
      throw fail('unknown_asset', 'overlay_id', `the length of asset ${old.assetId} is not known here, so overlay ${old.id} can only be shortened within ${old.inMs}..${old.outMs}`);
    if (length !== null && outMs > length) throw fail('outside_source', c.out_ms === undefined ? 'in_ms' : 'out_ms', `out_ms must be at most ${length} (the length of the media)`);
    if (c.start_ms !== undefined) musicStart(p, c.start_ms);
    const span = outMs - inMs;
    // Fades named in the command must fit as given; a fade that is only inherited is clamped to what is left.
    if ((c.fade_in_ms ?? 0) + (c.fade_out_ms ?? 0) > span)
      throw fail('invalid_fades', c.fade_out_ms !== undefined ? 'fade_out_ms' : 'fade_in_ms', `fade-in (${c.fade_in_ms ?? 0}) plus fade-out (${c.fade_out_ms ?? 0}) must fit the overlay length ${span} ms; shorten one of them`);
    const fades = c.fade_in_ms === undefined && c.fade_out_ms !== undefined
      ? clampFades(Math.min(old.fadeInMs ?? 0, span - c.fade_out_ms), c.fade_out_ms, span)
      : clampFades(c.fade_in_ms ?? old.fadeInMs, c.fade_out_ms ?? old.fadeOutMs, span);
    const opacity = c.opacity ?? old.opacity ?? 1, muted = c.muted ?? old.muted ?? false;
    const boxKey = (['x', 'y', 'scale'] as const).find((k) => c[k] !== undefined);
    if (boxKey && (c.fit === 'contain' || c.fit === 'cover')) throw fail('conflicting_fields', boxKey, `fit ${c.fit} places the clip full frame; leave out ${boxKey}, or send fit "none" with it`);
    // A full-frame fit resets the box to the centre; a box field (or fit none) turns full frame off.
    const fit = c.fit === 'contain' || c.fit === 'cover' ? c.fit : c.fit === 'none' || boxKey ? undefined : old.fit;
    const full = c.fit === 'contain' || c.fit === 'cover';
    const next: EditorOverlay = {
      id: old.id, assetId: old.assetId, lane: c.lane ?? old.lane, startMs: c.start_ms ?? old.startMs, inMs, outMs,
      x: full ? 0.5 : c.x ?? old.x, y: full ? 0.5 : c.y ?? old.y, scale: full ? 1 : c.scale ?? old.scale,
      ...(opacity !== 1 ? { opacity } : {}), ...fades, ...(muted ? { muted: true } : {}), ...(fit ? { fit } : {}),
    };
    overlayFree(list, next, c.start_ms !== undefined || c.lane === undefined ? 'start_ms' : 'lane');
    const parts = [
      ...(c.lane !== undefined ? [`V${c.lane}`] : []), ...(c.start_ms !== undefined ? [`${sec(c.start_ms)}로 이동`] : []),
      ...(c.in_ms !== undefined || c.out_ms !== undefined ? [`길이 ${sec(span)}`] : []),
      ...(c.x !== undefined || c.y !== undefined ? ['위치'] : []), ...(c.scale !== undefined ? [`크기 ${Math.round(c.scale * 100)}%`] : []),
      ...(c.opacity !== undefined ? [`불투명도 ${Math.round(c.opacity * 100)}%`] : []),
      ...(c.fade_in_ms !== undefined ? [`페이드 인 ${sec(c.fade_in_ms)}`] : []), ...(c.fade_out_ms !== undefined ? [`페이드 아웃 ${sec(c.fade_out_ms)}`] : []),
      ...(c.muted !== undefined ? [c.muted ? '음소거' : '음소거 해제'] : []),
      ...(c.fit !== undefined ? [c.fit === 'none' ? '화면 속 화면' : `전체 화면 (${c.fit})`] : []),
    ];
    return { project: withOverlays(p, list.map((o) => (o === old ? next : o))), summary: `오버레이: ${parts.join(' · ')}` };
  },
  split_overlay(p, c, { mint }) {
    const list = p.overlays ?? [];
    const old = list.find((o) => o.id === c.overlay_id);
    if (!old) throw fail('unknown_overlay', 'overlay_id', `overlay_id must be one of: ${listed(list.map((o) => o.id))}`);
    if (list.length >= MAX_OVERLAYS) throw fail('limit', '', `a project holds at most ${MAX_OVERLAYS} overlays; delete one with delete_overlays first`);
    const end = old.startMs + old.outMs - old.inMs;
    if (c.at_ms - old.startMs < MIN_CLIP_MS || end - c.at_ms < MIN_CLIP_MS)
      throw fail('too_close_to_edge', 'at_ms', `at_ms must be inside ${old.id} at least ${MIN_CLIP_MS} ms from both edges: ${old.startMs + MIN_CLIP_MS}..${end - MIN_CLIP_MS}`);
    const cut = old.inMs + c.at_ms - old.startMs;
    const { fadeInMs, fadeOutMs, ...rest } = old;
    const head: EditorOverlay = { ...rest, outMs: cut, ...(fadeInMs ? clampFades(fadeInMs, 0, cut - old.inMs) : {}) };
    const tail: EditorOverlay = { ...rest, id: mint(old.id, `_c${cut}`), startMs: c.at_ms, inMs: cut, ...(fadeOutMs ? clampFades(0, fadeOutMs, old.outMs - cut) : {}) };
    const next = list.flatMap((o) => (o === old ? [head, tail] : [o]));
    return { project: withOverlays(p, next), summary: `V${old.lane} 클립 분할 (${sec(c.at_ms)})` };
  },
  duplicate_overlay(p, c, { index, mint }) {
    const list = p.overlays ?? [];
    const old = list.find((o) => o.id === c.overlay_id);
    if (!old) throw fail('unknown_overlay', 'overlay_id', `overlay_id must be one of: ${listed(list.map((o) => o.id))}`);
    if (list.length >= MAX_OVERLAYS) throw fail('limit', '', `a project holds at most ${MAX_OVERLAYS} overlays; delete one with delete_overlays first`);
    const start = c.start_ms ?? old.startMs + old.outMs - old.inMs;
    if (start >= durationOf(p)) throw fail('outside_timeline', 'start_ms', `the copy would start at ${start}, at or after the end of the timeline (${durationOf(p)} ms); give start_ms`);
    const copy: EditorOverlay = { ...old, id: mint(old.id, `_d${index}`), lane: c.lane ?? old.lane, startMs: start };
    overlayFree(list, copy, c.start_ms === undefined && c.lane !== undefined ? 'lane' : 'start_ms');
    return { project: withOverlays(p, [...list, copy]), summary: `V${copy.lane} 클립 복제 (${sec(start)})` };
  },
  set_track(p, c) {
    const video = isVideoTrack(c.track), allowed: readonly string[] = video ? VIDEO_TRACK_FLAGS : AUDIO_TRACK_FLAGS;
    for (const k of ['hidden', 'locked', 'muted', 'solo'] as const)
      if (c[k] !== undefined && !allowed.includes(k)) throw fail('out_of_range', k, `${c.track} is ${video ? 'a video' : 'an audio'} track and takes only ${allowed.join(', ')}`);
    const old = trackState(p, c.track);
    const next = { hidden: c.hidden ?? !!old.hidden, locked: c.locked ?? !!old.locked, muted: c.muted ?? !!old.muted, solo: c.solo ?? !!old.solo };
    const parts = [
      ...(c.hidden !== undefined ? [c.hidden ? '숨김' : '보임'] : []), ...(c.locked !== undefined ? [c.locked ? '잠금' : '잠금 해제'] : []),
      ...(c.muted !== undefined ? [c.muted ? '음소거' : '음소거 해제'] : []), ...(c.solo !== undefined ? [c.solo ? '솔로' : '솔로 해제'] : []),
    ];
    return { project: withTrack(p, c.track, next), summary: `${c.track}: ${parts.join(' · ')}` };
  },
  delete_overlays(p, c) {
    const gone = known(c.overlay_ids, p.overlays ?? [], 'unknown_overlay', 'overlay_ids');
    return { project: withOverlays(p, (p.overlays ?? []).filter((o) => !gone.has(o.id))), summary: `오버레이 ${gone.size}개 삭제` };
  },
  set_caption_style(p, c) {
    const raw = c as unknown as Record<string, unknown>;
    const gone = cleared(c, (name) => raw[name] !== undefined);
    const old = validCaptionStyle(p.captionStyle) ? p.captionStyle : { preset: CAPTION_DEFAULT_PRESET };
    const style: Record<string, unknown> = c.preset !== undefined ? { preset: c.preset } : { ...old };
    for (const k of keysOf(STYLE_FIELDS)) {
      if (gone.has(k)) delete style[STYLE_FIELDS[k]];
      else if (raw[k] !== undefined) style[STYLE_FIELDS[k]] = raw[k];
    }
    const next = activeCaptionStyle(style);
    const { captionStyle: _old, ...rest } = p;
    const title = CAPTION_PRESETS.find((x) => x.id === style.preset)!.title;
    const overrides = Object.keys(style).length - 1;
    return { project: next ? { ...p, captionStyle: next } : (rest as EditorProject), summary: `자막 스타일: ${title}${overrides ? ` · 조정 ${overrides}개` : ''}` };
  },
  set_translations(p, c) {
    const ids = new Set(p.captions.map((x) => x.id));
    c.entries.forEach((e, i) => {
      if (!ids.has(e.caption_id)) throw fail('unknown_caption', `entries[${i}].caption_id`, `entries[${i}].caption_id must be one of: ${listed([...ids])}`);
    });
    const all = { ...(p.translations ?? {}) } as Record<string, Record<string, string>>;
    const words = { ...(all[c.lang] ?? {}) };
    let removed = 0;
    for (const e of c.entries) {
      if (e.text) words[e.caption_id] = e.text;
      else if (Object.hasOwn(words, e.caption_id)) {
        delete words[e.caption_id];
        removed++;
      }
    }
    all[c.lang] = words;
    const saved = c.entries.filter((e) => e.text).length;
    return { project: tidyTranslations({ ...p, translations: all }), summary: `번역 (${c.lang}): ${saved}개 저장${removed ? ` · ${removed}개 삭제` : ''}` };
  },
  set_caption_lang(p, c) {
    const { captionLang: _old, ...rest } = p;
    return { project: c.lang === 'original' ? (rest as EditorProject) : { ...p, captionLang: c.lang }, summary: c.lang === 'original' ? '자막 언어: 원문' : `자막 언어: ${c.lang}` };
  },
  set_style(p, c) {
    const raw = c as unknown as Record<string, unknown>;
    const gone = cleared(c, (name) => raw[name] !== undefined);
    const style = { ...(p.style ?? {}) } as Record<string, unknown>;
    for (const k of keysOf(PROFILE_FIELDS)) {
      if (gone.has(k)) delete style[PROFILE_FIELDS[k]];
      else if (raw[k] !== undefined) style[PROFILE_FIELDS[k]] = raw[k];
    }
    const ordered = Object.fromEntries(Object.values(PROFILE_FIELDS).flatMap((k) => (style[k] === undefined ? [] : [[k, style[k]]]))) as EditorStyleProfile;
    const { style: _old, ...rest } = p;
    const parts = [
      ...(c.graphics !== undefined ? [`그래픽 ${c.graphics.length}종`] : []), ...(c.graphic_style !== undefined ? [`모양 ${c.graphic_style}`] : []),
      ...(c.edit !== undefined ? [`편집 스타일 ${c.edit.length}개`] : []), ...(c.density !== undefined ? [`밀도 ${c.density}`] : []),
      ...(gone.size ? [`기본값 ${gone.size}개`] : []),
    ];
    return { project: Object.keys(ordered).length ? { ...p, style: ordered } : (rest as EditorProject), summary: `스타일 프로필: ${parts.join(' · ') || '변경 없음'}` };
  },
  set_sequence(p, c) {
    const { loudness: _old, ...rest } = p;
    const loud: EditorProject = c.loudness_lufs === undefined ? p : c.loudness_lufs === null ? rest : { ...p, loudness: { targetLufs: c.loudness_lufs } };
    const { motion: _m, ...still } = loud;
    const base: EditorProject = c.motion === undefined ? loud : c.motion === 'off' ? still : { ...loud, motion: c.motion };
    const project: EditorProject = {
      ...base,
      ...(c.title !== undefined ? { title: c.title } : {}), ...(c.aspect !== undefined ? { aspect: c.aspect } : {}), ...(c.muted !== undefined ? { muted: c.muted } : {}),
    };
    const parts = [
      ...(c.title !== undefined ? ['제목'] : []), ...(c.aspect !== undefined ? [`화면 비율 ${c.aspect}`] : []),
      ...(c.muted !== undefined ? [c.muted ? '전체 음소거' : '전체 음소거 해제'] : []),
      ...(c.loudness_lufs !== undefined ? [c.loudness_lufs === null ? '음량 맞춤 끔' : `음량 맞춤 ${c.loudness_lufs} LUFS`] : []),
      ...(c.motion !== undefined ? [c.motion === 'off' ? '모션 기본' : `모션 ${c.motion}`] : []),
    ];
    return { project, summary: `시퀀스 설정: ${parts.join(' · ')}` };
  },
};

/** Validate and apply a batch of commands, all or nothing. See the file header for the guarantees. */
export function applyCommands(project: EditorProject, commands: readonly unknown[], ctx: CommandContext): CommandResult {
  const batch = (code: CommandErrorCode, hint: string): CommandResult => ({ ok: false, error: { index: -1, op: '', code, path: '', hint } });
  if (!Array.isArray(commands)) return batch('not_array', 'commands must be an array of command objects');
  if (commands.length > MAX_COMMANDS) return batch('too_many_commands', `send at most ${MAX_COMMANDS} commands per batch (got ${commands.length}); split the work into several batches`);
  if (!validateEditorProjectShape(project)) return batch('invalid_project', 'the project is not a valid version-1 Cutroom project; reload it with get_project');
  const env = { assets: plain(ctx) && plain(ctx.assets) ? (ctx.assets as CommandContext['assets']) : {}, allow: plain(ctx) && Array.isArray(ctx.allow) ? (ctx.allow as CommandOp[]) : undefined };
  let p = project;
  const created: { index: number; ids: string[] }[] = [];
  const summary: string[] = [];
  for (const [index, raw] of commands.entries()) {
    try {
      const command = parse(raw, env.allow);
      lockCheck(p, command);
      const run = HANDLERS[command.op] as (p: EditorProject, c: EditorCommand, env: Env) => Applied;
      const done = run(p, command, { ctx: { assets: env.assets }, index, mint: minter(p) });
      if (done.project !== p) {
        if (!validateEditorProjectShape(done.project))
          throw fail('invalid_result', '', 'the result would not be a valid project (limits: 500 clips, 5000 captions, 32 graphics, 200 markers, 32 music clips, 64 overlays, 24 hours); make a smaller change');
        const before = new Set(allIds(p));
        const ids = allIds(done.project).filter((id) => !before.has(id));
        if (ids.length) created.push({ index, ids });
        // Translation entries follow their caption: whatever a command removed takes its entries along.
        p = carryTranslations(done.project);
      }
      summary.push(done.summary);
    } catch (e) {
      if (!(e instanceof Fail)) throw e;
      const op = plain(raw) && typeof raw.op === 'string' ? raw.op.slice(0, 40) : '';
      return { ok: false, error: { index, op, code: e.code, path: e.path, hint: e.hint } };
    }
  }
  return { ok: true, project: p, created, summary };
}
