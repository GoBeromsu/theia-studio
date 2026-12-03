// The production StudioBrowser (S4 finding 1, R11): Playwright drives the installed Google Chrome
// (channel "chrome") on the dedicated persistent profile <data_root>/chrome-profile, which the orchestrator signs in
// once (setup step 4). Headed by default (R11: real Chrome, visible window). Nothing here reads, prints or copies
// cookies, tokens or storage; workers can never read the profile (mandatoryDenyRead, C3).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CHROME_PROFILE_DIR } from "@studio/contracts";
import { chromium, type BrowserContext } from "playwright-core";
import type { StudioBrowser, StudioSession } from "./driver.ts";

export interface ChromeProfileOptions {
  /** settings.data_root (absolute); the profile is <dataRoot>/chrome-profile. */
  dataRoot: string;
  headless?: boolean;
}

export interface PersistentChrome extends StudioBrowser {
  /** Closes the Chrome window; the next open() starts it again. */
  dispose(): Promise<void>;
}

/** One Chrome per profile at a time: the persistent context is started lazily and shared by sequential tasks. */
export function persistentChrome(opts: ChromeProfileOptions): PersistentChrome {
  const profile = join(opts.dataRoot, CHROME_PROFILE_DIR);
  let context: Promise<BrowserContext> | null = null;
  const start = async (): Promise<BrowserContext> => {
    if (!existsSync(profile)) throw new Error(`dedicated Chrome profile ${CHROME_PROFILE_DIR} does not exist under the data root; run setup step 4 first`);
    const ctx = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: opts.headless ?? false });
    ctx.on("close", () => {
      context = null;
    });
    return ctx;
  };
  return {
    async open(): Promise<StudioSession> {
      context ??= start();
      let ctx: BrowserContext;
      try {
        ctx = await context;
      } catch (err) {
        context = null;
        throw err;
      }
      const page = await ctx.newPage();
      return { page, close: () => page.close() };
    },
    async dispose() {
      const c = context;
      context = null;
      if (c) await (await c).close();
    },
  };
}
