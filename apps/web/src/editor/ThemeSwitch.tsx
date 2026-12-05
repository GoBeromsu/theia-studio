import { Check } from 'lucide-react';
import { RadioGroup } from 'radix-ui';
import { useSyncExternalStore } from 'react';
import { DEFAULT_THEME, THEMES, THEME_LABEL, getTheme, isTheme, setTheme, subscribeTheme, type EditorTheme } from './theme.ts';
import { L, useTheiaLocale } from './theiaLocale.ts';
import { Button } from './ui/index.ts';

/** Each miniature is its own token scope, independent of the theme currently applied to the dialog. */
function WorkbenchPreview({ theme }: { theme: EditorTheme }) {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 128 64" className="ed-app block min-h-0 rounded-sm" data-theme={theme}>
      <rect width="128" height="64" fill="var(--c-gap)" />
      {/* Tool rail and media bin */}
      <rect width="11" height="64" fill="var(--c-head)" />
      <rect x="2" y="3" width="7" height="7" rx="1" fill="var(--c-raise-2)" />
      <path d="M4 6.5h3M4 15h3M4 22h3M4 29h3" stroke="var(--c-text-2)" strokeWidth="1.5" />
      <rect x="12" width="34" height="35" fill="var(--c-panel)" />
      <path d="M16 5h13" stroke="var(--c-text-2)" />
      <path d="M16 12h25M16 18h19M16 24h22" stroke="var(--c-line-2)" strokeWidth="2" />
      {/* Program monitor, letterboxed frame and transport scrubber */}
      <rect x="47" width="81" height="35" fill="var(--c-panel)" />
      <rect x="63" y="3" width="49" height="25" rx="1" fill="var(--c-field)" />
      <path d="M63 26l13-12 9 7 9-9 18 14v2H63z" fill="var(--c-raise-2)" />
      <circle cx="100" cy="9" r="2.5" fill="var(--c-text-3)" />
      <path d="M76 32h23" stroke="var(--c-line-2)" />
      {/* Edit timeline: ruler, split video clips, audio waveform and playhead */}
      <rect x="12" y="36" width="116" height="28" fill="var(--c-panel)" />
      <path d="M17 40h106" stroke="var(--c-line-2)" strokeDasharray="1 6" />
      <g fill="var(--c-video-bg)" stroke="var(--c-video)" strokeWidth="0.8">
        <rect x="17" y="44" width="40" height="6" rx="1" />
        <rect x="60" y="44" width="52" height="6" rx="1" />
      </g>
      <rect x="17" y="53" width="95" height="7" rx="1" fill="var(--c-audio-bg)" />
      <path d="M19 56.5h7l2-2 2 4 2-3 2 1h9l2-1 2 2 2-3 2 3 2-1h12l2-2 2 3 2-2 2 1h12l3-2 2 3 2-2 2 1h12" fill="none" stroke="var(--c-wave)" strokeWidth="0.9" />
      <path d="M74 37h6l-3 4z" fill="var(--c-accent)" />
      <path d="M77 40v22" stroke="var(--c-accent)" strokeWidth="1.25" />
    </svg>
  );
}

export function ThemeSwitch() {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, () => DEFAULT_THEME);
  const { t } = useTheiaLocale();
  return (
    <RadioGroup.Root aria-label={t(...L.theme)} orientation="horizontal" data-testid="theme-switch" data-theme-value={theme}
      className="grid w-64 max-w-full min-w-0 grid-cols-2 gap-2" value={theme}
      onKeyDownCapture={(event) => {
        // Radix defers roving focus. A quick tap can release the key before focus arrives,
        // leaving the new card focused but the old theme selected. Commit both in one event.
        const dir = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
        const i = THEMES.indexOf(theme), n = THEMES.length;
        const next = event.key === 'ArrowRight' ? (i + dir + n) % n : event.key === 'ArrowLeft' ? (i - dir + n) % n
          : event.key === 'Home' ? 0 : event.key === 'End' ? n - 1 : -1;
        if (next < 0 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault(); event.stopPropagation();
        const choice = THEMES[next]!;
        setTheme(choice);
        event.currentTarget.querySelector<HTMLButtonElement>(`button[value="${choice}"]`)?.focus();
      }}
      onValueChange={(value) => { if (isTheme(value)) setTheme(value); }}>
      {THEMES.map((option) => (
        <RadioGroup.Item key={option} value={option} asChild>
          <Button variant="ghost" className="h-auto min-w-0 flex-col items-stretch gap-0 overflow-hidden border border-line p-1 data-[state=checked]:border-fg-2 data-[state=checked]:bg-selected data-[state=checked]:text-selected-fg [&_svg]:h-auto [&_svg]:w-full">
            <WorkbenchPreview theme={option} />
            <span className="flex min-h-6 items-center justify-between gap-1 px-1 pt-1">
              {t(THEME_LABEL[option], option === 'dark' ? 'Dark' : 'Grey')}
              <RadioGroup.Indicator aria-hidden="true" className="w-4 shrink-0"><Check /></RadioGroup.Indicator>
            </span>
          </Button>
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

export default ThemeSwitch;
