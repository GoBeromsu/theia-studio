// The `pnpm ic3` wait for `awaiting_approval` (docs/briefs/ic3-prep.md step 5). It polls the server, prints every
// video status and card state change and every question for the owner with the web link, and answers nothing. A
// poll pass that throws (a non-2xx answer, a network error, a bad body) does not end a multi-hour run: up to
// `maxFailures` consecutive failed passes are tolerated with an exponential backoff, and the run stops only then.
// The overall timeout is checked before every request, not only between passes, and an aborted `signal` (the runner
// is finalizing after a fatal error) ends the wait at once, so it never polls a closed server.
import type { CardBoard, ConfirmationList, Video } from "@studio/contracts";

export interface WaitDeps {
  /** GET a server path; throws on a non-2xx answer. */
  get<T>(path: string): Promise<T>;
  sleep(ms: number): Promise<void>;
  now(): number;
  event(text: string): void;
  link(path: string): string;
  /** The wait ends unreached this long after `startedAt`. */
  timeoutMs: number;
  /** Consecutive failed poll passes tolerated; the next one ends the wait. */
  maxFailures: number;
  /** Pause between successful passes (default 2000 ms). */
  pollMs?: number;
  /** Backoff ceiling after failed passes (default 60 s). */
  maxBackoffMs?: number;
  /** Aborted when the run is stopping: the wait ends with the abort reason and makes no further request. */
  signal?: AbortSignal;
}

export interface WaitResult {
  reached: Video | null;
  status: string;
  /** Why the wait ended without awaiting_approval (timeout, too many poll failures, stopped); null when reached. */
  stopped: string | null;
  /** Failed poll passes over the whole wait. */
  failures: number;
}

interface OpenBlockerView {
  blocker: { id: string; scope: string; rule: string; detail: string };
  status: string;
}

/** Backoff after the n-th consecutive failure: pollMs doubled each time, at most maxBackoffMs. */
export const backoffMs = (n: number, pollMs: number, maxBackoffMs: number) => Math.min(maxBackoffMs, pollMs * 2 ** Math.max(0, n - 1));

/** Thrown inside a pass when the overall timeout has passed before the next request. */
class PassTimeout extends Error {}

