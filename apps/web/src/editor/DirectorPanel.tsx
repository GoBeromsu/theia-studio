import { useEffect, useRef, useState } from 'react';
import { Captions, Check, CircleAlert, Image as ImageIcon, Lightbulb, LoaderCircle, RotateCw, SlidersHorizontal, Square, X } from 'lucide-react';
import { durationOf, validCaptionLang, validStyleProfile, validateEditorProjectShape, type CaptionLang, type EditorProject, type EditorTranslations } from '../../../../contracts/editor.ts';
import { api, errorText } from '../lib/api.ts';
import { validAudio, validMaster } from '../../../../contracts/editor-audio.ts';
import { validCaptionStyle } from '../../../../contracts/editor-captions.ts';
import { validGrade, validLook, validVideoFade } from '../../../../contracts/editor-grade.ts';
import { validFraming, type EditorFraming } from '../../../../contracts/editor-framing.ts';
import { shortTime } from './model.ts';
import './dock.css';
import './director.css';
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger, Field, IconButton, Popover, PopoverContent, PopoverTrigger, Segmented, Select, Textarea, Tip, cn } from './ui/index.ts';

/* Subscription director (cloud CLI subscription, not the local planner). The panel only talks to
 * /api/editor/director/*. Nothing is sent until the owner presses the start button; status polling exists only for a job
 * this tab started and stops on 중지, project switch or unmount. It is never resumed on open. */

export type DirectorProvider = { id: string; label: string; available: boolean; detail: string };
export type DirectorStatus = { providers: DirectorProvider[]; recommended: string | null };
export type DirectorJobStatus = 'queued' | 'analyzing' | 'planning' | 'ready' | 'failed' | 'cancelled';
/** `role` is the Korean label of the specialist that produced it ("컷"); absent for the whole-edit director. */
/** Changes of one agent in a crew proposal; `error` = that agent failed (its hint), nothing of it was merged. */
export type ChangeGroup = { title: string; color?: string; lines: string[]; error?: string };
export type DirectorProposal = { project: EditorProject; summary: string; details: string[]; engine: string; role?: string; groups?: ChangeGroup[] };
export type DirectorJob = {
  id: string;
  status: DirectorJobStatus;
  message?: string;
  proposal?: DirectorProposal;
  error?: string;
};
export type DirectorMode = 'create' | 'preview';
export type DirectorRequest = {
  project: EditorProject;
  provider?: string;
  instruction: string;
  shareText: boolean;
  shareFrames: boolean;
  consent: true;
  /** Only present when a specialist is asked; the whole-edit request stays exactly as before. */
  role?: DirectorRoleId;
};

/* Specialist roster. The list comes from GET /editor/director/roles; when that route is missing or fails the pane
 * shows only the whole-edit director, exactly as before, with no error. */
