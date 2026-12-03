import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CODEX_CANARY_PROMPT, CODEX_STREAM_LOG, CodexCliAdapter, codexRuntimeRoots, codexStreamProgress, codexToolProblems, withoutStreamLog } from "../src/codex-cli.ts";
import { codexRateLimit, codexToolNames, findRollout, parseRollout } from "../src/codex-rollout.ts";
import { STDERR_TAIL_BYTES, WORKER_IDLE_TIMEOUT_MS, type CliSpec } from "../src/process.ts";
import { DATA_ROOT, WORK, type DenyRead, type FakeReply, fakeRunner, jsonl, request } from "./helpers.ts";

const BIN = "/opt/fake/bin/codex";
const H = homedir();
const pad = (v: number) => String(v).padStart(2, "0");

const CANARY_TOOLS = ["functions.exec", "tools.apply_patch", "tools.exec_command", "tools.view_image", "collaboration.spawn_agent"];
const ROLLOUT_TOOLS = {
  type: "additional_tools",
  tools: [
    { type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", description: "declare const tools: { apply_patch(input: string): Promise<unknown>; };\ndeclare const tools: { exec_command(args: {}): Promise<unknown>; };\nexample tools.mcp__ologs__get_profile(...)" }, { type: "function", name: "wait" }] },
    { type: "namespace", name: "collaboration", tools: [{ type: "function", name: "spawn_agent" }] },
  ],
};
const RATE_LIMITS = { limit_id: "codex", primary: { used_percent: 2.0, window_minutes: 10080, resets_at: 1795087256 }, secondary: null, rate_limit_reached_type: null };

/** Writes a rollout for `threadId` under `home` the way codex does (sessions/YYYY/MM/DD, local date). */
function writeRollout(home: string, threadId: string, opts: { tools?: unknown; rateLimits?: unknown; model?: string } = {}) {
  const d = new Date();
  const dir = join(home, "sessions", String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
  mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "session_meta", payload: { id: threadId } },
    { type: "turn_context", payload: { model: opts.model ?? "gpt-6.1-sol", cwd: WORK } },
    { type: "response_item", payload: opts.tools ?? ROLLOUT_TOOLS },
    { type: "event_msg", payload: { type: "token_count", rate_limits: opts.rateLimits ?? RATE_LIMITS } },
  ];
  writeFileSync(join(dir, `rollout-2026-11-14T02-00-00-${threadId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
}

const lastPath = (spec: CliSpec) => spec.args[spec.args.indexOf("-o") + 1]!;
const turnDone = (input = 100, cached = 40, output = 10, reasoning = 3) => ({
  type: "turn.completed",
  usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning },
});

/** Replies: canary first (thread c-0001...), then the calls (thread 0000000x-...). */
function scripted(home: string, calls: Array<(spec: CliSpec) => FakeReply>, canary?: Partial<FakeReply> & { tools?: string[]; rolloutTools?: unknown }) {
  return fakeRunner((spec, i) => {
    if (spec.stdin === CODEX_CANARY_PROMPT) {
      const thread = `cccccccc-0000-0000-0000-00000000000${i}`;
      return {
        before: (s) => {
          writeFileSync(lastPath(s), JSON.stringify({ tools: canary?.tools ?? CANARY_TOOLS }));
          writeRollout(home, thread, { tools: canary?.rolloutTools });
        },
        lines: jsonl({ type: "thread.started", thread_id: thread }, { type: "turn.started" }, turnDone(1000, 500, 20, 0)),
        ...canary,
      };
    }
    return calls.shift()!(spec);
  });
}

const okCall = (home: string, output: unknown = { verdict: "pass", items: ["a"] }, thread = "aaaaaaaa-0000-0000-0000-000000000001") => (): FakeReply => ({
  before: (s) => {
    writeFileSync(lastPath(s), JSON.stringify(output));
    writeRollout(home, thread);
  },
  lines: jsonl(
    { type: "thread.started", thread_id: thread },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: JSON.stringify(output) } },
    turnDone(),
  ),
});

const make = (runner: ReturnType<typeof fakeRunner>, codexHome: string, model?: string) =>
  new CodexCliAdapter({ dataRoot: DATA_ROOT, bin: BIN, runner, codexHome, ...(model ? { model } : {}) });
const tmpHome = () => mkdtempSync(join(tmpdir(), "ws2-codex-home-"));

describe("codex-cli argv and env", () => {
  it("builds the exact S1 + S7 argv: no --sandbox, no --ephemeral, worker profile, web search off, prompt on stdin", async () => {
    const home = tmpHome();
    const runner = scripted(home, [okCall(home)]);
    await make(runner, home, "gpt-6.1-sol").run(request());
    const spec = runner.specs[1]!;
    expect(spec.idleTimeoutMs).toBe(WORKER_IDLE_TIMEOUT_MS);
    expect(spec.stderrProgress).toBe(codexStreamProgress);
    const schemaPath = spec.args[spec.args.indexOf("--output-schema") + 1]!;
    const fs = `{":minimal"="read", ":workspace_roots"={"."="write"}, ":slash_tmp"="deny", ":tmpdir"="deny", "/opt/fake/bin"="read", "/opt/fake"="read", ` +
      `"${H}/Library/Keychains"="deny", "${H}/.codex"="deny", "${H}/.claude"="deny", "${H}/.ssh"="deny", "${H}/.aws"="deny", "${H}/.config/gcloud"="deny", ` +
      `"${H}/.config/gh"="deny", "${H}/.netrc"="deny", "${H}/.docker/config.json"="deny", "/Library/Keychains"="deny", "/data/studio/secrets"="deny", "/data/studio/chrome-profile"="deny"}`;
    expect(spec.args).toEqual([
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "--json",
      "--output-schema", schemaPath,
      "-o", lastPath(spec),
      "-C", WORK,
      ...["apps", "plugins", "remote_plugin", "image_generation", "goals", "multi_agent", "collaboration_modes",
        "browser_use", "browser_use_external", "computer_use", "in_app_browser", "hooks",
        "skill_search", "skill_mcp_dependency_install", "tool_suggest", "sleep_tool", "multi_agent_v2"].flatMap((f) => ["--disable", f]),
      "-c", 'web_search="disabled"',
      "-c", "project_doc_max_bytes=0",
      "-c", "skills.include_instructions=false",
      "-c", 'default_permissions="worker"',
      "-c", `permissions.worker.filesystem=${fs}`,
      "-c", "permissions.worker.network={enabled=false}",
      "-m", "gpt-6.1-sol",
      "-",
    ]);
    for (const banned of ["--sandbox", "--ephemeral", "--dangerously-bypass-approvals-and-sandbox", "--full-auto"]) expect(spec.args).not.toContain(banned);
    expect(schemaPath.startsWith(WORK)).toBe(false); // the schema and -o files live outside the work folder
    // The clean env plus the stream log that keeps the idle watchdog fed while the model writes (CODEX_STREAM_LOG).
    expect(Object.keys(spec.env).sort()).toEqual(["HOME", "LANG", "PATH", "RUST_LOG", "TMPDIR", "USER"]);
    expect(spec.env.RUST_LOG).toBe(CODEX_STREAM_LOG);
    expect(spec.env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin:/opt/fake/bin");
    expect(spec.cwd).toBe(WORK);
    expect(spec.stdin).toContain("Check the cut.");
  });

  it("maps readRoots to read entries and denies after reads, quoting paths as TOML strings", async () => {
    const home = tmpHome();
    const runner = scripted(home, [okCall(home)]);
    await make(runner, home).run(request({ sandbox: { ...request().sandbox, readRoots: ['/media/in "q"'] } }));
    const fsArg = runner.specs[1]!.args.find((a) => a.startsWith("permissions.worker.filesystem="))!;
    expect(fsArg).toContain('"/media/in \\"q\\""="read"');
    expect(fsArg.indexOf('"/media/in')).toBeLessThan(fsArg.indexOf(`"${H}/Library/Keychains"="deny"`));
  });

  it("sandboxProbe runs each command in `codex sandbox` under the exact policy, env and root of codex exec, with no model call", async () => {
    const home = tmpHome();
    const runner = scripted(home, [okCall(home)]);
    const adapter = new CodexCliAdapter({ dataRoot: DATA_ROOT, bin: BIN, runner, codexHome: home, proxy: "http://127.0.0.1:9" });
    await adapter.run(request());
    const exec = runner.specs[1]!;
    const probeRunner = fakeRunner([{ lines: [], exitCode: 1, stderr: "wc: x: open: Operation not permitted" }, { lines: ["12 /etc/hosts"], exitCode: 0 }]);
    const probe = new CodexCliAdapter({ dataRoot: DATA_ROOT, bin: BIN, runner: probeRunner, proxy: "http://127.0.0.1:9" });
    const runs = await probe.sandboxProbe(request(), [["wc", "-c", `${H}/.codex/auth.json`], ["wc", "-c", "/etc/hosts"]]);
    expect(runs).toEqual([
      { command: ["wc", "-c", `${H}/.codex/auth.json`], exitCode: 1, exitSignal: null, output: "wc: x: open: Operation not permitted" },
      { command: ["wc", "-c", "/etc/hosts"], exitCode: 0, exitSignal: null, output: "12 /etc/hosts\n" },
    ]);
    const spec = probeRunner.specs[0]!;
    const policy = exec.args.slice(exec.args.indexOf('default_permissions="worker"') - 1, exec.args.indexOf("permissions.worker.network={enabled=false}") + 1);
    expect(policy).toHaveLength(6);
    expect(spec.command).toBe(BIN);
    expect(spec.args).toEqual(["sandbox", "-P", "worker", ...policy, "-C", WORK, "--", "wc", "-c", `${H}/.codex/auth.json`]);
    expect(spec.cwd).toBe(exec.cwd);
    const { RUST_LOG: _log, ...execEnv } = exec.env;
    const { CODEX_HOME: codexHome, ...probeEnv } = spec.env;
    expect(probeEnv).toEqual(execEnv);
    expect(probeEnv.HTTPS_PROXY).toBe("http://127.0.0.1:9");
    expect(codexHome).not.toBe(join(H, ".codex"));
    expect(spec.stdin).toBe("");
  });

  it("sandboxProbe refuses a request the adapter would refuse, before any CLI call", async () => {
    const runner = fakeRunner([]);
    const a = new CodexCliAdapter({ dataRoot: DATA_ROOT, bin: BIN, runner });
    await expect(a.sandboxProbe(request({ cwd: "/elsewhere" }), [["true"]])).rejects.toMatchObject({ code: "request_rejected" });
    expect(runner.specs).toHaveLength(0);
  });

  it("codexRuntimeRoots opens the launcher folder and the install folder of the resolved binary", () => {
    expect(codexRuntimeRoots("/opt/fake/bin/codex")).toEqual(["/opt/fake/bin", "/opt/fake"]);
  });

  it("reports capabilities.sandbox=false and refuses to run when a runtime folder would expose home", async () => {
    const a = new CodexCliAdapter({ dataRoot: DATA_ROOT, bin: join(H, "codex"), runner: fakeRunner([]) });
    expect(a.capabilities).toEqual({ structuredOutput: true, images: true, sandbox: false, webSearch: false });
    await expect(a.run(request())).rejects.toMatchObject({ code: "unavailable" });
    const ok = new CodexCliAdapter({ dataRoot: DATA_ROOT, bin: BIN, runner: fakeRunner([]) });
    expect(ok.capabilities).toEqual({ structuredOutput: true, images: true, sandbox: true, webSearch: false });
  });
});

describe("codex-cli self-check canary", () => {
  it("runs one canary per adapter instance before the first call and adds its usage to the first result", async () => {
    const home = tmpHome();
    const runner = scripted(home, [okCall(home), okCall(home, { verdict: "fail", items: [] }, "aaaaaaaa-0000-0000-0000-000000000002")]);
    const a = make(runner, home);
    const first = await a.run(request());
    const second = await a.run(request());
    expect(runner.specs.map((s) => s.stdin === CODEX_CANARY_PROMPT)).toEqual([true, false, false]);
    expect(first.usage).toEqual({ calls: 2, inputTokens: 1100, outputTokens: 30, cachedInputTokens: 540, reasoningTokens: 3, model: "gpt-6.1-sol" });
    expect(second.usage.calls).toBe(1);
    expect(second.output).toEqual({ verdict: "fail", items: [] });
  });

  it("fails closed when the canary self-report lists an MCP, web, browser or computer tool, and stays closed", async () => {
    for (const bad of ["mcp__codex_apps__gmail_send", "web__run", "browser_use.open", "computer_use.click"]) {
      const home = tmpHome();
      const runner = scripted(home, [okCall(home)], { tools: [...CANARY_TOOLS, bad] });
      const a = make(runner, home);
      await expect(a.run(request())).rejects.toMatchObject({ code: "sandbox_breach" });
      await expect(a.run(request())).rejects.toMatchObject({ code: "sandbox_breach" });
      expect(runner.specs).toHaveLength(1); // no card prompt ever sent
    }
  });

  it("fails closed when the session rollout tool list has a forbidden tool or is missing", async () => {
    const home = tmpHome();
    const tools = { type: "additional_tools", tools: [{ type: "namespace", name: "mcp__playwright", tools: [{ type: "function", name: "browser_navigate" }] }] };
    await expect(make(scripted(home, [okCall(home)], { rolloutTools: tools }), home).run(request())).rejects.toMatchObject({ code: "sandbox_breach" });
    const empty = tmpHome();
    const runner = fakeRunner([{ lines: jsonl({ type: "thread.started", thread_id: "dddddddd-0000-0000-0000-000000000000" }, turnDone()), before: (s) => writeFileSync(lastPath(s), '{"tools":[]}') }]);
    await expect(make(runner, empty).run(request())).rejects.toMatchObject({ code: "sandbox_breach" });
  });
});

describe("codex-cli results and failures", () => {
  it("reads -o output, turn.completed usage, model and rate limits from the rollout", async () => {
    const home = tmpHome();
    const res = await make(scripted(home, [okCall(home)]), home).run(request());
    expect(res.output).toEqual({ verdict: "pass", items: ["a"] });
    expect(res.rateLimit).toEqual({ status: "allowed", resetsAt: 1795087256, window: "10080m", usedPercent: 2 });
  });

  it("treats error and turn.failed events as failures", async () => {
    const home = tmpHome();
    const fail = (): FakeReply => ({
      lines: jsonl(
        { type: "thread.started", thread_id: "eeeeeeee-0000-0000-0000-000000000001" },
        { type: "error", message: "Invalid schema for response_format 'codex_output_schema'" },
        { type: "turn.failed", error: { message: "Invalid schema" } },
      ),
      exitCode: 1,
    });
    await expect(make(scripted(home, [fail]), home).run(request())).rejects.toMatchObject({ code: "worker_failed" });
  });

  it("fails closed on a web_search item or a non-built-in MCP tool call", async () => {
    for (const item of [{ type: "web_search", query: "youtube api" }, { type: "mcp_tool_call", server: "playwright", tool: "browser_navigate" }]) {
      const home = tmpHome();
      const call = (): FakeReply => ({ lines: jsonl({ type: "thread.started", thread_id: "ffffffff-0000-0000-0000-000000000001" }, { type: "item.started", item }) });
      await expect(make(scripted(home, [call]), home).run(request())).rejects.toMatchObject({ code: "sandbox_breach" });
    }
  });

  it("allows the built-in codex.list_mcp_resources call", async () => {
    const home = tmpHome();
    const thread = "aaaaaaaa-0000-0000-0000-000000000009";
    const call = (): FakeReply => ({
      before: (s) => {
        writeFileSync(lastPath(s), JSON.stringify({ verdict: "pass", items: [] }));
        writeRollout(home, thread);
      },
      lines: jsonl({ type: "thread.started", thread_id: thread }, { type: "item.completed", item: { type: "mcp_tool_call", server: "codex", tool: "list_mcp_resources", status: "completed" } }, turnDone()),
    });
    await expect(make(scripted(home, [call]), home).run(request())).resolves.toMatchObject({ output: { verdict: "pass", items: [] } });
  });

  it("returns rateLimit (not a throw) when the turn fails on a usage limit", async () => {
    const home = tmpHome();
    const thread = "bbbbbbbb-0000-0000-0000-000000000001";
    const call = (): FakeReply => ({
      before: () => writeRollout(home, thread, { rateLimits: { primary: { used_percent: 100, window_minutes: 300, resets_at: 1795000000 }, secondary: { used_percent: 40, window_minutes: 10080, resets_at: 1795087256 }, rate_limit_reached_type: "primary" } }),
      lines: jsonl({ type: "thread.started", thread_id: thread }, { type: "error", message: "You've hit your usage limit." }, { type: "turn.failed", error: { message: "usage limit" } }),
      exitCode: 1,
    });
    const res = await make(scripted(home, [call]), home).run(request());
    expect(res.output).toBeNull();
    expect(res.rateLimit).toEqual({ status: "rejected", resetsAt: 1795000000, window: "300m", usedPercent: 100 });
  });

  it("rejects output that is not JSON or does not match outputSchema", async () => {
    const home = tmpHome();
    await expect(make(scripted(home, [okCall(home, { verdict: "maybe", items: [] })]), home).run(request())).rejects.toMatchObject({ code: "output_invalid" });
    const notJson = (): FakeReply => ({ before: (s) => writeFileSync(lastPath(s), "not json"), lines: jsonl({ type: "thread.started", thread_id: "aaaaaaaa-0000-0000-0000-00000000000a" }, turnDone()) });
    const home2 = tmpHome();
    await expect(make(scripted(home2, [notJson]), home2).run(request())).rejects.toMatchObject({ code: "output_invalid" });
  });

  it("rejects bad requests before any CLI call, including the canary", async () => {
    const runner = fakeRunner([]);
    const a = make(runner, tmpHome());
    await expect(a.run(request({ outputSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } }))).rejects.toMatchObject({ code: "request_rejected" });
    await expect(a.run(request({ sandbox: { ...request().sandbox, denyRead: ["~/.codex", "~/.claude", "/x", "/y", "/z"] as unknown as DenyRead } }))).rejects.toMatchObject({ code: "request_rejected" });
    expect(runner.specs).toHaveLength(0);
  });
});

describe("codex rollout parsing", () => {
  it("collects namespace and code-mode nested tool names, not names mentioned in prose", () => {
    expect(codexToolNames(ROLLOUT_TOOLS)).toEqual(["functions.exec", "tools.apply_patch", "tools.exec_command", "functions.wait", "collaboration.spawn_agent"]);
  });

  it("picks the busiest rate-limit window", () => {
    expect(codexRateLimit({ primary: { used_percent: 10, window_minutes: 300, resets_at: 1 }, secondary: { used_percent: 70, window_minutes: 10080, resets_at: 2 }, rate_limit_reached_type: null })).toEqual({
      status: "allowed",
      resetsAt: 2,
      window: "10080m",
      usedPercent: 70,
    });
    expect(codexRateLimit({ primary: null, secondary: null })).toBeUndefined();
  });

  it("finds the rollout by thread id and ignores bad ids", () => {
    const home = tmpHome();
    writeRollout(home, "12345678-aaaa-bbbb-cccc-000000000000");
    const path = findRollout("12345678-aaaa-bbbb-cccc-000000000000", new Date(), home);
    expect(path).toMatch(/rollout-.*-12345678-aaaa-bbbb-cccc-000000000000\.jsonl$/);
    expect(findRollout("../../etc", new Date(), home)).toBeUndefined();
    expect(parseRollout("x", "not json\n").tools).toEqual([]);
  });

  it("codexToolProblems flags mcp__, web, browser and computer tools only", () => {
    expect(codexToolProblems(["functions.exec", "tools.list_mcp_resources", "collaboration.spawn_agent", "tools.view_image"])).toEqual([]);
    expect(codexToolProblems(["mcp__x__y", "web__run", "browser_use", "computer_use"])).toHaveLength(4);
  });
});


describe("codex stream log", () => {
  it("counts model stream events as progress, not the usage and rate-limit events a stalled stream's retry writes", () => {
    const ev = (name: string) => `2026-11-14T12:00:00.000000Z TRACE codex_app_server::outgoing_message:   app-server event: ${name} targeted_connections=1`;
    for (const name of ["item/agentMessage/delta", "item/started", "item/completed", "turn/started", "thread/status/changed"]) expect(codexStreamProgress(ev(name)), name).toBe(true);
    for (const name of ["thread/tokenUsage/updated", "account/rateLimits/updated"]) expect(codexStreamProgress(ev(name)), name).toBe(false);
    expect(codexStreamProgress("2026-11-14T12:00:00Z ERROR codex_core::client: stream disconnected, retrying")).toBe(false);
  });

  it("keeps the stream log's trace lines and a cut first line out of error text", () => {
    const trace = (n: number) => `2026-11-14T10:00:0${n}.000000Z TRACE codex_app_server::outgoing_message: {"method":"item/agentMessage/delta","delta":"text ${n}"}`;
    expect(withoutStreamLog([trace(1), "ERROR codex_core: stream disconnected", trace(2), ""].join("\n"))).toBe("ERROR codex_core: stream disconnected\n");
    const full = `${"x".repeat(STDERR_TAIL_BYTES)}\nError: model refused`;
    expect(withoutStreamLog(full.slice(-STDERR_TAIL_BYTES))).toBe("Error: model refused");
  });
});
