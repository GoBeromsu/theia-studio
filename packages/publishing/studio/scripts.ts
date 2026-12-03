// Deterministic Playwright scripts, one per StudioTask kind (C12 step 1), and the readback each task is judged
// by. Every script starts from the task's own Studio page and touches only that video's editor; the selectors are
// UNVERIFIED (selectors.ts). A readback reloads the page (or reads the Data API where one exists) so a task is
// done only when the saved state shows it, never because a click returned.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { JsonValue, YouTubeRead } from "@studio/contracts";
import type { StudioTask } from "@studio/youtube";
import type { Page } from "playwright-core";
import type { StudioSection } from "./allowlist.ts";
import { SELECTORS as S } from "./selectors.ts";

export interface ScriptEnv {
  page: Page;
  /** Per-step timeout of the deterministic script. */
  timeoutMs: number;
  read: YouTubeRead;
  /** Loads the task video's Studio section through the allowlist (throws on a blocked or expired navigation). */
  open(section: StudioSection): Promise<void>;
}

export interface StudioReadback {
  ok: boolean;
  value: JsonValue;
  detail: string;
}

export interface TaskScript<K extends StudioTask["kind"]> {
  /** Page the task starts on (also the fallback's starting page). */
  section: StudioSection;
  /** Read-only tasks write no publish_actions row. */
  readOnly: boolean;
  run(env: ScriptEnv, task: Extract<StudioTask, { kind: K }>): Promise<void>;
  readback(env: ScriptEnv, task: Extract<StudioTask, { kind: K }>): Promise<StudioReadback>;
  /** What the owner is asked to do by hand when the script and the fallback both fail (AC10b). */
  instructions(task: Extract<StudioTask, { kind: K }>): string;
}

export const fileSha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

const studio = (id: string, section: StudioSection) => `https://studio.youtube.com/video/${id}/${section}`;

async function waitSaved(env: ScriptEnv, selector: string): Promise<void> {
  // Studio disables Save once nothing is left unsaved (UNVERIFIED).
  await env.page.waitForFunction((sel) => document.querySelector(sel)?.hasAttribute("disabled") === true, selector, { timeout: env.timeoutMs });
}

const endScreen: TaskScript<"end_screen"> = {
  section: "edit",
  readOnly: false,
  async run(env, task) {
    const { page, timeoutMs: timeout } = env;
    await page.click(S.edit.endScreen.open, { timeout });
    await page.locator(S.edit.endScreen.dialog).waitFor({ state: "visible", timeout });
    await page.click(S.edit.endScreen.clear, { timeout });
    for (const e of task.elements) {
      await page.selectOption(S.edit.endScreen.kind, e.kind, { timeout });
      await page.fill(S.edit.endScreen.target, e.target ?? "", { timeout });
      await page.click(S.edit.endScreen.add, { timeout });
    }
    await page.click(S.edit.endScreen.save, { timeout });
    await page.locator(S.edit.endScreen.dialog).waitFor({ state: "hidden", timeout });
  },
  async readback(env, task) {
    await env.open("edit");
    const { page, timeoutMs: timeout } = env;
    await page.click(S.edit.endScreen.open, { timeout });
    await page.locator(S.edit.endScreen.dialog).waitFor({ state: "visible", timeout });
    const elements = await page.locator(S.edit.endScreen.element).evaluateAll((nodes) =>
      nodes.map((n) => ({ kind: n.getAttribute("data-kind") ?? "", target: n.getAttribute("data-target") || null })),
    );
    const want = task.elements.map((e) => ({ kind: e.kind, target: e.target }));
    const ok = JSON.stringify(elements) === JSON.stringify(want);
    return { ok, value: { elements }, detail: ok ? `${elements.length} end screen elements saved` : `end screen reads ${JSON.stringify(elements)}, planned ${JSON.stringify(want)}` };
  },
  instructions: (task) =>
    `Open ${studio(task.videoId, "edit")}, open "End screen", remove the existing elements, add ${task.elements.map((e) => (e.target ? `${e.kind} ${e.target}` : e.kind)).join(", ") || "no elements"} and save.`,
};