export const ROLE_IDS = ['cut', 'audio', 'caption', 'motion', 'color', 'translate'] as const;
export type DirectorRoleId = (typeof ROLE_IDS)[number];
export type RoleChoice = 'all' | DirectorRoleId;
export type DirectorRole = {
  id: DirectorRoleId;
  title: string;
  description: string;
  needsText: boolean;
  usesFrames: boolean;
  ops: string[];
};
type Preset = { id: string; label: string; text: string };
type RoleCopy = { label: string; scope: string; sends: string; presets: readonly Preset[] };
export const ROLE_COPY: Record<DirectorRoleId, RoleCopy> = {
  cut: {
    label: '컷',
    scope: '무음과 늘어지는 구간을 잘라 냅니다. 자막·소리는 바꾸지 않습니다.',
    sends: '무음 구간, 음량·장면 변화 수치',
    presets: [
      { id: 'cut-silence', label: '무음 정리', text: '1초 넘는 무음과 머뭇거리는 구간을 잘라 주세요. 말하는 도중은 자르지 마세요.' },
      { id: 'cut-retake', label: '반복 제거', text: '같은 말을 다시 하는 구간은 마지막에 제대로 말한 쪽만 남기고 잘라 주세요.' },
      { id: 'cut-short', label: '절반으로', text: '전체 길이를 절반 정도로 줄여 주세요. 핵심 설명과 결과가 보이는 장면은 남겨 주세요.' },
    ],
  },
  audio: {
    label: '음성',
    scope: '클립별 음량, 음소거, 페이드를 맞춥니다. 컷과 자막은 바꾸지 않습니다.',
    sends: '클립별 음량 수치, 무음 구간',
    presets: [
      { id: 'audio-level', label: '음량 맞추기', text: '클립마다 다른 말소리 크기를 비슷하게 맞춰 주세요. 피크가 넘치지 않게 해 주세요.' },
      { id: 'audio-fade', label: '페이드', text: '클립이 시작하고 끝날 때 소리가 툭 끊기지 않게 짧은 페이드를 넣어 주세요.' },
      { id: 'audio-quiet', label: '작은 소리 키우기', text: '소리가 유난히 작은 클립만 다른 클립과 비슷한 크기로 키워 주세요.' },
    ],
  },
  caption: {
    label: '자막',
    scope: '자막의 시간과 글자를 다듬습니다. 컷과 소리는 바꾸지 않습니다.',
    sends: '',
    presets: [
      { id: 'caption-timing', label: '타이밍 맞추기', text: '자막이 너무 빨리 사라지거나 서로 겹치는 곳의 시작·끝 시간을 고쳐 주세요.' },
      { id: 'caption-split', label: '짧게 나누기', text: '한 번에 읽기 긴 자막은 뜻이 끊기지 않는 곳에서 둘로 나눠 주세요.' },
      { id: 'caption-typo', label: '오탈자 고치기', text: '오탈자와 띄어쓰기만 고쳐 주세요. 말한 내용은 바꾸지 마세요.' },
    ],
  },
  motion: {
    label: '모션',
    scope: '화면 확대와 제목·강조 그래픽을 넣습니다. 컷과 소리는 바꾸지 않습니다.',
    sends: '장면 변화·음량 수치',
    presets: [
      { id: 'motion-title', label: '제목 넣기', text: '시작 부분에 영상 주제를 알리는 제목 그래픽을 하나 넣어 주세요. 글자는 영어로 써 주세요.' },
      { id: 'motion-zoom', label: '화면 확대', text: '화면의 움직임이 작은 구간은 조금 확대해 주세요. 확대는 세 군데를 넘기지 마세요.' },
      { id: 'motion-callout', label: '강조 문구', text: '핵심 단계마다 짧은 영어 강조 문구를 넣어 주세요. 세 개를 넘기지 마세요.' },
    ],
  },
  color: {
    label: '색',
    scope: '클립별 노출, 색감, 룩과 화면 페이드를 맞춥니다. 컷과 소리는 바꾸지 않습니다.',
    sends: '클립별 밝기·채도 수치',
    presets: [
      { id: 'color-match', label: '클립 맞추기', text: '클립마다 다른 밝기와 색온도를 비슷하게 맞춰 주세요. 과하게 보정하지 마세요.' },
      { id: 'color-look', label: '룩 입히기', text: '전체에 차분한 룩 하나를 고르고, 너무 어두운 클립만 노출을 조금 올려 주세요.' },
      { id: 'color-fade', label: '화면 페이드', text: '첫 클립은 검은 화면에서 밝아지고 마지막 클립은 어두워지며 끝나게 해 주세요.' },
    ],
  },
  translate: {
    label: '번역',
    scope: '자막을 고른 언어로 옮깁니다. 원문과 시간은 바꾸지 않습니다.',
    sends: '자막 글자',
    presets: [
      { id: 'translate-natural', label: '자연스럽게', text: '자막을 자연스러운 구어체로 번역해 주세요. 숫자와 이름, 제품명은 그대로 두세요.' },
      { id: 'translate-short', label: '짧게', text: '한 줄에 읽기 쉽게 짧게 번역해 주세요. 뜻이 바뀌지 않게 해 주세요.' },
    ],
  },
};
const ALL_LABEL = '전체';
export const roleLabel = (id: RoleChoice) => (id === 'all' ? ALL_LABEL : ROLE_COPY[id].label);
const line = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
/** Accepts the bare array or `{ roles: [...] }`; unknown ids, duplicates and malformed rows are dropped. */
export function parseRoles(v: unknown): DirectorRole[] {
  const list = Array.isArray(v) ? v : Array.isArray((v as { roles?: unknown } | null)?.roles) ? (v as { roles: unknown[] }).roles : [];
  const found = new Map<DirectorRoleId, DirectorRole>();
  for (const x of list) {
    if (typeof x !== 'object' || x === null) continue;
    const o = x as Record<string, unknown>;
    const id = ROLE_IDS.find((r) => r === o.id);
    if (!id || found.has(id)) continue;
    found.set(id, {
      id,
      title: line(o.title, 40) || ROLE_COPY[id].label,
      description: line(o.description, 160) || ROLE_COPY[id].scope,
      needsText: o.needsText === true || id === 'caption' || id === 'translate',
      usesFrames: o.usesFrames === true,
      ops: Array.isArray(o.ops) ? o.ops.filter((s): s is string => typeof s === 'string') : [],
    });
  }
  return ROLE_IDS.flatMap((id) => found.get(id) ?? []);
}

export const MAX_SHARED_FRAMES = 8;
export const BRIEF_PRESETS = [
  { id: 'screen', label: '화면 튜토리얼', text: '화면 녹화 튜토리얼이에요. 긴 침묵과 군더더기 말, 반복되는 실수는 줄이고 설명 흐름과 핵심 단계는 그대로 유지해 주세요.' },
  { id: 'opener', label: '카메라 오프너', text: '카메라를 보고 말하는 오프닝이에요. 첫 몇 초의 머뭇거림과 NG를 정리해 바로 핵심 인사로 시작하게 해 주세요.' },
  { id: 'vertical', label: '세로 하이라이트', text: '가장 흥미로운 30초 안팎의 구간만 골라 하이라이트로 만들어 주세요. 화면 비율이나 구도는 바꾸지 말고 컷 구성만 제안해 주세요.' },
] as const;
export const DEFAULT_BRIEF =
  '처음 몇 초 안에 핵심이 보이도록 흐름을 다듬어 주세요. 긴 쉼과 반복되는 구간은 줄이고, 중요한 장면과 기존 자막 타이밍은 살려 주세요. 화면에 넣는 제목·그래픽 글자는 영어로 써 주세요.';
/** Placeholder title the provider sees: the real project title (often a filename) is never sent. */
export const NEUTRAL_TITLE = '편집 프로젝트';
const TERMINAL: DirectorJobStatus[] = ['ready', 'failed', 'cancelled'];
export const isTerminal = (s: DirectorJobStatus) => TERMINAL.includes(s);
export const statusLabel: Record<DirectorJobStatus, string> = {
  queued: '차례를 기다리는 중',
  analyzing: '영상 구조를 살펴보는 중',
  planning: '편집안을 쓰는 중',
  ready: '편집안 완성',
  failed: '실패',
  cancelled: '중지됨',
};

