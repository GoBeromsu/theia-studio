// The end of a `pnpm ic3` run (docs/briefs/ic3-prep.md steps 6 and 7, docs/briefs/ic3-runner-hardening.md points
// 1, 3 and 4), separated from run.ts so it can be tested:
//   - createFinalizer runs the end exactly once: it aborts the wait loop, closes writes and lets the ones in flight
//     settle (bounded), takes the after snapshot, runs the checks, stops the server and writes the report. A fatal
//     error after finalizing has started is only logged; it never ends the run before the report.
//   - quiesceWrites: no YouTube write can start or finish after the after snapshot.
//   - snapshotChecks: the after snapshot and AC8/AC1c over the publish_actions rows read after it.
import { checkAc1c, checkAc8, explainDiffs, privacyCheckIds, uploadedIds, type ActionRow, type CheckLine, type EarlierRequests, type Explained, type LoggedRequest } from "./checks.ts";
import type { Ic3Summary } from "./report.ts";
import { diffSnapshots, takeAfterSnapshot, type ChannelSnapshot, type SnapshotDiff, type SnapshotReader } from "./snapshot.ts";

/** How long writes already in flight may take to settle before the after snapshot. */
export const SETTLE_LIMIT_MS = 5 * 60_000;

export interface SettleResult {
  settled: string[];
  unsettled: string[];
  waitedMs: number;
}

/**
 * Closes writes (a later write is refused before any row or request), stops the engine so no card starts another
 * one, then waits up to `limitMs` for the writes already in flight (write and readback). The line is a FAIL when a
 * write is still running: the after snapshot could then miss its effect.
 */