const relatedVideo: TaskScript<"related_video"> = {
  section: "edit",
  readOnly: false,
  async run(env, task) {
    const { page, timeoutMs: timeout } = env;
    await page.click(S.edit.showMore, { timeout });
    await page.fill(S.edit.related.input, task.relatedVideoId, { timeout });
    await page.click(S.edit.save, { timeout });
    await waitSaved(env, S.edit.save);
  },
  async readback(env, task) {
    await env.open("edit");
    const { page, timeoutMs: timeout } = env;
    await page.click(S.edit.showMore, { timeout });
    const value = await page.inputValue(S.edit.related.input, { timeout });
    const ok = value === task.relatedVideoId;
    return { ok, value: { related_video: value || null }, detail: ok ? `related video ${value}` : `related video reads "${value}", planned ${task.relatedVideoId}` };
  },
  instructions: (task) => `Open ${studio(task.videoId, "edit")}, click "Show more", set "Related video" to ${task.relatedVideoId} and save.`,
};


const pinComment: TaskScript<"pin_comment"> = {
  section: "comments",
  readOnly: false,
  async run(env, task) {
    const { page, timeoutMs: timeout } = env;
    const comment = page.locator(`${S.comments.comment}[data-comment-id="${task.commentId}"]`);
    // Posting the text is commentThreads.insert, not Studio (S3); this task only pins the owner's comment.
    await comment.waitFor({ state: "visible", timeout });
    if ((await comment.locator(S.comments.pinnedBadge).count()) > 0) return;
    await comment.locator(S.comments.menu).click({ timeout });
    await page.click(S.comments.pinItem, { timeout });
    await page.click(S.comments.confirm, { timeout });
    await comment.locator(S.comments.pinnedBadge).waitFor({ state: "visible", timeout });
  },
  async readback(env, task) {
    const own = await env.read.listOwnerComments(task.videoId);
    const hit = own.find((c) => c.id === task.commentId && c.text === task.text);
    if (!hit) return { ok: false, value: { comment_id: null, text: task.text, pinned: false }, detail: "no owner comment with the pinned text (commentThreads.list)" };
    await env.open("comments");
    const pinned = (await env.page.locator(`${S.comments.comment}[data-comment-id="${task.commentId}"]`).locator(S.comments.pinnedBadge).count()) > 0;
    return { ok: pinned, value: { comment_id: hit.id, text: hit.text, pinned }, detail: pinned ? `comment ${hit.id} is pinned` : `comment ${hit.id} exists but Studio shows it unpinned` };
  },
  instructions: (task) => `Open ${studio(task.videoId, "comments")}, find your comment "${task.text}" (id ${task.commentId}), open its menu and choose Pin.`,
};

const testCompare: TaskScript<"test_compare"> = {
  section: "edit",
  readOnly: false,
  async run(env, task) {
    const { page, timeoutMs: timeout } = env;
    await page.click(S.edit.testCompare.open, { timeout });
    await page.locator(S.edit.testCompare.dialog).waitFor({ state: "visible", timeout });
    await page.setInputFiles(S.edit.testCompare.files, task.files, { timeout });
    await page.click(S.edit.testCompare.save, { timeout });
    await page.locator(S.edit.testCompare.dialog).waitFor({ state: "hidden", timeout });
  },
  async readback(env, task) {
    await env.open("edit");
    const { page, timeoutMs: timeout } = env;
    await page.click(S.edit.testCompare.open, { timeout });
    await page.locator(S.edit.testCompare.dialog).waitFor({ state: "visible", timeout });
    const shas = await page.locator(S.edit.testCompare.item).evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-sha256") ?? ""));
    const want = task.files.map(fileSha256);
    const ok = JSON.stringify(shas) === JSON.stringify(want);
    return { ok, value: { thumbnails: shas }, detail: ok ? `${shas.length} test and compare thumbnails` : `test and compare reads ${shas.length} thumbnails that differ from the ${want.length} approved files` };
  },
  instructions: (task) => `Open ${studio(task.videoId, "edit")}, open "Test & compare" and upload these ${task.files.length} thumbnails in order: ${task.files.join(", ")}.`,
};

