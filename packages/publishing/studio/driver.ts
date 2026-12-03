// C12 StudioDriver (WS5b): the app-owned Studio page with the URL allowlist, one deterministic script per task,
// exactly one agent-browser retry, the owner as the last step (AC10b, R2), the channel privacy re-check after
// every task, and the auto-dub confirmation rule (AC28). Every write step is recorded in publish_actions through
// the recorder (pending first, then done with its readback or failed), the same rows WS5a's restart recovery reads.
import type { ApprovalToken, ConfirmationToken, JsonValue, VideoId, YouTubeRead, YouTubeVideoId } from "@studio/contracts";
import type { StudioDriver, StudioResult, StudioTask } from "@studio/youtube";
import type { Page } from "playwright-core";
import { assertVideoId, isAllowedDocument, isSessionExpiredUrl, studioUrl, type StudioSection } from "./allowlist.ts";
import { FALLBACK_OUTPUT_SCHEMA, FallbackRefused, fallbackPrompt, runActions, summarizePage, validateActions, type FallbackAction, type StudioWorker } from "./fallback.ts";
import { channelPrivacy, unapprovedChanges } from "./privacy.ts";
import { SCRIPTS, type ScriptEnv, type StudioReadback, type TaskScript } from "./scripts.ts";

/** The script of a task, with the task type erased (each script is typed by its own kind in scripts.ts). */
const scriptOf = (task: StudioTask) => SCRIPTS[task.kind] as unknown as TaskScript<StudioTask["kind"]>;

/** One browser page for one task. */
export interface StudioSession {
  page: Page;
  close(): Promise<void>;
}

/** Opens pages on the dedicated Chrome profile (chrome.ts) or, in tests, on the fake Studio (testing/). */
export interface StudioBrowser {
  open(): Promise<StudioSession>;
}

/** publish_actions for Studio steps (port.ts adapts WS5a's PublishActions). */
export interface StudioRecorder {
  begin(task: StudioTask, approval: ApprovalToken, confirmation: ConfirmationToken | undefined, request: Record<string, unknown>): string;
  done(actionId: string, readback: unknown): void;
  fail(actionId: string, error: string, readback?: unknown): void;
}

export interface StudioLog {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface StudioDriverDeps {
  browser: StudioBrowser;
  /** Readbacks and the channel privacy re-check. */
  read: YouTubeRead;
  /** YouTubeWrite.revertToPrivate recorded in publish_actions (WS5a Writer.revertToPrivate). */
  revertToPrivate(videoId: VideoId, id: YouTubeVideoId, reason: string): Promise<void>;
  /** PublishGuard check of the token (Guard.verifyApproval); throws when it is not valid now. */
  verifyApproval(token: ApprovalToken): Promise<void>;
  /** PublishGuard check of an auto_dub_change confirmation (Guard.verifyConfirmation); throws when not accepted. */
  verifyConfirmation(token: ConfirmationToken, videoId: VideoId): void | Promise<void>;
  recorder: StudioRecorder;
  /** The card's callWorker (C3, network "none"); without it a failed script goes straight to the owner. */
  worker?: StudioWorker;
  /** Per-step timeout of scripts and fallback actions. Default 15 s. */
  timeoutMs?: number;
  log?: StudioLog;
}

/** StudioResult plus what the provisional C12 shape lacks (change 015): the readback value and blocked URLs. */
export interface StudioRunResult extends StudioResult {
  /** Readback of the saved state (the reason a task is done), null when refused or handed to the owner. */
  readback: JsonValue | null;
  /** Documents the allowlist refused during the task. */
  blockedUrls: string[];
}

export class SessionExpired extends Error {
  constructor(url: string) {
    super(`Studio sent the page to ${url}: the dedicated Chrome profile has no valid Google session`);
    this.name = "SessionExpired";
  }
}

const RELOGIN = "The dedicated Chrome profile (<data_root>/chrome-profile) is signed out of Google. Sign it in again (setup step 4), then re-order publish.";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 500);

const refused = (instructions: string): StudioRunResult => ({ status: "refused", actions: 0, revertedVideoIds: [], instructions, readback: null, blockedUrls: [] });

