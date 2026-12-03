import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOME_DENY_READ, SYSTEM_DENY_READ, verdictMatchesRows } from "@studio/contracts";
import type { VerifyVerdict, WorkerRunRequest } from "@studio/contracts";
import { AUDIO_NOTE_SCHEMA } from "../../../cards/audio/run.ts";
import { FALLBACK_OUTPUT_SCHEMA } from "../../publishing/studio/fallback.ts";
import { CAPTIONS_WORK_SCHEMA } from "../../../cards/captions/run.ts";
import { CUT_WORK_SCHEMA } from "../../../cards/cut/prompt.ts";
import { METADATA_WORK_SCHEMA } from "../../../cards/metadata/schemas.ts";
import { MOTION_WORK_SCHEMA } from "../../../cards/motion/run.ts";
import { PREFLIGHT_WORK_SCHEMA } from "../../../cards/preflight/prompt.ts";
import { REVIEW_WORK_SCHEMA } from "../../../cards/review/schemas.ts";
import { SHORTS_WORK_SCHEMA } from "../../../cards/shorts/run.ts";
import { THUMBNAIL_WORK_SCHEMA } from "../../../cards/thumbnail/schemas.ts";
import { TRANSCRIPT_WORK_SCHEMA } from "../../../cards/transcript/prompt.ts";
import { WRAPUP_WORK_SCHEMA } from "../../../cards/wrapup/schemas.ts";
import { FakeWorkerAdapter, VIDEO_SCRIPT_FILE, cardOfRequest } from "../src/adapter.ts";
import { repoRoot } from "../src/fixtures.ts";

const bundle = JSON.parse(readFileSync(join(repoRoot, "contracts/gen/bundle.schema.json"), "utf8")) as { $defs: Record<string, Record<string, unknown>> };
const VERIFY_SCHEMA = { ...bundle.$defs.VerifyVerdict, $defs: bundle.$defs } as Record<string, unknown>;
/** The fixed responses answer the real cards' work schemas (cut here). */
const WORK_SCHEMA = CUT_WORK_SCHEMA as Record<string, unknown>;
const CARD_WORK_SCHEMAS: Record<string, unknown> = {
  preflight: PREFLIGHT_WORK_SCHEMA, cut: CUT_WORK_SCHEMA, audio: AUDIO_NOTE_SCHEMA, publish: FALLBACK_OUTPUT_SCHEMA, transcript: TRANSCRIPT_WORK_SCHEMA, captions: CAPTIONS_WORK_SCHEMA, motion: MOTION_WORK_SCHEMA,
  thumbnail: THUMBNAIL_WORK_SCHEMA, metadata: METADATA_WORK_SCHEMA, review: REVIEW_WORK_SCHEMA, shorts: SHORTS_WORK_SCHEMA, wrapup: WRAPUP_WORK_SCHEMA,
};

const request = (card: string, outputSchema: Record<string, unknown>, over: Partial<WorkerRunRequest> = {}): WorkerRunRequest & { signal: AbortSignal } => ({
  prompt: `card: ${card}\nDo the work.`,
  briefPath: `/data/videos/v1/cards/${card}/brief.md`,
  cwd: `/data/videos/v1/cards/${card}`,
  outputSchema,
  sandbox: {
    network: "none",
    shell: false,
    writeRoot: `/data/videos/v1/cards/${card}`,
    readRoots: ["/data/videos/v1/source"],
    denyRead: [...HOME_DENY_READ, ...SYSTEM_DENY_READ, "/data/secrets", "/data/chrome-profile"],
  },
  timeoutMs: 600000,
  signal: new AbortController().signal,
  ...over,
});

