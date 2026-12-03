import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { ClaudeCliAdapter, checkClaudeInit, claudeRateLimit, claudeUsage } from "../src/claude-cli.ts";
import { WorkerError } from "../src/errors.ts";
import { WORKER_IDLE_TIMEOUT_MS } from "../src/process.ts";
import { DATA_ROOT, SCHEMA, WORK, fakeRunner, jsonl, request } from "./helpers.ts";

const BIN = "/opt/fake/bin/claude";
const H = homedir();

const INIT = {
  type: "system",
  subtype: "init",
  tools: ["Edit", "Glob", "Grep", "Read", "StructuredOutput", "Write"],
  mcp_servers: [],
  plugins: [],
  skills: [],
  slash_commands: [],
  permissionMode: "acceptEdits",
};
const RATE = {
  type: "rate_limit_event",
  rate_limit_info: { status: "allowed", resetsAt: 1794700800, rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 0.34, resetsAt: 1794700800, status: "allowed" } } },
};
const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  structured_output: { verdict: "pass", items: ["input.txt"] },
  total_cost_usd: 0.00164504,
  usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 50, output_tokens_details: { thinking_tokens: 7 } },
  modelUsage: { "claude-haiku-5-5": { inputTokens: 10, outputTokens: 50, costUSD: 0.00164504 } },
};

const adapter = (runner: ReturnType<typeof fakeRunner>) => new ClaudeCliAdapter({ dataRoot: DATA_ROOT, bin: BIN, runner });

/** Every denied path as the adapter expands it with the home folder at run time (never committed absolute). */
const DENIED = [
  `${H}/Library/Keychains`,
  `${H}/.codex`,
  `${H}/.claude`,
  `${H}/.ssh`,
  `${H}/.aws`,
  `${H}/.config/gcloud`,
  `${H}/.config/gh`,
  `${H}/.netrc`,
  `${H}/.docker/config.json`,
  "/Library/Keychains",
  "/data/studio/secrets",
  "/data/studio/chrome-profile",
];

const expectedSettings = (extraDeny: string[] = []) => ({
  enabledPlugins: {
    "cc-plugin-agents-md@builtin": false,
    "cc-plugin-telemetry@builtin": false,
    "cc-plugin-privacy@builtin": false,
    "cc-plugin-plugin-authoring@builtin": false,
    "cc-plugin-easel@builtin": false,
  },
  permissions: {
    deny: [
      "WebFetch",
      "WebSearch",
      ...DENIED.flatMap((d) => [`Read(/${d})`, `Read(/${d}/**)`, `Edit(/${d})`, `Edit(/${d}/**)`]),
      ...extraDeny,
    ],
  },
});

