import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const store = new Map<string, string>([['theia:locale', 'en']]);
(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
(globalThis as any).document = { documentElement: { lang: 'ko' } };

describe('theiaLocale', () => {
  it('restores stored locale, persists changes, mirrors html lang', async () => {
    const m = await import('./theiaLocale.ts');
    expect(m.getLocale()).toBe('en');
    expect((globalThis as any).document.documentElement.lang).toBe('en');
    expect(m.label('exposure')).toBe('Exposure');
    expect(m.intlTag()).toBe('en-US');
    let calls = 0;
    m.setLocale('ko');
    expect(store.get(m.LOCALE_KEY)).toBe('ko');
    expect((globalThis as any).document.documentElement.lang).toBe('ko');
    expect(m.tr('저장', 'Save')).toBe('저장');
    function Probe() { const { t } = m.useTheiaLocale(); calls++; return <span>{t('설정', 'Settings')}</span>; }
    expect(renderToStaticMarkup(<Probe />)).toContain('설정');
    expect(calls).toBe(1);
  });
});