/** Stable placeholder sent instead of private caption/graphic text: `[C1]`, `[G1]` (1-based, document order). They
 * pass the shape validator and let restoreFromDirector put the exact original words back, even on split/duplicated
 * cues that received new ids. */
export const captionMarker = (i: number) => `[C${i + 1}]`;
export const graphicMarker = (i: number) => `[G${i + 1}]`;
const MARKER = /^\[(C|G)(\d{1,5})\]$/;
/** Numbers-only by default: title neutralised, caption text replaced by markers unless the owner opted in for this run.
 * Clip/caption ids, asset ids and ms timings are kept so the proposal can reference them. No paths or names exist in
 * EditorProject apart from the title, which is always replaced. */
/** Optional per-clip crop: only an in-contract framing is forwarded so the proposal still validates on return. */
const framingOf = (c: unknown): { framing: EditorFraming } | Record<string, never> => {
  const f = (c as { framing?: unknown } | null)?.framing;
  return validFraming(f) ? { framing: { zoom: f.zoom, x: f.x, y: f.y } } : {};
};
/** Optional per-clip gain/mute/fades: numbers only, forwarded when in contract so a specialist edits the real state. */
const audioOf = (c: { audio?: unknown; inMs: number; outMs: number }) =>
  validAudio(c.audio, c.outMs - c.inMs) ? { audio: { ...c.audio } } : {};
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const some = <T extends object>(key: string, o: T) => (Object.keys(o).length ? { [key]: o } : {});
/** Colour: grade numbers, a look id from the contract list, fade lengths. Rebuilt field by field, never spread. */
const pictureOf = (c: { grade?: unknown; look?: unknown; videoFade?: unknown; inMs: number; outMs: number }) => {
  const g = c.grade, f = c.videoFade;
  return {
    ...(validGrade(g) ? { grade: { exposure: g.exposure, contrast: g.contrast, saturation: g.saturation, temperature: g.temperature, tint: g.tint, lift: g.lift } } : {}),
    ...(validLook(c.look) ? { look: c.look } : {}),
    ...(validVideoFade(f, c.outMs - c.inMs) ? some('videoFade', { ...(num(f.inMs) ? { inMs: f.inMs } : {}), ...(num(f.outMs) ? { outMs: f.outMs } : {}) }) : {}),
  };
};
/** Translations are the owner's words in another language: they leave only with the caption text, and only for
 * captions that exist. */
function translationsOf(p: EditorProject): EditorTranslations | null {
  const ids = new Set(p.captions.map((c) => c.id));
  const out: EditorTranslations = {};
  for (const [lang, rows] of Object.entries(p.translations ?? {})) {
    if (!validCaptionLang(lang) || !rows) continue;
    const kept = Object.fromEntries(Object.entries(rows).filter(([id, t]) => ids.has(id) && typeof t === 'string' && !!t.trim()));
    if (Object.keys(kept).length) out[lang] = kept;
  }
  return Object.keys(out).length ? out : null;
}
/** THE only builder of a project that leaves for a subscription. Numbers and ids only: title neutralised, caption and
 * graphic text replaced by markers, marker labels blanked; audio fx, grade, look, fades, overlays, master, caption
 * style and the style profile go as numbers / contract ids. Caption text and translations go only with `shareText`. */