const silent: StudioLog = { info() {}, warn() {}, error() {} };

export interface BoundStudioDriver extends StudioDriver {
  run(task: StudioTask, approval: ApprovalToken, confirmation?: ConfirmationToken): Promise<StudioRunResult>;
  /** The same driver whose fallback goes through `worker` (one card run's callWorker). */
  withWorker(worker: StudioWorker): BoundStudioDriver;
}

export function createStudioDriver(deps: StudioDriverDeps): BoundStudioDriver {
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const log = deps.log ?? silent;

  async function preflight(task: StudioTask, approval: ApprovalToken | undefined, confirmation: ConfirmationToken | undefined): Promise<string | null> {
    try {
      assertVideoId(task.videoId);
    } catch (err) {
      return message(err);
    }
    if (!approval) return "Studio tasks need an ApprovalToken (C6)";
    if (task.kind === "auto_dub_change") {
      if (!confirmation) return "auto_dub_change needs an accepted auto_dub_change ConfirmationToken (AC28); the default is auto_dub_read";
      if (confirmation.kind !== "auto_dub_change") return `confirmation ${confirmation.confirmationId} is ${confirmation.kind}, not auto_dub_change`;
      try {
        await deps.verifyConfirmation(confirmation, approval.videoId);
      } catch (err) {
        return `auto_dub_change confirmation refused: ${message(err)}`;
      }
    }
    try {
      await deps.verifyApproval(approval);
    } catch (err) {
      return `ApprovalToken refused: ${message(err)}`;
    }
    return null;
  }

  async function run(task: StudioTask, approval: ApprovalToken, confirmation?: ConfirmationToken): Promise<StudioRunResult> {
    // Refusals happen before any YouTube or Studio request (AC28).
    const refusal = await preflight(task, approval, confirmation);
    if (refusal) {
      log.warn("studio task refused", { kind: task.kind, videoId: task.videoId, reason: refusal });
      return refused(refusal);
    }
    const script = scriptOf(task);
    const before = await channelPrivacy(deps.read);
    const blockedUrls: string[] = [];
    let actions = 0;
    let expiredAt: string | null = null;
    let status: StudioResult["status"] = "handed_to_owner";
    let readback: StudioReadback | null = null;
    let instructions: string | undefined;

    const session = await deps.browser.open();
    const { page } = session;
    try {
      page.context().on("page", (p) => {
        if (p !== page) void p.close();
      });
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame() && isSessionExpiredUrl(frame.url())) expiredAt ??= frame.url();
      });
      await page.route("**/*", async (route, request) => {
        const url = request.url();
        if (!(request.isNavigationRequest() || request.resourceType() === "document")) return route.fallback();
        let main = false;
        try {
          main = request.frame() === page.mainFrame();
        } catch {
          main = false;
        }
        if (main && isSessionExpiredUrl(url)) {
          expiredAt ??= url;
          blockedUrls.push(url);
          return route.abort("blockedbyclient");
        }
        if (!isAllowedDocument(url, task.videoId)) {
          blockedUrls.push(url);
          log.warn("studio navigation blocked", { url, videoId: task.videoId });
          return route.abort("blockedbyclient");
        }
        return route.fallback();
      });

      const env: ScriptEnv = {
        page,
        timeoutMs,
        read: deps.read,
        async open(section: StudioSection) {
          const url = studioUrl(task.videoId, section);
          await page.goto(url, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
          if (expiredAt || isSessionExpiredUrl(page.url())) throw new SessionExpired(expiredAt ?? page.url());
        },
      };
      const expired = () => expiredAt !== null || isSessionExpiredUrl(page.url());

      // 1. The deterministic script.
      const scriptRow = script.readOnly ? null : deps.recorder.begin(task, approval, confirmation, { task, via: "script" });
      if (scriptRow) actions++;
      let failure: string;
      try {
        await env.open(script.section);
        await script.run(env, task);
        readback = await script.readback(env, task);
        failure = readback.ok ? "" : readback.detail;
      } catch (err) {
        failure = message(err);
      }
      if (!failure) {
        if (scriptRow) deps.recorder.done(scriptRow, readback!.value);
        status = "done";
      } else {
        if (scriptRow) deps.recorder.fail(scriptRow, failure, readback?.value);
        readback = null;
        log.warn("studio script failed", { kind: task.kind, videoId: task.videoId, failure });
        if (expired()) {
          instructions = RELOGIN;
        } else if (!deps.worker) {
          instructions = `${script.instructions(task)} (The scripted attempt failed: ${failure}; no agent-browser worker was available.)`;
        } else {
          // 2. Exactly one agent-browser retry (C12, C11 fallback_calls 1).
          const fb = await fallback(env, task, approval, confirmation, failure, expired);
          actions += fb.rows;
          if (fb.readback) {
            readback = fb.readback;
            status = "fallback_done";
          } else {
            instructions = fb.expired ? RELOGIN : `${script.instructions(task)} (Scripted attempt: ${failure}. Agent-browser retry: ${fb.failure}.)`;
          }
        }
      }
    } finally {
      await session.close();
    }

    // 3. Channel privacy re-check: anything that left private during the task goes back (C12 step 4, R2).
    const after = await channelPrivacy(deps.read);
    const revertedVideoIds: YouTubeVideoId[] = [];
    for (const change of unapprovedChanges(before, after)) {
      log.error("unapproved privacy change during a Studio task; reverting to private", { ...change, kind: task.kind });
      await deps.revertToPrivate(approval.videoId, change.id, `studio ${task.kind} on ${task.videoId}: privacyStatus ${change.before ?? "absent"} -> ${change.after} without approval`);
      revertedVideoIds.push(change.id);
      actions++;
    }

    const result: StudioRunResult = { status, actions, revertedVideoIds, readback: readback?.value ?? null, blockedUrls };
    if (instructions) result.instructions = instructions;
    if (task.kind === "auto_dub_read" && readback) result.autoDub = readback.value as { enabled: boolean; languages: string[] };
    return result;
  }

  async function fallback(
    env: ScriptEnv,
    task: StudioTask,
    approval: ApprovalToken,
    confirmation: ConfirmationToken | undefined,
    scriptFailure: string,
    expired: () => boolean,
  ): Promise<{ readback: StudioReadback | null; failure: string; rows: number; expired: boolean }> {
    const script = scriptOf(task);
    const row = script.readOnly ? null : deps.recorder.begin(task, approval, confirmation, { task, via: "agent_browser" });
    const rows = row ? 1 : 0;
    let plan: FallbackAction[] = [];
    try {
      await env.open(script.section);
      const elements = await summarizePage(env.page);
      const res = await deps.worker!({ prompt: fallbackPrompt(task, env.page.url(), elements, scriptFailure), outputSchema: FALLBACK_OUTPUT_SCHEMA as unknown as Record<string, unknown> });
      if (res.rateLimit && res.rateLimit.status !== "allowed") throw new Error(`agent-browser worker rate limited (${res.rateLimit.status})`);
      plan = validateActions(res.output, elements, { task, dubAllowed: task.kind === "auto_dub_change" && confirmation !== undefined });
      const gaveUp = await runActions(env.page, task, plan, elements, timeoutMs);
      if (gaveUp) throw new Error(`gave up: ${gaveUp}`);
      const rb = await script.readback(env, task);
      if (!rb.ok) throw new Error(rb.detail);
      if (row) deps.recorder.done(row, { readback: rb.value, actions: plan });
      return { readback: rb, failure: "", rows, expired: false };
    } catch (err) {
      const failure = err instanceof FallbackRefused ? `plan refused: ${err.message}` : message(err);
      if (row) deps.recorder.fail(row, failure, { actions: plan });
      log.warn("studio agent-browser retry failed", { kind: task.kind, videoId: task.videoId, failure });
      return { readback: null, failure, rows, expired: expired() };
    }
  }

  const driver: BoundStudioDriver = {
    run,
    withWorker: (worker) => createStudioDriver({ ...deps, worker }),
  };
  return driver;
}
