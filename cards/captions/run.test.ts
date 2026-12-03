import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cardSpec, rerunSet, strictModeViolations } from "@studio/contracts";
import type { CandidatesFile, EdlCaptions, EdlResolved, OwnerDefaults } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { fixtureMediaTools, validatorFor } from "@studio/workers-fake";
import { readOutput, runCard, tempDirs } from "@studio/workers-fake/testkit";
import { schemaErrors } from "./kit.ts";
import runner, { CAPTIONS_WORK_SCHEMA, applyEdits, editedPieces, floorMs, holdFloor, numberPieces, splitText, type CaptionsWork, type Piece } from "./run.ts";
import type { CaptionTracksFile as CaptionTracks } from "@studio/contracts";
import { ScriptedWorker, readJson, stage } from "./test-kit.ts";

const bundle = readJson<{ $defs: Record<string, unknown> }>(fileURLToPath(new URL("../../contracts/gen/bundle.schema.json", import.meta.url)));
const TRACKS_SCHEMA = { ...(bundle.$defs.CaptionTracksFile as object), $defs: bundle.$defs };

const WORK: CaptionsWork = {
  styles: [
    { preset: "cs_bold", label: "굵은 노랑", rationale: "high contrast on a bright room" },
    { preset: "cs_clean", label: "깔끔한 흰색", rationale: "neutral" },
    { preset: "cs_middle", label: "가운데 강조", rationale: "short punchy lines" },
  ],
  corrections: [{ cue_id: "cue_4", text: "The first step cuts the long" }],
};

const tmp = tempDirs();
const FLOOR = { minMs: 1000, perChar: 60 };

async function run(opts: { work?: CaptionsWork; ownerDefaults?: OwnerDefaults; note?: string; withSource?: boolean; dataDir?: string; attempt?: number } = {}) {
  const dataDir = opts.dataDir ?? tmp();
  const adapter = new ScriptedWorker({ captions: () => opts.work ?? WORK });
  const tools = fixtureMediaTools();
  const inputs = stage("captions", dataDir, ["source.recording"]);
  if (opts.withSource === false) delete inputs["source.recording"];
  const h = await runCard(runner, {
    card: "captions",
    dataDir,
    adapter,
    tools,
    attempt: opts.attempt ?? 1,
    inputs,
    ...(opts.ownerDefaults ? { ownerDefaults: opts.ownerDefaults } : {}),
    ...(opts.note ? { reorder: { note: opts.note, segments: null } } : {}),
  });
  return { ...h, tools, dataDir };
}

