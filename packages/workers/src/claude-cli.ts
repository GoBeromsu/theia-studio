// claude-cli adapter (C3, WS2): one `claude -p` per call with the S1 isolation flags and the S7 permission recipe.
import type { WorkerAdapter } from "@studio/contracts";
import type { WorkerCapabilities, WorkerRateLimit, WorkerRunRequest, WorkerRunResult, WorkerUsage } from "@studio/contracts";
import { WorkerError, excerpt, outputInvalid, sandboxBreach, workerFailed } from "./errors.ts";
import { type CliRunner, WORKER_IDLE_TIMEOUT_MS, cleanEnv, resolveBin, runCli } from "./process.ts";
import { type ResolvedSandbox, checkOutput, checkRequest, frameWorkerPrompt } from "./request.ts";

/** The v1 tool set (shell: false): file tools only (S7, 4.5 rule 7). */
export const CLAUDE_FILE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"] as const;
/** Added by --json-schema (S1); always present next to the requested tools. */
export const CLAUDE_STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
/** Built-in plugins that --setting-sources "" does not switch off (S1). */
export const CLAUDE_BUILTIN_PLUGINS_OFF: Readonly<Record<string, false>> = {
  "cc-plugin-agents-md@builtin": false,
  "cc-plugin-telemetry@builtin": false,
  "cc-plugin-privacy@builtin": false,
  "cc-plugin-plugin-authoring@builtin": false,
  "cc-plugin-easel@builtin": false,
};
export const CLAUDE_EMPTY_MCP_CONFIG = '{"mcpServers":{}}';
/** Tool names that must never show up in a worker session (fail closed). */
const FORBIDDEN_TOOL_RE = /^mcp__|webfetch|websearch|browser|computer|chrome|playwright/i;

export interface ClaudeCliOptions {
  /** `<data_root>` from settings: the mandatory denyRead entries are derived from it (change 001). */
  dataRoot: string;
  /** Absolute path of the claude binary; default: found on PATH. */
  bin?: string;
  /** Model alias or name passed with --model; default: the CLI's own default. */
  model?: string;
  /** Test seam; default: the real process-group runner. */
  runner?: CliRunner;
  /** HTTP(S) proxy URL put into the CLI's environment (AC20: a logging proxy counts every host the worker reaches). */
  proxy?: string;
}

/** Claude permission-rule path for an absolute path: `//abs/path/**`. */
const rulePath = (abs: string) => `/${abs.replace(/\/+$/, "")}/**`;
/** The rule for the path itself (`//abs/path`): a denied file such as ~/.netrc has nothing under it for `/**`. */
const exactPath = (abs: string) => `/${abs.replace(/\/+$/, "")}`;

/** The `--settings` JSON: plugins off, web tools denied, denyRead mapped onto the file tools, sandbox for shell. */
export function claudeSettings(sb: ResolvedSandbox): Record<string, unknown> {
  const deny = ["WebFetch", "WebSearch"];
  for (const d of sb.denyRead) deny.push(`Read(${exactPath(d)})`, `Read(${rulePath(d)})`, `Edit(${exactPath(d)})`, `Edit(${rulePath(d)})`);
  // readRoots are added with --add-dir so the file tools may read them; acceptEdits would also let it write there.
  for (const r of sb.readRoots) deny.push(`Edit(${rulePath(r)})`);
  const settings: Record<string, unknown> = {
    enabledPlugins: { ...CLAUDE_BUILTIN_PLUGINS_OFF },
    permissions: sb.shell ? { allow: ["Bash"], deny } : { deny },
  };
  if (sb.shell) {
    // S7: network off is not enough; without ~/Library/Keychains in denyRead a sandboxed shell read the owner's
    // Claude OAuth token. checkRequest has already refused a sandbox missing any mandatory entry.
    settings.sandbox = {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [] },
      filesystem: { denyRead: [...sb.denyRead] },
    };
  }
  return settings;
}

export function claudeTools(sb: ResolvedSandbox): string[] {
  return sb.shell ? ["Bash", ...CLAUDE_FILE_TOOLS] : [...CLAUDE_FILE_TOOLS];
}