describe("FakeWorkerAdapter (C3 id fake)", () => {
  it("has id fake and returns the fixed work response of the card", async () => {
    const a = new FakeWorkerAdapter();
    expect(a.id).toBe("fake");
    const res = await a.run(request("cut", WORK_SCHEMA));
    expect(res.output).toEqual(JSON.parse(readFileSync(join(repoRoot, "contracts/fixtures/workers/responses/work-cut.json"), "utf8")).output);
    expect(res.usage.calls).toBe(1);
    expect(a.calls).toEqual([{ card: "cut", kind: "work", index: 0, response: "work-cut.json", rateLimited: false }]);
  });

  it("answers verify requests with a verify-verdict/1 that passes by default", async () => {
    const a = new FakeWorkerAdapter();
    const res = await a.run(request("captions", VERIFY_SCHEMA));
    const v = res.output as VerifyVerdict;
    expect(v.verdict).toBe("pass");
    expect(verdictMatchesRows(v)).toBe(true);
  });

  it("verify-fail-3 fails cut verification on every attempt (the last step repeats)", async () => {
    const a = new FakeWorkerAdapter({ script: "verify-fail-3" });
    const verdicts = [];
    for (let i = 0; i < 3; i++) verdicts.push(((await a.run(request("cut", VERIFY_SCHEMA))).output as VerifyVerdict).verdict);
    expect(verdicts).toEqual(["fail", "fail", "fail"]);
    expect(((await a.run(request("captions", VERIFY_SCHEMA))).output as VerifyVerdict).verdict).toBe("pass");
  });

  it("verify-fail-then-pass and verify-mismatch follow their step lists", async () => {
    const a = new FakeWorkerAdapter({ script: "verify-fail-then-pass" });
    expect(((await a.run(request("captions", VERIFY_SCHEMA))).output as VerifyVerdict).verdict).toBe("fail");
    expect(((await a.run(request("captions", VERIFY_SCHEMA))).output as VerifyVerdict).verdict).toBe("pass");
    const m = new FakeWorkerAdapter({ script: "verify-mismatch" });
    expect(verdictMatchesRows((await m.run(request("metadata", VERIFY_SCHEMA))).output as VerifyVerdict)).toBe(false);
    expect(verdictMatchesRows((await m.run(request("metadata", VERIFY_SCHEMA))).output as VerifyVerdict)).toBe(true);
  });

  it("rate-limited-once returns the change 001 rateLimit shape, then succeeds", async () => {
    const a = new FakeWorkerAdapter({ script: "rate-limited-once" });
    const first = await a.run(request("cut", WORK_SCHEMA));
    expect(first.rateLimit).toEqual({ status: "rejected", resetsAt: 1794787200, window: "seven_day", usedPercent: 100 });
    expect(first.output).toBeNull();
    const second = await a.run(request("cut", WORK_SCHEMA));
    expect(second.rateLimit).toBeUndefined();
    expect(a.calls.map((c) => c.rateLimited)).toEqual([true, false]);
  });

  it("fails closed like a real adapter: non-strict schema, network, denyRead, mismatching output", async () => {
    const a = new FakeWorkerAdapter();
    await expect(a.run(request("cut", { type: "object", properties: { x: { type: "string" } } }))).rejects.toThrow(/strict-mode/);
    await expect(a.run(request("cut", WORK_SCHEMA, { sandbox: { ...request("cut", WORK_SCHEMA).sandbox, network: "on" as never } }))).rejects.toThrow(/network/);
    await expect(a.run(request("cut", WORK_SCHEMA, { sandbox: { ...request("cut", WORK_SCHEMA).sandbox, denyRead: ["~/.codex", "~/.codex", "~/.codex", "~/.codex", "~/.codex"] as unknown as WorkerRunRequest["sandbox"]["denyRead"] } }))).rejects.toThrow(/denyRead/);
    // A read root holding the write root (the engine's video folder around cards/<card>) is refused, as by the real adapters.
    await expect(a.run(request("cut", WORK_SCHEMA, { sandbox: { ...request("cut", WORK_SCHEMA).sandbox, readRoots: ["/data/videos/v1"] } }))).rejects.toThrow(/overlaps writeRoot/);
    const dataRooted = new FakeWorkerAdapter({ dataRoot: "/other" });
    await expect(dataRooted.run(request("cut", WORK_SCHEMA))).rejects.toThrow(/denyRead/);
    const strictOther = { type: "object", additionalProperties: false, required: ["n"], properties: { n: { type: "number" } } };
    await expect(a.run(request("cut", strictOther))).rejects.toThrow(/does not match/);
    const ac = new AbortController();
    ac.abort();
    await expect(a.run({ ...request("cut", WORK_SCHEMA), signal: ac.signal })).rejects.toThrow(/aborted/);
  });

  it("every work-<card>*.json response matches the work schema the real card sends", async () => {
    const files = readdirSync(join(repoRoot, "contracts/fixtures/workers/responses")).filter((f) => f.startsWith("work-"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const card = f.slice("work-".length).split(/[-.]/)[0]!;
      const schema = CARD_WORK_SCHEMAS[card] as Record<string, unknown> | undefined;
      expect(schema, f).toBeDefined();
      const a = new FakeWorkerAdapter({ script: { schema: "fake-worker-script/1", description: f, defaults: { work: f, verify: "verify-pass.json" }, cards: {} } });
      await expect(a.run(request(card, schema!)), f).resolves.toBeDefined();
    }
  });

  it("finds the card from the prompt marker or the cwd", () => {
    expect(cardOfRequest({ prompt: "card: review\n", cwd: "/x" })).toBe("review");
    expect(cardOfRequest({ prompt: "no marker", cwd: "/data/videos/v1/cards/motion" })).toBe("motion");
    expect(() => cardOfRequest({ prompt: "no marker", cwd: "/tmp" })).toThrow(/cannot tell the card/);
  });
});

describe("script selection", () => {
  it("a video folder's fake-worker-script.json answers that video's calls, counted per video", async () => {
    const root = mkdtempSync(join(tmpdir(), "fake-worker-video-"));
    try {
      const steered = join(root, "vid_c");
      const plain = join(root, "vid_a");
      mkdirSync(join(steered, "cards", "review"), { recursive: true });
      mkdirSync(join(plain, "cards", "review"), { recursive: true });
      writeFileSync(join(steered, VIDEO_SCRIPT_FILE), JSON.stringify({ schema: "fake-worker-script/1", description: "C", defaults: { work: "work-{card}.json", verify: "verify-pass.json" }, cards: { review: { work: ["work-review-plate.json", "work-review.json"] } } }));
      const a = new FakeWorkerAdapter({ script: "default" });
      const at = (dir: string) => request("review", REVIEW_WORK_SCHEMA as Record<string, unknown>, { briefPath: join(dir, "video-brief.md") });
      const findings = async (dir: string) => ((await a.run(at(dir))).output as { findings: { rule: string }[] }).findings.map((f) => f.rule);
      expect(await findings(plain)).toEqual([]);
      expect(await findings(steered)).toEqual(["privacy.plate"]);
      expect(await findings(steered)).toEqual([]);
      expect(await findings(plain)).toEqual([]);
      expect(a.calls.map((c) => [c.response, c.index])).toEqual([["work-review.json", 0], ["work-review-plate.json", 0], ["work-review.json", 1], ["work-review.json", 1]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ic1 answers a work prompt holding \"owner correction\" with the card's noted response, and counts it as a step", async () => {
    const a = new FakeWorkerAdapter({ script: "ic1" });
    const noted = await a.run(request("cut", WORK_SCHEMA, { prompt: "card: cut\nThe owner re-ordered this card with a note.\nIC1 AC7 cut: owner correction" }));
    expect((noted.output as { decisions: { id: string; remove: boolean }[] }).decisions).toEqual([expect.objectContaining({ id: "rm_4", remove: false })]);
    const plain = await a.run(request("cut", WORK_SCHEMA));
    expect(plain.output).toEqual(JSON.parse(readFileSync(join(repoRoot, "contracts/fixtures/workers/responses/work-cut.json"), "utf8")).output);
    expect(((await a.run(request("cut", VERIFY_SCHEMA, { prompt: "card: cut\nowner correction" }))).output as VerifyVerdict).verdict).toBe("pass");
    expect(a.calls.map((c) => [c.kind, c.response, c.index])).toEqual([["work", "work-cut-noted.json", 0], ["work", "work-cut.json", 1], ["verify", "verify-pass.json", 0]]);
  });

  it("uses $STUDIO_FAKE_WORKER_SCRIPT when no script is given", () => {
    const prev = process.env.STUDIO_FAKE_WORKER_SCRIPT;
    process.env.STUDIO_FAKE_WORKER_SCRIPT = "verify-fail-3";
    try {
      expect(new FakeWorkerAdapter().script.cards.cut?.verify).toEqual(["verify-fail.json"]);
    } finally {
      if (prev === undefined) delete process.env.STUDIO_FAKE_WORKER_SCRIPT;
      else process.env.STUDIO_FAKE_WORKER_SCRIPT = prev;
    }
  });
});
