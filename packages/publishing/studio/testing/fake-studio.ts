// A local fake of the Studio editors for tests (AC10a, AC10b, AC28): HTML pages for
// studio.youtube.com/video/<id>/{edit,comments,translations} served from a Playwright context route, backed by the
// W0b fake YouTube replayer for videos, comments and privacy. Nothing leaves the machine: the context answers
// every request itself (unknown hosts are aborted) and Chrome resolves no host at all. The page structure follows
// the UNVERIFIED selectors of selectors.ts, so it proves the driver's logic, not Studio's real markup.
import type { PrivacyStatus, YouTubeVideoId } from "@studio/contracts";
import type { StudioTask } from "@studio/youtube";
import type { FakeYouTube } from "@studio/youtube/fake";
import { chromium, type Browser, type Route } from "playwright-core";
import type { StudioBrowser, StudioSession } from "../driver.ts";

export interface FakeStudioVideo {
  endScreen: { kind: string; target: string | null }[];
  relatedVideo: string | null;
  pinnedCommentIds: string[];
  testCompare: string[];
  translatedThumbnails: Record<string, string>;
  autoDub: { enabled: boolean; languages: string[] };
}

export interface FakeStudioFaults {
  /** Task kinds whose action controls (add, save, pin item, toggle) render under other ids: the script fails. */
  renamed: Set<StudioTask["kind"]>;
  /** Every Studio page sends the main frame to accounts.google.com (no Google session). */
  signedOut: boolean;
  /** The next save also flips this video public (an unapproved Studio side effect). */
  flipPublicOnSave: YouTubeVideoId | null;
}

export interface FakeStudioRequest {
  method: string;
  url: string;
  /** "page" (a Studio document), "api" (a save), "signin" or "aborted" (no fake answer). */
  served: "page" | "api" | "signin" | "aborted";
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const jsonIn = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

const freshVideo = (): FakeStudioVideo => ({ endScreen: [], relatedVideo: null, pinnedCommentIds: [], testCompare: [], translatedThumbnails: {}, autoDub: { enabled: false, languages: ["en", "es"] } });

export class FakeStudio {
  readonly youtube: FakeYouTube;
  readonly requests: FakeStudioRequest[] = [];
  readonly faults: FakeStudioFaults = { renamed: new Set(), signedOut: false, flipPublicOnSave: null };
  /** Languages offered on the translations page. */
  languages: string[] = ["en", "es"];
  readonly #videos = new Map<YouTubeVideoId, FakeStudioVideo>();

  constructor(youtube: FakeYouTube) {
    this.youtube = youtube;
  }

  video(id: YouTubeVideoId): FakeStudioVideo {
    let v = this.#videos.get(id);
    if (!v) {
      v = freshVideo();
      this.#videos.set(id, v);
    }
    return v;
  }

  /** Requests the fake answered or aborted (AC28 counts these). */
  get studioRequests(): FakeStudioRequest[] {
    return this.requests.filter((r) => r.served !== "aborted");
  }