describe("captions card (WS4b)", () => {
  it("returns card-output/1 with the C11 roles as schema-valid canonical files and passing machine checks", async () => {
    const { ctx, out } = await run();
    const vOut = validatorFor("CardOutput");
    expect(vOut(out), JSON.stringify(vOut.errors)).toBe(true);
    expect(out.outputs.map((o) => o.role)).toEqual(cardSpec("captions").outputs.map((o) => o.role));
    for (const o of out.outputs) {
      const text = readFileSync(join(ctx.dataDir, o.path), "utf8");
      expect(sha256Hex(text)).toBe(o.sha256);
      expect(text, `${o.path} is canonical`).toBe(canonicalJson(JSON.parse(text)));
    }
    const vEdl = validatorFor("EdlCaptions");
    expect(vEdl(readOutput(ctx.dataDir, out, "edl.captions")), JSON.stringify(vEdl.errors)).toBe(true);
    const vCand = validatorFor("CandidatesFile");
    expect(vCand(readOutput(ctx.dataDir, out, "captions.candidates")), JSON.stringify(vCand.errors)).toBe(true);
    expect(schemaErrors(TRACKS_SCHEMA, readOutput(ctx.dataDir, out, "captions.tracks"))).toBeNull();
    const rows = await runner.machineChecks(ctx, out);
    expect(rows.filter((r) => !r.pass), JSON.stringify(rows)).toEqual([]);
    const vm = validatorFor("MachineChecks");
    expect(vm(readJson(join(ctx.dataDir, out.checks.machine))), JSON.stringify(vm.errors)).toBe(true);
  });

  it("AC22: offers at least 3 styles in slot captions.style, each previewed as a frame of the owner's video with that style burned in", async () => {
    const { ctx, out, tools } = await run();
    const edl = readOutput<EdlCaptions>(ctx.dataDir, out, "edl.captions");
    const cands = readOutput<CandidatesFile>(ctx.dataDir, out, "captions.candidates");
    expect(cands.slots).toHaveLength(1);
    const slot = cands.slots[0]!;
    expect(slot.slot).toBe("captions.style");
    expect(slot.candidates.length).toBeGreaterThanOrEqual(3);
    expect(slot.candidates.map((c) => c.candidate_id)).toEqual(edl.styles.map((s) => s.id));
    expect(slot.candidates.map((c) => c.label)).toEqual(["굵은 노랑", "깔끔한 흰색", "가운데 강조"]);
    const renders = tools.calls.filter((c) => c.name === "render").map((c) => c.input as { source: string; edl_resolved: string; mode: string });
    const frames = tools.calls.filter((c) => c.name === "extract-frames").map((c) => c.input as { video: string });
    expect(renders).toHaveLength(slot.candidates.length);
    expect(frames).toHaveLength(slot.candidates.length);
    for (const [i, c] of slot.candidates.entries()) {
      expect(renders[i]!.source).toBe(ctx.inputs["source.recording"]!.path);
      expect(renders[i]!.mode).toBe("proxy");
      const previewEdl = readJson<EdlResolved>(renders[i]!.edl_resolved);
      expect(previewEdl.captions.style).toEqual(edl.styles[i]);
      expect(previewEdl.captions.cues).toHaveLength(1);
      expect(frames[i]!.video.endsWith(`preview-${c.candidate_id}.mp4`)).toBe(true);
      expect(sha256Hex(readFileSync(join(ctx.dataDir, c.preview.path)))).toBe(c.preview.sha256);
      expect(c.preview.path).toMatch(new RegExp(`^cards/captions/previews/${c.candidate_id}/frame/`));
    }
  });

  it("AC22: choosing a style re-runs from assemble, and captions itself does not re-run", () => {
    expect(cardSpec("captions").inputs.selection_slots).toEqual([]);
    const r = rerunSet({ kind: "selection", slot: "captions.style" });
    expect(r.cards[0]).toBe("assemble");
    expect(r.cards).not.toContain("captions");
    expect(r.cards).toEqual(expect.arrayContaining(["assemble", "review", "render", "upload", "listing", "shorts", "publish"]));
  });

  it("puts cues on the edited timeline: ordered, non-overlapping, split to max_chars, a cue starting in a cut keeps its words", async () => {
    const { ctx, out } = await run();
    const edl = readOutput<EdlCaptions>(ctx.dataDir, out, "edl.captions");
    edl.cues.forEach((c, i) => {
      expect(c.id).toBe(`cue_${i + 1}`);
      expect(c.end_ms).toBeGreaterThan(c.start_ms);
      if (i > 0) expect(edl.cues[i - 1]!.end_ms).toBeLessThanOrEqual(c.start_ms);
      if (c.text.includes(" ")) expect([...c.text].length).toBeLessThanOrEqual(32);
    });
    // caption cue_4 ("Um, the first step...") is rewritten; transcript cue_2 starts at 7900 ms inside the removed filler 7750-8293; its (corrected) words stay, from 5500 ms
    // (the first kept segment, 1050-6550, is 5500 ms long).
    expect(edl.cues.some((c) => c.start_ms === 5500 && c.text.startsWith("The first step"))).toBe(true);
    expect(edl.cues.map((c) => c.text).join(" ")).not.toContain("Um,");
    expect(splitText("one two three four", 9)).toEqual(["one two", "three", "four"]);
    // Balanced, never a short tail (IC2: the tail "us." got 180 ms and was dropped from the captions).
    expect(splitText("We find a strange animal among us.", 32)).toEqual(["We find a strange", "animal among us."]);
    expect(splitText("supercalifragilistic word", 8)).toEqual(["supercalifragilistic", "word"]);
    expect(splitText("", 8)).toEqual([]);
  });

  it("edits captions by the numbering the owner sees: an empty text removes one, ids stay put, a long rewrite is split", async () => {
    const plain = readOutput<EdlCaptions>(...(await run({ work: { ...WORK, corrections: [] } }).then((h) => [h.ctx.dataDir, h.out, "edl.captions"] as const)));
    const work = { ...WORK, corrections: [{ cue_id: "cue_2", text: "" }, { cue_id: "cue_5", text: "pauses and the filler words, and then the long silences too." }] };
    const { ctx, out, adapter } = await run({ work });
    const edl = readOutput<EdlCaptions>(ctx.dataDir, out, "edl.captions");
    const prompt = (adapter as ScriptedWorker).prompts[0]!;
    expect(prompt).toContain('"cue 104" is cue_104');
    expect(prompt).toContain(`"id": "cue_2",\n  "text": "${plain.cues[1]!.text}"`);
    expect(edl.cues.map((c) => c.id)).not.toContain("cue_2");
    expect(edl.cues.map((c) => c.text)).not.toContain(plain.cues[1]!.text);
    // every untouched caption keeps its id and text
    for (const c of plain.cues.filter((c) => !["cue_2", "cue_5"].includes(c.id))) expect(edl.cues.find((e) => e.id === c.id)?.text).toBe(c.text);
    const five = edl.cues.find((c) => c.id === "cue_5")!;
    expect(five.text).toBe("pauses and the filler words,");
    const extra = edl.cues.find((c) => c.id === `cue_${plain.cues.length + 1}`)!;
    expect(extra.text).toBe("and then the long silences too.");
    expect(extra.start_ms).toBe(five.end_ms);
    edl.cues.forEach((c, i) => i > 0 && expect(edl.cues[i - 1]!.end_ms).toBeLessThanOrEqual(c.start_ms));
  });

  it("keeps every word: a piece too short to show alone joins the caption before it", () => {
    const base = { schema: "edl-base/1", segments: [{ id: "seg_1", src_in_ms: 0, src_out_ms: 10_000 }], removed: [], cold_open: null } as unknown as Parameters<typeof editedPieces>[1];
    const transcript = { schema: "transcript-final/1", language: "en", cues: [{ id: "cue_1", start_ms: 1000, end_ms: 1300, text: "Here we are now." }] } as unknown as Parameters<typeof editedPieces>[0];
    const pieces = editedPieces(transcript, base, new Map(), 8, FLOOR);
    expect(pieces.map((p) => p.text).join(" ")).toBe("Here we are now.");
    for (const p of pieces) expect(p.end_ms - p.start_ms).toBeGreaterThanOrEqual(1000);
  });

  describe("reading floor max(min_cue_ms, characters x ms_per_char)", () => {
    const cue = (start_ms: number, end_ms: number, text: string): Piece => ({ src_start_ms: start_ms, src_end_ms: end_ms, start_ms, end_ms, text });
    const span = (ps: Piece[]) => ps.map((p) => [p.start_ms, p.end_ms]);

    it("floor is the larger of the minimum and the per-character time", () => {
      expect(floorMs("abc", FLOOR)).toBe(1000);
      expect(floorMs("가나다라마바사아자차카타파하 가나다라마바사아", FLOOR)).toBe(23 * 60);
    });

    it("extends a short cue into the silence after it first", () => {
      const out = holdFloor([cue(0, 300, "hi"), cue(2000, 3200, "there")], 32, 5000, FLOOR);
      expect(span(out)).toEqual([[0, 1000], [2000, 3200]]);
    });

    it("then starts it earlier into the silence before it", () => {
      const out = holdFloor([cue(0, 1000, "one"), cue(2000, 2300, "two"), cue(2300, 3300, "three")], 32, 5000, FLOOR);
      expect(span(out)).toEqual([[0, 1000], [1300, 2300], [2300, 3300]]);
      // 100 ms after it, 500 ms before it, then 100 ms borrowed from "three" (1100 ms, floor 1000 ms).
      const all = holdFloor([cue(0, 1000, "one"), cue(1500, 1800, "two"), cue(1900, 3000, "three")], 32, 3000, FLOOR);
      expect(span(all)).toEqual([[0, 1000], [1000, 2000], [2000, 3000]]);
    });

    it("a rewrite split in two still holds each part's floor (it grows first)", () => {
      const numbered = numberPieces([cue(0, 2000, "short"), cue(5000, 7000, "next")]);
      const long = "가".repeat(28) + " " + "나".repeat(30);
      const { cues } = applyEdits(numbered, [{ cue_id: "cue_1", text: long }], 32, 8000, FLOOR);
      expect(cues.map((c) => c.id)).toEqual(["cue_1", "cue_3", "cue_2"]);
      for (const c of cues) expect(c.end_ms - c.start_ms).toBeGreaterThanOrEqual(floorMs(c.text, FLOOR));
      expect(cues[1]!.end_ms).toBeLessThanOrEqual(cues[2]!.start_ms);
    });

    it("borrows from a touching neighbour whose own floor still holds", () => {
      const out = holdFloor([cue(0, 400, "short"), cue(400, 3000, "long enough")], 32, 3000, FLOOR);
      expect(span(out)).toEqual([[0, 1000], [1000, 3000]]);
    });

    it("joins a cue with no room into the neighbour it touches, split again at max_chars, each piece holding its floor", () => {
      const out = holdFloor([cue(0, 1300, "alpha beta"), cue(1300, 1600, "gamma")], 32, 1600, FLOOR);
      expect(out.map((p) => p.text)).toEqual(["alpha beta gamma"]);
      expect(span(out)).toEqual([[0, 1600]]);
      // The joined span also grows into the silence before the neighbour, and the two pieces share it.
      const split = holdFloor([cue(1000, 2000, "aaaa bbbb"), cue(2000, 2300, "cccc dd")], 10, 2300, FLOOR);
      expect(split.map((p) => p.text)).toEqual(["aaaa bbbb", "cccc dd"]);
      expect(span(split)).toEqual([[300, 1300], [1300, 2300]]);
    });

    it("keeps a cue with no room anywhere, words intact, and the machine check lists it", () => {
      const out = holdFloor([cue(0, 1000, "one"), cue(1000, 1200, "two"), cue(1200, 2200, "three")], 3, 2200, FLOOR);
      expect(out.map((p) => p.text)).toEqual(["one", "two", "three"]);
      expect(out[1]!.end_ms - out[1]!.start_ms).toBe(200);
    });

    it("never overlaps, stays inside the timeline and is deterministic", () => {
      const input = Array.from({ length: 40 }, (_, i) => cue(i * 700, i * 700 + 150 + ((i * 37) % 400), `w${i} x${i % 3 ? " more" : ""}`));
      const a = holdFloor(input, 12, 28_500, FLOOR);
      const b = holdFloor(input, 12, 28_500, FLOOR);
      expect(canonicalJson(b)).toBe(canonicalJson(a));
      expect(a.map((p) => p.text).join(" ")).toBe(input.map((p) => p.text).join(" "));
      a.forEach((p, i) => {
        expect(p.end_ms).toBeGreaterThan(p.start_ms);
        expect(p.end_ms).toBeLessThanOrEqual(28_500);
        if (i > 0) expect(a[i - 1]!.end_ms).toBeLessThanOrEqual(p.start_ms);
        if (p.text.includes(" ")) expect([...p.text].length).toBeLessThanOrEqual(12);
      });
    });
  });

  it("makes one work call through ctx.callWorker with a strict-mode schema, carrying the re-order note (AC5: verification is the engine's)", async () => {
    expect(strictModeViolations(CAPTIONS_WORK_SCHEMA)).toEqual([]);
    expect(strictModeViolations(TRACKS_SCHEMA)).toEqual([]);
    const { out, adapter } = await run({ note: "Spell the product name Studio with a capital S" });
    expect(adapter.calls).toEqual([expect.objectContaining({ card: "captions", kind: "work" })]);
    expect((adapter as ScriptedWorker).prompts[0]).toContain("Owner re-order note (follow it): Spell the product name Studio");
    expect((adapter as ScriptedWorker).prompts[0]).toContain('<data name="edl.captions cues">');
    expect(out.usage.calls).toBe(cardSpec("captions").work_calls);
    expect(out.checks.verdict).toBe("cards/captions/verdict.json");
  });

  it("AC6: records every value it took without an order or owner value, with a reason", async () => {
    const { out } = await run();
    const keys = out.defaults_taken.map((d) => d.key);
    expect(keys).toEqual(["captions.max_chars", "captions.min_cue_ms", "captions.ms_per_char", "captions.style", "captions.track_format"]);
    for (const d of out.defaults_taken) expect(d.reason.length).toBeGreaterThan(10);
    expect(out.defaults_taken.find((d) => d.key === "captions.style")!.value).toBe("cs_bold");
  });

  it("AC6: an owner default style is offered and becomes default_style; a short worker list is filled to 3", async () => {
    const ownerDefaults: OwnerDefaults = { "captions.style": { slot: "captions.style", value: "cs_cool", source: "selection", source_video_id: null, rationale: "picked on the last video", at: "2026-11-01T00:00:00Z" } };
    const { ctx, out } = await run({ ownerDefaults, work: { styles: [{ preset: "cs_top", label: "Top", rationale: "" }], corrections: [] } });
    const edl = readOutput<EdlCaptions>(ctx.dataDir, out, "edl.captions");
    expect(edl.styles.map((s) => s.id)).toEqual(["cs_cool", "cs_top", "cs_clean"]);
    expect(edl.default_style).toBe("cs_cool");
    expect(out.defaults_taken.find((d) => d.key === "captions.style")!.reason).toMatch(/^owner default \(selection\)/);
    expect(out.defaults_taken.find((d) => d.key === "captions.styles")).toMatchObject({ value: ["cs_clean"] });
  });

  it("is deterministic across data directories and attempts", async () => {
    const a = await run({ attempt: 1 });
    const b = await run({ attempt: 2 });
    expect(b.out.outputs).toEqual(a.out.outputs);
  });

  it("fails closed without source.recording (change 013) and when the worker answer does not match the schema", async () => {
    await expect(run({ withSource: false })).rejects.toThrow(/source\.recording/);
    await expect(run({ work: { styles: [{ preset: "cs_neon", label: "x", rationale: "" }], corrections: [] } })).rejects.toThrow(/does not match the outputSchema/);
  });

  it("machine checks catch a changed output file and a track that lost cues", async () => {
    const { ctx, out } = await run();
    const tracksPath = join(ctx.dataDir, out.outputs.find((o) => o.role === "captions.tracks")!.path);
    const tracks = readJson<CaptionTracks>(tracksPath);
    writeFileSync(tracksPath, canonicalJson({ ...tracks, tracks: [{ ...tracks.tracks[0]!, cue_count: 1 }] }));
    const failed = (await runner.machineChecks(ctx, out)).filter((r) => !r.pass).map((r) => r.id);
    expect(failed).toEqual(["card.sha256", "captions.track"]);
  });

  it("captions.readability fails on cues under the floor and lists the first 5, then a count", async () => {
    const { ctx, out } = await run();
    const edlPath = join(ctx.dataDir, out.outputs.find((o) => o.role === "edl.captions")!.path);
    const edl = readJson<EdlCaptions>(edlPath);
    const cues = Array.from({ length: 7 }, (_, i) => ({ id: `cue_${i + 1}`, start_ms: i * 1000, end_ms: i * 1000 + 470, text: "twelve chars" }));
    writeFileSync(edlPath, canonicalJson({ ...edl, cues }));
    const rows = await runner.machineChecks(ctx, out);
    const r = rows.find((x) => x.id === "captions.readability")!;
    expect(r).toMatchObject({ pass: false, severity: "major" });
    expect(r.detail).toBe(
      "7 cues under the reading floor max(1000 ms, characters x 60 ms): " +
        [1, 2, 3, 4, 5].map((i) => `cue_${i} (12 characters, 470 ms < 1000 ms)`).join(", ") +
        " and 2 more",
    );
    const ok = (await run()).out;
    expect(ok.defaults_taken.find((d) => d.key === "captions.min_cue_ms")!.reason).toMatch(/1000 ms/);
  });
});
