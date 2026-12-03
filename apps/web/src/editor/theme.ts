/** Editor theme choice: stored in localStorage and mirrored on <html data-ed-theme> so tokens.css can switch every `.ed-app` root. */
export const THEMES = ['dark', 'grey'] as const;
export type EditorTheme = (typeof THEMES)[number];
export const THEME_LABEL: Record<EditorTheme, string> = { dark: '다크', grey: '그레이' };
export const THEME_KEY = 'studio.editor.theme';
export const THEME_ATTR = 'data-ed-theme';
export const DEFAULT_THEME: EditorTheme = 'dark';

export const isTheme = (v: unknown): v is EditorTheme => typeof v === 'string' && (THEMES as readonly string[]).includes(v);

const storage = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export function readTheme(store: Pick<Storage, 'getItem'> | null = storage()): EditorTheme {
  try {
    const v = store?.getItem(THEME_KEY);
    return isTheme(v) ? v : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/** The default theme carries no attribute, so an untouched page is byte-identical to before themes existed. */
export function applyTheme(theme: EditorTheme, root: Pick<Element, 'setAttribute' | 'removeAttribute'> | null = typeof document === 'undefined' ? null : document.documentElement): void {
  if (!root) return;
  if (theme === DEFAULT_THEME) root.removeAttribute(THEME_ATTR);
  else root.setAttribute(THEME_ATTR, theme);
}

const listeners = new Set<() => void>();
let current: EditorTheme = readTheme();
applyTheme(current);

export const getTheme = (): EditorTheme => current;

export function setTheme(theme: EditorTheme, store: Pick<Storage, 'setItem' | 'removeItem'> | null = storage()): void {
  current = theme;
  try {
    if (theme === DEFAULT_THEME) store?.removeItem(THEME_KEY);
    else store?.setItem(THEME_KEY, theme);
  } catch {
    /* storage unavailable: the choice lasts for this page only */
  }
  applyTheme(theme);
  for (const l of listeners) l();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
