import type { WorkerAdapter } from "@studio/contracts";
import { describe, expect, it } from "vitest";
import { ClaudeCliAdapter } from "../src/claude-cli.ts";
import { CodexCliAdapter } from "../src/codex-cli.ts";
import { createWorkerAdapter, isWorkerAdapterId, registerWorkerAdapter, workerAdapterIds } from "../src/registry.ts";
import { DATA_ROOT, fakeRunner } from "./helpers.ts";
import { request } from "./helpers.ts";
import { createWorkerAdapters } from "../src/index.ts";

const opts = { dataRoot: DATA_ROOT, runner: fakeRunner([]) };

describe("adapter registry (AC17)", () => {
  it("builds the two CLI adapters by id", () => {
    expect(createWorkerAdapter("claude-cli", { ...opts, bin: "/opt/x/bin/claude" })).toBeInstanceOf(ClaudeCliAdapter);
    expect(createWorkerAdapter("codex-cli", { ...opts, bin: "/opt/x/bin/codex" })).toBeInstanceOf(CodexCliAdapter);
    expect(workerAdapterIds()).toEqual(expect.arrayContaining(["claude-cli", "codex-cli"]));
  });

  it("reserves api-* until an API adapter registers, and rejects unknown ids", () => {
    expect(() => createWorkerAdapter("api-anthropic", opts)).toThrow(/reserved/);
    expect(() => createWorkerAdapter("gemini-cli", opts)).toThrow(/unknown/);
    expect(isWorkerAdapterId("api-open-ai")).toBe(true);
    expect(isWorkerAdapterId("API-x")).toBe(false);
  });

  it("lets fake and api-* register, but not replace a built-in adapter", () => {
    const fake: WorkerAdapter = {
      id: "fake",
      capabilities: { structuredOutput: true, images: false, sandbox: true, webSearch: false },
      run: async () => ({ output: {}, usage: { calls: 1, inputTokens: 0, outputTokens: 0 } }),
    };
    registerWorkerAdapter("fake", () => fake);
    expect(createWorkerAdapter("fake", opts)).toBe(fake);
    expect(() => registerWorkerAdapter("claude-cli", () => fake)).toThrow(/built in/);
    registerWorkerAdapter("api-test", () => fake);
    expect(() => createWorkerAdapter("api-test", opts)).toThrow(/built an adapter with id fake/);
  });

  it("constructs entry-point adapters without CLI lookup and fails clearly on run without PATH", async () => {
    const path = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      const adapters = createWorkerAdapters({ dataRoot: DATA_ROOT });
      expect(adapters.map((a) => a.id)).toEqual(["claude-cli", "codex-cli"]);
      await expect(adapters[0]!.run(request())).rejects.toThrow(/claude CLI not found/);
      await expect(adapters[1]!.run(request())).rejects.toThrow(/codex CLI not found/);
    } finally {
      process.env.PATH = path;
    }
  });
});
