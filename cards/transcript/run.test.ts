import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { strictModeViolations } from "@studio/contracts";
import type { CardContext, VerifyVerdict } from "@studio/contracts";
import cut from "../cut/run.ts";
import preflight from "../preflight/run.ts";
import { cardSuite, failing, inputsFor, readRole, roleInput, runCard, tempDirs, type Answer } from "../preflight/ws4a-testkit.ts";
import runner, { MAX_EDIT_RATIO, editRatio, type TranscriptFinal } from "./run.ts";
import { TRANSCRIPT_WORK_SCHEMA } from "./prompt.ts";

/** transcript inputs: transcript.raw produced by the real preflight and cut cards. */
async function transcriptInputs(dataDir: string) {
  const p = await runCard("preflight", preflight, { dataDir, inputs: inputsFor("preflight", dataDir) });
  const c = await runCard("cut", cut, { dataDir, inputs: inputsFor("cut", dataDir, { "preflight.report": roleInput(p.ctx, p.out, "preflight.report") }), settings: { transcribe_language: "en", shorts_count: 3, wrapup_note_path: null } });
  return inputsFor("transcript", dataDir, { "transcript.raw": roleInput(c.ctx, c.out, "transcript.raw") });
}

cardSuite("transcript", runner, import.meta.url, { inputs: transcriptInputs });

const tmp = tempDirs();

async function transcript(opts: { answer?: Answer; reorder?: CardContext["reorder"]; priorFailures?: VerifyVerdict[] } = {}) {
  const dataDir = tmp();
  const r = await runCard("transcript", runner, { dataDir, inputs: await transcriptInputs(dataDir), ...opts });
  return { ...r, rows: await runner.machineChecks(r.ctx, r.out), final: readRole<TranscriptFinal>(r.ctx, r.out, "transcript.final") };
}

describe("transcript", () => {
  it("keeps one cue per spoken segment with unchanged timing and language", async () => {
    const { final, rows } = await transcript();
    expect(final.language).toBe("en");
    expect(final.cues.length).toBeGreaterThan(0);
    expect(final.cues[0]).toMatchObject({ id: "cue_1", start_ms: 1200, end_ms: 6400 });
    expect(final.corrections).toEqual([]);
    expect(failing(rows)).toEqual([]);
  });

  it("applies the owner's re-order note through the worker and records each correction", async () => {
    const answer: Answer = ({ prompt }) => ({
      summary: "Applied the owner's spelling.",
      corrections: prompt.includes("spell it Pretendard") ? [{ cue_id: "cue_1", text: "Today I want to show you how one recording becomes a finished video!", reason: "owner note: punctuation" }] : [],
    });
    const { final, rows, worker } = await transcript({ answer, reorder: { note: "spell it Pretendard", segments: null } });
    expect(worker.calls[0]!.prompt).toMatch(/<<<DATA owner-note>>>\nspell it Pretendard\n<<<END owner-note>>>/);
    expect(final.cues[0]!.text.endsWith("video!")).toBe(true);
    expect(final.corrections).toEqual([{ cue_id: "cue_1", before: "Today I want to show you how one recording becomes a finished video.", after: "Today I want to show you how one recording becomes a finished video!", reason: "owner note: punctuation" }]);
    expect(failing(rows)).toEqual([]);
  });

  it("passes earlier verdicts' fix lists to the worker", async () => {
    const prior: VerifyVerdict = { schema: "verify-verdict/1", verdict: "fail", rows: [], fix_list: ["cue_2: Um should stay out of captions"], hard_blockers: [], verifier: { adapter: "codex-cli", model: "m" } };
    const { worker } = await transcript({ priorFailures: [prior] });
    expect(worker.calls[0]!.prompt).toContain("- cue_2: Um should stay out of captions");
  });

  it("rejects rewrites, unknown cues and empty text, and reports them as minor", async () => {
    const { final, rows } = await transcript({
      answer: () => ({
        summary: "",
        corrections: [
          { cue_id: "cue_2", text: "Completely different words that the speaker never said at all here.", reason: "rewrite" },
          { cue_id: "cue_99", text: "x", reason: "" },
          { cue_id: "cue_3", text: "  ", reason: "" },
        ],
      }),
    });
    expect(final.corrections).toEqual([]);
    expect(rows.find((r) => r.id === "transcript.worker_answer")).toMatchObject({ pass: false, severity: "minor" });
    expect(failing(rows)).toEqual([]);
  });

  it("machine checks block changed timing and an unrecorded text change", async () => {
    const { ctx, out } = await transcript();
    const file = join(ctx.dataDir, out.outputs[0]!.path);
    const final = JSON.parse(await readFile(file, "utf8")) as TranscriptFinal;
    final.cues[0] = { ...final.cues[0]!, start_ms: final.cues[0]!.start_ms + 40, text: "Something else" };
    await writeFile(file, JSON.stringify(final));
    expect(failing(await runner.machineChecks(ctx, out))).toEqual(expect.arrayContaining(["transcript.timing_unchanged", "transcript.corrections_bounded"]));
  });

  it("measures edits by character distance", () => {
    expect(editRatio("finished video.", "finished video!")).toBeCloseTo(1 / 15);
    expect(editRatio("abc", "xyz")).toBe(1);
    expect(MAX_EDIT_RATIO).toBe(0.5);
  });

  it("hands the worker a strict-mode schema and fences the cues", async () => {
    expect(strictModeViolations(TRANSCRIPT_WORK_SCHEMA)).toEqual([]);
    const { worker } = await transcript();
    expect(worker.calls[0]!.prompt).toMatch(/<<<DATA cues>>>\ncue_1 \[1200-6400\] Today/);
  });
});
