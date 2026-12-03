// Engine integration flows against the fake kit (AC1a-b, AC3, AC4, AC17, budget, rate limits, held, owner_defaults).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CARD_NAMES, ORDER_EDGES } from "../src/manifest.ts";
import { all } from "../src/db.ts";
import { getCard, getOrder } from "../src/store.ts";
import { createTestKit, FAKE_VERIFY_ADAPTER, FAKE_WORK_ADAPTER, type TestKit } from "../src/testing/index.ts";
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

describe("full fixture order", () => {
  it("reaches awaiting_approval with output sha256 and checks JSON on every card (AC1a-b)", async () => {
    const k = kit();
    await k.engine.start();
    const id = await toAwaitingApproval(k);
    const board = await k.engine.board(id);
    const dir = k.engine.videoDir(id);
    for (const c of board.cards) {
      if (c.card === "publish" || c.card === "wrapup") {
        expect(c.state).toBe("blocked");
        continue;
      }
      expect(c.state, c.card).toBe("done");
      expect(c.outputs.length).toBeGreaterThan(0);
      for (const o of c.outputs) expect(o.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(join(dir, "cards", c.card, "checks.json")), `${c.card} checks`).toBe(true);
    }
    expect(board.gates).toEqual([
      { gate: "draft", state: "open" },
      { gate: "approval", state: "ready" },
    ]);
    // Order edges are respected: no card started before its order predecessors were done.
    const started = new Map<string, number>();
    const done = new Map<string, number>();
    k.transitions.forEach((t, i) => {
      if (t.to === "running" && !started.has(t.card)) started.set(t.card, i);
      if (t.to === "done" && !done.has(t.card)) done.set(t.card, i);
    });
    for (const e of ORDER_EDGES) {
      if (e.from === "draft" || e.from === "approval" || e.to === "draft" || e.to === "approval" || !started.has(e.to)) continue;
      expect(done.get(e.from)!, `${e.from} -> ${e.to}`).toBeLessThan(started.get(e.to)!);
    }
    // Brief is written read-only and stays within ~8k tokens.
    const brief = readFileSync(join(dir, "video-brief.md"), "utf8");
    expect(brief.length / 4).toBeLessThanOrEqual(8000);

    // Owner approves -> publish and wrapup run, video is done; selections copied into owner_defaults.
    // meta.title reaches listing only: no delete_reupload, the bundle changes, the gate waits for listing.
    k.engine.putSelections(id, [{ slot: "meta.title", value: "mt_2" }]);
    await waitFor("awaiting_approval again", async () => (await k.engine.videoView(id)).status === "awaiting_approval" && stateOf(k, id, "listing") === "done");
    await settle(k);
    await k.publishing.approve(id);
    k.engine.kick();
    await waitState(k, id, "wrapup", "done");
    expect((await k.engine.videoView(id)).status).toBe("done");
    expect(k.publishing.count("videos.setPrivacy")).toBe(1);
    const defaults = all<{ slot: string; value_json: string; source: string }>(k.db, "SELECT slot, value_json, source FROM owner_defaults");
    expect(defaults).toContainEqual({ slot: "meta.title", value_json: '"mt_2"', source: "selection" });
  });

  it("never runs more than 3 cards of one video at once and only one render per machine (4.5.5)", async () => {
    const k = kit();
    for (const c of CARD_NAMES) k.script.delayMs[c] = 15;
    await k.engine.start();
    let max = 0;
    let renders = 0;
    const off = k.events.subscribe(() => {
      const rows = all<{ video_id: string; n: number }>(k.db, "SELECT video_id, COUNT(*) AS n FROM cards WHERE state IN ('running','verifying','rate_limited') GROUP BY video_id");
      for (const r of rows) max = Math.max(max, r.n);
      const r = all<{ n: number }>(k.db, "SELECT COUNT(*) AS n FROM cards WHERE card = 'render' AND state IN ('running','verifying','rate_limited')")[0]!.n;
      renders = Math.max(renders, r);
    });
    const a = await k.engine.createVideo(k.order());
    const b = await k.engine.createVideo(k.order());
    await waitState(k, a.id, "review", "done");
    await waitState(k, b.id, "review", "done");
    k.engine.draftGateAction(a.id, { action: "confirm" });
    k.engine.draftGateAction(b.id, { action: "confirm" });
    await waitState(k, a.id, "listing", "done");
    await waitState(k, b.id, "listing", "done");
    off();
    expect(max).toBe(3);
    expect(renders).toBe(1);
  });
});