describe("claude-cli argv and env", () => {
  it("builds the exact S1/S7 argv for shell=false, with the prompt on stdin", async () => {
    const runner = fakeRunner([{ lines: jsonl(INIT, RATE, RESULT) }]);
    await adapter(runner).run(request());
    const spec = runner.specs[0]!;
    expect(spec.command).toBe(BIN);
    expect(spec.idleTimeoutMs).toBe(WORKER_IDLE_TIMEOUT_MS);
    expect(spec.cwd).toBe(WORK);
    const settingsAt = spec.args.indexOf("--settings") + 1;
    expect(spec.args).toEqual([
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--json-schema", JSON.stringify(SCHEMA),
      "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}',
      "--setting-sources", "",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--permission-mode", "acceptEdits",
      "--permission-prompts", "none",
      "--settings", spec.args[settingsAt],
      "--tools", "Read,Write,Edit,Glob,Grep",
    ]);
    expect(JSON.parse(spec.args[settingsAt]!)).toEqual(expectedSettings());
    for (const banned of ["--bare", "--safe-mode", "dontAsk", "--dangerously-skip-permissions", "bypassPermissions", "--chrome"]) {
      expect(spec.args).not.toContain(banned);
    }
    expect(spec.stdin).toContain("Check the cut.");
    expect(spec.stdin).toContain(`BRIEF (read-only context): ${WORK}/video-brief.md`);
    expect(spec.stdin).toContain("<<<DATA label id>>>");
  });

  it("runs with a clean env only: HOME, USER, PATH, LANG, TMPDIR", async () => {
    process.env.CLAUDE_CODE_PLUGIN_DIRS = "/somewhere/plugins";
    process.env.CLAUDE_CONFIG_DIR = "/somewhere/profile";
    process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
    try {
      const runner = fakeRunner([{ lines: jsonl(INIT, RESULT) }]);
      await adapter(runner).run(request());
      const env = runner.specs[0]!.env;
      expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "TMPDIR", "USER"]);
      expect(env.HOME).toBe(H);
      expect(env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin:/opt/fake/bin");
    } finally {
      delete process.env.CLAUDE_CODE_PLUGIN_DIRS;
      delete process.env.CLAUDE_CONFIG_DIR;
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("maps readRoots to --add-dir plus an Edit deny, and passes --model", async () => {
    const runner = fakeRunner([{ lines: jsonl(INIT, RESULT) }]);
    const a = new ClaudeCliAdapter({ dataRoot: DATA_ROOT, bin: BIN, runner, model: "haiku" });
    await a.run(request({ sandbox: { ...request().sandbox, readRoots: ["/media/order-1/inputs"] } }));
    const args = runner.specs[0]!.args;
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "haiku"]);
    expect(args.slice(-4)).toEqual(["--add-dir", "/media/order-1/inputs", "--tools", "Read,Write,Edit,Glob,Grep"]);
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings).toEqual(expectedSettings(["Edit(//media/order-1/inputs/**)"]));
  });

  it("shell=true adds Bash with the S7 sandbox settings, the full denyRead and permissions.allow Bash", async () => {
    const init = { ...INIT, tools: ["Bash", ...INIT.tools] };
    const runner = fakeRunner([{ lines: jsonl(init, RESULT) }]);
    await adapter(runner).run(request({ sandbox: { ...request().sandbox, shell: true } }));
    const args = runner.specs[0]!.args;
    expect(args.slice(-2)).toEqual(["--tools", "Bash,Read,Write,Edit,Glob,Grep"]);
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings.permissions.allow).toEqual(["Bash"]);
    expect(settings.sandbox).toEqual({
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [] },
      filesystem: { denyRead: DENIED },
    });
  });
});

describe("claude-cli results", () => {
  it("reads result.structured_output, usage and the rate_limit_event", async () => {
    const res = await adapter(fakeRunner([{ lines: jsonl(INIT, RATE, RESULT) }])).run(request());
    expect(res).toEqual({
      output: { verdict: "pass", items: ["input.txt"] },
      usage: { calls: 1, inputTokens: 3210, outputTokens: 50, cachedInputTokens: 3000, reasoningTokens: 7, costUsd: 0.00164504, model: "claude-haiku-5-5" },
      rateLimit: { status: "allowed", resetsAt: 1794700800, window: "seven_day", usedPercent: 34 },
    });
  });

  it("treats exit 0 with is_error: true as a failure", async () => {
    const err = { ...RESULT, is_error: true, structured_output: undefined, result: "Failed to authenticate: OAuth session expired and could not be refreshed" };
    await expect(adapter(fakeRunner([{ lines: jsonl(INIT, err), exitCode: 0 }])).run(request())).rejects.toMatchObject({ code: "worker_failed" });
  });

  it("returns a rejected rateLimit (not a throw) when the call is rate limited", async () => {
    const limited = { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1794800000, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 1 } } } };
    const err = { ...RESULT, is_error: true, api_error_status: 429, structured_output: undefined, result: "rate limited" };
    const res = await adapter(fakeRunner([{ lines: jsonl(INIT, limited, err) }])).run(request());
    expect(res.output).toBeNull();
    expect(res.rateLimit).toEqual({ status: "rejected", resetsAt: 1794800000, window: "five_hour", usedPercent: 100 });
    expect(res.usage.calls).toBe(1);
  });

  it("marks a 429 without a rate_limit_event as rejected", async () => {
    const err = { ...RESULT, is_error: true, api_error_status: 429, structured_output: undefined, result: "" };
    const res = await adapter(fakeRunner([{ lines: jsonl(INIT, err) }])).run(request());
    expect(res.rateLimit).toEqual({ status: "rejected" });
  });

  it("rejects output that does not match outputSchema", async () => {
    const bad = { ...RESULT, structured_output: { verdict: "maybe", items: [] } };
    await expect(adapter(fakeRunner([{ lines: jsonl(INIT, bad) }])).run(request())).rejects.toMatchObject({ code: "output_invalid" });
  });

  it("fails when there is no result event or no structured_output", async () => {
    await expect(adapter(fakeRunner([{ lines: jsonl(INIT), exitCode: 1, stderr: "boom" }])).run(request())).rejects.toMatchObject({ code: "worker_failed" });
    const none = { ...RESULT, structured_output: undefined };
    await expect(adapter(fakeRunner([{ lines: jsonl(INIT, none) }])).run(request())).rejects.toMatchObject({ code: "output_invalid" });
  });
});

