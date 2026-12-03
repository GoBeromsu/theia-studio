import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { strictModeViolations } from "@studio/contracts";
import type { CardContext, CardHistory } from "@studio/contracts";
import { stageInputs } from "@studio/workers-fake";
import { tempDirs } from "@studio/workers-fake/testkit";
import { asInputs, cardSources, expectEnvelope, expectImportsOnlyContracts, expectMachineChecksFile, readOutput, runWith } from "../metadata/ws4c-testkit.ts";
import metadata from "../metadata/run.ts";
import thumbnail from "../thumbnail/run.ts";
import review from "../review/run.ts";
import runner from "./run.ts";
import { DEFAULT_NOTE_PATH, WRAPUP_WORK_SCHEMA, type ArchiveManifest, type WrapupReport } from "./schemas.ts";

const tmp = tempDirs();
const SCHEMAS = { report: "WrapupReport", archive: "ArchiveManifest" };
const settings = (extra: Record<string, unknown> = {}) => ({ transcribe_language: "ko", shorts_count: 3, wrapup_note_path: null, ...extra }) as CardContext["settings"];

const HISTORY: CardHistory = {
  orders: [
    { order_id: "ord_1", kind: "order", card: null, note: null, started_at: "2026-11-14T00:00:00Z", finished_at: "2026-11-14T00:42:00Z", calls: 19, wait_ms: 60000 },
    { order_id: "ord_2", kind: "reorder", card: "metadata", note: "shorter titles", started_at: "2026-11-14T01:00:00Z", finished_at: "2026-11-14T01:03:30Z", calls: 2, wait_ms: 0 },
  ],
  decisions: [{ blocker_id: `hb_${"a".repeat(64)}`, card: "review", scope: "privacy", rule: "privacy.face", decision: "yes", note: "that is my brother, he agreed", created_at: "2026-11-14T00:30:00Z" }],
};

