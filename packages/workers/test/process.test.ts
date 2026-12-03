import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KILL_GRACE_MS, cleanEnv, findOnPath, resolveBin, runCli } from "../src/process.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(cond: () => boolean, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

/** sh that starts a grandchild (sleep) in the background, records its pid, then blocks. */
function groupScript(dir: string) {
  const pidFile = join(dir, "grandchild.pid");
  return { pidFile, args: ["-c", `sleep 60 & echo $! > '${pidFile}'; echo started; sleep 60`] };
}

const base = (dir: string, signal: AbortSignal = new AbortController().signal) => ({
  command: "/bin/sh",
  env: { PATH: "/usr/bin:/bin" },
  cwd: dir,
  stdin: "",
  timeoutMs: 30_000,
  signal,
});

describe("runCli process group handling", () => {
  it("kills a child that goes silent for idleTimeoutMs, long before timeoutMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    const started = Date.now();
    await expect(runCli({ ...base(dir), args: ["-c", "echo started; sleep 30"], idleTimeoutMs: 400 })).rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/wrote nothing for 400 ms/) });
    expect(Date.now() - started).toBeLessThan(400 + KILL_GRACE_MS + 1_000);
  });

  it("keeps a child alive that writes bytes without a newline (a long streamed event), and one that writes lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    // One stdout line written in pieces every 150 ms for about 1.2 s: never 400 ms without a byte.
    const pieces: string[] = [];
    const partial = await runCli({ ...base(dir), args: ["-c", "for i in 1 2 3 4 5 6 7 8; do printf x; sleep 0.15; done; echo"], idleTimeoutMs: 400, onStdoutLine: (l) => pieces.push(l) });
    expect(partial.exitCode).toBe(0);
    expect(pieces).toEqual(["xxxxxxxx"]);
    // The same on stderr.
    const err = await runCli({ ...base(dir), args: ["-c", "for i in 1 2 3 4 5 6 7 8; do printf y >&2; sleep 0.15; done"], idleTimeoutMs: 400 });
    expect(err.exitCode).toBe(0);
    const lines: string[] = [];
    const ok = await runCli({ ...base(dir), args: ["-c", "for i in 1 2 3 4 5 6 7; do echo $i; sleep 0.15; done"], idleTimeoutMs: 400, onStdoutLine: (l) => lines.push(l) });
    expect(ok.exitCode).toBe(0);
    expect(lines).toHaveLength(7);
  });

  it("with stderrProgress, only accepted stderr lines keep the child alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    const progress = (l: string) => l.startsWith("delta");
    // Bookkeeping lines every 150 ms are not progress: killed after 400 ms of no accepted line.
    const started = Date.now();
    await expect(runCli({ ...base(dir), args: ["-c", "for i in $(seq 1 40); do echo usage >&2; sleep 0.15; done"], idleTimeoutMs: 400, stderrProgress: progress })).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(400 + KILL_GRACE_MS + 1_000);
    // Accepted lines every 150 ms keep it alive, also when one arrives in pieces.
    const ok = await runCli({ ...base(dir), args: ["-c", "for i in 1 2 3 4 5 6 7 8; do printf del >&2; sleep 0.1; echo ta >&2; echo usage >&2; done"], idleTimeoutMs: 400, stderrProgress: progress });
    expect(ok.exitCode).toBe(0);
  });

  it("an idle kill leaves no process behind: the CLI and everything in its group are gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    const cliPid = join(dir, "cli.pid");
    const { pidFile, args } = groupScript(dir);
    // The CLI ignores SIGTERM, so only the SIGKILL after the grace period ends it.
    const script = `trap '' TERM; echo $$ > '${cliPid}'; ${args[1]}`;
    await expect(runCli({ ...base(dir), args: ["-c", script], idleTimeoutMs: 300 })).rejects.toMatchObject({ code: "timeout" });
    const cli = Number(readFileSync(cliPid, "utf8").trim());
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    expect(cli).toBeGreaterThan(0);
    expect(grandchild).toBeGreaterThan(0);
    // runCli settles on `close`, after the CLI was reaped; the grandchild (reparented) goes with the group.
    expect(alive(cli)).toBe(false);
    expect(await waitFor(() => !alive(grandchild))).toBe(true);
  });

  it("kills the whole process group on timeout and rejects with code timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    const { pidFile, args } = groupScript(dir);
    const started = Date.now();
    await expect(runCli({ ...base(dir), args, timeoutMs: 400 })).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(400 + KILL_GRACE_MS + 1_000);
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    expect(grandchild).toBeGreaterThan(0);
    expect(await waitFor(() => !alive(grandchild))).toBe(true);
  });

  it("kills the whole process group when the AbortSignal fires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    const { pidFile, args } = groupScript(dir);
    const ac = new AbortController();
    const run = runCli({ ...base(dir, ac.signal), args, onStdoutLine: (l) => l === "started" && setTimeout(() => ac.abort(), 50) });
    await expect(run).rejects.toMatchObject({ code: "aborted" });
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    expect(await waitFor(() => !alive(grandchild))).toBe(true);
  });

  it("a throwing stdout check kills the group and rejects with that error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    const { pidFile, args } = groupScript(dir);
    const breach = new Error("breach");
    await expect(runCli({ ...base(dir), args, onStdoutLine: () => { throw breach; } })).rejects.toBe(breach);
    expect(await waitFor(() => existsSync(pidFile) && !alive(Number(readFileSync(pidFile, "utf8").trim())))).toBe(true);
  });

  it("kills leftovers in the group after a normal exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    const pidFile = join(dir, "bg.pid");
    const res = await runCli({ ...base(dir), args: ["-c", `sleep 60 & echo $! > '${pidFile}'; exit 0`] });
    expect(res.exitCode).toBe(0);
    expect(await waitFor(() => !alive(Number(readFileSync(pidFile, "utf8").trim())))).toBe(true);
  });

  it("passes stdin, streams stdout lines, keeps a stderr tail and the exit code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws2-proc-"));
    const lines: string[] = [];
    const res = await runCli({ ...base(dir), args: ["-c", "cat; echo; echo two; echo oops >&2; exit 3"], stdin: "one", onStdoutLine: (l) => lines.push(l) });
    expect(lines).toEqual(["one", "two"]);
    expect(res).toEqual({ exitCode: 3, exitSignal: null, stderrTail: "oops\n" });
  });

  it("rejects immediately on an already aborted signal without spawning", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(runCli({ ...base(tmpdir(), ac.signal), args: ["-c", "exit 0"] })).rejects.toMatchObject({ code: "aborted" });
  });
});

