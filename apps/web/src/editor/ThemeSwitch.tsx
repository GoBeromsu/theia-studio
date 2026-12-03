import { useSyncExternalStore } from 'react';
import { DEFAULT_THEME, THEMES, THEME_LABEL, getTheme, isTheme, setTheme, subscribeTheme } from './theme.ts';
import { Segmented } from './ui/index.ts';

/** Theme picker (settings → 화면). */
export function ThemeSwitch() {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, () => DEFAULT_THEME);
  return (
    <Segmented aria-label="테마" data-testid="theme-switch" data-theme-value={theme} value={theme}
      onValueChange={(v) => { if (isTheme(v)) setTheme(v); }}
      options={THEMES.map((t) => ({ value: t, label: THEME_LABEL[t] }))} />
  );
}

export default ThemeSwitch;