describe("wrapup (WS4c)", () => {
  it("writes the report, the archive manifest and the project note at the default relative path", async () => {
    const dataDir = tmp();
    const { ctx, out } = await runWith(runner, { card: "wrapup", dataDir });
    expectEnvelope(dataDir, out, SCHEMAS);
    const report = readOutput<WrapupReport>(dataDir, out, "report");
    expect(report.note.path).toBe(DEFAULT_NOTE_PATH);
    expect(report.published.video).toEqual({ youtube_video_id: "fk000000001", privacy: "public" });
    expect(report.published.shorts).toHaveLength(3);
    expect(report.history_source).toBe("unavailable");
    expect(readFileSync(join(dataDir, DEFAULT_NOTE_PATH), "utf8")).toMatch(/^---\nvideo_id: "vid_/);
    const archive = readOutput<ArchiveManifest>(dataDir, out, "archive");
    expect(archive.entries.find((e) => e.role === "yt.published")).toEqual({ role: "yt.published", sha256: ctx.inputs["yt.published"]!.sha256, path: "cards/publish/yt-published.json" });
    expect(archive.entries.find((e) => e.role === "proxy")?.path).toBeNull();
    const rows = await runner.machineChecks(ctx, out);
    expect(rows.filter((r) => !r.pass).map((r) => [r.id, r.severity])).toEqual([["wrapup.history", "minor"]]);
    expectMachineChecksFile(dataDir, out);
  });

  it("reports time and calls per order and the blocker decisions from CardContext.history", async () => {
    const dataDir = tmp();
    const h = await runWith(runner, { card: "wrapup", dataDir });
    const ctx = { ...h.ctx, history: HISTORY } as CardContext;
    const out = await runner.run(ctx);
    const report = readOutput<WrapupReport>(dataDir, out, "report");
    expect(report.history_source).toBe("card_context");
    expect(report.orders!.map((o) => [o.order_id, o.duration_ms, o.calls])).toEqual([["ord_1", 2520000, 19], ["ord_2", 210000, 2]]);
    expect(report.totals).toEqual({ orders: 2, calls: 21, wait_ms: 60000, duration_ms: 2730000 });
    expect(report.decisions).toEqual(HISTORY.decisions);
    const note = readFileSync(join(dataDir, report.note.path), "utf8");
    expect(note).toContain("- ord_2 reorder metadata: 3.5 min, 2 calls, 0 ms waiting (note: shorter titles)");
    expect(note).toContain("privacy.face: yes (that is my brother, he agreed)");
    expect((await runner.machineChecks(ctx, out)).filter((r) => !r.pass)).toEqual([]);
  });

  it("writes the note to the relative path from settings and refuses absolute or home paths", async () => {
    const dataDir = tmp();
    const { out } = await runWith(runner, { card: "wrapup", dataDir, settings: settings({ wrapup_note_path: "notes/youtube-agent-studio.md" }) });
    expect(readOutput<WrapupReport>(dataDir, out, "report").note.path).toBe("notes/youtube-agent-studio.md");
    expect(out.defaults_taken.find((d) => d.key === "wrapup.note_path")).toEqual({ key: "wrapup.note_path", value: "notes/youtube-agent-studio.md", reason: "settings.wrapup_note_path" });
    for (const bad of ["/Users/owner/Vault/Projects/studio.md", "~/Vault/studio.md", "../outside.md", "C:\\Users\\x.md"]) {
      await expect(runWith(runner, { card: "wrapup", dataDir: tmp(), settings: settings({ wrapup_note_path: bad }) })).rejects.toThrow(/wrapup_note_path must be a data-dir relative path/);
    }
  });

  it("lists review findings from the real review card's verdicts", async () => {
    const dataDir = tmp();
    const meta = await runWith(metadata, { card: "metadata", dataDir }, ["work-metadata-api-key.json"]);
    const thumb = await runWith(thumbnail, { card: "thumbnail", dataDir });
    const rv = await runWith(review, { card: "review", dataDir, inputs: { ...stageInputs(["proxy", "edl.resolved", "captions.tracks"], dataDir), ...asInputs(meta.ctx, meta.out), ...asInputs(thumb.ctx, thumb.out) } }, ["work-review-findings.json"]);
    const inputs = { ...stageInputs(["yt.published"], dataDir), ...asInputs(rv.ctx, rv.out) };
    const { ctx, out } = await runWith(runner, { card: "wrapup", dataDir, inputs });
    expectEnvelope(dataDir, out, SCHEMAS);
    const report = readOutput<WrapupReport>(dataDir, out, "report");
    expect([...report.review.media.findings, ...report.review.text.findings].map((f) => f.rule).sort()).toEqual(["credential.api_key", "policy.music_claim", "privacy.face", "privacy.face"]);
    const archive = readOutput<ArchiveManifest>(dataDir, out, "archive");
    expect(archive.entries.map((e) => e.role)).toEqual(["captions.tracks", "edl.resolved", "meta.candidates", "meta.localizations", "meta.pinned_comment", "proxy", "review.media_verdict", "review.text_verdict", "thumb.candidates", "yt.published"]);
    expect((await runner.machineChecks(ctx, out)).filter((r) => !r.pass && r.severity !== "minor")).toEqual([]);
  });

  it("makes one work call with a strict-mode schema, is deterministic, imports only contracts and records defaults (AC6, AC17)", async () => {
    const a = await runWith(runner, { card: "wrapup", dataDir: tmp() });
    const b = await runWith(runner, { card: "wrapup", dataDir: tmp(), attempt: 2 });
    expect(a.adapter.callsOf("wrapup", "work")).toHaveLength(1);
    expect(a.out.usage.calls).toBe(1);
    expect(b.out.outputs).toEqual(a.out.outputs);
    expect(strictModeViolations(WRAPUP_WORK_SCHEMA)).toEqual([]);
    expectImportsOnlyContracts(cardSources("wrapup"));
    expect(a.out.defaults_taken.map((d) => d.key)).toEqual(["wrapup.note_path", "wrapup.history"]);
    for (const d of a.out.defaults_taken) expect(d.reason.length, d.key).toBeGreaterThan(10);
    expect(a.prompts[0]).toMatch(/<<<DATA yt\.published\n/);
  });
});