const abortText = (signal: AbortSignal) => (signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted"));

export async function waitForApproval(video: { id: string; status: string }, startedAt: number, deps: WaitDeps): Promise<WaitResult> {
  const pollMs = deps.pollMs ?? 2000;
  const maxBackoff = deps.maxBackoffMs ?? 60_000;
  const cardStates = new Map<string, string>();
  const asked = new Set<string>();
  const deadline = startedAt + deps.timeoutMs;
  let status = video.status;
  let consecutive = 0;
  let failures = 0;
  const timedOut = () => `timed out after ${Math.round(deps.timeoutMs / 60_000)} min waiting for awaiting_approval (video ${status})`;
  const aborted = (): WaitResult => {
    const stopped = `wait ended: ${abortText(deps.signal!)}`;
    deps.event(stopped);
    return { reached: null, status, stopped, failures };
  };
  const timeout = (): WaitResult => {
    const stopped = timedOut();
    deps.event(`TIMEOUT: ${stopped}`);
    return { reached: null, status, stopped, failures };
  };
  /** One request of a pass; none starts once the run is stopping or the overall timeout has passed. */
  const get = <T>(path: string): Promise<T> => {
    if (deps.signal?.aborted) return Promise.reject(deps.signal.reason);
    if (deps.now() > deadline) return Promise.reject(new PassTimeout());
    return deps.get<T>(path);
  };
  /** A pause that an abort cuts short. */
  const pause = (ms: number): Promise<void> => {
    const signal = deps.signal;
    if (!signal) return deps.sleep(ms);
    return new Promise<void>((done) => {
      const end = () => {
        signal.removeEventListener("abort", end);
        done();
      };
      signal.addEventListener("abort", end, { once: true });
      void deps.sleep(ms).then(end, end);
    });
  };
  for (;;) {
    if (deps.signal?.aborted) return aborted();
    let v: Video;
    try {
      v = await get<Video>(`/videos/${video.id}`);
      if (v.status !== status) {
        deps.event(`video ${status} -> ${v.status}`);
        status = v.status;
      }
      const b = await get<CardBoard>(`/videos/${video.id}/cards`);
      for (const c of b.cards) {
        const prev = cardStates.get(c.card);
        if (prev !== c.state) {
          if (prev !== undefined || c.state !== "blocked") deps.event(`${c.card}: ${prev ?? "new"} -> ${c.state}`);
          cardStates.set(c.card, c.state);
        }
        for (const ob of c.open_blockers as unknown as OpenBlockerView[]) {
          const key = `blocker ${ob.blocker.id}`;
          if (asked.has(key)) continue;
          asked.add(key);
          deps.event(`QUESTION FOR THE OWNER (${c.card}, ${ob.blocker.scope} ${ob.blocker.rule}): ${ob.blocker.detail}. Answer yes/no at ${deps.link(`/blockers/${video.id}`)}; the runner keeps waiting and answers nothing`);
        }
        if (c.state === "needs_owner" && !asked.has(`needs_owner ${c.card} ${c.attempt}`)) {
          asked.add(`needs_owner ${c.card} ${c.attempt}`);
          deps.event(`${c.card} needs the owner: see ${deps.link(`/board/${video.id}`)}; the runner keeps waiting`);
        }
      }
      for (const c of (await get<ConfirmationList>(`/videos/${video.id}/confirmations?status=pending`)).confirmations) {
        if (asked.has(`confirmation ${c.id}`)) continue;
        asked.add(`confirmation ${c.id}`);
        deps.event(`QUESTION FOR THE OWNER (${c.kind}): ${c.detail.summary}. Answer at ${deps.link(`/confirm/${video.id}`)}; the runner keeps waiting and answers nothing`);
      }
    } catch (err) {
      if (deps.signal?.aborted) return aborted();
      if (err instanceof PassTimeout) return timeout();
      consecutive++;
      failures++;
      const message = err instanceof Error ? err.message : String(err);
      if (consecutive >= deps.maxFailures) {
        const stopped = `${consecutive} consecutive poll failures (last: ${message})`;
        deps.event(`POLL FAILED ${consecutive}/${deps.maxFailures}, giving up: ${message}`);
        return { reached: null, status, stopped, failures };
      }
      if (deps.now() > deadline) return timeout();
      const wait = backoffMs(consecutive, pollMs, maxBackoff);
      deps.event(`poll failed ${consecutive}/${deps.maxFailures} (${message}); retrying in ${Math.round(wait / 1000)} s`);
      await pause(wait);
      continue;
    }
    if (consecutive > 0) deps.event(`poll recovered after ${consecutive} failure(s)`);
    consecutive = 0;
    if (v.status === "awaiting_approval") {
      deps.event(`awaiting_approval after ${Math.round((deps.now() - startedAt) / 1000)} s; approval screen ${deps.link(`/approval/${video.id}`)} (look, do not approve: the gate refuses it in IC3 mode)`);
      return { reached: v, status, stopped: null, failures };
    }
    if (deps.now() > deadline) return timeout();
    await pause(pollMs);
  }
}

export type FatalReason = string;

/**
 * Calls `onFatal` once for the first unhandledRejection, uncaughtException or SIGINT on `target` (the process), so
 * the runner can record why it stopped, take the after snapshot, run the checks and write the report. A second event
 * while that runs calls `onAgain` instead. Returns a function that removes the handlers.
 */
export function installFatalHandlers(target: NodeJS.EventEmitter, handlers: { onFatal(reason: FatalReason): void | Promise<void>; onAgain(reason: FatalReason): void }): () => void {
  let fired = false;
  const fire = (reason: FatalReason) => {
    if (fired) return handlers.onAgain(reason);
    fired = true;
    void Promise.resolve()
      .then(() => handlers.onFatal(reason))
      .catch((err: unknown) => handlers.onAgain(`while stopping: ${err instanceof Error ? err.message : String(err)}`));
  };
  const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const rejection = (e: unknown) => fire(`unhandled rejection: ${text(e)}`);
  const exception = (e: unknown) => fire(`uncaught exception: ${text(e)}`);
  const sigint = () => fire("interrupted (SIGINT)");
  target.on("unhandledRejection", rejection);
  target.on("uncaughtException", exception);
  target.on("SIGINT", sigint);
  return () => {
    target.off("unhandledRejection", rejection);
    target.off("uncaughtException", exception);
    target.off("SIGINT", sigint);
  };
}
