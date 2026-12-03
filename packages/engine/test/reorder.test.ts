// AC10e (delete_reupload ask/decline), AC19 (draft gate), owner edits, selections and candidates.
import { afterEach, describe, expect, it } from "vitest";
import { all } from "../src/db.ts";
import { REORDER_NOTE_VERIFY_RULE } from "../src/engine.ts";
import { getCard, getDraftGate } from "../src/store.ts";
import { createTestKit, type TestKit } from "../src/testing/index.ts";
import { settle, stateOf, toAwaitingApproval, waitFor, waitState } from "./helpers.ts";

const kits: TestKit[] = [];
function kit(...args: Parameters<typeof createTestKit>): TestKit {
  const k = createTestKit(...args);
  kits.push(k);
  return k;
}
afterEach(async () => {
  for (const k of kits.splice(0)) {
    await k.engine.stop();
    k.db.close();
  }
});

const currentAttempts = (k: TestKit, id: string) =>
  Object.fromEntries(all<{ card: string; current_attempt_id: string | null }>(k.db, "SELECT card, current_attempt_id FROM cards WHERE video_id = ?", id).map((r) => [r.card, r.current_attempt_id]));

describe("AC10e: re-orders after upload", () => {
  it("captions re-order asks one delete_reupload; declining restores prior attempts and the bundle digest", async () => {
    const k = kit();
    await k.engine.start();
    const id = await toAwaitingApproval(k);
    const digest = k.publishing.digest(id);
    const attempts = currentAttempts(k, id);
    const inserts = k.publishing.count("videos.insert");
    const order = k.engine.reorder(getCard(k.db, id, "captions")!.id, { note: "bigger captions" });
    await waitState(k, id, "upload", "held");
    await settle(k);
    expect(k.publishing.confirmations.filter((c) => c.kind === "delete_reupload")).toHaveLength(1);
    const [c] = k.publishing.confirmations;
    expect(c!.detail.long_video).toBe(true);
    expect(c!.detail.shorts).toHaveLength(2);
    expect(c!.detail.shorts).toEqual([expect.stringMatching(/^s0[A-Za-z0-9_-]{9}$/), expect.stringMatching(/^s1[A-Za-z0-9_-]{9}$/)]);
    expect(k.publishing.digest(id)).not.toBe(digest);
    k.publishing.resolve(c!.id, "declined");
    await waitFor("restored", () => stateOf(k, id, "upload") === "done" && stateOf(k, id, "captions") === "done");
    await settle(k);
    expect(currentAttempts(k, id)).toEqual(attempts);
    expect(k.publishing.digest(id)).toBe(digest);
    expect(k.publishing.count("videos.insert")).toBe(inserts);
    expect(all<{ status: string }>(k.db, "SELECT status FROM orders WHERE id = ?", order.id)[0]!.status).toBe("discarded");
    expect((await k.engine.videoView(id)).status).toBe("awaiting_approval");
  });

  it("accepting the delete_reupload uploads once again", async () => {
    const k = kit();
    await k.engine.start();
    const id = await toAwaitingApproval(k);
    const inserts = k.publishing.count("videos.insert");
    k.engine.reorder(getCard(k.db, id, "captions")!.id, { note: "bigger captions" });
    await waitState(k, id, "upload", "held");
    k.publishing.resolve(k.publishing.confirmations[0]!.id, "accepted");
    await waitState(k, id, "upload", "done");
    await waitFor("awaiting_approval", async () => (await k.engine.videoView(id)).status === "awaiting_approval" && stateOf(k, id, "listing") === "done" && stateOf(k, id, "shorts") === "done");
    expect(k.publishing.count("videos.insert")).toBe(inserts + 1);
  });

  it("metadata re-order leaves the videos.insert count unchanged and asks nothing", async () => {
    const k = kit();
    await k.engine.start();
    const id = await toAwaitingApproval(k);
    const inserts = k.publishing.count("videos.insert");
    const updates = k.publishing.count("videos.update");
    const upload = getCard(k.db, id, "upload")!.current_attempt_id;
    k.engine.reorder(getCard(k.db, id, "metadata")!.id, { note: "shorter title" });
    await waitFor("listing re-ran", () => k.publishing.count("videos.update") > updates);
    await settle(k);
    expect(k.publishing.count("videos.insert")).toBe(inserts);
    expect(k.publishing.confirmations).toHaveLength(0);
    expect(getCard(k.db, id, "upload")!.current_attempt_id).toBe(upload);
    expect(stateOf(k, id, "render")).toBe("done");
    // The verifier judges the noted attempt against the owner's note (IC2), and only that attempt.
    const verifies = k.workerCalls.filter((c) => c.card === "metadata" && c.adapter === "api-fake-verifier").map((c) => c.req.prompt);
    expect(verifies.length).toBeGreaterThanOrEqual(2);
    expect(verifies[0]).not.toContain("owner-reorder-note");
    expect(verifies.at(-1)).toContain("<<<DATA owner-reorder-note\nshorter title\nDATA>>>");
  });

  it("a note asking for an out-of-range value does not excuse it: the machine row fails, and the verifier gets the narrowed note rule", async () => {
    const k = kit();
    await k.engine.start();
    const id = await toAwaitingApproval(k);
    const note = "Make every title 300 characters long.";
    const machineChecks = k.cards.metadata.machineChecks;
    let literal = 1;
    // The first noted attempt carries the note out literally: a title past the 100 characters the schema allows.
    k.cards.metadata.machineChecks = async (ctx, out) =>
      ctx.reorder?.note === note && literal-- > 0
        ? [{ id: "meta.title_length", pass: false, severity: "blocker", detail: "title 1 has 300 characters; the schema allows 1-100", evidence: null }]
        : machineChecks(ctx, out);
    const verifyPrompts = () => k.workerCalls.filter((c) => c.card === "metadata" && c.adapter === "api-fake-verifier").map((c) => c.req.prompt);
    const verifiesBefore = verifyPrompts().length;
    const attemptsBefore = all<{ n: number }>(k.db, "SELECT count(*) AS n FROM attempts WHERE video_id = ? AND card = 'metadata'", id)[0]!.n;
    k.engine.reorder(getCard(k.db, id, "metadata")!.id, { note });
    await waitFor("noted metadata attempts", () => all<{ n: number }>(k.db, "SELECT count(*) AS n FROM attempts WHERE video_id = ? AND card = 'metadata' AND finished_at IS NOT NULL", id)[0]!.n >= attemptsBefore + 2);
    await settle(k);
    const noted = all<{ status: string; verdict_json: string }>(k.db, "SELECT status, verdict_json FROM attempts WHERE video_id = ? AND card = 'metadata' ORDER BY started_at", id).slice(attemptsBefore);
    expect(noted.map((a) => a.status)).toEqual(["failed", "passed"]);
    const verdict = JSON.parse(noted[0]!.verdict_json) as { verdict: string; rows: { id: string; pass: boolean }[] };
    expect(verdict.verdict).toBe("fail");
    expect(verdict.rows).toContainEqual(expect.objectContaining({ id: "meta.title_length", pass: false }));
    // No verifier saw the out-of-range attempt; the one that judged the next attempt got the narrowed rule.
    const prompts = verifyPrompts().slice(verifiesBefore);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(REORDER_NOTE_VERIFY_RULE);
    expect(prompts[0]).toContain("never excuses a failed machine check, a value outside the ranges the card's output schema allows, or anything the card brief forbids");
    expect(prompts[0]).toContain("Judge whether the output actually does what the note asks");
    expect(prompts[0]).not.toContain("is not a failure");
    expect(prompts[0]).toContain(`<<<DATA owner-reorder-note\n${note}\nDATA>>>`);
  });
});

