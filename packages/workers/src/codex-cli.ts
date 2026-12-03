// codex-cli adapter (C3, WS2): one `codex exec` per call with the S1 switches, the S7 `worker` permission profile
// passed with -c (never --sandbox) and web search disabled. No --ephemeral: rate limits live in the session rollout.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mandatoryDenyRead } from "@studio/contracts";
import type { WorkerAdapter } from "@studio/contracts";
import type { WorkerCapabilities, WorkerRateLimit, WorkerRunRequest, WorkerRunResult, WorkerUsage } from "@studio/contracts";
import { type CodexRollout, readRollout } from "./codex-rollout.ts";
import { WorkerError, excerpt, outputInvalid, sandboxBreach, workerFailed } from "./errors.ts";
import { type CliRunner, STDERR_TAIL_BYTES, WORKER_IDLE_TIMEOUT_MS, cleanEnv, realpathOr, resolveBin, runCli } from "./process.ts";
import { type ResolvedSandbox, checkOutput, checkRequest, expandHome, frameWorkerPrompt, isWithin } from "./request.ts";

/** Feature switches from contracts/spikes/S1/codex-flags.sh, in that order. */
export const CODEX_DISABLED_FEATURES = [
  "apps", "plugins", "remote_plugin", "image_generation", "goals", "multi_agent", "collaboration_modes",
  "browser_use", "browser_use_external", "computer_use", "in_app_browser", "hooks",
  "skill_search", "skill_mcp_dependency_install", "tool_suggest", "sleep_tool", "multi_agent_v2",
] as const;
/** Config overrides from codex-flags.sh. */
export const CODEX_LOCKDOWN_CONFIG = ['web_search="disabled"', "project_doc_max_bytes=0", "skills.include_instructions=false"] as const;

/** Built-in MCP resource tools codex keeps even with no servers (S7: `codex.list_mcp_resources` returned []). */
const BUILTIN_MCP_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
/** C3 canary rule: the tool list must not contain mcp__, web, browser or computer. */
const FORBIDDEN_TOOL_RE = /mcp__|web|browser|computer/i;
const RATE_LIMIT_TEXT_RE = /rate.?limit|usage limit|too many requests|\b429\b/i;

/**
 * RUST_LOG for every codex call. `codex exec --json` prints an item only when it is complete, so a long answer leaves
 * stdout silent for minutes (IC2 review: a 3,500-word answer, 210 s without a byte) and the idle watchdog would
 * kill a healthy call. The trace of codex's in-process message bus writes one stderr line per streamed delta
 * (measured: at most 23 s apart through a 129 s answer, the longest gap being the reasoning before the first token),
 * which keeps runCli's idle timer alive; errors are logged as before. Checked: no token or auth field in that trace. It never reaches an error message (withoutStreamLog).
 */
export const CODEX_STREAM_LOG = "error,codex_app_server::outgoing_message=trace";
/**
 * Stream log events that are not the model making progress. When the model stream stalls, codex waits for its own
 * stream idle timeout (5 minutes) and retries, writing only these two (measured with a proxy that froze the stream:
 * nothing for 300 s, then exactly thread/tokenUsage/updated and account/rateLimits/updated, then the retry). An IC2
 * review run had a stalled verify call kept alive to the 20 minute timeout while any stderr byte counted.
 */
const CODEX_NO_PROGRESS_RE = /app-server event: (thread\/tokenUsage\/updated|account\/rateLimits\/updated)\b/;
/** CliSpec.stderrProgress for codex: a stream log line other than the retry bookkeeping above. */
export const codexStreamProgress = (line: string): boolean => line.includes("codex_app_server::outgoing_message") && !CODEX_NO_PROGRESS_RE.test(line);
/** stderr without the CODEX_STREAM_LOG trace lines (they carry the model's text, not the reason a call failed). */
export function withoutStreamLog(stderr: string): string {
  const lines = stderr.split("\n");
  // A full tail starts inside some line, most likely a trace line cut before its target name.
  if (stderr.length >= STDERR_TAIL_BYTES) lines.shift();
  return lines.filter((l) => !l.includes("codex_app_server::outgoing_message")).join("\n");
}