  /** The context route handler: answers Studio pages and saves, a sign-in page, and aborts everything else. */
  async handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const record = (served: FakeStudioRequest["served"]) => this.requests.push({ method: req.method(), url: req.url(), served });
    if (url.host === "accounts.google.com") {
      record("signin");
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Sign in - Google Accounts</title><h1>Sign in</h1>" });
    }
    if (url.protocol !== "https:" || url.host !== "studio.youtube.com") {
      record("aborted");
      return route.abort("blockedbyclient");
    }
    const page = /^\/video\/([A-Za-z0-9_-]+)\/(edit|comments|translations)$/.exec(url.pathname);
    if (page && req.method() === "GET") {
      record("page");
      const [, id, section] = page as unknown as [string, YouTubeVideoId, "edit" | "comments" | "translations"];
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: await this.#page(id, section) });
    }
    const api = /^\/fake-studio\/([A-Za-z0-9_-]+)\/([a-z_]+)$/.exec(url.pathname);
    if (api && req.method() === "POST") {
      record("api");
      const [, id, op] = api as unknown as [string, YouTubeVideoId, string];
      try {
        const body = this.#save(id, op, JSON.parse(req.postData() ?? "{}") as Record<string, unknown>);
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      } catch (err) {
        return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) });
      }
    }
    record("page");
    return route.fulfill({ status: 404, contentType: "text/html", body: "<!doctype html><title>Not found</title>" });
  }

  #save(id: YouTubeVideoId, op: string, body: Record<string, unknown>): unknown {
    const v = this.video(id);
    if (!this.youtube.video(id)) throw new Error(`no video ${id}`);
    switch (op) {
      case "end_screen":
        v.endScreen = (body.elements as { kind: string; target: string | null }[]).map((e) => ({ kind: e.kind, target: e.target || null }));
        break;
      case "related_video":
        v.relatedVideo = String(body.related_video ?? "") || null;
        break;
      case "pin": {
        const commentId = String(body.comment_id);
        v.pinnedCommentIds = [commentId];
        break;
      }
      case "test_compare":
        v.testCompare = (body.sha256 as string[]).map(String);
        break;
      case "translated_thumbnail":
        v.translatedThumbnails[String(body.language)] = String(body.sha256);
        break;
      case "auto_dub":
        v.autoDub.enabled = body.enabled === true;
        break;
      case "privacy":
        // The visibility control of the details page: a real privacy change (what the app must never do).
        this.youtube.setPrivacyExternally(id, String(body.status) as PrivacyStatus);
        return { ok: true };
      default:
        throw new Error(`unknown save ${op}`);
    }
    if (this.faults.flipPublicOnSave) {
      this.youtube.setPrivacyExternally(this.faults.flipPublicOnSave, "public");
      this.faults.flipPublicOnSave = null;
    }
    return { ok: true };
  }

  #id(kind: StudioTask["kind"], id: string): string {
    return this.faults.renamed.has(kind) ? `${id}-v2` : id;
  }

  async #page(id: YouTubeVideoId, section: "edit" | "comments" | "translations"): Promise<string> {
    if (this.faults.signedOut) return `<!doctype html><title>Redirecting</title><script>location.replace("https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fstudio.youtube.com")</script>`;
    const v = this.video(id);
    const post = `async function post(op, body) { const r = await fetch("/fake-studio/${id}/" + op, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(await r.text()); return r.json(); }
async function sha256(file) { const d = await crypto.subtle.digest("SHA-256", await file.arrayBuffer()); return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join(""); }`;
    const head = `<!doctype html><html><head><meta charset="utf-8"><title>Video details - YouTube Studio</title></head><body>`;
    if (section === "edit") {
      const video = this.youtube.video(id);
      return `${head}
<h1>Video details</h1>
<a id="view-on-youtube" href="https://www.youtube.com/watch?v=${esc(id)}">View on YouTube</a>
<a id="other-video" href="https://studio.youtube.com/video/zzOTHERzzzz/edit">Previous video</a>
<button id="open-preview" onclick="location.href = 'https://www.youtube.com/watch?v=${esc(id)}'">Open preview</button>
<ytcp-video-metadata-visibility><span>Visibility: ${esc(video?.privacyStatus ?? "unknown")}</span>
  <button id="visibility-public" onclick="post('privacy', { status: 'public' })">Public</button>
  <button id="visibility-private" onclick="post('privacy', { status: 'private' })">Private</button>
</ytcp-video-metadata-visibility>
<button id="toggle-button" onclick="document.getElementById('more').hidden = false">Show more</button>
<div id="more" hidden>
  <ytcp-video-metadata-related-video><label for="related-input">Related video</label>
    <input id="related-input" value="${esc(v.relatedVideo ?? "")}" oninput="document.getElementById('${this.#id("related_video", "save")}').disabled = false">
  </ytcp-video-metadata-related-video>
</div>
<button id="${this.#id("related_video", "save")}" disabled onclick="post('related_video', { related_video: document.getElementById('related-input').value }).then(() => { this.disabled = true; })">Save</button>
<a id="endscreen-editor-link" href="#" onclick="event.preventDefault(); openEndScreen()">End screen</a>
<ytve-endscreen-editor hidden>
  <h2>End screen editor</h2>
  <button id="endscreen-clear" onclick="es = []; drawEs()">Remove all elements</button>
  <label for="endscreen-element-kind">Element type</label>
  <select id="endscreen-element-kind"><option value="video">Video</option><option value="playlist">Playlist</option><option value="subscribe">Subscribe</option><option value="best_for_viewer">Best for viewer</option></select>
  <label for="endscreen-element-target">Element target</label><input id="endscreen-element-target">
  <button id="${this.#id("end_screen", "endscreen-add-element")}" onclick="es.push({ kind: document.getElementById('endscreen-element-kind').value, target: document.getElementById('endscreen-element-target').value || null }); drawEs()">Add element</button>
  <div id="endscreen-elements"></div>
  <button id="${this.#id("end_screen", "endscreen-save")}" onclick="post('end_screen', { elements: es }).then(() => { document.querySelector('ytve-endscreen-editor').hidden = true; })">Save end screen</button>
</ytve-endscreen-editor>
<button id="test-compare-button" onclick="document.querySelector('ytcp-thumbnail-test-compare').hidden = false">Test &amp; compare</button>
<ytcp-thumbnail-test-compare hidden>
  <h2>Test &amp; compare</h2>
  <input type="file" multiple aria-label="Thumbnail files" id="test-compare-files">
  <div id="test-compare-list">${v.testCompare.map((s) => `<span class="test-compare-thumbnail" data-sha256="${esc(s)}">${esc(s.slice(0, 8))}</span>`).join("")}</div>
  <button id="${this.#id("test_compare", "test-compare-save")}" onclick="saveTestCompare()">Save thumbnails</button>
</ytcp-thumbnail-test-compare>
<script>
${post}
let es = ${jsonIn(v.endScreen)};
function drawEs() { document.getElementById("endscreen-elements").innerHTML = es.map((e) => '<span class="endscreen-element" data-kind="' + e.kind + '" data-target="' + (e.target ?? "") + '">' + e.kind + " " + (e.target ?? "") + "</span>").join(""); }
function openEndScreen() { document.querySelector("ytve-endscreen-editor").hidden = false; drawEs(); }
async function saveTestCompare() { const files = Array.from(document.getElementById("test-compare-files").files); const shas = []; for (const f of files) shas.push(await sha256(f)); await post("test_compare", { sha256: shas }); document.querySelector("ytcp-thumbnail-test-compare").hidden = true; }
</script></body></html>`;
    }
    if (section === "comments") {
      const comments = await this.youtube.listOwnerComments(id);
      return `${head}
<h1>Comments</h1>
${comments
  .map(
    (c) => `<ytcp-comment data-comment-id="${esc(c.id)}"><span id="content-text">${esc(c.text)}</span>${v.pinnedCommentIds.includes(c.id) ? `<span id="pinned-comment-badge">Pinned</span>` : ""}
  <ytcp-icon-button id="action-menu-button" role="button" aria-label="Action menu for comment: ${esc(c.text)}" onclick="openMenu('${esc(c.id)}')">&#8942;</ytcp-icon-button></ytcp-comment>`,
  )
  .join("\n")}
