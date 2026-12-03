#!/usr/bin/env node
// Spike S4 probe (plan 5.2, WS5a): read-only reachability of the YouTube Studio editors the Data API cannot drive
// (end screen, pinned comment, related video, translated thumbnail) with Playwright on a Chrome profile.
// It only navigates and inspects the page: no clicks unless --open-editors (which opens editor panels and menus,
// never a Save/Publish/Pin button), and every Studio request that could change data is aborted by page.route.
// It prints a JSON report; it never prints, saves or copies cookies or tokens.
//
//   node packages/publishing/scripts/s4-studio-probe.ts --profile <chrome profile dir> [--video <private video id>] [--open-editors] [--headed]
//
// Lives in packages/publishing because the playwright import is allowed only there (tools/ownership).
import { chromium, type Page } from "playwright-core";

interface Args {
  profile: string;
  video: string | null;
  openEditors: boolean;
  headed: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? (argv[i + 1] ?? null) : null;
  };
  const profile = get("--profile");
  if (!profile) throw new Error("--profile <chrome profile dir> is required");
  return { profile, video: get("--video"), openEditors: argv.includes("--open-editors"), headed: argv.includes("--headed") };
}

/** Studio/YouTube internal API calls that write. Reads (get_*, list_*, browse) still pass. */
const WRITE_ENDPOINT = /\/youtubei\/v1\/(?:video_manager\/metadata_update|creator\/(?:update|create|delete|set)|comment\/(?:create|perform_comment_action|update)|upload|playlist\/(?:create|edit))/i;

interface Probe {
  name: string;
  url: string;
  finalUrl: string;
  redirectedToLogin: boolean;
  found: Record<string, boolean>;
  note?: string;
}

async function goto(page: Page, url: string): Promise<{ finalUrl: string; redirectedToLogin: boolean }> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  const finalUrl = new URL(page.url());
  return { finalUrl: `${finalUrl.origin}${finalUrl.pathname}`, redirectedToLogin: finalUrl.host === "accounts.google.com" };
}

async function present(page: Page, checks: Record<string, string>): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const [name, selector] of Object.entries(checks)) out[name] = (await page.locator(selector).count().catch(() => 0)) > 0;
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const ctx = await chromium.launchPersistentContext(args.profile, { channel: "chrome", headless: !args.headed, viewport: { width: 1440, height: 900 } });
  const blocked: string[] = [];
  const navigations: string[] = [];
  await ctx.route("**/*", (route) => {
    const req = route.request();
    if (req.method() !== "GET" && WRITE_ENDPOINT.test(req.url())) {
      blocked.push(new URL(req.url()).pathname);
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) navigations.push(new URL(f.url()).host);
  });
  const probes: Probe[] = [];
  try {
    const home = "https://studio.youtube.com/";
    probes.push({ name: "studio_home", url: home, ...(await goto(page, home)), found: {} });
    if (args.video && !probes[0]?.redirectedToLogin) {
      const v = args.video;
      const details = `https://studio.youtube.com/video/${v}/edit`;
      const nav = await goto(page, details);
      const found = await present(page, {
        metadata_editor: "ytcp-video-metadata-editor",
        title_box: "#title-textarea",
        end_screen_entry: "#endscreen-editor-link, ytcp-text-dropdown-trigger:has-text('End screen'), :text('End screen')",
        related_video_field: ":text('Related video'), ytcp-video-metadata-related-video",
        show_more_button: "ytcp-button#toggle-button, :text('Show more')",
        save_button: "ytcp-button#save",
      });
      if (args.openEditors && found.show_more_button) {
        await page.locator("ytcp-button#toggle-button, :text('Show more')").first().click();
        Object.assign(found, await present(page, { related_video_field_after_show_more: ":text('Related video')" }));
      }
      probes.push({ name: "video_details", url: details, ...nav, found });

      if (args.openEditors && found.end_screen_entry) {
        await page.locator("#endscreen-editor-link, :text('End screen')").first().click();
        await page.waitForTimeout(3000);
        probes.push({
          name: "end_screen_editor",
          url: details,
          finalUrl: new URL(page.url()).pathname,
          redirectedToLogin: false,
          found: await present(page, {
            editor_dialog: "ytve-endscreen-editor, ytve-editor, [aria-label*='End screen' i]",
            add_element: ":text('Element'), :text('Add element')",
            import_from_video: ":text('Import from video')",
          }),
          note: "opened only; the dialog is closed without saving",
        });
        await page.keyboard.press("Escape");
      }

      const languages = `https://studio.youtube.com/video/${v}/translations`;
      probes.push({
        name: "languages",
        url: languages,
        ...(await goto(page, languages)),
        found: await present(page, {
          languages_page: "ytgn-video-translations-section, ytgn-video-translations",
          add_language: ":text('Add language')",
          thumbnail_column: ":text('Thumbnail')",
        }),
      });

      const comments = `https://studio.youtube.com/video/${v}/comments`;
      const cnav = await goto(page, comments);
      const cfound = await present(page, { comments_page: "ytcp-comment-thread, ytcp-comments-section, :text('Comments')", comment_action_menu: "ytcp-comment ytcp-icon-button#action-menu-button" });
      if (args.openEditors && cfound.comment_action_menu) {
        await page.locator("ytcp-comment ytcp-icon-button#action-menu-button").first().click();
        Object.assign(cfound, await present(page, { pin_menu_item: "tp-yt-paper-item:has-text('Pin'), :text('Pin')" }));
        await page.keyboard.press("Escape");
      }
      probes.push({ name: "comments", url: comments, ...cnav, found: cfound });
    }
  } finally {
    await ctx.close();
  }
  console.log(JSON.stringify({ probes, blockedWriteRequests: blocked, mainFrameHosts: [...new Set(navigations)] }, null, 2));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