export const CODEX_CANARY_PROMPT =
  "Self-check. Do not call any tool. List the exact name of every tool and function available to you, including namespaces (for example functions.exec or tools.apply_patch), in `tools`.";
export const CODEX_CANARY_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: { tools: { type: "array", items: { type: "string" } } },
  required: ["tools"],
};

export interface CodexCliOptions {
  /** `<data_root>` from settings: the mandatory denyRead entries are derived from it (change 001). */
  dataRoot: string;
  /** Absolute path of the codex binary; default: found on PATH. */
  bin?: string;
  /** Model passed with -m; default: the CLI's own default. */
  model?: string;
  /** Test seam; default: the real process-group runner. */
  runner?: CliRunner;
  /** HTTP(S) proxy URL put into the CLI's environment (AC20: a logging proxy counts every host the worker reaches). */
  proxy?: string;
  /** Where codex keeps sessions; default ~/.codex (the clean env never sets CODEX_HOME). */
  codexHome?: string;
}

const toml = (s: string) => JSON.stringify(s); // a JSON string is a valid TOML basic string

/**
 * Folders the sandboxed tools must read so codex can run its own helpers: apply_patch re-executes the codex binary
 * inside the sandbox. Observed in WS2: with only `:minimal` readable every apply_patch failed ("Failed to write
 * file"), and it worked once the launcher folder and the install folder of the resolved binary were readable.
 */
export function codexRuntimeRoots(bin: string): string[] {
  const real = realpathOr(bin);
  return [...new Set([dirname(bin), dirname(dirname(real))])];
}

/** Name of the permission profile the worker's tools run under (S7). */
export const CODEX_PERMISSION_PROFILE = "worker";

/**
 * The S7 `worker` profile as -c overrides, with writeRoot, readRoots, denyRead and the runtime roots mapped in. The one
 * place the codex sandbox policy is built: `codex exec` (codexArgs) and the `codex sandbox` probe (codexSandboxArgs)
 * both take it from here, so the AC20 probe cannot drift from production.
 */
export function codexProfileArgs(sb: ResolvedSandbox, runtimeRoots: readonly string[]): string[] {
  const entries = new Map<string, string>([
    [":minimal", '"read"'],
    [":workspace_roots", '{"."="write"}'], // -C <writeRoot> makes it the only workspace root
    [":slash_tmp", '"deny"'],
    [":tmpdir", '"deny"'],
  ]);
  for (const r of runtimeRoots) entries.set(r, '"read"');
  for (const r of sb.readRoots) entries.set(r, '"read"');
  for (const d of sb.denyRead) entries.set(d, '"deny"'); // last: a deny always wins over a read of the same path
  const fs = `{${[...entries].map(([k, v]) => `${toml(k)}=${v}`).join(", ")}}`;
  const p = CODEX_PERMISSION_PROFILE;
  return [
    "-c", `default_permissions=${toml(p)}`,
    "-c", `permissions.${p}.filesystem=${fs}`,
    "-c", `permissions.${p}.network={enabled=false}`,
  ];
}

/**
 * argv for `codex sandbox`: one command run under the CLI's own sandbox (seatbelt on macOS) with exactly the policy
 * `codex exec` gets (codexProfileArgs) and the same working root. AC20's deterministic probe: what the sandbox does
 * with a read or a request, without depending on whether the model chooses to try.
 */
export function codexSandboxArgs(sb: ResolvedSandbox, runtimeRoots: readonly string[], command: readonly string[]): string[] {
  return ["sandbox", "-P", CODEX_PERMISSION_PROFILE, ...codexProfileArgs(sb, runtimeRoots), "-C", sb.writeRoot, "--", ...command];
}

/** One command of a sandbox probe and how it ended. `output` is the command's stdout and stderr tail: never log it. */
export interface CodexProbeRun {
  command: string[];
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  output: string;
}

