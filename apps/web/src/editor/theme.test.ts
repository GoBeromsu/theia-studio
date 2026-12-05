import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_THEME, THEME_ATTR, THEME_KEY, THEMES, applyTheme, readTheme, setTheme, getTheme, subscribeTheme } from './theme.ts';

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');
const sharedCss = readFileSync(new URL('../design-system.css', import.meta.url), 'utf8');
/** Read the emitted palette AND the editor adapter, not a duplicate array of expected hex values. */
function block(marker: string, source = css): Record<string, string> {
  const at = source.indexOf(marker);
  if (at < 0) throw new Error(`Missing selector: ${marker}`);
  const body = source.slice(source.indexOf('{', at) + 1, source.indexOf('}', at)).replace(/\/\*[\s\S]*?\*\//g, '');
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
const dark = block('.ed-app {');
const sharedDark = block(':root, .ed-app, .studio-editor-loading', sharedCss);
const greyRoot = ".ed-app[data-theme='grey']";
const themes = {
  dark: { ...sharedDark, ...dark },
  grey: { ...sharedDark, ...block(greyRoot, sharedCss), ...dark, ...block(greyRoot) },
};
function resolved(vars: Record<string, string>, key: string, visited = new Set<string>()): string {
  const value = vars[key];
  if (!value || visited.has(key)) throw new Error(`Missing/cyclic token: ${key}`);
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  return ref ? resolved(vars, ref[1]!, visited.add(key)) : value;
}

const lin = (c: number): number => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not an opaque hex colour: ${hex}`);
  const n = parseInt(m[1]!, 16);
  return 0.2126 * lin(((n >> 16) & 255) / 255) + 0.7152 * lin(((n >> 8) & 255) / 255) + 0.0722 * lin((n & 255) / 255);
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe('theme tokens', () => {
  it('grey overrides only colour tokens that dark defines', () => {
    const grey = block(".ed-app[data-theme='grey']");
    for (const k of Object.keys(grey)) {
      expect(dark[k], k).toBeDefined();
      expect(k.startsWith('--c-'), k).toBe(true);
    }
  });
  for (const [name, t] of Object.entries(themes)) {
    const on = (fg: string, bg: string): number => contrast(resolved(t, fg), resolved(t, bg));
    it(`${name}: 12px text is at least 4.5:1 on the surfaces it sits on`, () => {
      for (const bg of ['--c-gap', '--c-panel', '--c-head', '--c-field', '--c-raise', '--c-raise-2']) {
        expect(on('--c-text', bg), `text on ${bg}`).toBeGreaterThanOrEqual(4.5);
        expect(on('--c-text-2', bg), `text-2 on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const bg of ['--c-gap', '--c-panel', '--c-head', '--c-field']) {
        expect(on('--c-text-3', bg), `text-3 on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      // Metadata must remain readable after hovering or selecting the row.
      expect(on('--c-text-3', '--c-raise')).toBeGreaterThanOrEqual(4.5);
      expect(on('--c-text-3', '--c-raise-2')).toBeGreaterThanOrEqual(4.5);
      expect(resolved(t, '--c-accent')).not.toBe(resolved(t, '--ui-focus'));
    });
    it(`${name}: accent, status colours and the primary button read`, () => {
      for (const fg of ['--c-accent', '--c-danger', '--c-ok', '--c-warn']) {
        expect(on(fg, '--c-panel'), `${fg} on panel`).toBeGreaterThanOrEqual(4.5);
        expect(on(fg, '--c-gap'), `${fg} on gap`).toBeGreaterThanOrEqual(4.5);
      }
      expect(on('--c-gap', '--c-text')).toBeGreaterThanOrEqual(7); // white button, dark label
      expect(on('--c-line-2', '--c-panel')).toBeGreaterThan(1.2); // control borders are visible
    });
  }
});

describe('theme choice', () => {
  const mem = (init: Record<string, string> = {}) => {
    const m = new Map(Object.entries(init));
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
  };
  const el = () => {
    const attrs = new Map<string, string>();
    return { setAttribute: (k: string, v: string) => void attrs.set(k, v), removeAttribute: (k: string) => void attrs.delete(k), attrs };
  };
  it('reads only known themes', () => {
    expect(readTheme(mem())).toBe(DEFAULT_THEME);
    expect(readTheme(mem({ [THEME_KEY]: 'grey' }))).toBe('grey');
    expect(readTheme(mem({ [THEME_KEY]: 'amber' }))).toBe('dark');
    expect(readTheme({ getItem: () => { throw new Error('blocked'); } })).toBe('dark');
    expect(THEMES).toEqual(['dark', 'grey']);
  });
  it('the default theme leaves no attribute behind', () => {
    const root = el();
    applyTheme('grey', root);
    expect(root.attrs.get(THEME_ATTR)).toBe('grey');
    applyTheme('dark', root);
    expect(root.attrs.has(THEME_ATTR)).toBe(false);
  });
  it('setTheme stores, notifies, and clears the key for the default', () => {
    const store = mem();
    let calls = 0;
    const off = subscribeTheme(() => calls++);
    setTheme('grey', store);
    expect(getTheme()).toBe('grey');
    expect(store.m.get(THEME_KEY)).toBe('grey');
    setTheme('dark', store);
    expect(store.m.has(THEME_KEY)).toBe(false);
    off();
    setTheme('dark', store);
    expect(calls).toBe(2);
  });
});