describe("verification loop (4.5.2)", () => {
  it("uses a verify adapter different from the work adapter and feeds fix_list into priorFailures", async () => {
    const k = kit();
    k.script.verifyFailures.captions = 1;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "captions", "done");
    const verify = k.workerCalls.filter((c) => c.card === "captions" && c.adapter === FAKE_VERIFY_ADAPTER);
    const work = k.workerCalls.filter((c) => c.card === "captions" && c.adapter === FAKE_WORK_ADAPTER);
    expect(verify.length).toBe(2);
    expect(work.length).toBeGreaterThan(0);
    const c = getCard(k.db, v.id, "captions")!;
    expect(c.attempt).toBe(2);
    const brief = readFileSync(join(k.engine.videoDir(v.id), "video-brief.md"), "utf8");
    expect(brief).toContain("fix captions");
  });

  it("ends needs_owner after 3 failed verifications (AC4)", async () => {
    const k = kit();
    k.script.verifyFailures.thumbnail = 3;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "thumbnail", "needs_owner");
    expect(getCard(k.db, v.id, "thumbnail")!.attempt).toBe(3);
    const statuses = all<{ status: string }>(k.db, "SELECT status FROM attempts WHERE card = 'thumbnail' AND video_id = ? ORDER BY attempt", v.id).map((r) => r.status);
    expect(statuses).toEqual(["failed", "failed", "needs_owner"]);
    await settle(k);
    expect(stateOf(k, v.id, "review")).toBe("blocked");
  });

  it("fails machine checks before calling the LLM verifier", async () => {
    const k = kit();
    k.script.machineFailures.metadata = 1;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "metadata", "done");
    expect(k.workerCalls.filter((c) => c.card === "metadata" && c.adapter === FAKE_VERIFY_ADAPTER).length).toBe(1);
    expect(getCard(k.db, v.id, "metadata")!.attempt).toBe(2);
  });

  it("treats a verdict that disagrees with its rows as a failed verification (change 001)", async () => {
    const k = kit();
    k.script.verdictMismatches.motion = 1;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "motion", "done");
    expect(getCard(k.db, v.id, "motion")!.attempt).toBe(2);
  });

  it("refuses to verify with the work adapter (AC5)", async () => {
    const k = kit({ settings: { verify_adapter: FAKE_WORK_ADAPTER } });
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "cut", "needs_owner");
  });
});

describe("worker adapters are a settings switch (AC17)", () => {
  it("routes work calls to settings.work_adapter", async () => {
    const k = kit();
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "transcript", "done");
    await settle(k);
    k.engine.updateSettings({ work_adapter: "missing-adapter" });
    k.engine.reorder(getCard(k.db, v.id, "transcript")!.id, { note: "again" });
    await waitState(k, v.id, "transcript", "needs_owner");
    const verdict = all<{ verdict_json: string }>(k.db, "SELECT verdict_json FROM attempts WHERE card = 'transcript' AND status = 'needs_owner'")[0]!;
    expect(verdict.verdict_json).toContain("no worker adapter missing-adapter");
    await settle(k);
    k.engine.updateSettings({ work_adapter: FAKE_WORK_ADAPTER });
    const calls = k.workerCalls.length;
    k.engine.reorder(getCard(k.db, v.id, "transcript")!.id, { note: "again" });
    await waitState(k, v.id, "transcript", "done");
    expect(k.workerCalls.slice(calls).some((c) => c.card === "transcript" && c.adapter === FAKE_WORK_ADAPTER)).toBe(true);
  });
});

