// One-shot CLI runner (plan A7): the worker CLI runs in its own process group, so a timeout or an abort kills the
// CLI together with everything it started (codex code-mode host, sandboxed shells, claude sub-processes).
import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { WorkerError, excerpt } from "./errors.ts";

export interface CliSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Written to stdin, then stdin is closed. The prompt goes here, never into argv. */
  stdin: string;
  timeoutMs: number;
  /**
   * Kill the group when the CLI writes no byte to stdout or stderr for this long. Any byte resets the timer, a
   * complete line is not needed. The adapters start each CLI so it writes while the model streams its answer
   * (claude: --include-partial-messages on stdout; codex: CODEX_STREAM_LOG on stderr), so minutes of silence is a
   * stalled model stream, not a slow answer (IC2: codex verify calls sat idle on an open connection until the 20
   * minute timeout).
   */
  idleTimeoutMs?: number;
  /**
   * When set, stderr resets the idle timer only with a complete line for which this returns true (stdout still resets
   * it on any byte). For a CLI that also writes on stderr while it retries a stalled stream, so that bookkeeping does
   * not keep a stalled call alive (codex: codexStreamProgress).
   */
  stderrProgress?: (line: string) => boolean;
  signal: AbortSignal;
  /** Called for every stdout line. Throwing kills the process group and run() rejects with that error. */
  onStdoutLine?: (line: string) => void;
}

export interface CliResult {
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  /** Last few KiB of stderr, for failure messages only. */
  stderrTail: string;
}

export type CliRunner = (spec: CliSpec) => Promise<CliResult>;

/**
 * Default stdout/stderr silence after which a worker CLI counts as stalled (CliSpec.idleTimeoutMs). Measured with the
 * streaming flags on (IC2 review): claude wrote at most 1.6 s apart through a 1,700-word answer, codex's stream log
 * at most 23 s apart through a 129 s answer (the reasoning before the first token). Without them a long single answer
 * left stdout silent for 50 s (claude) and 210 s (codex). codex's own stream idle timeout is also 5 minutes; the
 * events its retry writes do not count as progress (codexStreamProgress).
 */
export const WORKER_IDLE_TIMEOUT_MS = 5 * 60_000;

/** Grace between SIGTERM and SIGKILL when a run is cut short. */
export const KILL_GRACE_MS = 2_000;
/** How much of the end of stderr a run keeps (CliResult.stderrTail). */
export const STDERR_TAIL_BYTES = 4_096;

function killGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    // ESRCH: the group is already gone.
  }
}

/** Spawns the CLI detached (own process group) and kills the whole group on timeout, abort or a stream check. */
export const runCli: CliRunner = (spec) =>
  new Promise<CliResult>((resolvePromise, rejectPromise) => {
    if (spec.signal.aborted) {
      rejectPromise(new WorkerError("aborted", "worker run aborted before start"));
      return;
    }
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let failure: Error | undefined;
    let stderrTail = "";
    let killTimer: NodeJS.Timeout | undefined;

    const stop = (err: Error) => {
      if (failure) return;
      failure = err;
      if (child.pid !== undefined) {
        killGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => child.pid !== undefined && killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
      }
    };

    const timer = setTimeout(
      () => stop(new WorkerError("timeout", `worker exceeded timeoutMs=${spec.timeoutMs}; process group killed`)),
      spec.timeoutMs,
    );
    let idleTimer: NodeJS.Timeout | undefined;
    const idle = spec.idleTimeoutMs;
    const touch = () => {
      if (idle === undefined || failure) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stop(new WorkerError("timeout", `worker wrote nothing for ${idle} ms (stalled); process group killed`)), idle);
    };
    touch();
    const onAbort = () => stop(new WorkerError("aborted", "worker run aborted; process group killed"));
    spec.signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => stop(new WorkerError("unavailable", `cannot start ${spec.command}: ${err.message}`)));
    child.stderr.setEncoding("utf8");
    let stderrLine = "";
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
      const progress = spec.stderrProgress;
      if (!progress) {
        touch();
        return;
      }
      const parts = (stderrLine + chunk).split("\n");
      stderrLine = parts.pop()!.slice(-STDERR_TAIL_BYTES);
      if (parts.some(progress)) touch();
    });
    // Any stdout byte resets the idle timer: a CLI that streams a long event without a newline is alive.
    child.stdout.on("data", touch);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (failure || !spec.onStdoutLine) return;
      try {
        spec.onStdoutLine(line);
      } catch (err) {
        stop(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.stdin.on("error", () => {
      // EPIPE when the CLI exits before reading stdin; the exit status reports the real problem.
    });
    child.stdin.end(spec.stdin);

    // Leave nothing behind: when the CLI exits, anything it started in its group goes with it. Without this a
    // leftover child holding stdout open would keep the run alive until the timeout.
    child.on("exit", () => {
      if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
    });
    child.on("close", (exitCode, exitSignal) => {
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (killTimer) clearTimeout(killTimer);
      spec.signal.removeEventListener("abort", onAbort);
      if (failure) rejectPromise(failure);
      else resolvePromise({ exitCode, exitSignal, stderrTail });
    });
  });

/**
 * The clean environment both CLIs run with (S1): only HOME, USER, PATH, LANG and TMPDIR. Nothing else from the
 * server process is inherited, so CLAUDE_CODE_PLUGIN_DIRS, CLAUDE_CONFIG_DIR, CODEX_HOME, API keys and the like
 * cannot switch profile, account or plugins.
 */
export function cleanEnv(bin: string, proxy?: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: homedir(),
    USER: userInfo().username,
    PATH: ["/usr/bin", "/bin", "/usr/sbin", "/sbin", dirname(bin)].join(":"),
    LANG: process.env.LANG || "en_US.UTF-8",
    TMPDIR: process.env.TMPDIR || "/tmp",
  };
  // An explicit proxy (AC20 measurement: a logging proxy that counts the hosts a worker reaches) is the only
  // addition; nothing is taken from the server's own environment.
  if (proxy) for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]) env[k] = proxy;
  return env;
}

/** Absolute path of `name` on the server's PATH, or undefined. */
export function findOnPath(name: string, pathVar = process.env.PATH ?? ""): string | undefined {
  for (const dir of pathVar.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** Resolves the CLI binary: an explicit path wins, else PATH. Throws `unavailable` when there is none. */
export function resolveBin(name: string, explicit?: string): string {
  const bin = explicit ?? findOnPath(name);
  if (!bin) throw new WorkerError("unavailable", `${name} CLI not found on PATH`);
  if (!isAbsolute(bin)) throw new WorkerError("unavailable", `${name} CLI path must be absolute: ${excerpt(bin)}`);
  return bin;
}

/** realpath that falls back to the input when the file does not exist (unit tests use made-up binaries). */
export function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