export async function quiesceWrites(o: {
  closeWrites(reason: string): void;
  stopEngine(): Promise<void>;
  settle(limitMs: number): Promise<SettleResult>;
  limitMs?: number;
  now?: () => number;
  event(text: string): void;
}): Promise<CheckLine> {
  const limitMs = o.limitMs ?? SETTLE_LIMIT_MS;
  const now = o.now ?? Date.now;
  const started = now();
  o.closeWrites("the IC3 run is taking its after snapshot");
  let engine = "engine stopped";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stopped = await Promise.race([o.stopEngine().then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), limitMs)))]);
    if (!stopped) engine = `engine did not stop within ${Math.round(limitMs / 1000)} s`;
  } catch (err) {
    engine = `engine stop failed: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    clearTimeout(timer);
  }
  const s = await o.settle(Math.max(0, limitMs - (now() - started)));
  const list = (xs: string[]) => (xs.length ? xs.join(", ") : "none");
  const proof = `writes closed and ${engine} before the after snapshot; in flight: ${s.settled.length + s.unsettled.length}, settled in ${(s.waitedMs / 1000).toFixed(1)} s: ${list(s.settled)}; still running: ${list(s.unsettled)}`;
  o.event(`writes quiesced: ${proof}`);
  return { ac: "writes quiesced", status: s.unsettled.length === 0 ? "PASS" : "FAIL", proof };
}

export interface SnapshotChecks {
  checks: CheckLine[];
  after: ChannelSnapshot | null;
  diff: SnapshotDiff[];
  explained: Explained[];
  actions: ActionRow[];
  requests: LoggedRequest[];
}

/**
 * The after snapshot (retried while a done upload is missing from the uploads playlist), then AC8 and AC1c. Rows and
 * requests are read after the snapshot, so its own requests are in both the log and the ledger.
 */
export async function snapshotChecks(o: {
  reader: SnapshotReader;
  before: ChannelSnapshot;
  actions(): ActionRow[];
  requests(): LoggedRequest[];
  /** On --resume: the requests logged before it, for AC8 only (AC14 compares this process's requests). */
  earlier?: EarlierRequests | null;
  approvals(): number;
  onRetry?(ids: string[], attempt: number): void;
  sleep?(ms: number): Promise<void>;
}): Promise<SnapshotChecks> {
  const checks: CheckLine[] = [];
  const actionsBefore = o.actions();
  let after: ChannelSnapshot | null = null;
  let missing: string[] = [];
  try {
    const a = await takeAfterSnapshot(o.reader, { before: o.before, videoIds: privacyCheckIds(actionsBefore, []), expected: uploadedIds(actionsBefore), onRetry: o.onRetry, ...(o.sleep ? { sleep: o.sleep } : {}) });
    after = a.snapshot;
    missing = a.missing;
  } catch (err) {
    checks.push({ ac: "snapshot after", status: "FAIL", proof: err instanceof Error ? err.message : String(err) });
  }
  const actions = o.actions();
  const requests = o.requests();
  let diff: SnapshotDiff[] = [];
  let explained: Explained[] = [];
  if (after) {
    diff = diffSnapshots(o.before, after);
    explained = explainDiffs(diff, actions);
    const added = diff.flatMap((d) => (d.kind === "upload_added" ? [d.video_id] : []));
    checks.push(checkAc8({ requests, earlier: o.earlier ?? null, actions, approvals: o.approvals(), after, added }));
    checks.push(checkAc1c(explained, missing));
  }
  return { checks, after, diff, explained, actions, requests };
}

export interface FinalizerDeps {
  summary: Ic3Summary;
  /** A before snapshot exists, so the after snapshot and the checks can run. */
  canCheck(): boolean;
  quiesce(): Promise<CheckLine>;
  /** The after snapshot and every check after it; pushes its lines to `checks`. */
  afterChecks(checks: CheckLine[]): Promise<void>;
  shutdown(): Promise<void>;
  /** Prints the result lines. */
  results(checks: CheckLine[]): void;
  /** Writes summary.json and docs/IC3.md from `summary`. */
  report(): void;
  event(text: string): void;
  /** stderr log, scrubbed of the repo root and home folder. */
  log(text: string): void;
}

export interface Finalizer {
  /** Aborted when finalizing starts: the wait loop ends and no further request goes to the server. */
  readonly signal: AbortSignal;
  readonly finalizing: boolean;
  /** Runs the end once; every call returns the same exit code promise. */
  finalize(): Promise<number>;
  /** Records why the run stopped and finalizes; once finalizing has started, only logs the reason. */
  stop(reason: string): Promise<number>;
  /** Another fatal error while stopping: only logged. */
  again(reason: string): void;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createFinalizer(d: FinalizerDeps): Finalizer {
  const controller = new AbortController();
  let running: Promise<number> | null = null;
  const lateFatal = (reason: string) => d.log(`${reason} while finalizing: logged only; the after snapshot, the checks and the report still run`);

  async function run(): Promise<number> {
    controller.abort(new Error(d.summary.stopped ?? "the run is finalizing"));
    const checks: CheckLine[] = [];
    if (d.canCheck()) {
      try {
        checks.push(await d.quiesce());
      } catch (err) {
        checks.push({ ac: "writes quiesced", status: "FAIL", proof: `could not close and settle writes before the after snapshot: ${message(err)}` });
      }
      try {
        await d.afterChecks(checks);
      } catch (err) {
        checks.push({ ac: "after checks", status: "FAIL", proof: `the after snapshot and checks could not finish: ${message(err)}` });
      }
    } else if (d.summary.stopped) {
      checks.push({ ac: "after checks", status: "FAIL", proof: `not run: the run stopped before the channel snapshot (${d.summary.stopped})` });
    }
    d.summary.checks = checks;
    try {
      await d.shutdown();
    } catch (err) {
      d.log(`shutdown: ${message(err)}`);
    }
    const code = checks.every((c) => c.status !== "FAIL") && !d.summary.stopped ? 0 : 1;
    d.summary.exit_code = code;
    try {
      d.results(checks);
    } catch (err) {
      d.log(`results: ${message(err)}`);
    }
    try {
      d.report();
    } catch (err) {
      d.log(`report: ${message(err)}`);
    }
    return code;
  }

  // `running` is set before run() starts, so a fatal error raised by anything run() triggers is already late.
  const finalize = () => (running ??= Promise.resolve().then(run));
  return {
    signal: controller.signal,
    get finalizing() {
      return running !== null;
    },
    finalize,
    stop(reason) {
      if (running) {
        lateFatal(reason);
        return running;
      }
      d.summary.stopped ??= reason;
      d.event(`STOPPED: ${reason}`);
      return finalize();
    },
    again: lateFatal,
  };
}
