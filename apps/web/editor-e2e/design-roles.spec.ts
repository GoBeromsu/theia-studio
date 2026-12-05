import type { Locator } from '@playwright/test';
import { expect, ready, test } from './fixtures.ts';

// Resolve the role as a CSS colour in the actual scoped theme (not a second copy of the hex palette).
const paint = (el: Locator, role: string) => el.evaluate((node, name) => {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`;
  node.appendChild(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}, role);

for (const theme of ['dark', 'grey'] as const) {
  test(`${theme} editor: selection, focus and time stay distinct under OS light`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    if (theme === 'grey') await page.addInitScript(() => localStorage.setItem('studio.editor.theme', 'grey'));
    await ready(page);
    const root = page.getByTestId('cutroom'), tab = page.getByTestId('tool-media');
    const project = page.getByTestId('project-menu'), action = page.getByTestId('export-open');
    await expect(root).toHaveCSS('color-scheme', 'dark');
    await expect(tab).toHaveCSS('background-color', await paint(tab, '--ui-selected'));
    await expect(action).toHaveCSS('border-radius', await root.evaluate(el => getComputedStyle(el).getPropertyValue('--ui-radius-md').trim()));
    await expect(page.getByTestId('tl-playhead')).toHaveCSS('background-color', await paint(root, '--ui-time'));
    expect(await paint(root, '--ui-time')).not.toBe(await paint(root, '--ui-focus'));
    await tab.focus(); await page.keyboard.press('Tab');
    await expect(page.locator(':focus-visible')).toHaveCSS('outline-color', await paint(root, '--ui-focus'));
    await page.getByTestId('sessions-toggle').focus();
    await page.keyboard.press('Enter'); // use the keyboard, including to reveal the current-session menu
    await expect(project).toBeVisible();
    await project.focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
    await expect(project).toBeFocused();
    await expect(project).toHaveCSS('outline-color', await paint(root, '--ui-focus'));
    await page.keyboard.press('Space');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu).toHaveCSS('color-scheme', 'dark');
    expect(await paint(menu, '--ui-panel')).toBe(await paint(root, '--ui-panel'));
  });
}
