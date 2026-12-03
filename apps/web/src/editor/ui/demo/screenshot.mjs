#!/usr/bin/env node
// Screenshots of the kit demo page in both themes, from the running dev server (never starts or stops one).
// Usage: node apps/web/src/editor/ui/demo/screenshot.mjs [outDir] [baseUrl]    default: ./kit-shots http://localhost:5173
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';

const out = resolve(process.argv[2] ?? 'kit-shots');
const base = process.argv[3] ?? 'http://localhost:5173';
mkdirSync(out, { recursive: true });
// Same browser choice as playwright.editor.config.ts: STUDIO_E2E_CHROMIUM, system Chrome, then any Playwright build already on disk.
const cache = join(homedir(), 'Library/Caches/ms-playwright');
const shells = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse().map((d) => join(cache, d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell')) : [];
const executablePath = [process.env.STUDIO_E2E_CHROMIUM, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ...shells].find((p) => p && existsSync(p));
const browser = await chromium.launch({ executablePath });
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 760 }, deviceScaleFactor: 2 });
  for (const theme of ['dark', 'grey']) {
    for (const open of ['', 'dialog', 'menu', 'select', 'popover', 'palette']) {
      await page.goto(`${base}/src/editor/ui/demo/index.html?theme=${theme}${open ? `&open=${open}` : ''}`);
      await page.getByTestId('kit-demo').waitFor();
      if (!open) await page.getByTestId('demo-split').hover();
      await page.waitForTimeout(500);
      const file = join(out, `kit-${theme}${open ? `-${open}` : ''}.png`);
      await page.screenshot({ path: file });
      console.log(file);
    }
  }
} finally {
  await browser.close();
}
