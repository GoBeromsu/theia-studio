import type { JobReceipt } from '../../../../contracts/editor-presence.ts';
export type PresenceLane = 'video' | 'audio' | 'caption' | 'graphic' | 'music' | 'marker' | 'overlay';
export type PresenceTarget = { clipId?: string; seqStartMs?: number; seqEndMs?: number; lane: PresenceLane };
export type PresenceStep = { op: string; summary: string; target?: PresenceTarget };
/** Structural subset of the server's CrewAgent (apps/server/src/editor/crew.ts). */
export type PresenceAgent = { role: string; title: string; color: string; state: 'waiting' | 'thinking' | 'acting' | 'done' | 'partial' | 'failed'; steps: readonly PresenceStep[]; receipt?: JobReceipt; receiptMode?: "live" | "history" };

export type StepKind = 'place' | 'move' | 'trim' | 'blade' | 'delete' | 'gain' | 'fade' | 'change' | 'type';
/** Hold (press) time per edit, ms. */
export const HOLD_MS: Record<StepKind, number> = { place: 500, move: 420, trim: 280, blade: 160, delete: 140, gain: 240, fade: 220, change: 160, type: 120 };
export const TIMING = { popIn: 120, travel: 300, settle: 180, label: 120, typeChar: 45, linger: 12_000, fade: 500 } as const;
export const QUEUE_CAP = 12, QUEUE_KEEP = 6, GHOST_MAX = 6;

/** Home lane of a role while it thinks. */
export function roleLane(role: string): PresenceLane {
  return role === 'audio' ? 'audio' : role === 'caption' || role === 'translate' ? 'caption' : role === 'motion' ? 'graphic' : 'video';
}
const KIND_NAMES: Record<string, string> = { title: '타이틀', 'lower-third': '하단 자막', callout: '콜아웃', hook: '훅', quote: '인용', chapter: '챕터', cta: '엔드 카드' };

/** The edit's own word for the cursor tag, and how the cursor performs it. `typed` = the tag is typed out with a caret. */
export function stepLabel(step: PresenceStep): { kind: StepKind; word: string; typed?: boolean } {
  const s = step.summary ?? '';
  const db = /([+\-−]?\d+(?:\.\d+)?)\s*dB/.exec(s);
  const level = (fallback: string): { kind: StepKind; word: string } => {
    if (db) { const n = Number(db[1]!.replace('−', '-')); return { kind: 'gain', word: `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)} dB` }; }
    if (/페이드/.test(s)) return { kind: 'fade', word: '페이드' };
    if (/음소거/.test(s)) return { kind: 'change', word: '음소거' };
    if (/덕킹|말소리/.test(s)) return { kind: 'change', word: '덕킹' };
    if (/정리|clean/i.test(s)) return { kind: 'change', word: '정리' };
    return { kind: 'change', word: fallback };
  };
  switch (step.op) {
    case 'split_clip': return { kind: 'blade', word: '자르기' };
    case 'ripple_delete': case 'delete_clips': case 'delete_captions': case 'delete_graphics': case 'delete_markers': case 'delete_music': return { kind: 'delete', word: '삭제' };
    case 'ripple_trim': case 'trim_clip': return { kind: 'trim', word: '트림' };
    case 'move_clip': return { kind: 'move', word: '이동' };
    case 'duplicate_clip': return { kind: 'place', word: '복제' };
    case 'add_clip': return { kind: 'place', word: '배치' };
    case 'set_transform': return { kind: 'change', word: /해제/.test(s) ? '원래대로' : '확대' };
    case 'set_audio': return level('음성');
    case 'add_music': return { kind: 'place', word: '음악' };
    case 'set_music': return level('음악');
    case 'add_caption': return { kind: 'type', word: '자막' };
    case 'edit_caption': return { kind: /시간/.test(s) ? 'trim' : 'type', word: '자막' };
    case 'add_graphic': {
      // Summary: "1.5초에 그래픽 추가 (title · bold)"; a quoted text, when present, is typed out instead.
      const quoted = /[「“"']([^」”"']{1,40})[」”"']/.exec(s), kind = /\(([a-z-]+)/.exec(s);
      return quoted ? { kind: 'type', word: quoted[1]!, typed: true } : { kind: 'type', word: KIND_NAMES[kind?.[1] ?? ''] ?? '타이틀', typed: true };
    }
    case 'set_marker': return { kind: 'place', word: '마커' };
    // Stage 4 ops: the tag is the tool's own name, so the owner learns it by watching.
    case 'set_grade': return { kind: 'change', word: /노출/.test(s) && !/대비|채도|색온도/.test(s) ? '노출' : '색 보정' };
    case 'set_look': return { kind: 'change', word: '룩' };
    case 'set_video_fade': return { kind: 'fade', word: '페이드' };
    case 'set_audio_fx': {
      const comp = /컴프|comp/i.test(s), eq = /EQ|이퀄|프레즌스|저역|고역|하이패스|HPF|에어/i.test(s);
      if (comp && !eq) return { kind: 'gain', word: '컴프' };
      if (/디에스|de-?ess/i.test(s) && !eq && !comp) return { kind: 'change', word: '디에서' };
      if (/게이트|gate/i.test(s) && !eq && !comp) return { kind: 'change', word: '게이트' };
      if (/노이즈|denoise/i.test(s) && !eq && !comp) return { kind: 'change', word: '노이즈' };
      return { kind: 'gain', word: eq || !comp ? 'EQ' : '컴프' };
    }
    case 'set_master': return { kind: 'gain', word: /리미터|limiter/i.test(s) ? '리미터' : '마스터' };
    case 'add_overlay': return { kind: 'place', word: '오버레이' };
    case 'set_overlay': return { kind: /이동/.test(s) ? 'move' : /길이/.test(s) ? 'trim' : 'change', word: '오버레이' };
    case 'delete_overlays': return { kind: 'delete', word: '삭제' };
    case 'set_translations': return { kind: 'type', word: '번역' };
    case 'set_caption_lang': return { kind: 'change', word: '언어' };
    case 'set_caption_style': return { kind: 'change', word: '자막 스타일' };
    case 'set_style': return { kind: 'change', word: '스타일' };
    case 'set_sequence': return { kind: 'change', word: '설정' };
    default: return { kind: 'change', word: '편집' };
  }
}
/** Black or white tag text for an agent colour (#rgb / #rrggbb), by WCAG relative luminance. */
export function tagInk(color: string): 'black' | 'white' {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return 'white';
  const h = m[1]!.length === 3 ? m[1]!.replace(/./g, c => c + c) : m[1]!;
  const lin = (i: number) => { const v = parseInt(h.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const L = 0.2126 * lin(0) + 0.7152 * lin(2) + 0.0722 * lin(4);
  return L > 0.45 ? 'black' : 'white';
}


/** A server snapshot is not a playback queue. Only the most recent observed step can be live; old steps are inspected explicitly. */
export function withReceipts<A extends {role:string}>(agents:readonly A[], events:readonly JobReceipt[], running:boolean, selected?:number|null, now=Date.now()):A[] {
 const pin=selected==null?undefined:events.find(e=>e.seq===selected);
 return agents.map(a=>{const last=events.findLast(e=>e.role===a.role), receipt=pin ? (pin.role===a.role?pin:undefined) : running && last && now-last.at<8000 ? last:undefined;
 return receipt?.target?{...a,receipt,receiptMode:pin?'history':'live'}:{...a};});
}
