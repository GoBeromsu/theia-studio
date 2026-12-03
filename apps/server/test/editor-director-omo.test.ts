import { describe, expect, it, vi } from "vitest";

const spawnSpy = vi.fn();
vi.mock("node:child_process", () => ({ spawn: spawnSpy, execFile: spawnSpy, execFileSync: spawnSpy, spawnSync: spawnSpy }));

const { omoStatus, runOmo, OMO_UNAVAILABLE_DETAIL } = await import("../src/editor/director-omo.ts");

describe("director-omo (fail-closed)", () => {
  it("reports unavailable with a descriptive reason", async () => {
    const s = await omoStatus();
    expect(s).toEqual({ id: "omo", label: expect.any(String), available: false, detail: OMO_UNAVAILABLE_DETAIL });
    expect(s.detail).toMatch(/subscription/);
  });

  it("runOmo throws without spawning any process", async () => {
    await expect(
      runOmo({ provider: "omo", prompt: "x", images: [], schema: {}, cwd: process.cwd(), signal: new AbortController().signal }),
    ).rejects.toThrow(/disabled/);
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});