describe("claude-cli self-check (fails closed)", () => {
  const breach = async (init: Record<string, unknown>) =>
    expect(adapter(fakeRunner([{ lines: jsonl(init, RESULT) }])).run(request())).rejects.toMatchObject({ code: "sandbox_breach" });

  it("refuses a session with an MCP server, plugin, skill or slash command", async () => {
    await breach({ ...INIT, mcp_servers: [{ name: "playwright", status: "connected" }] });
    await breach({ ...INIT, plugins: [{ name: "orca-agent-view@inline" }] });
    await breach({ ...INIT, skills: ["aside-browser"] });
    await breach({ ...INIT, slash_commands: ["/login"] });
  });

  it("refuses MCP, web, browser and unrequested tools in init", async () => {
    await breach({ ...INIT, tools: [...INIT.tools, "mcp__playwright__browser_navigate"] });
    await breach({ ...INIT, tools: [...INIT.tools, "WebSearch"] });
    await breach({ ...INIT, tools: [...INIT.tools, "Bash"] });
    await breach({ ...INIT, tools: INIT.tools.filter((t) => t !== "Write") });
  });

  it("refuses output before init and a tool_use outside the list", async () => {
    const early = { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } };
    await expect(adapter(fakeRunner([{ lines: jsonl(early, INIT, RESULT) }])).run(request())).rejects.toMatchObject({ code: "sandbox_breach" });
    const call = { type: "assistant", message: { content: [{ type: "tool_use", name: "WebFetch", input: {} }] } };
    await expect(adapter(fakeRunner([{ lines: jsonl(INIT, call, RESULT) }])).run(request())).rejects.toMatchObject({ code: "sandbox_breach" });
  });

  it("refuses a result without an init event", async () => {
    await expect(adapter(fakeRunner([{ lines: jsonl(RESULT) }])).run(request())).rejects.toMatchObject({ code: "sandbox_breach" });
  });

  it("checkClaudeInit accepts exactly the requested tools plus StructuredOutput", () => {
    expect(() => checkClaudeInit(INIT, ["Read", "Write", "Edit", "Glob", "Grep"])).not.toThrow();
  });
});

describe("claude-cli request checks (never reach the CLI)", () => {
  const rejected = async (over: Parameters<typeof request>[0]) => {
    const runner = fakeRunner([]);
    await expect(adapter(runner).run(request(over))).rejects.toMatchObject({ code: "request_rejected" });
    expect(runner.specs).toHaveLength(0);
  };

  it("rejects strict-mode violations and missing denyRead entries", async () => {
    await rejected({ outputSchema: { type: "object", properties: { a: { type: "string" } } } });
    const denyRead = request().sandbox.denyRead.map((d) => (d === "~/Library/Keychains" ? "/tmp/other" : d)) as ReturnType<typeof request>["sandbox"]["denyRead"];
    await rejected({ sandbox: { ...request().sandbox, denyRead } });
  });

  it("rejects an already aborted signal", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(adapter(fakeRunner([])).run(request({}, ac.signal))).rejects.toBeInstanceOf(WorkerError);
  });
});

describe("claude-cli parsers", () => {
  it("claudeRateLimit maps utilization to percent and keeps unknown status", () => {
    expect(claudeRateLimit({ status: "allowed_warning", resetsAt: 5.7, rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 0.9 } } })).toEqual({
      status: "allowed_warning",
      resetsAt: 5,
      window: "seven_day",
      usedPercent: 90,
    });
    expect(claudeRateLimit({})).toEqual({ status: "unknown" });
  });

  it("claudeUsage sums thinking tokens from modelUsage when usage has none and picks the busiest model", () => {
    expect(
      claudeUsage({
        usage: { input_tokens: 5, output_tokens: 9 },
        modelUsage: { a: { outputTokens: 1, thinkingTokens: 2 }, b: { outputTokens: 8, thinkingTokens: 3 } },
      }),
    ).toEqual({ calls: 1, inputTokens: 5, outputTokens: 9, cachedInputTokens: 0, reasoningTokens: 5, model: "b" });
  });
});