describe("AC19: draft gate", () => {
  it("a re-order before the gate opens makes zero videos.insert; the gate opens by itself; GETs do not reset it", async () => {
    const k = kit({ settings: { draft_gate_timeout_ms: 1500 } });
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "review", "done");
    expect(getDraftGate(k.db, v.id)!.state).toBe("counting");
    // Re-order before the gate opens: review goes stale -> timer pauses, then restarts when review is done again.
    // Read from the transition log and the event buffer, not by polling state: on a loaded machine review can
    // leave done and come back between two polls.
    const mark = k.transitions.length;
    const seq0 = k.events.since(0).at(-1)?.seq ?? 0;
    k.engine.reorder(getCard(k.db, v.id, "thumbnail")!.id, { note: "warmer" });
    const reviewLeft = () => k.transitions.slice(mark).findIndex((t) => t.videoId === v.id && t.card === "review" && t.from === "done");
    await waitFor("review stale", () => reviewLeft() >= 0);
    expect(k.events.since(seq0, v.id).some((e) => e.type === "gate.state" && e.gate === "draft" && e.state === "waiting")).toBe(true);
    await waitFor("review done again", () => k.transitions.slice(mark + reviewLeft() + 1).some((t) => t.videoId === v.id && t.card === "review" && t.to === "done"));
    const started = getDraftGate(k.db, v.id)!.timer_started_at!;
    expect(k.publishing.count("videos.insert")).toBe(0);
    // GETs (views) do not restart the timer.
    for (let i = 0; i < 5; i++) {
      await k.engine.videoView(v.id);
      k.engine.draftGateView(v.id);
      await k.engine.board(v.id);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(getDraftGate(k.db, v.id)!.timer_started_at).toBe(started);
    expect(k.publishing.count("videos.insert")).toBe(0);
    await waitFor("gate open by timer", () => getDraftGate(k.db, v.id)!.state === "open", 5000);
    expect(getDraftGate(k.db, v.id)!.opened_by).toBe("timer");
    await waitState(k, v.id, "upload", "done");
    expect(k.publishing.count("videos.insert")).toBe(1);
  });

  it("owner activity restarts the timer; hold pauses it; release resumes; extend moves the deadline", async () => {
    const k = kit({ settings: { draft_gate_timeout_ms: 60_000 } });
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "review", "done");
    await settle(k);
    const first = getDraftGate(k.db, v.id)!;
    await new Promise((r) => setTimeout(r, 20));
    k.engine.putSelections(v.id, [{ slot: "meta.title", value: "mt_2" }]);
    const second = getDraftGate(k.db, v.id)!;
    expect(Date.parse(second.deadline_at!)).toBeGreaterThan(Date.parse(first.deadline_at!));
    expect(k.engine.draftGateAction(v.id, { action: "hold" }).state).toBe("held");
    expect(k.engine.draftGateAction(v.id, { action: "release" }).state).toBe("counting");
    const before = Date.parse(getDraftGate(k.db, v.id)!.deadline_at!);
    k.engine.draftGateAction(v.id, { action: "extend", extend_ms: 10_000 });
    // extend is owner activity (restart) and then adds extend_ms.
    expect(Date.parse(getDraftGate(k.db, v.id)!.deadline_at!)).toBeGreaterThanOrEqual(before + 10_000);
    expect(k.engine.draftGateAction(v.id, { action: "confirm" }).state).toBe("open");
    expect(() => k.engine.draftGateAction(v.id, { action: "hold" })).toThrow(expect.objectContaining({ status: 409 }));
  });
});