export function sanitizeForDirector(p: EditorProject, shareText: boolean): EditorProject {
  const translations = shareText ? translationsOf(p) : null;
  const shown = shareText && validCaptionLang(p.captionLang) && translations?.[p.captionLang] ? p.captionLang : null;
  return {
    version: 1,
    title: NEUTRAL_TITLE,
    aspect: p.aspect,
    muted: p.muted,
    clips: p.clips.map((c) => ({ id: c.id, assetId: c.assetId, inMs: c.inMs, outMs: c.outMs, ...framingOf(c), ...audioOf(c), ...pictureOf(c) })),
    captions: p.captions.map((c, i) => ({
      id: c.id,
      clipId: c.clipId,
      startMs: c.startMs,
      endMs: c.endMs,
      text: shareText ? c.text : captionMarker(i),
    })),
    ...(p.graphics
      ? {
          graphics: p.graphics.map((g, i) => ({
            id: g.id,
            clipId: g.clipId,
            kind: g.kind,
            startMs: g.startMs,
            endMs: g.endMs,
            text: shareText ? g.text : graphicMarker(i),
            ...(g.style ? { style: g.style } : {}),
            ...(g.font ? { font: g.font } : {}),
          })),
        }
      : {}),
    // Marker labels are the owner's words: positions only, labels come back by id in restoreFromDirector.
    ...(p.markers?.length
      ? { markers: p.markers.map((m) => ({ id: m.id, clipId: m.clipId, atMs: m.atMs, label: '' })) }
      : {}),
    ...(p.loudness ? { loudness: { targetLufs: p.loudness.targetLufs } } : {}),
    // Background music: ids, times and levels only (the asset id is a local library id, never a name or path).
    ...(p.music?.length
      ? {
          music: p.music.map((m) => ({
            id: m.id,
            assetId: m.assetId,
            startMs: m.startMs,
            inMs: m.inMs,
            outMs: m.outMs,
            ...(m.gainDb === undefined ? {} : { gainDb: m.gainDb }),
            ...(m.fadeInMs === undefined ? {} : { fadeInMs: m.fadeInMs }),
            ...(m.fadeOutMs === undefined ? {} : { fadeOutMs: m.fadeOutMs }),
            ...(m.duck === undefined ? {} : { duck: m.duck }),
          })),
        }
      : {}),
    ...(validMaster(p.master) ? some('master', { ...(num(p.master.limiterDb) ? { limiterDb: p.master.limiterDb } : {}), ...(num(p.master.widthPct) ? { widthPct: p.master.widthPct } : {}) }) : {}),
    // Overlays: ids, times, position and level only.
    ...(p.overlays?.length
      ? {
          overlays: p.overlays.map((o) => ({
            id: o.id,
            assetId: o.assetId,
            lane: o.lane,
            startMs: o.startMs,
            inMs: o.inMs,
            outMs: o.outMs,
            x: o.x,
            y: o.y,
            scale: o.scale,
            ...(num(o.opacity) ? { opacity: o.opacity } : {}),
            ...(num(o.fadeInMs) ? { fadeInMs: o.fadeInMs } : {}),
            ...(num(o.fadeOutMs) ? { fadeOutMs: o.fadeOutMs } : {}),
            ...(typeof o.muted === 'boolean' ? { muted: o.muted } : {}),
          })),
        }
      : {}),
    // Caption look: preset / font ids, numbers and colours (validated by the contract). No words.
    ...(validCaptionStyle(p.captionStyle) ? { captionStyle: { ...p.captionStyle } } : {}),
    // Style profile: graphic kinds, style, glossary ids, density (contract ids only).
    ...(validStyleProfile(p.style)
      ? some('style', {
          ...(p.style.graphics ? { graphics: [...p.style.graphics] } : {}),
          ...(p.style.graphicStyle ? { graphicStyle: p.style.graphicStyle } : {}),
          ...(p.style.edit ? { edit: [...p.style.edit] } : {}),
          ...(p.style.density ? { density: p.style.density } : {}),
        })
      : {}),
    ...(translations ? { translations } : {}),
    ...(shown ? { captionLang: shown } : {}),
  };
}

export function directorRequest(
  p: EditorProject,
  provider: string,
  instruction: string,
  shareText: boolean,
  shareFrames: boolean,
  role?: DirectorRoleId,
): DirectorRequest {
  return {
    project: sanitizeForDirector(p, shareText),
    provider,
    instruction: instruction.trim(),
    shareText,
    shareFrames,
    consent: true,
    ...(role ? { role } : {}),
  };
}

/** A sensible new-project title that keeps the original title intact as its prefix. */
export function editedTitle(original: string) {
  const suffix = ' · 자동 편집본';
  const base = (original.trim() || '제목 없는 프로젝트').slice(0, 160 - suffix.length);
  return base + suffix;
}

/** Map the provider result back onto the local project: restore the owner's title (never trust the returned one) and
 * caption text that was blanked for privacy. Returns null when the result is not a valid edit of known media. */