describe("binary and env", () => {
  it("cleanEnv keeps only the five S1 variables and adds the CLI folder to PATH", () => {
    const env = cleanEnv("/opt/homebrew/bin/codex");
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "TMPDIR", "USER"]);
    expect(env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin");
  });

  it("cleanEnv with an explicit proxy adds only the proxy variables, never the server's own HTTPS_PROXY", () => {
    process.env.HTTPS_PROXY = "http://server-proxy.invalid:1";
    try {
      expect(cleanEnv("/opt/homebrew/bin/codex").HTTPS_PROXY).toBeUndefined();
      const env = cleanEnv("/opt/homebrew/bin/codex", "http://127.0.0.1:9");
      expect(Object.keys(env).filter((k) => /proxy/i.test(k)).sort()).toEqual(["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "all_proxy", "http_proxy", "https_proxy"]);
      expect(new Set(Object.entries(env).filter(([k]) => /proxy/i.test(k)).map(([, v]) => v))).toEqual(new Set(["http://127.0.0.1:9"]));
    } finally {
      delete process.env.HTTPS_PROXY;
    }
  });

  it("findOnPath and resolveBin", () => {
    expect(findOnPath("sh", "/nonexistent:/bin")).toBe("/bin/sh");
    expect(findOnPath("definitely-not-a-cli", "/bin")).toBeUndefined();
    expect(() => resolveBin("definitely-not-a-cli")).toThrow(/not found/);
    expect(() => resolveBin("claude", "relative/claude")).toThrow(/absolute/);
  });
});