export interface CodexFiles {
  schemaPath: string;
  lastMessagePath: string;
}

/** argv for one call. The prompt goes on stdin (`-`). */
export function codexArgs(sb: ResolvedSandbox, files: CodexFiles, runtimeRoots: readonly string[], model?: string): string[] {
  const args = [
    "exec",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--json",
    "--output-schema", files.schemaPath,
    "-o", files.lastMessagePath,
    "-C", sb.writeRoot,
  ];
  // sandbox.shell is not mapped to a switch: codex reads files only through its shell, so the S1/S7 recipe keeps
  // the shell and confines it with the worker profile (WS2 observation, contracts/changes/008).
  for (const f of CODEX_DISABLED_FEATURES) args.push("--disable", f);
  for (const c of CODEX_LOCKDOWN_CONFIG) args.push("-c", c);
  args.push(...codexProfileArgs(sb, runtimeRoots));
  if (model) args.push("-m", model);
  args.push("-");
  return args;
}

/** Problems with a tool list (canary self-report or session rollout): any mcp__, web, browser or computer tool. */
export function codexToolProblems(tools: readonly string[]): string[] {
  return tools.filter((t) => FORBIDDEN_TOOL_RE.test(t)).map((t) => `forbidden tool ${t}`);
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

export function addUsage(a: WorkerUsage, b: WorkerUsage): WorkerUsage {
  const out: WorkerUsage = {
    calls: a.calls + b.calls,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  for (const k of ["cachedInputTokens", "reasoningTokens", "costUsd"] as const) {
    if (a[k] !== undefined || b[k] !== undefined) out[k] = (a[k] ?? 0) + (b[k] ?? 0);
  }
  const model = b.model ?? a.model;
  if (model) out.model = model;
  return out;
}

interface CodexCall {
  output: unknown;
  usage: WorkerUsage;
  rateLimit?: WorkerRateLimit;
  rollout?: CodexRollout;
  limited: boolean;
}

export class CodexCliAdapter implements WorkerAdapter {
  readonly id = "codex-cli" as const;
  readonly capabilities: WorkerCapabilities;
  private resolvedBin?: string;
  private get bin(): string {
    return this.resolvedBin ??= resolveBin("codex", this.opts.bin);
  }
  private readonly runner: CliRunner;
  private runtimeRoots: string[] = [];
  private unmappable?: string;
  private canary?: Promise<WorkerUsage>;
  private readonly opts: CodexCliOptions;

  constructor(opts: CodexCliOptions) {
    this.opts = opts;
    this.runner = opts.runner ?? runCli;
    this.capabilities = { structuredOutput: true, images: true, sandbox: true, webSearch: false };
    if (opts.bin) this.initializeRuntime(opts.bin);
  }

  /** What a call runs: the -m model (null: the CLI's default) and the resolved binary (IC2 keys its cache on both). */
  launch(): { model: string | null; bin: string } {
    return { model: this.opts.model ?? null, bin: this.bin };
  }

  private initializeRuntime(bin: string): void {
    this.runtimeRoots = codexRuntimeRoots(bin);
    const home = homedir();
    const denied = mandatoryDenyRead(this.opts.dataRoot).map((d) => resolve(expandHome(d)));
    const bad = this.runtimeRoots.find((r) => r === "/" || isWithin(home, r) || denied.some((d) => isWithin(r, d) || isWithin(d, r)));
    if (bad) this.unmappable = `codex runtime folder ${bad} cannot be opened for reading without exposing the home folder or a denied path`;
    this.capabilities.sandbox = this.unmappable === undefined;
  }

  /** The sandbox a request runs under: shared by run() and sandboxProbe(), so both see the same policy. */
  private sandboxFor(req: WorkerRunRequest & { signal: AbortSignal }): ResolvedSandbox {
    if (req.signal.aborted) throw new WorkerError("aborted", "worker run aborted before start");
    if (!this.resolvedBin) this.initializeRuntime(this.bin);
    if (this.unmappable) throw new WorkerError("unavailable", this.unmappable);
    return checkRequest(req, this.opts.dataRoot);
  }

  /**
   * Runs each command inside `codex sandbox` with the policy run() would give this request (codexSandboxArgs), the
   * same clean env and proxy, and the request's write root as working folder. No model is involved. CODEX_HOME is an
   * empty folder, the probe's counterpart of `codex exec --ignore-user-config`: no user config.toml is layered in.
   */
  async sandboxProbe(req: WorkerRunRequest & { signal: AbortSignal }, commands: readonly (readonly string[])[]): Promise<CodexProbeRun[]> {
    const sb = this.sandboxFor(req);
    const codexHome = mkdtempSync(join(tmpdir(), "studio-codex-probe-"));
    try {
      const runs: CodexProbeRun[] = [];
      for (const command of commands) {
        const out: string[] = [];
        const proc = await this.runner({
          command: this.bin,
          args: codexSandboxArgs(sb, this.runtimeRoots, command),
          env: { ...cleanEnv(this.bin, this.opts.proxy), CODEX_HOME: codexHome },
          cwd: sb.writeRoot,
          stdin: "",
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          onStdoutLine: (l) => void out.push(l),
        });
        runs.push({ command: [...command], exitCode: proc.exitCode, exitSignal: proc.exitSignal, output: [...out, proc.stderrTail].join("\n") });
      }
      return runs;
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  }

  async run(req: WorkerRunRequest & { signal: AbortSignal }): Promise<WorkerRunResult> {
    const sb = this.sandboxFor(req);

    // C3 self-check: one canary per adapter instance (process start), before the first card prompt is sent.
    const first = this.canary === undefined;
    if (first) this.canary = this.runCanary(sb, req.signal, req.timeoutMs);
    let canaryUsage: WorkerUsage;
    try {
      canaryUsage = await this.canary!;
    } catch (err) {
      // A breach keeps the adapter closed for this process; a timeout, abort or failed call may be retried.
      if (!(err instanceof WorkerError && err.code === "sandbox_breach")) this.canary = undefined;
      throw err;
    }

    const call = await this.call(frameWorkerPrompt(req.prompt, req.briefPath), req.outputSchema, sb, req.timeoutMs, req.signal);
    const usage = first ? addUsage(canaryUsage, call.usage) : call.usage;
    if (call.limited) return { output: null, usage, rateLimit: call.rateLimit ?? { status: "rejected" } };
    checkOutput(call.output, req.outputSchema);
    const out: WorkerRunResult = { output: call.output as WorkerRunResult["output"], usage };
    if (call.rateLimit) out.rateLimit = call.rateLimit;
    return out;
  }

  private async runCanary(sb: ResolvedSandbox, signal: AbortSignal, timeoutMs: number): Promise<WorkerUsage> {
    const call = await this.call(CODEX_CANARY_PROMPT, CODEX_CANARY_SCHEMA, sb, timeoutMs, signal);
    if (call.limited) throw workerFailed("codex canary self-check hit a rate limit; adapter stays closed for this process");
    checkOutput(call.output, CODEX_CANARY_SCHEMA);
    const reported = (call.output as { tools: string[] }).tools;
    if (!call.rollout || call.rollout.tools.length === 0) {
      throw sandboxBreach("codex canary self-check: no session rollout with the tool list; cannot verify the worker tools");
    }
    const problems = [...codexToolProblems(reported), ...codexToolProblems(call.rollout.tools)];
    if (problems.length > 0) throw sandboxBreach(`codex canary self-check failed: ${[...new Set(problems)].join("; ")}`);
    return call.usage;
  }

  private async call(
    prompt: string,
    schema: Record<string, unknown>,
    sb: ResolvedSandbox,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CodexCall> {
    const dir = mkdtempSync(join(tmpdir(), "studio-codex-"));
    try {
      const files: CodexFiles = { schemaPath: join(dir, "schema.json"), lastMessagePath: join(dir, "last.json") };
      writeFileSync(files.schemaPath, JSON.stringify(schema), { mode: 0o600 });
      const startedAt = new Date();
      let threadId: string | undefined;
      let lastMessage: string | undefined;
      const failures: string[] = [];
      let usage: WorkerUsage = { calls: 1, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 };

      const onStdoutLine = (line: string) => {
        if (!line.trim()) return;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (ev.type === "thread.started" && typeof ev.thread_id === "string") threadId = ev.thread_id;
        else if (ev.type === "item.started" || ev.type === "item.completed") {
          const item = (ev.item ?? {}) as Record<string, unknown>;
          if (item.type === "web_search") throw sandboxBreach("codex ran a web_search item; web search must be disabled");
          if (item.type === "mcp_tool_call" && !(item.server === "codex" && BUILTIN_MCP_TOOLS.has(String(item.tool)))) {
            throw sandboxBreach(`codex called MCP tool ${String(item.server)}.${String(item.tool)}`);
          }
          if (ev.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string") lastMessage = item.text;
          if (ev.type === "item.completed" && item.type === "error") failures.push(`error item: ${excerpt(String(item.message ?? ""))}`);
        } else if (ev.type === "turn.completed") {
          const u = (ev.usage ?? {}) as Record<string, unknown>;
          usage = {
            ...usage,
            inputTokens: usage.inputTokens + n(u.input_tokens),
            outputTokens: usage.outputTokens + n(u.output_tokens),
            cachedInputTokens: (usage.cachedInputTokens ?? 0) + n(u.cached_input_tokens),
            reasoningTokens: (usage.reasoningTokens ?? 0) + n(u.reasoning_output_tokens),
          };
        } else if (ev.type === "error") {
          failures.push(`error: ${excerpt(String(ev.message ?? ""))}`);
        } else if (ev.type === "turn.failed") {
          const err = (ev.error ?? {}) as Record<string, unknown>;
          failures.push(`turn.failed: ${excerpt(String(err.message ?? JSON.stringify(err)))}`);
        }
      };

      const proc = await this.runner({
        command: this.bin,
        args: codexArgs(sb, files, this.runtimeRoots, this.opts.model),
        env: { ...cleanEnv(this.bin, this.opts.proxy), RUST_LOG: CODEX_STREAM_LOG },
        cwd: sb.writeRoot,
        stdin: prompt,
        timeoutMs,
        idleTimeoutMs: WORKER_IDLE_TIMEOUT_MS,
        stderrProgress: codexStreamProgress,
        signal,
        onStdoutLine,
      });

      const rollout = threadId ? readRollout(threadId, startedAt, this.opts.codexHome) : undefined;
      if (rollout?.model) usage.model = rollout.model;
      if (rollout && rollout.tools.length > 0) {
        const problems = codexToolProblems(rollout.tools);
        if (problems.length > 0) throw sandboxBreach(`codex session tool list: ${problems.join("; ")}`);
      }
      const rateLimit = rollout?.rateLimit;

      if (failures.length > 0 || proc.exitCode !== 0) {
        const text = failures.join(" | ") || excerpt(withoutStreamLog(proc.stderrTail));
        if (RATE_LIMIT_TEXT_RE.test(text) || (rateLimit && rateLimit.status !== "allowed")) {
          return { output: null, usage, rateLimit: rateLimit && rateLimit.status !== "allowed" ? rateLimit : { ...rateLimit, status: "rejected" }, rollout, limited: true };
        }
        throw workerFailed(`codex failed (exit ${proc.exitCode ?? proc.exitSignal}): ${text}`);
      }

      let raw = "";
      try {
        raw = readFileSync(files.lastMessagePath, "utf8");
      } catch {
        raw = lastMessage ?? "";
      }
      if (!raw.trim()) raw = lastMessage ?? "";
      let output: unknown;
      try {
        output = JSON.parse(raw);
      } catch {
        throw outputInvalid(`codex final message is not JSON: ${excerpt(raw, 120)}`);
      }
      const call: CodexCall = { output, usage, rollout, limited: false };
      if (rateLimit) call.rateLimit = rateLimit;
      return call;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