export function restoreFromDirector(base: EditorProject, proposed: unknown, title = base.title): EditorProject | null {
  if (typeof proposed !== 'object' || proposed === null || Array.isArray(proposed)) return null;
  const raw = proposed as Record<string, unknown>;
  const words = { C: base.captions.map((c) => c.text), G: (base.graphics ?? []).map((g) => g.text) };
  const byId = new Map<string, string>([
    ...base.captions.map((c) => [c.id, c.text] as const),
    ...(base.graphics ?? []).map((g) => [g.id, g.text] as const),
  ]);
  // Put the owner's exact words back: marker -> original by position; blank -> original by id; unknown marker -> drop.
  const fill = (list: unknown) =>
    Array.isArray(list)
      ? list
          .map((x) => {
            if (typeof x !== 'object' || x === null) return x;
            const o = x as { id?: unknown; text?: unknown };
            const t = typeof o.text === 'string' ? o.text.trim() : '';
            const m = MARKER.exec(t);
            const text = m
              ? (words[m[1] as 'C' | 'G'][Number(m[2]) - 1] ?? '')
              : t || (typeof o.id === 'string' ? (byId.get(o.id) ?? '') : '');
            return { ...o, text };
          })
          .filter((x) => typeof x !== 'object' || x === null || !!(x as { text: string }).text)
      : list;
  // A returned clip keeps the framing it came back with (the contract validator rejects a bad one). Only a clip that
  // lost it inherits: from the original with the exact same id, else from the single original clip that uniquely
  // encloses its source range. Ambiguous or unmatched clips get no crop; nothing is guessed from the asset alone.
  const inherit = (o: { id?: unknown; assetId?: unknown; inMs?: unknown; outMs?: unknown }) => {
    const byId = base.clips.find((c) => c.id === o.id);
    if (byId) return framingOf(byId);
    const { inMs, outMs, assetId } = o;
    if (typeof inMs !== 'number' || typeof outMs !== 'number') return {};
    const encl = base.clips.filter((c) => c.assetId === assetId && inMs >= c.inMs && outMs <= c.outMs);
    return encl.length === 1 ? framingOf(encl[0]) : {};
  };
  const clips = Array.isArray(raw.clips)
    ? raw.clips.map((x) => {
        if (typeof x !== 'object' || x === null || 'framing' in x) return x;
        return { ...x, ...inherit(x as { id?: unknown }) };
      })
    : raw.clips;
  const labels = new Map((base.markers ?? []).map((m) => [m.id, m.label] as const));
  const markers = Array.isArray(raw.markers)
    ? raw.markers.map((x) => {
        if (typeof x !== 'object' || x === null) return x;
        const o = x as { id?: unknown; label?: unknown };
        return o.label === '' && typeof o.id === 'string' && labels.has(o.id) ? { ...o, label: labels.get(o.id) } : x;
      })
    : raw.markers;
  // Translations withheld from the run (no key came back) return from the local copy: by caption id, and through the
  // `[Cn]` marker for cues that were split into new ids. A result that carries its own translations is trusted as is.
  const kept: EditorTranslations = {};
  if (raw.translations === undefined && base.translations && Array.isArray(raw.captions)) {
    const origin = (x: unknown) => {
      const o = x as { id?: unknown; text?: unknown } | null;
      const m = typeof o?.text === 'string' ? MARKER.exec(o.text.trim()) : null;
      const from = m?.[1] === 'C' ? base.captions[Number(m[2]) - 1]?.id : typeof o?.id === 'string' ? o.id : undefined;
      return typeof o?.id === 'string' && from ? ([o.id, from] as const) : null;
    };
    const pairs = raw.captions.flatMap((x) => { const o = origin(x); return o ? [o] : []; });
    for (const [lang, rows] of Object.entries(base.translations)) {
      const out = Object.fromEntries(pairs.flatMap(([id, from]) => (rows?.[from] ? [[id, rows[from]]] : [])));
      if (validCaptionLang(lang) && Object.keys(out).length) kept[lang as CaptionLang] = out;
    }
  }
  const lang = raw.translations === undefined && raw.captionLang === undefined && base.captionLang && kept[base.captionLang] ? base.captionLang : undefined;
  const next = {
    ...raw,
    clips,
    ...(markers === undefined ? {} : { markers }),
    ...(Object.keys(kept).length ? { translations: kept } : {}),
    ...(lang ? { captionLang: lang } : {}),
    title,
    captions: fill(raw.captions),
    ...(raw.graphics === undefined ? {} : { graphics: fill(raw.graphics) }),
  };
  if (!validateEditorProjectShape(next)) return null;
  const known = new Set(base.clips.map((c) => c.assetId));
  if (!next.clips.length || next.clips.some((c) => !known.has(c.assetId))) return null;
  return next;
}

export const graphicCount = (p: EditorProject) => p.graphics?.length ?? 0;
export function timelineLabel(p: EditorProject) {
  return `편집안 타임라인: 클립 ${p.clips.length}개, 자막 ${p.captions.length}개, 그래픽 ${graphicCount(p)}개, 길이 ${shortTime(durationOf(p))}`;
}

/** Proportional clip bars with a text equivalent for screen readers. */
export function TimelineGraphic({ project, label }: { project: EditorProject; label?: string }) {
  const total = Math.max(1, durationOf(project));
  return (
    <div className="dr-graphic" role="img" aria-label={label ?? timelineLabel(project)} data-testid="director-graphic">
      <div className="dr-graphic-track" aria-hidden="true">
        {project.clips.map((c) => (
          <i key={c.id} style={{ flexGrow: Math.max(1, ((c.outMs - c.inMs) / total) * 100) }} />
        ))}
      </div>
      <span aria-hidden="true">
        클립 {project.clips.length} · 자막 {project.captions.length} · 그래픽 {graphicCount(project)} ·{' '}
        {shortTime(durationOf(project))}
      </span>
    </div>
  );
}

type Api = {
  get: <T>(path: string) => Promise<T>;
  delete: <T>(path: string) => Promise<T>;
};
/** Poll one explicitly started job until it is terminal or `stop()` returns true. Injected api/sleep keep tests offline. */
export async function pollJob(
  id: string,
  opts: {
    api: Api;
    stop: () => boolean;
    onUpdate: (j: DirectorJob) => void;
    sleep?: (ms: number) => Promise<void>;
    intervalMs?: number;
  },
): Promise<DirectorJob | null> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (;;) {
    if (opts.stop()) return null;
    const j = await opts.api.get<DirectorJob>(`/editor/director/jobs/${encodeURIComponent(id)}`);
    if (opts.stop()) return null;
    opts.onUpdate(j);
    if (isTerminal(j.status)) return j;
    await sleep(opts.intervalMs ?? 1500);
  }
}

/** Changes list, collapsed by default. With `groups` (crew) the lines are grouped under each agent's colour dot. */
export function ChangeList({ details, groups }: { details: string[]; groups?: ChangeGroup[] }) {
  const shown = groups?.filter((g) => g.lines.length || g.error);
  const count = shown ? shown.reduce((n, g) => n + g.lines.length, 0) : details.length;
  if (!count && !shown?.length) return null;
  return (
    <details className="dr-changes" data-testid="proposal-changes">
      <summary>변경 {count}건</summary>
      {shown ? (
        shown.map((g) => (
          <div key={g.title} data-testid="proposal-group">
            <b className="flex items-center gap-1.5 text-xs font-medium text-fg">
              <i className="size-2 shrink-0 rounded-full bg-fg-3" style={g.color ? { background: g.color } : undefined} />
              {g.title}
              {g.error && <span className="min-w-0 truncate font-normal text-danger" title={g.error}>실패</span>}
            </b>
            {g.lines.length > 0 && <ul>{g.lines.map((d, i) => <li key={i}>{d}</li>)}</ul>}
          </div>
        ))
      ) : (
        <ul>{details.map((d, i) => <li key={i}>{d}</li>)}</ul>
      )}
    </details>
  );
}

