// @vitest-environment jsdom
import './ui/test-dom.ts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ThemeSwitch } from './ThemeSwitch.tsx';
import { DEFAULT_THEME, THEME_ATTR, THEME_KEY, setTheme } from './theme.ts';
import { setLocale } from './theiaLocale.ts';

describe('Appearance theme picker', () => {
  beforeEach(() => { setTheme(DEFAULT_THEME); setLocale('ko'); });
  afterEach(() => { act(() => { setTheme(DEFAULT_THEME); setLocale('ko'); }); });

  it('localizes both radio names and keeps each preview on its own palette when the editor changes', async () => {
    const user = userEvent.setup();
    render(<ThemeSwitch />);
    const group = screen.getByRole('radiogroup', { name: '테마' });
    expect(group).toBe(screen.getByTestId('theme-switch'));
    const dark = within(group).getByRole('radio', { name: '다크' });
    const grey = within(group).getByRole('radio', { name: '그레이' });
    await user.click(grey);
    expect(group.getAttribute('data-theme-value')).toBe('grey');
    expect(grey.getAttribute('aria-checked')).toBe('true');
    expect(dark.getAttribute('aria-checked')).toBe('false');
    expect(dark.querySelector('.ed-app[data-theme="dark"][aria-hidden="true"]')).not.toBeNull();
    expect(grey.querySelector('.ed-app[data-theme="grey"][aria-hidden="true"]')).not.toBeNull();
    expect(localStorage.getItem(THEME_KEY)).toBe('grey');
    expect(document.documentElement.getAttribute(THEME_ATTR)).toBe('grey');
    act(() => setLocale('en'));
    expect(screen.getByRole('radiogroup', { name: 'Theme' })).toBe(group);
    expect(within(group).getByRole('radio', { name: 'Dark' })).toBe(dark);
    expect(within(group).getByRole('radio', { name: 'Grey', checked: true })).toBe(grey);
  });

  it('enters on the current theme, selects with the keyboard, clears the default override, and tabs out', async () => {
    setTheme('grey');
    const user = userEvent.setup();
    render(<><ThemeSwitch /><button type="button">다음</button></>);
    const grey = screen.getByRole('radio', { name: '그레이', checked: true });
    const dark = screen.getByRole('radio', { name: '다크' });
    await user.tab();
    expect(document.activeElement).toBe(grey);
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => expect(dark.getAttribute('aria-checked')).toBe('true'));
    expect(document.activeElement).toBe(dark);
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
    expect(document.documentElement.hasAttribute(THEME_ATTR)).toBe(false);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '다음' }));
  });
});