describe("rate limits (C3 change 001, C5)", () => {
  it("waits until resetsAt without counting an attempt", async () => {
    const k = kit();
    k.script.rateLimits.cut = { count: 2, resetsInMs: 30 };
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "cut", "done");
    expect(getCard(k.db, v.id, "cut")!.attempt).toBe(1);
    expect(k.transitions.filter((t) => t.card === "cut" && t.to === "rate_limited").length).toBe(2);
    expect(getCard(k.db, v.id, "cut")!.rate_limit_wait_ms).toBeGreaterThan(0);
  });

  it("goes needs_owner when the waits would pass the cap", async () => {
    const k = kit({ settings: { rate_limit_wait_cap_ms: 1000 } });
    k.script.rateLimits.cut = { count: 1, resetsInMs: 60_000 };
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "cut", "needs_owner");
    expect(k.transitions.some((t) => t.card === "cut" && t.from === "rate_limited" && t.to === "needs_owner")).toBe(true);
  });
});

describe("worker timeouts (runCli time limit and idle watchdog)", () => {
  it("fails the attempt, retries it, and counts the killed call in the attempt's usage and the order's budget", async () => {
    const k = kit({ settings: { budget: { order_alarm_calls: 2, order_cap_calls: 60, video_alarm_calls: 100 } } });
    // preflight is the order's first card and makes one work call: the killed call is the order's call 1.
    k.script.workerTimeouts.preflight = 1;
    const usage: number[] = [];
    const alarms: number[] = [];
    k.events.subscribe((e) => {
      if (e.type === "attempt.usage" && e.card === "preflight") usage.push(e.order_calls);
      if (e.type === "budget.alarm") alarms.push(e.calls);
    });
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "preflight", "done");
    const attempts = all<{ status: string; usage_json: string }>(k.db, "SELECT status, usage_json FROM attempts WHERE video_id = ? AND card = 'preflight' ORDER BY started_at", v.id);
    expect(attempts.map((a) => a.status)).toEqual(["failed", "passed"]);
    expect(JSON.parse(attempts[0]!.usage_json).calls).toBe(1);
    expect(k.transitions.some((t) => t.card === "preflight" && t.to === "failed" && t.trigger === "run_error")).toBe(true);
    expect(usage).toEqual([1, 2]);
    expect(alarms[0]).toBe(2);
  });
});

describe("call budget (C11, 4.5.9)", () => {
  it("alarms at order_alarm_calls and ends needs_owner at order_cap_calls", async () => {
    const k = kit({ settings: { budget: { order_alarm_calls: 3, order_cap_calls: 5, video_alarm_calls: 4 } } });
    const alarms: number[] = [];
    k.events.subscribe((e) => {
      if (e.type === "budget.alarm") alarms.push(e.threshold);
    });
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitFor("a card needs_owner", () => CARD_NAMES.some((c) => stateOf(k, v.id, c) === "needs_owner"));
    await settle(k);
    const order = getOrder(k.db, (await k.engine.videoView(v.id)).current_order_id)!;
    expect(order.calls).toBe(5);
    expect(alarms).toEqual([3, 4]);
  });
});

describe("held (C5, owner decision 2026-11-14)", () => {
  it("holds upload/listing/shorts on an open privacy blocker until the owner says yes", async () => {
    const k = kit();
    k.script.blockers.review = [{ scope: "privacy", rule: "privacy.face", role: "review.media_verdict" }];
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "review", "done");
    k.engine.draftGateAction(v.id, { action: "confirm" });
    await waitState(k, v.id, "upload", "held");
    expect(k.publishing.count("videos.insert")).toBe(0);
    const [b] = k.engine.openBlockers(v.id);
    expect(b).toMatchObject({ card: "review", status: "pending", blocker: { scope: "privacy" } });
    // WS5a records the decision; the engine only reads blocker_decisions.
    k.db
      .prepare("INSERT INTO blocker_decisions (id, blocker_id, video_id, sha256, decision, created_at) VALUES (?, ?, ?, ?, 'yes', ?)")
      .run("bd_1", b!.blocker.id, v.id, b!.blocker.target.sha256, new Date().toISOString());
    k.engine.kick();
    await waitState(k, v.id, "listing", "done");
    expect(k.publishing.count("videos.insert")).toBe(1);
  });
});