const translatedThumbnail: TaskScript<"translated_thumbnail"> = {
  section: "translations",
  readOnly: false,
  async run(env, task) {
    const { page, timeoutMs: timeout } = env;
    const row = page.locator(S.translations.row(task.language));
    await row.locator(S.translations.thumbnailButton).click({ timeout });
    await row.locator(S.translations.thumbnailFile).setInputFiles(task.file, { timeout });
    await row.locator(S.translations.thumbnailSet).waitFor({ state: "attached", timeout });
  },
  async readback(env, task) {
    await env.open("translations");
    const set = env.page.locator(S.translations.row(task.language)).locator(S.translations.thumbnailSet);
    const sha = (await set.count()) > 0 ? await set.first().getAttribute("data-sha256", { timeout: env.timeoutMs }) : null;
    const ok = sha === fileSha256(task.file);
    return { ok, value: { language: task.language, sha256: sha }, detail: ok ? `${task.language} thumbnail set` : `${task.language} thumbnail reads ${sha ?? "none"}` };
  },
  instructions: (task) => `Open ${studio(task.videoId, "translations")}, in the ${task.language} row upload the thumbnail ${task.file}.`,
};

async function readAutoDub(env: ScriptEnv): Promise<{ enabled: boolean; languages: string[] }> {
  const { page, timeoutMs: timeout } = env;
  const enabled = (await page.getAttribute(S.translations.autoDubToggle, "aria-checked", { timeout })) === "true";
  const languages = await page.locator(S.translations.autoDubLanguage).evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-language") ?? ""));
  return { enabled, languages };
}

const autoDubRead: TaskScript<"auto_dub_read"> = {
  section: "translations",
  readOnly: true,
  async run() {},
  async readback(env) {
    const value = await readAutoDub(env);
    return { ok: true, value, detail: `automatic dubbing ${value.enabled ? "on" : "off"}` };
  },
  instructions: (task) => `Open ${studio(task.videoId, "translations")} and note whether automatic dubbing is on and for which languages.`,
};

const autoDubChange: TaskScript<"auto_dub_change"> = {
  section: "translations",
  readOnly: false,
  async run(env, task) {
    const { page, timeoutMs: timeout } = env;
    if ((await readAutoDub(env)).enabled === task.enabled) return;
    await page.click(S.translations.autoDubToggle, { timeout });
    await page.click(S.translations.autoDubSave, { timeout });
    await waitSaved(env, S.translations.autoDubSave);
  },
  async readback(env, task) {
    await env.open("translations");
    const value = await readAutoDub(env);
    const ok = value.enabled === task.enabled;
    return { ok, value, detail: ok ? `automatic dubbing ${task.enabled ? "on" : "off"}` : `automatic dubbing reads ${value.enabled ? "on" : "off"}` };
  },
  instructions: (task) => `Open ${studio(task.videoId, "translations")} and turn automatic dubbing ${task.enabled ? "on" : "off"}.`,
};

export const SCRIPTS: { [K in StudioTask["kind"]]: TaskScript<K> } = {
  end_screen: endScreen,
  related_video: relatedVideo,
  pin_comment: pinComment,
  test_compare: testCompare,
  translated_thumbnail: translatedThumbnail,
  auto_dub_read: autoDubRead,
  auto_dub_change: autoDubChange,
};

export function scriptFor<K extends StudioTask["kind"]>(kind: K): TaskScript<K> {
  return SCRIPTS[kind];
}
