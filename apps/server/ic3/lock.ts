// The `pnpm ic3` work dir lock: one runner process per work dir, fresh run or --resume. `ic3.lock` in the work dir
// holds the owner's pid. It is taken before the runner deletes or writes anything (the work dir, the request and
// worker logs); a lock held by a live process refuses the start, a lock whose pid is gone (a killed runner) is
// taken over with a message. The lock is removed when the process exits, only while it still holds this pid.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LOCK_FILE = "ic3.lock";

export class RunLocked extends Error {
  readonly pid: number;
  constructor(work: string, pid: number) {
    super(`work dir ${work} is in use by another pnpm ic3 process (pid ${pid}, ${LOCK_FILE}); wait for it to end or stop it first`);
    this.name = "RunLocked";
    this.pid = pid;
  }
}

export interface RunLock {
  file: string;
  /** The dead pid whose stale lock was taken over, or null. */
  tookOverFrom: number | null;
  release(): void;
}

/** True while a process with this pid exists (EPERM: it exists under another user). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readPid(file: string): number | null {
  try {
    const n = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Takes the lock of `work` (created when missing) for `pid`; throws RunLocked while a live process holds it. */
export function acquireRunLock(work: string, o: { pid?: number; alive?: (pid: number) => boolean; displayWork?: string } = {}): RunLock {
  const pid = o.pid ?? process.pid;
  const alive = o.alive ?? pidAlive;
  const file = join(work, LOCK_FILE);
  mkdirSync(work, { recursive: true });
  let tookOverFrom: number | null = null;
  for (let tries = 0; ; tries++) {
    try {
      writeFileSync(file, `${pid}\n`, { flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || tries >= 3) throw err;
    }
    const holder = readPid(file);
    if (holder !== null && holder !== pid && alive(holder)) throw new RunLocked(o.displayWork ?? work, holder);
    // Stale (dead pid, or unreadable): take it over.
    tookOverFrom = holder;
    rmSync(file, { force: true });
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (readPid(file) === pid) rmSync(file, { force: true });
  };
  return { file, tookOverFrom, release };
}
