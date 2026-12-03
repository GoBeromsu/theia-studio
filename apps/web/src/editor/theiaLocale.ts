/**
 * Shared UI locale contract. Persisted in localStorage `theia:locale`, mirrored to <html lang>.
 * Translate only app-authored chrome: never user text (titles, captions, clip names) and never
 * via a global DOM observer. Components call `t(ko, en)` from `useTheiaLocale()`.
 */
import { useCallback, useSyncExternalStore } from 'react';

export type TheiaLocale = 'ko' | 'en';
export const LOCALE_KEY = 'theia:locale';
const listeners = new Set<() => void>();

function readStored(): TheiaLocale | null {
  try { const v = localStorage.getItem(LOCALE_KEY); return v === 'en' || v === 'ko' ? v : null; } catch { return null; }
}
let current: TheiaLocale = readStored()
  ?? (typeof document !== 'undefined' && /^en/i.test(document.documentElement.lang) ? 'en' : 'ko');

export function applyLocale(l: TheiaLocale): void {
  if (typeof document !== 'undefined') document.documentElement.lang = l;
}
applyLocale(current);

export function getLocale(): TheiaLocale { return current; }
/** Make `l` current in this tab: <html lang> and every subscriber. */
function adopt(l: TheiaLocale): void {
  current = l;
  applyLocale(l);
  listeners.forEach((f) => f());
}
export function setLocale(l: TheiaLocale): void {
  if (l === current) return;
  try { localStorage.setItem(LOCALE_KEY, l); } catch { /* private mode: session-only */ }
  adopt(l);
}
/** Non-hook translator for plain modules (toasts, helpers). Prefer the hook inside components. */
export const tr = (ko: string, en: string): string => (current === 'en' ? en : ko);
/** Intl tag for number/date/relative-time formatting. */
export const intlTag = (l: TheiaLocale = current): string => (l === 'en' ? 'en-US' : 'ko-KR');

function subscribe(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; }
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === LOCALE_KEY && (e.newValue === 'ko' || e.newValue === 'en') && e.newValue !== current) {
      adopt(e.newValue);
    }
  });
}

export function useTheiaLocale(): { locale: TheiaLocale; setLocale: (l: TheiaLocale) => void; t: (ko: string, en: string) => string; intl: string } {
  const locale = useSyncExternalStore(subscribe, getLocale, getLocale);
  const t = useCallback((ko: string, en: string) => (locale === 'en' ? en : ko), [locale]);
  return { locale, setLocale, t, intl: intlTag(locale) };
}

/** Focused label table for main workflows; owners import keys instead of re-typing pairs. */
export const L = {
  settings: ['설정', 'Settings'], agents: ['에이전트', 'Agents'], presets: ['프리셋', 'Presets'],
  shortcuts: ['단축키', 'Shortcuts'], look: ['화면', 'Display'], theme: ['테마', 'Theme'],
  language: ['언어', 'Language'], board: ['제작 보드', 'Production board'], open: ['열기', 'Open'],
  timeline: ['타임라인', 'Timeline'], export: ['내보내기', 'Export'], publish: ['게시', 'Publish'],
  public: ['공개', 'Public'], private: ['비공개', 'Private'], unlisted: ['일부 공개', 'Unlisted'],
  save: ['저장', 'Save'], cancel: ['취소', 'Cancel'], restore: ['복원', 'Restore'], apply: ['적용', 'Apply'],
  delete: ['삭제', 'Delete'], results: ['결과', 'Results'], exposure: ['노출', 'Exposure'],
  contrast: ['대비', 'Contrast'], saturation: ['채도', 'Saturation'], temperature: ['색온도', 'Temperature'],
  tint: ['틴트', 'Tint'], whiteBalance: ['화이트 밸런스', 'White balance'], scopes: ['스코프', 'Scopes'],
  before: ['전', 'Before'], after: ['후', 'After'], gradePreset: ['그레이드 프리셋', 'Grade preset'],
} as const satisfies Record<string, readonly [string, string]>;
export type LabelKey = keyof typeof L;
export const label = (k: LabelKey, l: TheiaLocale = current): string => L[k][l === 'en' ? 1 : 0];