/** argv for one call. The prompt goes on stdin (--tools, --add-dir and --mcp-config are variadic). */
export function claudeArgs(req: WorkerRunRequest, sb: ResolvedSandbox, model?: string): string[] {
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    // Streams the model's output as it is generated (stream_event lines), so a long single turn keeps writing and
    // the idle watchdog (runCli idleTimeoutMs) only stops a stream that really stalled. Measured in IC2 review:
    // without it a 3,900-word answer left stdout silent for 50 s.
    "--include-partial-messages",
    "--json-schema", JSON.stringify(req.outputSchema),
    "--strict-mcp-config",
    "--mcp-config", CLAUDE_EMPTY_MCP_CONFIG,
    "--setting-sources", "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode", "acceptEdits",
    "--permission-prompts", "none",
    "--settings", JSON.stringify(claudeSettings(sb)),
  ];
  if (model) args.push("--model", model);
  for (const r of sb.readRoots) args.push("--add-dir", r);
  args.push("--tools", claudeTools(sb).join(","));
  return args;
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const toolName = (t: unknown): string => (typeof t === "string" ? t : typeof (t as { name?: unknown })?.name === "string" ? (t as { name: string }).name : String(t));

/** The init self-check (C3): no MCP servers, plugins, skills or slash commands; tools exactly as requested. */
export function checkClaudeInit(init: Record<string, unknown>, expectedTools: readonly string[]): void {
  const problems: string[] = [];
  for (const key of ["mcp_servers", "plugins", "skills", "slash_commands"] as const) {
    const list = asArray(init[key]);
    if (list.length > 0) problems.push(`${key}=[${list.map(toolName).slice(0, 10).join(",")}]`);
  }
  const tools = asArray(init.tools).map(toolName);
  const want = new Set([...expectedTools, CLAUDE_STRUCTURED_OUTPUT_TOOL]);
  const forbidden = tools.filter((t) => FORBIDDEN_TOOL_RE.test(t));
  if (forbidden.length > 0) problems.push(`forbidden tools ${forbidden.join(",")}`);
  const extra = tools.filter((t) => !want.has(t));
  const missing = [...want].filter((t) => !tools.includes(t));
  if (extra.length > 0 || missing.length > 0) problems.push(`tools differ from the requested list (extra: ${extra.join(",") || "-"}; missing: ${missing.join(",") || "-"})`);
  if (problems.length > 0) throw sandboxBreach(`claude init self-check failed: ${problems.join("; ")}`);
}

/** rate_limit_event.rate_limit_info -> WorkerRateLimit (S1). */
export function claudeRateLimit(info: Record<string, unknown>): WorkerRateLimit {
  const out: WorkerRateLimit = { status: typeof info.status === "string" && info.status ? info.status : "unknown" };
  if (typeof info.resetsAt === "number" && info.resetsAt >= 0) out.resetsAt = Math.floor(info.resetsAt);
  const window = typeof info.rateLimitType === "string" && info.rateLimitType ? info.rateLimitType : undefined;
  if (window) out.window = window;
  const windows = (info.unifiedWindows ?? {}) as Record<string, { utilization?: unknown }>;
  const util = window ? windows[window]?.utilization : undefined;
  if (typeof util === "number") out.usedPercent = Math.min(100, Math.max(0, util * 100));
  return out;
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/**
 * result event -> WorkerUsage. inputTokens counts every input token (uncached + cache writes + cache reads), so
 * cachedInputTokens is a subset of it as in codex; costUsd is claude's list-price estimate, not money spent.
 */
export function claudeUsage(result: Record<string, unknown>): WorkerUsage {
  const u = (result.usage ?? {}) as Record<string, unknown>;
  const details = (u.output_tokens_details ?? {}) as Record<string, unknown>;
  const modelUsage = (result.modelUsage ?? {}) as Record<string, Record<string, unknown>>;
  const usage: WorkerUsage = {
    calls: 1,
    inputTokens: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens),
    outputTokens: n(u.output_tokens),
    cachedInputTokens: n(u.cache_read_input_tokens),
  };
  const thinking = details.thinking_tokens ?? Object.values(modelUsage).reduce((s, m) => s + n(m.thinkingTokens), 0);
  if (n(thinking) > 0) usage.reasoningTokens = n(thinking);
  if (typeof result.total_cost_usd === "number" && result.total_cost_usd >= 0) usage.costUsd = result.total_cost_usd;
  const models = Object.entries(modelUsage).sort((a, b) => n(b[1].outputTokens) - n(a[1].outputTokens));
  if (models[0]) usage.model = models[0][0];
  return usage;
}

const RATE_LIMIT_TEXT_RE = /rate.?limit|usage limit|too many requests|\b429\b/i;

