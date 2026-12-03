import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

// System Chrome includes H.264/AAC. Playwright still launches a NEW, temporary profile.
// Linux/CI may install the matching bundled chromium or supply an explicit executable.
const executablePath = process.env.STUDIO_E2E_CHROMIUM || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(existsSync);

export default defineConfig({
  testDir: './editor-e2e', testMatch: '**/*.spec.ts',
  outputDir: process.env.STUDIO_E2E_OUTPUT_DIR || './dist/editor-e2e-results',
  workers: 2, fullyParallel: true, retries: 0, forbidOnly: !!process.env.CI,
  reporter: 'list', timeout: 90_000, expect: { timeout: 10_000 },
  use: {
    browserName: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
    actionTimeout: 10_000, navigationTimeout: 20_000, serviceWorkers: 'block',
    trace: 'retain-on-failure', screenshot: 'only-on-failure',
    launchOptions: { executablePath },
  },
});
