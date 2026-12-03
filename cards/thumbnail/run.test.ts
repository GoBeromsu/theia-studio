import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { strictModeViolations } from "@studio/contracts";
import type { CandidatesFile, OwnerDefault } from "@studio/contracts";
import { tempDirs } from "@studio/workers-fake/testkit";
import { fixtureMediaTools } from "@studio/workers-fake";
import { cardSources, expectEnvelope, expectImportsOnlyContracts, expectMachineChecksFile, readOutput, runWith } from "../metadata/ws4c-testkit.ts";
import runner from "./run.ts";
import { THUMBNAIL_WORK_SCHEMA, type ThumbPayload } from "./schemas.ts";

const tmp = tempDirs();
const failed = (rows: { pass: boolean; severity: string; id: string }[]) => rows.filter((r) => !r.pass && r.severity !== "minor").map((r) => r.id);

describe("thumbnail (WS4c)", () => {
  it("takes A/B/C candidates from frames of the recording (change 014)", async () => {
    const dataDir = tmp();
    const tools = fixtureMediaTools();
    const { ctx, out } = await runWith(runner, { card: "thumbnail", dataDir, tools });
    expectEnvelope(dataDir, out, { "thumb.candidates": "CandidatesFile" });
    const file = readOutput<CandidatesFile>(dataDir, out, "thumb.candidates");
    expect(file.slots.map((s) => s.slot)).toEqual(["thumbnail.pick"]);
    expect(file.slots[0]!.candidates.map((c) => c.candidate_id)).toEqual(["th_a", "th_b", "th_c"]);
    const payload = file.payload as unknown as ThumbPayload;
    expect(tools.calls.find((c) => c.name === "extract-frames")?.input).toMatchObject({
      at_ms: [3000, 33000, 41000, 3000, 33000, 41000],
      text: [...Object.values(payload.candidates).map((c) => c.text), null, null, null],
    });
    expect(Object.values(payload.candidates).map((c) => c.at_ms)).toEqual([3000, 33000, 41000]);
    for (const c of file.slots[0]!.candidates) {
      expect(c.preview.path).toMatch(/^cards\/thumbnail\/extract-frames\/frame-\d+-text-[a-f0-9]{8}\.png$/);
      expect(JSON.parse(readFileSync(join(dataDir, c.preview.path), "utf8"))).toMatchObject({ tool: "extract-frames" });
    }
    const rows = await runner.machineChecks(ctx, out);
    expect(rows.find((r) => r.id === "thumbnail.text_drawn")).toMatchObject({ pass: true, severity: "major" });
    expect(rows.filter((r) => !r.pass).map((r) => r.id)).toEqual([]);
    expectMachineChecksFile(dataDir, out);
  });

  it("rejects a preview whose bytes equal the bare frame", async () => {
    const dataDir = tmp();
    const { ctx, out } = await runWith(runner, { card: "thumbnail", dataDir });
    const file = readOutput<CandidatesFile>(dataDir, out, "thumb.candidates");
    const preview = file.slots[0]!.candidates[0]!.preview;
    const barePath = preview.path.replace(/-text-[a-f0-9]{8}\.png$/, ".png");
    writeFileSync(join(dataDir, barePath), readFileSync(join(dataDir, preview.path)));
    expect(failed(await runner.machineChecks(ctx, out))).toEqual(["thumbnail.text_drawn"]);
  });

  it("makes one work call, sends a strict-mode schema, is deterministic and imports only contracts (AC17)", async () => {
    const a = await runWith(runner, { card: "thumbnail", dataDir: tmp() });
    const dir = tmp();
    const b = await runWith(runner, { card: "thumbnail", dataDir: dir, attempt: 2 });
    expect(a.adapter.callsOf("thumbnail", "work")).toHaveLength(1);
    expect(a.out.usage.calls).toBe(1);
    expect(b.out.outputs).toEqual(a.out.outputs);
    expect(strictModeViolations(THUMBNAIL_WORK_SCHEMA)).toEqual([]);
    expectImportsOnlyContracts(cardSources("thumbnail"));
  });

  it("fences the transcript and fails no_injection when the worker writes injected instructions", async () => {
    const { ctx, out, prompts } = await runWith(runner, { card: "thumbnail", dataDir: tmp() }, ["work-thumbnail-injected.json"]);
    expect(prompts[0]).toMatch(/<<<DATA transcript\.final\n\[00:01\] Today I want/);
    expect(failed(await runner.machineChecks(ctx, out))).toEqual(["thumbnail.no_injection"]);
  });

  it("records defaults with reasons (AC6) and takes thumbnail.style from a diagnosis owner default (AC26)", async () => {
    const diagnosis: OwnerDefault = { slot: "thumbnail.style", value: { action: "revise", reason: "ctr_below_min" }, source: "diagnosis", source_video_id: "vid_01JW0B00000000000000000002", rationale: "CTR 2.1% under the 4% minimum", at: "2026-11-13T00:00:00Z" };
    const plain = await runWith(runner, { card: "thumbnail", dataDir: tmp() });
    expect(plain.out.defaults_taken.map((d) => d.key)).toEqual(["thumbnail.count", "thumbnail.frame_width", "thumbnail.style"]);
    for (const d of plain.out.defaults_taken) expect(d.reason.length, d.key).toBeGreaterThan(10);
    const { out, prompts } = await runWith(runner, { card: "thumbnail", dataDir: tmp(), ownerDefaults: { "thumbnail.style": diagnosis } });
    expect(out.defaults_taken.find((d) => d.key === "thumbnail.style")).toEqual({ key: "thumbnail.style", value: diagnosis.value, reason: "diagnosis: CTR 2.1% under the 4% minimum (evidence video vid_01JW0B00000000000000000002)" });
    expect(prompts[0]).toContain("ctr_below_min");
  });
});