/* Shared composer controls (also used by CrewPanel). */

/** The one primary button. Running: spinner + who works; hover or focus swaps to 중지 in the same footprint. */
export function RunButton(p: { running: boolean; who: string; calls: number; disabled: boolean; reason: string; label: string; onStart: () => void; onStop: () => void; stoppable?: boolean }) {
  if (p.running)
    return (
      <Button variant="secondary" className="group grid min-w-0 flex-1 place-items-center" data-testid="director-cancel" aria-label="중지" disabled={p.stoppable === false} onClick={p.onStop}>
        <span className="col-start-1 row-start-1 inline-flex min-w-0 items-center gap-1.5 group-hover:invisible group-focus-visible:invisible">
          <LoaderCircle className="dk-spin" />
          <span className="truncate">{p.who}</span>
        </span>
        <span className="invisible col-start-1 row-start-1 inline-flex items-center gap-1.5 text-danger group-hover:visible group-focus-visible:visible">
          <Square />
          중지
        </span>
      </Button>
    );
  return (
    <Tip label={p.reason || `구독 호출 ${p.calls}회`} side="top">
      <span className="flex min-w-0 flex-1" data-testid={p.reason ? 'director-why' : undefined}>
        <Button variant="primary" className="w-full" data-testid="director-submit" aria-label={p.label} disabled={p.disabled} onClick={p.onStart}>
          맡기기
        </Button>
      </span>
    </Tip>
  );
}

/** Per-run sharing opt-ins. The tooltip names exactly what leaves the machine. */
export function ShareToggles(p: { frames?: boolean; text?: boolean; onFrames?: (v: boolean) => void; onText?: (v: boolean) => void; disabled?: boolean; /** Why the text toggle matters right now ("번역에 필요"). */ textWhy?: string }) {
  return (
    <>
      {p.onFrames && (
        <IconButton label={`장면 사진 최대 ${MAX_SHARED_FRAMES}장 보내기`} tipSide="top" data-testid="director-safe-frame" pressed={!!p.frames} disabled={p.disabled} onClick={() => p.onFrames!(!p.frames)}>
          <ImageIcon />
        </IconButton>
      )}
      {p.onText && (
        <IconButton label={p.textWhy ? `자막 글자 보내기 · ${p.textWhy}` : '자막 글자 보내기'} tipSide="top" data-testid="director-safe-text" pressed={!!p.text} disabled={p.disabled} onClick={() => p.onText!(!p.text)}>
          <Captions />
        </IconButton>
      )}
    </>
  );
}