<tp-yt-paper-listbox id="menu" hidden><tp-yt-paper-item role="menuitem" test-id="${this.#id("pin_comment", "pin")}" onclick="document.getElementById('confirm-dialog').hidden = false">Pin</tp-yt-paper-item></tp-yt-paper-listbox>
<div id="confirm-dialog" hidden><p>Pin this comment?</p><button id="confirm-button" onclick="pin()">Pin</button></div>
<script>
${post}
let current = null;
function openMenu(id) { current = id; document.getElementById("menu").hidden = false; }
async function pin() { await post("pin", { comment_id: current }); document.querySelectorAll("#pinned-comment-badge").forEach((b) => b.remove()); const badge = document.createElement("span"); badge.id = "pinned-comment-badge"; badge.textContent = "Pinned"; document.querySelector('ytcp-comment[data-comment-id="' + current + '"]').append(badge); document.getElementById("confirm-dialog").hidden = true; document.getElementById("menu").hidden = true; }
</script></body></html>`;
    }
    return `${head}
<h1>Languages</h1>
${this.languages
  .map(
    (l) => `<ytgn-video-translation-row data-language="${esc(l)}"><span>${esc(l)}</span>
  <button class="thumbnail-button" aria-label="Add ${esc(l)} thumbnail">Add thumbnail</button>
  <input type="file" class="thumbnail-file" aria-label="${esc(l)} thumbnail file" onchange="setThumb('${esc(l)}', this)">
  ${v.translatedThumbnails[l] ? `<span class="thumbnail-set" data-sha256="${esc(v.translatedThumbnails[l]!)}">set</span>` : ""}</ytgn-video-translation-row>`,
  )
  .join("\n")}
<div id="auto-dub"><span>Automatic dubbing</span>
  <button id="auto-dub-toggle" role="switch" aria-label="Automatic dubbing" aria-checked="${v.autoDub.enabled}" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true'); document.getElementById('${this.#id("auto_dub_change", "auto-dub-save")}').disabled = false">Automatic dubbing</button>
  ${v.autoDub.languages.map((l) => `<span class="auto-dub-language" data-language="${esc(l)}">${esc(l)}</span>`).join("")}
  <button id="${this.#id("auto_dub_change", "auto-dub-save")}" aria-label="Save dubbing settings" disabled onclick="post('auto_dub', { enabled: document.querySelector('[role=switch]').getAttribute('aria-checked') === 'true' }).then(() => { this.disabled = true; })">Save</button>
</div>
<script>
${post}
async function setThumb(language, input) { const sha = await sha256(input.files[0]); await post("translated_thumbnail", { language, sha256: sha }); const s = document.createElement("span"); s.className = "thumbnail-set"; s.dataset.sha256 = sha; s.textContent = "set"; input.closest("ytgn-video-translation-row").append(s); }
</script></body></html>`;
  }
}

export interface FakeStudioBrowser extends StudioBrowser {
  /** Closes the one headless Chrome all fake Studio browsers of this test file share. */
  dispose(): Promise<void>;
}

// One headless Chrome per test file (vitest isolates modules per file); every open() gets a fresh context.
let shared: Promise<Browser> | null = null;

/**
 * Headless Chrome (channel "chrome", like production) whose every request is answered by `studio.handle`; host
 * resolution is disabled, so even a request that escaped the route could not reach the network.
 */
export function fakeStudioBrowser(studio: FakeStudio): FakeStudioBrowser {
  return {
    async open(): Promise<StudioSession> {
      shared ??= chromium.launch({ channel: "chrome", headless: true, args: ["--host-resolver-rules=MAP * ~NOTFOUND", "--no-first-run", "--no-default-browser-check"] });
      const context = await (await shared).newContext();
      await context.route("**/*", (route) => studio.handle(route));
      const page = await context.newPage();
      return { page, close: () => context.close() };
    },
    async dispose() {
      const b = shared;
      shared = null;
      if (b) await (await b).close();
    },
  };
}
