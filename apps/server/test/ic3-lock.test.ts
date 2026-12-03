// The ic3 work dir lock (lock.ts) and the run logs kept across resumes (runlogs.ts).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { acquireRunLock, LOCK_FILE, pidAlive, RunLocked } from "../ic3/lock.ts";
import { LOGS_RUN_FILE, readRequestLog, resumeRunLogs, startRunLogs, WORK_RUN_FILE } from "../ic3/runlogs.ts";

const root = mkdtempSync(join(tmpdir(), "studio-ic3-lock-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A pid that existed and has exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

describe("ic3 work dir lock", () => {
  it("creates the work dir, writes the pid and removes the lock on release", () => {
    const work = join(root, "a", "work");
    const lock = acquireRunLock(work, { pid: 4242, alive: () => true });
    expect(readFileSync(join(work, LOCK_FILE), "utf8").trim()).toBe("4242");
    expect(lock.tookOverFrom).toBeNull();
    lock.release();
    expect(existsSync(join(work, LOCK_FILE))).toBe(false);
  });

  it("refuses while a live process holds it, and leaves that lock in place", () => {
    const work = join(root, "b");
    const held = acquireRunLock(work);
    expect(() => acquireRunLock(work, { pid: process.pid + 1 })).toThrow(RunLocked);
    expect(() => acquireRunLock(work, { pid: process.pid + 1, displayWork: "artifacts/ic3/run" })).toThrow(`work dir artifacts/ic3/run is in use by another pnpm ic3 process (pid ${process.pid}`);
    expect(readFileSync(held.file, "utf8").trim()).toBe(String(process.pid));
    held.release();
  });

  it("takes over a stale lock (dead pid) and reports it", () => {
    const work = join(root, "c");
    const dead = deadPid();
    expect(pidAlive(dead)).toBe(false);
    acquireRunLock(work, { pid: dead });
    const lock = acquireRunLock(work);
    expect(lock.tookOverFrom).toBe(dead);
    expect(readFileSync(lock.file, "utf8").trim()).toBe(String(process.pid));
    lock.release();
  });

  it("release leaves a lock another process took over", () => {
    const work = join(root, "d");
    const lock = acquireRunLock(work, { pid: 1111 });
    writeFileSync(lock.file, "2222\n");
    lock.release();
    expect(readFileSync(lock.file, "utf8").trim()).toBe("2222");
  });
});

describe("ic3 run logs across resumes", () => {
  const files = (name: string) => {
    const dir = join(root, name);
    const f = { work: join(dir, "work"), artifacts: join(dir, "artifacts"), requestLog: join(dir, "artifacts", "youtube-requests.jsonl"), workerLog: join(dir, "artifacts", "worker-calls.jsonl") };
    for (const d of [f.work, f.artifacts]) mkdirSync(d, { recursive: true });
    return f;
  };

  it("a fresh run empties the logs and stamps the run; a resume reads the earlier requests", () => {
    const f = files("fresh");
    writeFileSync(f.requestLog, '{"seq":1,"method":"old.run","privacy":null}\n');
    writeFileSync(f.workerLog, "{}\n");
    startRunLogs(f, "2026-11-15T00:00:00.000Z");
    expect(existsSync(f.requestLog) || existsSync(f.workerLog)).toBe(false);
    expect(JSON.parse(readFileSync(join(f.work, WORK_RUN_FILE), "utf8"))).toEqual({ run_id: "2026-11-15T00:00:00.000Z" });
    writeFileSync(f.requestLog, '{"seq":1,"method":"videos.list","privacy":null}\n{"seq":2,"method":"videos.update","privacy":"private"}\n');
    expect(resumeRunLogs(f)).toEqual({ requests: [{ method: "videos.list", privacy: null }, { method: "videos.update", privacy: "private" }], problem: null });
    expect(readRequestLog(join(f.artifacts, "none.jsonl"))).toEqual([]);
  });

  it("names the problem when the logs belong to another run or the work dir has no run stamp", () => {
    const f = files("other");
    startRunLogs(f, "run-1");
    writeFileSync(join(f.artifacts, LOGS_RUN_FILE), JSON.stringify({ run_id: "run-2" }));
    expect(resumeRunLogs(f).problem).toMatch(/belongs to another run \(run-2\), not this run \(run-1\)/);
    rmSync(join(f.work, WORK_RUN_FILE));
    expect(resumeRunLogs(f).problem).toMatch(/has no ic3-run\.json/);
  });
});