export type IdeaGroup = { label?: string; items: readonly { id: string; label: string; text: string }[] };
/** Idea presets: picking one only fills the prompt. */
export function IdeaMenu({ groups, disabled, onPick }: { groups: IdeaGroup[]; disabled?: boolean; onPick: (text: string) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label="요청 예시" tipSide="top" data-testid="director-presets" disabled={disabled}>
          <Lightbulb />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top">
        {groups.map((g, i) => (
          <div key={g.label ?? i}>
            {g.label && groups.length > 1 && <DropdownMenuLabel>{g.label}</DropdownMenuLabel>}
            {g.items.map((it) => (
              <DropdownMenuItem key={it.id} data-testid={'director-preset-' + it.id} onSelect={() => onPick(it.text)}>
                {it.label}
              </DropdownMenuItem>
            ))}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One-line error on the surface it belongs to; the full text is the title. */
export function ErrorRow({ message, testid, onRetry, retryDisabled, onClose, retryLabel = '다시 시도' }: { message: string; testid: string; onRetry?: () => void; retryDisabled?: boolean; onClose?: () => void; retryLabel?: string }) {
  return (
    <div role="alert" data-testid={testid} className="flex min-w-0 items-center gap-1.5 text-xs text-danger">
      <CircleAlert className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={message}>{message}</span>
      {onRetry && (
        <IconButton label={retryLabel} tipSide="top" data-testid="director-retry" disabled={retryDisabled} onClick={onRetry}>
          <RotateCw />
        </IconButton>
      )}
      {onClose && (
        <IconButton label="닫기" tipSide="top" onClick={onClose}>
          <X />
        </IconButton>
      )}
    </div>
  );
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'running'; jobId: string | null; status: DirectorJobStatus; message: string }
  | { kind: 'creating' }
  | { kind: 'created'; title: string; originalTitle: string; summary: string; details: string[]; engine: string; project: EditorProject }
  | { kind: 'previewed' }
  | { kind: 'error'; message: string; stale?: boolean; pending?: { project: EditorProject; summary: string; details: string[]; engine: string } };

type Props = {
  project: EditorProject;
  projectId: string;
  /** Local tool busy or a proposal under review: the director must not start. */
  blocked: boolean;
  /** Latest saved/in-memory document, used to detect edits while the director was thinking. */
  latest: () => EditorProject | null;
  onBusy: (busy: boolean) => void;
  onPreview: (proposal: DirectorProposal, base: EditorProject) => boolean;
  onCreate: (project: EditorProject) => Promise<void>;
};

/** The single whole-edit ("전체") run: one subscription call, result as a new project or a compare-first preview. */
export function DirectorPanel({ project, projectId, blocked, latest, onBusy, onPreview, onCreate }: Props) {
  const [status, setStatus] = useState<DirectorStatus | null>(null),
    [checking, setChecking] = useState(false);
  const [provider, setProvider] = useState(''),
    [draft, setDraft] = useState<string | null>(null),
    [mode, setMode] = useState<DirectorMode>('create'),
    [shareText, setShareText] = useState(false),
    [shareFrames, setShareFrames] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const run = useRef(0),
    jobRef = useRef<string | null>(null),
    phaseRef = useRef(phase),
    createdId = useRef<string | null>(null),
    lastId = useRef(projectId);
  phaseRef.current = phase;
  const brief = draft ?? DEFAULT_BRIEF;
  const busy = phase.kind === 'running' || phase.kind === 'creating';
  const onBusyRef = useRef(onBusy);
  onBusyRef.current = onBusy;
  useEffect(() => onBusyRef.current(busy), [busy]);

  async function check() {
    setChecking(true);
    try {
      const s = await api.get<DirectorStatus>('/editor/director/status');
      const providers = Array.isArray(s?.providers) ? s.providers : [];
      setStatus({ providers, recommended: s?.recommended ?? null });
      setProvider((cur) => {
        if (providers.some((p) => p.id === cur && p.available)) return cur;
        const rec = providers.find((p) => p.id === s?.recommended && p.available);
        return (rec ?? providers.find((p) => p.available))?.id ?? '';
      });
    } catch {
      setStatus(null);
    } finally {
      setChecking(false);
    }
  }
  // Read-only availability check once per open. It never starts inference.
  useEffect(() => {
    void check();
  }, []);

  function stopJob(reason: string, stale = false) {
    run.current++;
    const id = jobRef.current;
    jobRef.current = null;
    if (id) void api.delete(`/editor/director/jobs/${encodeURIComponent(id)}`).catch(() => {});
    setPhase(reason ? { kind: 'error', message: reason, stale } : { kind: 'idle' });
  }
  // Unmount: stop polling and cancel the server job.
  useEffect(
    () => () => {
      run.current++;
      const id = jobRef.current;
      jobRef.current = null;
      if (id) void api.delete(`/editor/director/jobs/${encodeURIComponent(id)}`).catch(() => {});
    },
    [],
  );
  // Project switch: an in-flight result would belong to another project, so cancel it.
  useEffect(() => {
    if (lastId.current === projectId) return;
    lastId.current = projectId;
    const k = phaseRef.current.kind;
    if (k === 'creating' || (k === 'created' && !createdId.current)) {
      createdId.current = projectId;
      return;
    }
    if (k === 'running') {
      stopJob('프로젝트를 바꿔서 자동 편집을 중지했습니다.', true);
      return;
    }
    if (k !== 'created' || createdId.current !== projectId) {
      createdId.current = null;
      setPhase({ kind: 'idle' });
    }
  }, [projectId]);

  useEffect(() => {
    if (!blocked && phaseRef.current.kind === 'previewed') setPhase({ kind: 'idle' });
  }, [blocked]);

  async function finish(base: EditorProject, got: DirectorProposal, runMode: DirectorMode) {
    const { role: _ignored, ...proposal } = got;
    if (runMode === 'preview') {
      const restored = restoreFromDirector(base, proposal.project);
      if (!restored) throw new Error('구독 에이전트가 이 프로젝트에 맞지 않는 편집안을 돌려주었습니다. 원본은 그대로입니다.');
      if (!onPreview({ ...proposal, project: restored }, base))
        throw new Error('편집안을 띄울 수 없습니다. 다른 제안을 먼저 적용하거나 취소하세요.');
      setPhase({ kind: 'previewed' });
      return;
    }
    const title = editedTitle(base.title);
    const restored = restoreFromDirector(base, proposal.project, title);
    if (!restored) throw new Error('구독 에이전트가 이 프로젝트에 맞지 않는 편집안을 돌려주었습니다. 원본은 그대로입니다.');
    await createProject({ ...proposal, project: restored }, base.title);
  }
  async function createProject(p: DirectorProposal, originalTitle: string) {
    createdId.current = null;
    setPhase({ kind: 'creating' });
    try {
      await onCreate(p.project);
      setPhase({ kind: 'created', title: p.project.title, originalTitle, summary: p.summary, details: p.details, engine: p.engine, project: p.project });
    } catch (e) {
      setPhase({ kind: 'error', message: `편집안은 받았지만 새 프로젝트를 저장하지 못했습니다. ${errorText(e)}`, pending: { ...p } });
    }
  }

  async function start() {
    if (busy || blocked || !provider || !brief.trim() || !project.clips.length) return;
    const base = project,
      runMode = mode,
      index = ++run.current,
      wanted = { text: shareText, frames: shareFrames };
    createdId.current = null;
    setPhase({ kind: 'running', jobId: null, status: 'queued', message: '' });
    const live = () => run.current === index;
    try {
      const job = await api.post<DirectorJob>('/editor/director/jobs', directorRequest(base, provider, brief, wanted.text, wanted.frames));
      if (!live()) {
        void api.delete(`/editor/director/jobs/${encodeURIComponent(job.id)}`).catch(() => {});
        return;
      }
      jobRef.current = job.id;
      setPhase({ kind: 'running', jobId: job.id, status: job.status, message: job.message ?? '' });
      const done = isTerminal(job.status)
        ? job
        : await pollJob(job.id, {
            api,
            stop: () => !live(),
            onUpdate: (j) => setPhase({ kind: 'running', jobId: job.id, status: j.status, message: j.message ?? '' }),
          });
      if (!done || !live()) return;
      jobRef.current = null;
      // Per-run opt-in: sharing switches return to off once a run is over.
      setShareText(false);
      setShareFrames(false);
      if (done.status === 'cancelled') return setPhase({ kind: 'error', message: '자동 편집이 중지되었습니다.' });
      if (done.status === 'failed' || !done.proposal)
        return setPhase({ kind: 'error', message: done.error || done.message || '구독 에이전트가 편집안을 만들지 못했습니다. 원본은 그대로입니다.' });
      if (latest() !== base)
        return setPhase({ kind: 'error', stale: true, message: '작업 중에 편집본이 바뀌어서 결과를 버렸습니다.' });
      await finish(base, done.proposal, runMode);
    } catch (e) {
      if (!live()) return;
      jobRef.current = null;
      setShareText(false);
      setShareFrames(false);
      setPhase({ kind: 'error', message: errorText(e) });
    }
  }

  const providers = status?.providers ?? [];
  const chosen = providers.find((p) => p.id === provider);
  const ready = !!chosen?.available;
  const disabled = busy || blocked || !ready || !brief.trim() || !project.clips.length;
  const why = !project.clips.length
    ? '클립 없음'
    : blocked && !busy
      ? '제안 검토 중'
      : !ready && !checking
        ? '구독 연결 없음'
        : !brief.trim()
          ? '요청을 입력하세요'
          : '';

  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="전체 자동 편집" data-testid="director-panel">
      <Textarea data-testid="director-brief" aria-label="편집 요청" value={brief} maxLength={1000} rows={4} disabled={busy} onChange={(e) => setDraft(e.target.value)} />
      <div className="flex min-w-0 items-center gap-1">
        <IdeaMenu groups={[{ items: BRIEF_PRESETS }]} disabled={busy} onPick={setDraft} />
        <ShareToggles frames={shareFrames} text={shareText} onFrames={setShareFrames} onText={setShareText} disabled={busy} />
        <Popover>
          <PopoverTrigger asChild>
            <IconButton label="실행 설정" tipSide="top" data-testid="director-settings" disabled={busy}>
              <SlidersHorizontal />
            </IconButton>
          </PopoverTrigger>
          <PopoverContent side="top" className="flex flex-col gap-2.5">
            <Field label="결과">
              <Segmented fill aria-label="결과 받는 방법" data-testid="director-mode" value={mode} onValueChange={setMode} options={[{ value: 'create', label: '새 프로젝트' }, { value: 'preview', label: '미리보기' }]} />
            </Field>
            <Field label="구독" hint={chosen ? (chosen.available ? '사용 가능' : '사용 불가') : undefined}>
              <div className="flex gap-1">
                <Select
                  className="min-w-0 flex-1"
                  data-testid="director-provider"
                  aria-label="구독 서비스"
                  placeholder="연결 없음"
                  value={provider || undefined}
                  disabled={!providers.length}
                  onValueChange={setProvider}
                  options={providers.map((p) => ({ value: p.id, label: p.label + (p.id === status?.recommended ? ' · 추천' : ''), disabled: !p.available }))}
                />
                <IconButton label="상태 새로 확인" data-testid="director-recheck" disabled={checking} onClick={() => void check()}>
                  <RotateCw className={cn(checking && 'dk-spin')} />
                </IconButton>
              </div>
            </Field>
          </PopoverContent>
        </Popover>
        <RunButton
          running={busy}
          who={phase.kind === 'creating' ? '저장' : (chosen?.label ?? '전체')}
          calls={1}
          disabled={disabled}
          reason={why}
          label={mode === 'create' ? '자동 편집본 만들기' : '편집안 미리보기'}
          stoppable={phase.kind === 'running'}
          onStart={() => void start()}
          onStop={() => stopJob('')}
        />
      </div>
      {!busy && !ready && !checking && !!project.clips.length && !blocked && (
        <span className="text-xs text-warn" data-testid="director-provider-disabled">구독 연결 없음</span>
      )}
      {busy && (
        <div role="status" aria-live="polite" data-testid="director-status" className="truncate text-xs text-fg-2">
          {phase.kind === 'creating' ? '새 프로젝트 저장' : statusLabel[phase.status]}
        </div>
      )}
      {phase.kind === 'created' && (
        <div className="flex min-w-0 flex-col gap-1.5" role="status" data-testid="director-proposal">
          <span className="flex min-w-0 items-center gap-1.5 text-sm text-fg">
            <Check className="size-3.5 shrink-0 text-ok" />
            <span className="truncate" title={`${phase.summary} · 원본 「${phase.originalTitle}」 유지`}>{phase.summary}</span>
          </span>
          <TimelineGraphic project={phase.project} />
          <ChangeList details={phase.details} />
        </div>
      )}
      {phase.kind === 'error' && (
        <ErrorRow
          message={phase.message}
          testid={phase.stale ? 'director-stale' : 'director-error'}
          retryLabel={phase.pending ? '저장 다시 시도' : '다시 시도'}
          retryDisabled={phase.pending ? false : disabled}
          onRetry={() => (phase.pending ? void createProject(phase.pending, project.title) : void start())}
          onClose={() => setPhase({ kind: 'idle' })}
        />
      )}
    </section>
  );
}
