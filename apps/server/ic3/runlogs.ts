// The request and worker logs of one IC3 run across its processes (the fresh run and every --resume). A fresh run
// starts both logs empty and stamps a run id into the work dir (ic3-run.json) and next to the logs (logs-run.json);
// a resume appends to the logs instead of deleting them, and reads the requests logged before it, so the AC8 write
// audit covers the whole run. The earlier requests count only when both stamps name the same run: a later fresh
// run with the same artifacts dir replaces the logs, and then the original requests are gone (AC8 says so and fails).
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EarlierRequests, LoggedRequest } from "./checks.ts";

export const WORK_RUN_FILE = "ic3-run.json";
export const LOGS_RUN_FILE = "logs-run.json";

interface RunStamp {
  run_id: string;
}

function readStamp(file: string): string | null {
  try {
    const id = (JSON.parse(readFileSync(file, "utf8")) as Partial<RunStamp>).run_id;
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

export interface RunLogFiles {
  work: string;
  artifacts: string;
  requestLog: string;
  workerLog: string;
}

/** Fresh run: empty logs, the run id stamped in the work dir and next to the logs. */
export function startRunLogs(f: RunLogFiles, runId: string): void {
  for (const file of [f.requestLog, f.workerLog]) rmSync(file, { force: true });
  const stamp = `${JSON.stringify({ run_id: runId } satisfies RunStamp)}\n`;
  writeFileSync(join(f.work, WORK_RUN_FILE), stamp);
  writeFileSync(join(f.artifacts, LOGS_RUN_FILE), stamp);
}

/** The request log's entries (one JSON object per line: method, privacy). */
export function readRequestLog(file: string): LoggedRequest[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const e = JSON.parse(l) as { method?: unknown; privacy?: unknown };
      return { method: String(e.method), privacy: typeof e.privacy === "string" ? e.privacy : null };
    });
}

/** Resume: the requests the run's earlier processes logged (kept, appended to), or why they cannot be read. */
export function resumeRunLogs(f: RunLogFiles): EarlierRequests {
  const work = readStamp(join(f.work, WORK_RUN_FILE));
  if (work === null) return { requests: [], problem: `the work dir has no ${WORK_RUN_FILE} (a run from before the logs were kept across resumes): the requests before the resume cannot be audited` };
  const logs = readStamp(join(f.artifacts, LOGS_RUN_FILE));
  if (logs !== work) return { requests: [], problem: `the request log next to ${LOGS_RUN_FILE} belongs to ${logs === null ? "no run" : `another run (${logs})`}, not this run (${work}): the requests before the resume cannot be audited` };
  try {
    return { requests: readRequestLog(f.requestLog), problem: null };
  } catch (err) {
    return { requests: [], problem: `the request log does not parse: ${(err as Error).message}` };
  }
}
