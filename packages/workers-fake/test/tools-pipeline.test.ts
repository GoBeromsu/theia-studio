import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cardSpec } from "@studio/contracts";
import type { ToolName } from "@studio/contracts";
import { FakeYouTube } from "@studio/youtube/fake";
import { FIXTURE_DATA_DIR, runPipeline } from "../scripts/pipeline.ts";
import { fixturesDir, recordingManifest } from "../src/fixtures.ts";
import { roleIndex } from "../src/harness.ts";
import { PublishGuardRejection, fakePublishingPort } from "../src/publishing.ts";
import { assertValid } from "../src/schemas.ts";
import { fixtureMediaTools, mediaToolsFromEnv } from "../src/tools.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "w0b-wf-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const typeName = (name: string, dir: "In" | "Out") => `Tool${name.split("-").map((p) => p[0]!.toUpperCase() + p.slice(1)).join("")}${dir}`;

describe("fixtures", () => {
  it("every tools/<name>.out.json is a valid C9 output", () => {
    for (const f of readdirSync(join(fixturesDir, "tools"))) {
      const name = f.replace(/\.out\.json$/, "");
      assertValid(typeName(name, "Out"), JSON.parse(readFileSync(join(fixturesDir, "tools", f), "utf8")), f);
    }
  });

  it("every worker response is a valid WorkerRunResult and verify responses are verify-verdict/1", () => {
    for (const f of readdirSync(join(fixturesDir, "workers", "responses"))) {
      const r = JSON.parse(readFileSync(join(fixturesDir, "workers", "responses", f), "utf8")) as { output: unknown };
      assertValid("WorkerRunResult", r, f);
      if (f.startsWith("verify-")) assertValid("VerifyVerdict", r.output, f);
    }
  });

  it("the 60 s recording manifest names the S2 fixture", () => {
    const m = recordingManifest();
    expect(m.sha256).toBe("d792fe11b480294cb11034bbfcf8e6e49573ff24e345f861dbd2f6c0cd052ca3");
    expect(m.duration_ms).toBe(60030);
  });

  it("order-settings.json is a valid OrderSettings", () => {
    assertValid("OrderSettings", JSON.parse(readFileSync(join(fixturesDir, "order-settings.json"), "utf8")));
  });
});

describe("STUDIO_TOOLS=fixture media tools (C9)", () => {
  const prev = process.env.STUDIO_TOOLS;
  afterEach(() => {
    if (prev === undefined) delete process.env.STUDIO_TOOLS;
    else process.env.STUDIO_TOOLS = prev;
  });

  it("is selected by STUDIO_TOOLS=fixture or an unset STUDIO_TOOLS, and refused for real", () => {
    process.env.STUDIO_TOOLS = "real";
    expect(() => mediaToolsFromEnv()).toThrow(/STUDIO_TOOLS=real/);
    process.env.STUDIO_TOOLS = "fixture";
    expect(mediaToolsFromEnv().calls).toEqual([]);
    delete process.env.STUDIO_TOOLS;
    expect(mediaToolsFromEnv().calls).toEqual([]);
  });

  it("answers invalid input with exit 1 and writes a .done marker otherwise", async () => {
    const tools = fixtureMediaTools();
    const bad = await tools.run("probe" as ToolName, { schema: "tool.probe.in/1" } as never);
    expect(bad.exitCode).toBe(1);
    const out = tmp();
    const ok = await tools.run("probe", { schema: "tool.probe.in/1", source: "/nowhere/a.mp4", out_dir: out });
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(out, ".done"), "utf8")).schema).toBe("tool-done/1");
  });
});

describe("fake PublishingPort", () => {
  it("requireApproved rejects until approved", async () => {
    const port = fakePublishingPort(new FakeYouTube());
    await expect(port.requireApproved("vid_01JW0B00000000000000000000", "set_privacy")).rejects.toBeInstanceOf(PublishGuardRejection);
    port.approve(true);
    expect((await port.requireApproved("vid_01JW0B00000000000000000000", "set_privacy")).action).toBe("set_privacy");
  });
});

describe("stub pipeline (all 16 cards, no engine)", () => {
  it("runs every card in C11 order, ends public on the fake YouTube and matches contracts/fixtures/roles", async () => {
    mkdirSync(FIXTURE_DATA_DIR);
    dirs.push(FIXTURE_DATA_DIR);
    const { outputs, youtube, adapter } = await runPipeline(FIXTURE_DATA_DIR);
    expect(Object.keys(outputs)).toHaveLength(16);
    const index = roleIndex();
    for (const out of Object.values(outputs)) for (const o of out!.outputs) expect(o.sha256, `${o.role} is stale; run pnpm --filter @studio/workers-fake fixtures:roles`).toBe(index.roles[o.role]?.sha256);
    const ytId = JSON.parse(readFileSync(join(fixturesDir, "roles", index.roles["yt.video_id"]!.path), "utf8")) as { youtube_video_id: string };
    expect(youtube.video(ytId.youtube_video_id)?.privacyStatus).toBe("public");
    expect(youtube.refused).toEqual([]);
    const workCalls = Object.keys(outputs).reduce((n, c) => n + cardSpec(c as never).work_calls, 0);
    expect(adapter.calls.filter((c) => c.kind === "work")).toHaveLength(workCalls);
  }, 30_000);
});