export class ClaudeCliAdapter implements WorkerAdapter {
  readonly id = "claude-cli" as const;
  readonly capabilities: WorkerCapabilities = { structuredOutput: true, images: true, sandbox: true, webSearch: false };
  private resolvedBin?: string;
  private get bin(): string {
    return this.resolvedBin ??= resolveBin("claude", this.opts.bin);
  }
  private readonly runner: CliRunner;
  private readonly opts: ClaudeCliOptions;

  constructor(opts: ClaudeCliOptions) {
    this.opts = opts;
    this.runner = opts.runner ?? runCli;
  }

  /** What a call runs: the --model value (null: the CLI's default) and the resolved binary (IC2 keys its cache on both). */
  launch(): { model: string | null; bin: string } {
    return { model: this.opts.model ?? null, bin: this.bin };
  }

  async run(req: WorkerRunRequest & { signal: AbortSignal }): Promise<WorkerRunResult> {
    if (req.signal.aborted) throw new WorkerError("aborted", "worker run aborted before start");
    void this.bin;
    const sb = checkRequest(req, this.opts.dataRoot);
    const expectedTools = claudeTools(sb);
    let init: Record<string, unknown> | undefined;
    let result: Record<string, unknown> | undefined;
    let rateLimit: WorkerRateLimit | undefined;

    const onStdoutLine = (line: string) => {
      if (!line.trim()) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // not an event line
      }
      if (ev.type === "system" && ev.subtype === "init") {
        checkClaudeInit(ev, expectedTools); // throws -> process group killed before any tool runs
        init = ev;
      } else if (ev.type === "rate_limit_event") {
        rateLimit = claudeRateLimit((ev.rate_limit_info ?? {}) as Record<string, unknown>);
      } else if (ev.type === "assistant") {
        if (!init) throw sandboxBreach("claude produced output before its init event; self-check not done");
        const content = asArray((ev.message as { content?: unknown } | undefined)?.content);
        for (const block of content as Array<{ type?: unknown; name?: unknown }>) {
          if (block?.type !== "tool_use") continue;
          const name = String(block.name);
          if (name !== CLAUDE_STRUCTURED_OUTPUT_TOOL && !expectedTools.includes(name)) {
            throw sandboxBreach(`claude called a tool outside its list: ${name}`);
          }
        }
      } else if (ev.type === "result") {
        result = ev;
      }
    };

    const proc = await this.runner({
      command: this.bin,
      args: claudeArgs(req, sb, this.opts.model),
      env: cleanEnv(this.bin, this.opts.proxy),
      cwd: sb.writeRoot,
      stdin: frameWorkerPrompt(req.prompt, req.briefPath),
      timeoutMs: req.timeoutMs,
      idleTimeoutMs: WORKER_IDLE_TIMEOUT_MS,
      signal: req.signal,
      onStdoutLine,
    });

    if (!result) {
      throw workerFailed(`claude ended without a result event (exit ${proc.exitCode ?? proc.exitSignal}): ${excerpt(proc.stderrTail)}`);
    }
    if (!init) throw sandboxBreach("claude ended without an init event; self-check not done");
    const usage = claudeUsage(result);
    if (result.is_error === true) {
      const text = typeof result.result === "string" ? result.result : "";
      const limited =
        result.api_error_status === 429 || (rateLimit !== undefined && rateLimit.status !== "allowed") || RATE_LIMIT_TEXT_RE.test(text);
      if (limited) {
        // A limit is not a failure: the engine waits until resetsAt without counting an attempt (C5).
        return { output: null, usage, rateLimit: rateLimit && rateLimit.status !== "allowed" ? rateLimit : { ...rateLimit, status: "rejected" } };
      }
      throw workerFailed(`claude reported is_error (exit ${proc.exitCode}): ${excerpt(text)}`);
    }
    if (proc.exitCode !== 0) throw workerFailed(`claude exited ${proc.exitCode ?? proc.exitSignal}: ${excerpt(proc.stderrTail)}`);
    if (!("structured_output" in result) || result.structured_output === undefined) {
      throw outputInvalid("claude result has no structured_output");
    }
    checkOutput(result.structured_output, req.outputSchema);
    const out: WorkerRunResult = { output: result.structured_output as WorkerRunResult["output"], usage };
    if (rateLimit) out.rateLimit = rateLimit;
    return out;
  }
}
