/* Recommendations in the right panel (썸네일 / 쇼츠 tabs): defensive readers of the server answers, card state and the
 * small pure helpers the components and their tests share. The scoring itself lives in contracts/editor-recommend.ts. */
import { useEffect, useState } from 'react';
import type { RecommendTerm, ShortParts, ShortWarning, ThumbConcept } from '../../../../contracts/editor-recommend.ts';
import { RECOMMEND_SHORT_MAX } from '../../../../contracts/editor-recommend.ts';

export type Bi = { ko: string; en: string };
const bi = (v: unknown): Bi | null => { const o = v as Bi | null; return o && typeof o.ko === 'string' && typeof o.en === 'string' ? { ko: o.ko, en: o.en } : null; };
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export type ThumbCardView = {
  concept: ThumbConcept; label: Bi; status: 'ok' | 'no_frames' | 'failed'; text: string; alt: number; reason: Bi;
  timeMs: number | null; thumbnailId: string | null; imageUrl: string | null;
  face: { status: string; reason: string };
  signals: { sharpness: number | null; faceHeight: number | null; eyesOpen: boolean | null; words: number; chars: number; contrast: number | null };
  warnings: string[]; error?: string;
};
const CONCEPTS: readonly ThumbConcept[] = ['face', 'question', 'keyword'];
/** Exactly the three concepts in order; a malformed or missing one becomes a 'failed' card so the grid never collapses. */
export function parseThumbCards(v: unknown): { cards: ThumbCardView[]; detector: boolean; key: string } {
  const o = v as { cards?: unknown; detector?: unknown; key?: unknown } | null;
  const list = Array.isArray(o?.cards) ? o.cards as Record<string, unknown>[] : [];
  const cards = CONCEPTS.map((concept): ThumbCardView => {
    const c = list.find((x) => x && x.concept === concept);
    const s = (c?.signals ?? {}) as Record<string, unknown>;
    const imageUrl = typeof c?.imageUrl === 'string' && c.imageUrl.startsWith('/api/editor/thumbnails/') ? c.imageUrl : null;
    return {
      concept, label: bi(c?.label) ?? { ko: concept, en: concept },
      status: c?.status === 'ok' && imageUrl ? 'ok' : c?.status === 'no_frames' ? 'no_frames' : 'failed',
      text: typeof c?.text === 'string' ? c.text : '', alt: num(c?.alt) ?? 0, reason: bi(c?.reason) ?? { ko: '', en: '' },
      timeMs: num(c?.timeMs), thumbnailId: typeof c?.thumbnailId === 'string' ? c.thumbnailId : null, imageUrl,
      face: { status: typeof (c?.face as { status?: unknown } | undefined)?.status === 'string' ? (c!.face as { status: string }).status : 'unavailable', reason: typeof (c?.face as { reason?: unknown } | undefined)?.reason === 'string' ? (c!.face as { reason: string }).reason : '' },
      signals: { sharpness: num(s.sharpness), faceHeight: num(s.faceHeight), eyesOpen: typeof s.eyesOpen === 'boolean' ? s.eyesOpen : null, words: num(s.words) ?? 0, chars: num(s.chars) ?? 0, contrast: num(s.contrast) },
      warnings: Array.isArray(c?.warnings) ? (c!.warnings as unknown[]).filter((w): w is string => typeof w === 'string') : [],
      ...(typeof c?.error === 'string' ? { error: c.error } : {}),
    };
  });
  return { cards, detector: o?.detector === true, key: typeof o?.key === 'string' ? o.key : '' };
}
export const WARNING_TEXT: Record<string, Bi> = {
  eyes_closed: { ko: '눈 감김', en: 'Eyes closed' }, face_small: { ko: '얼굴이 작음', en: 'Face is small' }, no_face: { ko: '얼굴 없음', en: 'No face found' },
  no_face_detector: { ko: '이 서버에는 얼굴 인식이 없음', en: 'No face detector on this server' }, low_contrast: { ko: '글자 대비 낮음', en: 'Low text contrast' },
  long_text: { ko: '문구가 김', en: 'Text is long' }, no_question: { ko: '자막에 질문 없음', en: 'No question in captions' }, no_term: { ko: '용어 없음', en: 'No glossary term' },
  thumbnail_too_many_words: { ko: '6단어 초과', en: 'More than 6 words' }, thumbnail_repeats_title: { ko: '제목과 같은 문구', en: 'Repeats the title' },
  mid_sentence_start: { ko: '문장 중간에서 시작', en: 'Starts mid-sentence' }, mid_sentence_end: { ko: '문장 중간에서 끝남', en: 'Ends mid-sentence' },
  over_60s: { ko: '60초 초과', en: 'Over 60 s' }, under_15s: { ko: '15초 미만', en: 'Under 15 s' }, overlaps: { ko: '다른 추천과 겹침', en: 'Overlaps another pick' },
  greeting: { ko: '인사·광고로 시작', en: 'Opens with a greeting' }, no_captions: { ko: '자막 없음', en: 'No captions' },
};