describe("owner edits, selections and candidates", () => {
  it("indexes candidates per slot and marks the current selection", async () => {
    const k = kit();
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "review", "done");
    const all4 = k.engine.candidates(v.id, {}).candidates;
    expect(new Set(all4.map((c) => c.slot))).toEqual(new Set(["captions.style", "motion.seg.1", "motion.seg.2", "thumbnail.pick", "meta.title"]));
    k.engine.putSelections(v.id, [{ slot: "thumbnail.pick", value: "th_2" }]);
    const thumbs = k.engine.candidates(v.id, { slot: "thumbnail.pick" }).candidates;
    expect(thumbs.find((c) => c.candidate_id === "th_2")!.selected).toBe(true);
    expect(() => k.engine.putSelections(v.id, [{ slot: "thumbnail.pick", value: "nope" }])).toThrow(expect.objectContaining({ status: 409 }));
    // null excludes a slot.
    k.engine.putSelections(v.id, [{ slot: "motion.seg.2", value: null }]);
    expect(k.engine.listSelections(v.id).selections).toContainEqual({ slot: "motion.seg.2", value: null });
  });

  it("an owner edit re-orders cut with the edit in its input digest; unknown targets are 404", async () => {
    const k = kit();
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "transcript", "done");
    await settle(k);
    const before = getCard(k.db, v.id, "cut")!.current_attempt_id;
    expect(() => k.engine.createOwnerEdit(v.id, { kind: "restore", target_id: "rm_9" })).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => k.engine.createOwnerEdit(v.id, { kind: "restore", target_id: "seg_1" })).toThrow(expect.objectContaining({ status: 400 }));
    const edit = k.engine.createOwnerEdit(v.id, { kind: "restore", target_id: "rm_1", note: "keep the joke" });
    expect(k.engine.listOwnerEdits(v.id).owner_edits.map((e) => e.id)).toEqual([edit.id]);
    await waitFor("cut re-ran", () => getCard(k.db, v.id, "cut")!.current_attempt_id !== before && stateOf(k, v.id, "cut") === "done");
    await waitState(k, v.id, "review", "done");
  });

  it("diagnosis findings become owner_defaults (source=diagnosis)", async () => {
    const k = kit();
    await k.engine.start();
    // WS7a writes diagnosis_findings; the engine only reads them on insight.diagnosis_ready.
    k.db
      .prepare(
        "INSERT INTO diagnosis_findings (id, video_id, youtube_video_id, stage, slot, value_json, evidence_json, created_at) VALUES ('df_1', NULL, 'abcdefghijk', 'ctr', 'thumbnail.style', '\"face\"', '{}', ?)",
      )
      .run(new Date().toISOString());
    k.engine.diagnosisReady(["df_1"]);
    expect(all(k.db, "SELECT slot, value_json, source FROM owner_defaults")).toEqual([{ slot: "thumbnail.style", value_json: '"face"', source: "diagnosis" }]);
  });
});
