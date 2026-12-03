import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { strictModeViolations } from "@studio/contracts";
import type { CardContext, EdlBase, OwnerEdit, OwnerDefault, ToolDone } from "@studio/contracts";
import { TRANSCRIBE_DEFAULTS } from "@studio/contracts/transcribe-defaults";
import preflight from "../preflight/run.ts";
import { failureDetail } from "../preflight/ws4a-kit.ts";
import { cardSuite, failing, inputsFor, readRole, roleInput, runCard, tempDirs, tools, type Answer } from "../preflight/ws4a-testkit.ts";
import runner, { MIN_SEGMENT_MS, candidatesFrom, transcriptResplitsRow, type CutDecisions, type TranscriptRaw } from "./run.ts";
import { CUT_WORK_SCHEMA } from "./prompt.ts";

/** cut inputs: the preflight report this card reads, produced by the real preflight card. */
async function cutInputs(dataDir: string) {
  const p = await runCard("preflight", preflight, { dataDir, inputs: inputsFor("preflight", dataDir) });
  return inputsFor("cut", dataDir, { "preflight.report": roleInput(p.ctx, p.out, "preflight.report") });
}

cardSuite("cut", runner, import.meta.url, { inputs: cutInputs });

const tmp = tempDirs();
let editSeq = 0;
const edit = (kind: OwnerEdit["kind"], target_id: string, note: string | null = null): OwnerEdit => ({
  id: `oe_${String(++editSeq).padStart(26, "0")}`,
  video_id: "vid_01JW0B00000000000000000000",
  kind,
  target_id,
  note,
  order_id: "ord_01JW0B00000000000000000000",
  created_at: `2026-11-14T00:00:${String(editSeq).padStart(2, "0")}.000Z`,
});

async function cut(opts: { dataDir?: string; ownerEdits?: OwnerEdit[]; answer?: Answer; ownerDefaults?: CardContext["ownerDefaults"]; settings?: CardContext["settings"] } = {}) {
  const dataDir = opts.dataDir ?? tmp();
  const inputs = await cutInputs(dataDir);
  const r = await runCard("cut", runner, { dataDir, inputs, ...(opts.ownerEdits ? { ownerEdits: opts.ownerEdits } : {}), ...(opts.answer ? { answer: opts.answer } : {}), ...(opts.ownerDefaults ? { ownerDefaults: opts.ownerDefaults } : {}), ...(opts.settings ? { settings: opts.settings } : {}) });
  const rows = await runner.machineChecks(r.ctx, r.out);
  const base = readRole<EdlBase>(r.ctx, r.out, "edl.base");
  const decisions = JSON.parse(await readFile(join(dataDir, "cards", "cut", "cut-decisions.json"), "utf8")) as CutDecisions;
  return { ...r, rows, base, decisions, dataDir };
}

const inOrder = (b: EdlBase) => b.segments.every((s, i) => s.src_in_ms < s.src_out_ms && (i === 0 || b.segments[i - 1]!.src_out_ms <= s.src_in_ms));
const covers = (b: EdlBase, at: number) => b.segments.some((s) => s.src_in_ms <= at && at < s.src_out_ms);