export type ShortRowView = {
  startMs: number; endMs: number; score: number; parts: ShortParts; hookLine: string; excerpt: string; termsFound: string[];
  why: Bi; warnings: ShortWarning[]; overlapsWith: number[];
};
/** Rows with valid ranges, server order kept. */
export function parseShortRows(v: unknown): { rows: ShortRowView[]; terms: RecommendTerm[]; key: string } {
  const o = v as { rows?: unknown; terms?: unknown; key?: unknown } | null;
  const rows = (Array.isArray(o?.rows) ? o.rows as Record<string, unknown>[] : []).flatMap((r) => {
    if (!r || !Number.isSafeInteger(r.startMs) || !Number.isSafeInteger(r.endMs) || (r.endMs as number) <= (r.startMs as number)) return [];
    const p = (r.parts ?? {}) as Record<string, unknown>;
    return [{
      startMs: r.startMs as number, endMs: r.endMs as number, score: num(r.score) ?? 0,
      parts: { hook: num(p.hook) ?? 0, boundary: num(p.boundary) ?? 0, density: num(p.density) ?? 0, terms: num(p.terms) ?? 0 },
      hookLine: typeof r.hookLine === 'string' ? r.hookLine : '', excerpt: typeof r.excerpt === 'string' ? r.excerpt : '',
      termsFound: Array.isArray(r.termsFound) ? r.termsFound.filter((t): t is string => typeof t === 'string') : [],
      why: bi(r.why) ?? { ko: '', en: '' },
      warnings: (Array.isArray(r.warnings) ? r.warnings.filter((w): w is ShortWarning => typeof w === 'string') : []),
      overlapsWith: Array.isArray(r.overlapsWith) ? r.overlapsWith.filter((i): i is number => Number.isSafeInteger(i)) : [],
    }];
  });
  const terms = (Array.isArray(o?.terms) ? o.terms as Record<string, unknown>[] : []).flatMap((t) => (t && typeof t.term === 'string' ? [{ term: t.term, aliases: Array.isArray(t.aliases) ? t.aliases.filter((a): a is string => typeof a === 'string') : [] }] : []));
  return { rows, terms, key: typeof o?.key === 'string' ? o.key : '' };
}
export const PART_LABEL: Record<keyof ShortParts, Bi> = { hook: { ko: '훅', en: 'Hook' }, boundary: { ko: '문장 경계', en: 'Boundaries' }, density: { ko: '말 밀도', en: 'Speech density' }, terms: { ko: '용어', en: 'Terms' } };
export const partRatio = (k: keyof ShortParts, v: number) => Math.max(0, Math.min(1, v / RECOMMEND_SHORT_MAX[k]));
export const rowKey = (r: { startMs: number; endMs: number }) => `${r.startMs}-${r.endMs}`;

/** `value` once it has stayed the same for `ms` (edits settle before a background recompute). */
export function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => { const t = setTimeout(() => setSettled(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return settled;
}
/** Per-session storage of dismissed rows: keyed by project and by the recommendation key (= project content). */
export const dismissKey = (projectId: string, key: string) => `theia:shorts-dismissed:${projectId}:${key}`;
export function readDismissed(projectId: string, key: string): string[] {
  try { const v = JSON.parse(sessionStorage.getItem(dismissKey(projectId, key)) ?? '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
}
export function writeDismissed(projectId: string, key: string, list: string[]) {
  try { sessionStorage.setItem(dismissKey(projectId, key), JSON.stringify(list)); } catch { /* private mode */ }
}
export const clock = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