describe("cut", () => {
  it("transcribes in the video's configured language with the contract transcribe versions", async () => {
    const { ctx, out } = await cut({ settings: { transcribe_language: "en", shorts_count: 1, wrapup_note_path: null } });
    const raw = readRole<TranscriptRaw>(ctx, out, "transcript.raw");
    expect(raw.schema).toBe("transcript-raw/1");
    expect(raw.language).toBe("en");
    expect(raw.versions).toEqual(TRANSCRIBE_DEFAULTS.versions);
    expect(out.defaults_taken.some((d) => d.key === "transcribe.language")).toBe(false);
  });

  it("gives every removed range a reason and explains every dropped millisecond (AC25)", async () => {
    const { base, rows } = await cut({ settings: { transcribe_language: "en", shorts_count: 3, wrapup_note_path: null } });
    expect(base.removed.length).toBeGreaterThan(0);
    for (const r of base.removed) expect(r.reason.length).toBeGreaterThan(0);
    expect(base.removed.map((r) => r.kind)).toEqual(expect.arrayContaining(["silence", "filler"]));
    expect(base.removed.find((r) => r.kind === "filler")!.reason).toMatch(/filler word "um"/i);
    expect(inOrder(base)).toBe(true);
    expect(failing(rows)).toEqual([]);
    expect(rows.find((r) => r.id === "cut.removals_explained")!.pass).toBe(true);
    expect(base.shorts.length).toBeGreaterThan(0);
    expect(base.covers).toHaveLength(base.segments.length - 1);
  });

  it("restore keeps the range, keeps the other ids and never reorders segments (AC25)", async () => {
    const first = await cut();
    // A removal with kept segments on both sides: restoring it joins them.
    const target = first.base.removed.find((r) => r.src_in_ms > 0 && !first.base.removed.some((o) => o !== r && (o.src_out_ms === r.src_in_ms || o.src_in_ms === r.src_out_ms)))!;
    const again = await cut({ dataDir: first.dataDir, ownerEdits: [edit("restore", target.id)] });
    expect(again.base.removed.map((r) => r.id)).toEqual(first.base.removed.map((r) => r.id).filter((id) => id !== target.id));
    expect(covers(again.base, target.src_in_ms) && covers(again.base, target.src_out_ms - 1)).toBe(true);
    expect(inOrder(again.base)).toBe(true);
    expect(again.base.segments.length).toBe(first.base.segments.length - 1);
    expect(again.decisions.kept).toContainEqual({ id: target.id, reason: "restored by the owner" });
    expect(failing(again.rows)).toEqual([]);
    expect(again.worker.calls[0]!.prompt).toContain(`restore ${target.id} [${target.src_in_ms}-${target.src_out_ms}]`);
  });

  it("restore wins over a worker that removes the range again", async () => {
    const first = await cut();
    const target = first.base.removed.find((r) => r.id === "rm_3")!;
    const again = await cut({
      dataDir: first.dataDir,
      ownerEdits: [edit("restore", "rm_3")],
      answer: () => ({ summary: "", decisions: [{ id: "rm_3", remove: true, reason: "long pause" }], extra_removals: [{ src_in_ms: target.src_in_ms, src_out_ms: target.src_out_ms, kind: "other", reason: "still a pause" }] }),
    });
    expect(again.base.removed.some((r) => r.src_in_ms < target.src_out_ms && target.src_in_ms < r.src_out_ms)).toBe(false);
    expect(again.decisions.rejected.join()).toMatch(/restored/);
    expect(again.rows.find((r) => r.id === "cut.owner_restores")!.pass).toBe(true);
  });

  it("rerequest of a removed range re-runs the decision with the owner's note", async () => {
    const first = await cut();
    const again = await cut({
      dataDir: first.dataDir,
      ownerEdits: [edit("rerequest", "rm_4", "this pause is a deliberate beat")],
      answer: ({ prompt }) => ({ summary: "Keep the beat.", decisions: prompt.includes("deliberate beat") ? [{ id: "rm_4", remove: false, reason: "deliberate beat the owner asked for" }] : [], extra_removals: [] }),
    });
    expect(again.worker.calls[0]!.prompt).toMatch(/re-request rm_4 \[\d+-\d+\]: decide this range again\. Owner note: this pause is a deliberate beat/);
    expect(again.base.removed.some((r) => r.id === "rm_4")).toBe(false);
    expect(again.decisions.kept).toContainEqual({ id: "rm_4", reason: "deliberate beat the owner asked for" });
    expect(inOrder(again.base)).toBe(true);
    expect(failing(again.rows)).toEqual([]);
  });

  it("rerequest of a kept segment lets the worker cut a retake inside it, in source order", async () => {
    const first = await cut();
    const seg = first.base.segments[2]!;
    const retake = { src_in_ms: seg.src_in_ms + 500, src_out_ms: seg.src_in_ms + 1500, kind: "retake" as const, reason: "the sentence is said twice" };
    const again = await cut({ dataDir: first.dataDir, ownerEdits: [edit("rerequest", seg.id, "cut the repeated start")], answer: () => ({ summary: "", decisions: [], extra_removals: [retake] }) });
    const added = again.base.removed.find((r) => r.kind === "retake")!;
    expect(added).toMatchObject({ src_in_ms: retake.src_in_ms, src_out_ms: retake.src_out_ms });
    expect(added.id).toBe(`rm_${again.decisions.candidates.length + 1}`);
    expect(added.reason).toBe("the sentence is said twice; after the owner's re-request: cut the repeated start");
    expect(again.base.segments.length).toBe(first.base.segments.length + 1);
    expect(inOrder(again.base)).toBe(true);
    expect(failing(again.rows)).toEqual([]);
  });

  it("restores a worker-proposed removal through the edl.base the owner saw", async () => {
    const first = await cut({ answer: () => ({ summary: "", decisions: [], extra_removals: [{ src_in_ms: 20_000, src_out_ms: 21_000, kind: "mistake", reason: "misspoken name" }] }) });
    const extra = first.base.removed.find((r) => r.kind === "mistake")!;
    const again = await cut({ dataDir: first.dataDir, ownerEdits: [edit("restore", extra.id)], answer: () => ({ summary: "", decisions: [], extra_removals: [{ src_in_ms: 20_000, src_out_ms: 21_000, kind: "mistake", reason: "misspoken name" }] }) });
    expect(again.base.removed.some((r) => r.kind === "mistake")).toBe(false);
    expect(again.decisions.restored).toEqual([{ target_id: extra.id, range: { src_in_ms: 20_000, src_out_ms: 21_000 } }]);
  });

  it("records an edit it cannot resolve as stale (minor) and still cuts", async () => {
    const { decisions, rows } = await cut({ ownerEdits: [edit("rerequest", "seg_99", "x"), edit("restore", "rm_99")] });
    expect(decisions.stale_edits.map((e) => e.target_id)).toEqual(["seg_99", "rm_99"]);
    expect(rows.find((r) => r.id === "cut.owner_edits_resolved")).toMatchObject({ pass: false, severity: "minor" });
    expect(failing(rows)).toEqual([]);
  });

  it("rejects worker removals outside the recording or without a reason", async () => {
    const { base, decisions, rows } = await cut({
      answer: () => ({ summary: "", decisions: [{ id: "rm_77", remove: false, reason: "" }], extra_removals: [{ src_in_ms: 59_000, src_out_ms: 99_000, kind: "other", reason: "tail" }, { src_in_ms: 30_000, src_out_ms: 31_000, kind: "off_topic", reason: " " }] }),
    });
    expect(base.removed.some((r) => r.kind === "other" || r.kind === "off_topic")).toBe(false);
    expect(decisions.rejected).toHaveLength(3);
    expect(rows.find((r) => r.id === "cut.worker_answer")).toMatchObject({ pass: false, severity: "minor" });
  });

  it("fails closed on a worker answer that does not match the schema", async () => {
    await expect(cut({ answer: () => ({ summary: "x", items: [] }) })).rejects.toThrow(/does not match/);
  });

  it("records every value not in the order in defaults_taken, owner defaults first (AC6, AC26)", async () => {
    const owner: OwnerDefault = { slot: "cut.min_silence_ms", value: 900, source: "diagnosis", source_video_id: "vid_01JW0B00000000000000000001", rationale: "viewers left during long pauses", at: "2026-11-01T00:00:00.000Z" };
    const { out, ctx } = await cut({ ownerDefaults: { "cut.min_silence_ms": owner } });
    const keys = out.defaults_taken.map((d) => d.key);
    expect(keys).toEqual(expect.arrayContaining(["cut.min_silence_ms", "cut.silence_threshold_db", "cut.pause_pad_ms", "cut.fillers", "cut.cold_open", "cut.cover_kind"]));
    for (const d of out.defaults_taken) expect(d.reason.length).toBeGreaterThan(0);
    expect(out.defaults_taken.find((d) => d.key === "cut.min_silence_ms")).toEqual({ key: "cut.min_silence_ms", value: 900, reason: "owner default (diagnosis, from vid_01JW0B00000000000000000001): viewers left during long pauses" });
    const pauses = JSON.parse(await readFile(join(ctx.dataDir, "cards", "cut", "detect-pauses", ".done"), "utf8")) as { input_sha256: string };
    expect(pauses.input_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("puts the transcribe tool's own failure lines in the exit-2 row: the first 5, then a count (change 018)", async () => {
    const lines = Array.from({ length: 7 }, (_, i) => `transcribe.compression_ratio: segment at ${(i + 1) * 1000} ms has ratio 9.9 (max 2.4)`);
    const dataDir = tmp();
    const inputs = await cutInputs(dataDir);
    const exit2 = tools({
      transcribe: async (input, fixture) => {
        const res = await fixture();
        if (res.exitCode === 1) return res;
        const doneFile = join(input.out_dir, ".done");
        const done = JSON.parse(await readFile(doneFile, "utf8")) as ToolDone;
        await writeFile(doneFile, JSON.stringify({ ...done, exit_code: 2, failures: lines }));
        return { exitCode: 2, output: res.output };
      },
    });
    const { ctx, out } = await runCard("cut", runner, { dataDir, inputs, tools: exit2 });
    const rows = await runner.machineChecks(ctx, out);
    const tool = rows.find((r) => r.id === "tool.transcribe")!;
    expect(tool.pass).toBe(false);
    expect(tool.detail).toBe(`transcribe (transcribe) exited 2: ${lines.slice(0, 5).join("; ")}; and 2 more`);
    expect(tool.detail).not.toContain(lines[5]);
  });

  it("failureDetail quotes up to 5 lines without a count and says when the tool listed none", () => {
    expect(failureDetail(["a", "b", "c", "d", "e"])).toBe("a; b; c; d; e");
    expect(failureDetail(["a", "b", "c", "d", "e", "f"])).toBe("a; b; c; d; e; and 1 more");
    expect(failureDetail([])).toBe("its own check failed (the tool listed no failure lines)");
  });

  it("tells the owner which transcribe decodes looped and were re-split (change 019)", async () => {
    const { rows } = await cut();
    expect(rows.find((r) => r.id === "cut.transcript_resplits")).toMatchObject({ pass: true, severity: "minor", detail: "no transcribe decode looped" });
    const split = (i: number, split_ms: number | null) => ({ chunk_index: i, start_ms: i * 1000, end_ms: i * 1000 + 900, compression_ratio: 30.5, split_ms });
    const ok = transcriptResplitsRow([split(1, 1400), split(2, 2500)]);
    expect(ok).toMatchObject({ pass: true, detail: "2 looping transcribe decodes re-split and decoded again: chunk 1 1000-1900 ms (ratio 30.5) split at 1400 ms; chunk 2 2000-2900 ms (ratio 30.5) split at 2500 ms" });
    const stuck = transcriptResplitsRow([1, 2, 3, 4, 5, 6, 7].map((i) => split(i, i === 7 ? null : i * 1000 + 450)));
    expect(stuck.pass).toBe(false);
    expect(stuck.detail).toMatch(/chunk 5 5000-5900 ms \(ratio 30\.5\) split at 5450 ms; and 2 more$/);
  });

  it("machine checks catch a reordered or unexplained cut", async () => {
    const { ctx, out } = await cut();
    const file = join(ctx.dataDir, out.outputs.find((o) => o.role === "edl.base")!.path);
    const base = JSON.parse(await readFile(file, "utf8")) as EdlBase;
    await writeFile(file, JSON.stringify({ ...base, segments: [...base.segments].reverse(), removed: base.removed.slice(1) }));
    const ids = failing(await runner.machineChecks(ctx, out));
    expect(ids).toEqual(expect.arrayContaining(["cut.segments_ordered", "cut.removals_explained"]));
  });

  it("builds non-overlapping candidates and absorbs kept slivers shorter than MIN_SEGMENT_MS", () => {
    const c = candidatesFrom({ silences: [{ start_ms: 0, end_ms: 1000 }, { start_ms: 5000, end_ms: 6000 }], fillers: [{ start_ms: 6000, end_ms: 6300, text: "um" }, { start_ms: 5900, end_ms: 6100, text: "uh" }] }, 10_000, 150);
    // uh starts 50 ms after the padded pause: the sliver goes to uh; um overlaps uh and starts where uh ends.
    expect(c.map((x) => [x.id, x.kind, x.src_in_ms, x.src_out_ms])).toEqual([
      ["rm_1", "silence", 0, 850],
      ["rm_2", "silence", 5150, 5850],
      ["rm_3", "filler", 5850, 6100],
      ["rm_4", "filler", 6100, 6300],
    ]);
    expect(5900 - 5850).toBeLessThan(MIN_SEGMENT_MS);
  });

  it("hands the worker a strict-mode schema and fences the transcript (4.5 rule 8)", async () => {
    expect(strictModeViolations(CUT_WORK_SCHEMA)).toEqual([]);
    const { worker } = await cut();
    expect(worker.calls[0]!.prompt).toMatch(/<<<DATA transcript>>>[\s\S]*<<<END transcript>>>/);
    expect(worker.calls[0]!.prompt).toMatch(/<<<DATA candidates>>>\nrm_1 \[/);
  });
});
