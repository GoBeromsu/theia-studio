// Every C5 transition of contracts/state-machine.json, driven through the engine (not just the table), plus the
// table guard itself and C5 restart recovery in-process.
import { afterAll, describe, expect, it } from "vitest";
import type { CardState } from "@studio/contracts";
import { CARD_NAMES } from "../src/manifest.ts";
import { TRANSITIONS, assertTransition, findTransition, transitionKey, type Trigger } from "../src/state-machine.ts";
import { getCard, getDraftGate } from "../src/store.ts";
import { createTestKit, type TestKit } from "../src/testing/index.ts";
import { settle, stateOf, toAwaitingApproval, waitFor, waitState } from "./helpers.ts";

const seen = new Set<string>();
const kits: TestKit[] = [];
function kit(...args: Parameters<typeof createTestKit>): TestKit {
  const k = createTestKit(...args);
  kits.push(k);
  return k;
}
function record(k: TestKit): void {
  for (const t of k.transitions) seen.add(transitionKey(t.from, t.to, t.trigger));
}
afterAll(async () => {
  for (const k of kits) {
    await k.engine.stop();
    k.db.close();
  }
});

/** A row of the table is covered when the engine took it from at least one of its from states. */
const ROWS = TRANSITIONS.map((t) => ({ label: `[${t.from.join(",")}] -> ${t.to} (${t.trigger})`, keys: t.from.map((f) => transitionKey(f as CardState, t.to as CardState, t.trigger as Trigger)) }));

describe("C5 table guard", () => {
  it("accepts exactly the listed transitions and respects only_cards", () => {
    for (const t of TRANSITIONS) {
      for (const from of t.from) {
        for (const card of CARD_NAMES) {
          const ok = !t.only_cards || t.only_cards.includes(card);
          expect(Boolean(findTransition(card, from as CardState, t.to as CardState, t.trigger as Trigger)), `${card} ${from}->${t.to}`).toBe(ok);
        }
      }
    }
    expect(() => assertTransition("cut", "blocked", "done", "verified")).toThrow(/illegal C5 transition/);
    expect(() => assertTransition("render", "ready", "held", "hold")).toThrow(/illegal/);
    expect(() => assertTransition("cut", "done", "running", "scheduled")).toThrow(/illegal/);
  });
});

describe("C5 transitions driven by the engine", () => {
  it("happy path, verification failures, run errors, attempts exhausted", async () => {
    const k = kit();
    k.script.verifyFailures.thumbnail = 3;
    k.script.runErrors.metadata = 1;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "thumbnail", "needs_owner");
    await waitState(k, v.id, "metadata", "done");
    // needs_owner -> stale (reordered) -> ready
    k.engine.reorder(getCard(k.db, v.id, "thumbnail")!.id, { note: "try again" });
    await waitState(k, v.id, "review", "done");
    record(k);
  });

  it("rate limits: wait and cap", async () => {
    const k = kit({ settings: { rate_limit_wait_cap_ms: 1000 } });
    k.script.rateLimits.cut = { count: 1, resetsInMs: 20 };
    k.script.rateLimits.captions = { count: 1, resetsInMs: 60_000 };
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "captions", "needs_owner");
    record(k);
  });

  it("input_changed, held/release and reorder_discarded", async () => {
    const k = kit();
    await k.engine.start();
    const id = await toAwaitingApproval(k);
    k.engine.reorder(getCard(k.db, id, "audio")!.id, { note: "louder" });
    await waitState(k, id, "upload", "held");
    const c = k.publishing.confirmations[0]!;
    k.publishing.resolve(c.id, "declined");
    await waitState(k, id, "upload", "done");
    await settle(k);
    k.engine.reorder(getCard(k.db, id, "audio")!.id, { note: "louder still" });
    await waitState(k, id, "upload", "held");
    k.publishing.resolve(k.publishing.confirmations[1]!.id, "accepted");
    await waitFor("listing re-ran", () => stateOf(k, id, "listing") === "done" && stateOf(k, id, "upload") === "done");
    record(k);
  });

  it("restart recovery: running without .done marker -> ready; with marker -> verifying", async () => {
    // 1) Crash while cut is running (no marker): the restarted engine reruns it.
    let release!: () => void;
    const a = kit();
    a.script.gates.cut = new Promise<void>((r) => (release = r));
    await a.engine.start();
    const v = await a.engine.createVideo(a.order());
    await waitState(a, v.id, "cut", "running");
    const stopping = a.engine.stop();
    release();
    await stopping;
    const b = kit({ root: a.root });
    await b.engine.start();
    await waitState(b, v.id, "cut", "done");
    expect(b.transitions.some((t) => t.card === "cut" && t.from === "running" && t.to === "ready" && t.trigger === "restart_recovery")).toBe(true);
    record(b);

    // 2) Crash after transcript's run wrote its .done marker but before the row update: resumes verification.
    const c = kit({ crashOn: (t) => t.card === "audio" && t.to === "verifying" && t.trigger === "run_finished" });
    await c.engine.start();
    const w = await c.engine.createVideo(c.order());
    await waitFor("audio crashed after marker", () => stateOf(c, w.id, "audio") === "running" && c.transitions.some((t) => t.card === "cut" && t.to === "done"));
    await settle(c);
    expect(stateOf(c, w.id, "audio")).toBe("running");
    await c.engine.stop();
    const d = kit({ root: c.root });
    await d.engine.start();
    await waitState(d, w.id, "audio", "done");
    expect(d.transitions.some((t) => t.card === "audio" && t.from === "running" && t.to === "verifying" && t.trigger === "restart_recovery")).toBe(true);
    expect(getCard(d.db, w.id, "audio")!.attempt).toBe(1);
    // the draft gate timer survives a restart
    await waitState(d, w.id, "review", "done");
    expect(getDraftGate(d.db, w.id)!.state).toBe("counting");
    record(d);
  });

  it("owner_decided (change 021): yes on every blocker of a needs_owner card gives one more attempt that gets the decisions; a no or a pending blocker does not", async () => {
    const k = kit();
    k.script.blockers.review = [
      { scope: "privacy", rule: "privacy.face", role: "review.media_verdict" },
      { scope: "policy", rule: "policy.music_claim", role: "review.media_verdict" },
    ];
    k.script.machineFailures.review = 4;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "review", "needs_owner");
    await settle(k);
    const reviewAttempts = () => (k.db.prepare("SELECT count(*) AS n FROM attempts WHERE video_id = ? AND card = 'review'").get(v.id) as { n: number }).n;
    const [face, music] = k.engine.openBlockers(v.id).map((b) => b.blocker);
    expect([face?.rule, music?.rule]).toEqual(["privacy.face", "policy.music_claim"]);
    let n = 0;
    const decide = async (b: NonNullable<typeof face>, decision: "yes" | "no", note: string | null = null) => {
      await new Promise((r) => setTimeout(r, 2));
      k.db
        .prepare("INSERT INTO blocker_decisions (id, blocker_id, video_id, sha256, decision, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(`bd_t${++n}`, b.id, v.id, b.target.sha256, decision, note, new Date().toISOString());
      k.engine.kick();
    };
    // One yes and one pending, then one no: the card stays where it is and no attempt starts.
    await decide(face!, "yes");
    await settle(k);
    await decide(music!, "no", "the track is licensed? no, replace it");
    await settle(k);
    expect(stateOf(k, v.id, "review")).toBe("needs_owner");
    expect(reviewAttempts()).toBe(3);
    expect(k.engine.openBlockers(v.id)).toMatchObject([{ status: "no", blocker: { id: music!.id } }]);
    // The owner changes the no to yes: the last open blocker is decided, so one more attempt runs (attempt 3 again,
    // the last the cap allows). The scripted 4th machine failure fails it: back to needs_owner, and no loop.
    await decide(music!, "yes");
    await waitFor("decision attempt", () => reviewAttempts() === 4);
    await waitState(k, v.id, "review", "needs_owner");
    await settle(k);
    expect(reviewAttempts()).toBe(4);
    expect(getCard(k.db, v.id, "review")!.attempt).toBe(3);
    const decisionRun = k.contexts.filter((c) => c.card === "review").at(-1)!;
    expect(decisionRun.attempt).toBe(3);
    expect(decisionRun.decisions.map((d) => [d.card, d.blocker.rule, d.decision])).toEqual([
      ["review", "privacy.face", "yes"],
      ["review", "policy.music_claim", "yes"],
    ]);
    expect(k.transitions.filter((t) => t.card === "review" && t.trigger === "owner_decided")).toHaveLength(1);
    // A later yes (a new decision row) gives one more attempt; this one passes and the video goes on.
    await decide(face!, "yes");
    await waitState(k, v.id, "review", "done");
    expect(k.engine.openBlockers(v.id)).toEqual([]);
    record(k);
  });

  it("owner_decided never revives a card on a discarded order", async () => {
    const k = kit();
    k.script.blockers.review = [{ scope: "privacy", rule: "privacy.face", role: "review.media_verdict" }];
    k.script.machineFailures.review = 6;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "review", "needs_owner");
    await settle(k);
    const attempts = () => (k.db.prepare("SELECT count(*) AS n FROM attempts WHERE video_id = ? AND card = 'review'").get(v.id) as { n: number }).n;
    // A reorder of review (order B) fails the same way, then order B is discarded (restoreOrder): review has no passed
    // attempt to go back to, so it stays needs_owner on the discarded order; the initial order's attempt is its latest.
    k.engine.reorder(getCard(k.db, v.id, "review")!.id, { note: "again" });
    await waitFor("reorder attempts", () => attempts() === 6);
    await waitState(k, v.id, "review", "needs_owner");
    await settle(k);
    const orderB = getCard(k.db, v.id, "review")!.order_id!;
    k.engine.restoreOrder(orderB);
    await settle(k);
    const orderStatus = () => (k.db.prepare("SELECT status FROM orders WHERE id = ?").get(orderB) as { status: string }).status;
    expect(orderStatus()).toBe("discarded");
    expect(getCard(k.db, v.id, "review")).toMatchObject({ state: "needs_owner", order_id: orderB });
    const [face] = k.engine.openBlockers(v.id).map((b) => b.blocker);
    expect(face?.rule).toBe("privacy.face");
    await new Promise((r) => setTimeout(r, 2));
    k.db
      .prepare("INSERT INTO blocker_decisions (id, blocker_id, video_id, sha256, decision, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("bd_disc1", face!.id, v.id, face!.target.sha256, "yes", null, new Date().toISOString());
    k.engine.kick();
    await settle(k);
    expect(stateOf(k, v.id, "review")).toBe("needs_owner");
    expect(attempts()).toBe(6);
    expect(orderStatus()).toBe("discarded");
    expect(k.transitions.filter((t) => t.card === "review" && t.trigger === "owner_decided")).toHaveLength(0);
  });

  it("owner_retry (change 022): a card that used up its attempts on failed checks gets one more attempt when the owner asks", async () => {
    const k = kit();
    k.script.verifyFailures.thumbnail = 4;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "thumbnail", "needs_owner");
    await settle(k);
    const card = getCard(k.db, v.id, "thumbnail")!;
    const attempts = () => (k.db.prepare("SELECT count(*) AS n FROM attempts WHERE video_id = ? AND card = 'thumbnail'").get(v.id) as { n: number }).n;
    const view = (await k.engine.board(v.id)).cards.find((c) => c.card === "thumbnail")!;
    expect(view.failed_checks?.length).toBeGreaterThan(0);
    expect((await k.engine.board(v.id)).cards.find((c) => c.card === "cut")!.failed_checks).toBeUndefined();
    await expect(k.engine.retryCard("card_missing")).rejects.toMatchObject({ status: 404 });
    await expect(k.engine.retryCard(getCard(k.db, v.id, "cut")!.id)).rejects.toMatchObject({ status: 409, code: "card_not_needs_owner" });
    // The 4th scripted failure fails the extra attempt: back to needs_owner on attempt 3, no loop.
    expect((await k.engine.retryCard(card.id)).state).toBe("ready");
    await waitFor("retry attempt", () => attempts() === 4);
    await waitState(k, v.id, "thumbnail", "needs_owner");
    await settle(k);
    expect(attempts()).toBe(4);
    expect(getCard(k.db, v.id, "thumbnail")!.attempt).toBe(3);
    // Asked again, it passes and the video goes on.
    await k.engine.retryCard(card.id);
    await waitState(k, v.id, "thumbnail", "done");
    expect(k.transitions.filter((t) => t.card === "thumbnail" && t.trigger === "owner_retry")).toHaveLength(2);
    record(k);
  });

  it("owner_retry is refused on a spent order budget or a discarded order, and failed_checks reads only the current order", async () => {
    const k = kit();
    k.script.verifyFailures.thumbnail = 3;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "thumbnail", "needs_owner");
    await settle(k);
    const card = getCard(k.db, v.id, "thumbnail")!;
    const setOrder = (sql: string) => k.db.prepare(`UPDATE orders SET ${sql} WHERE id = ?`).run(card.order_id);
    setOrder("calls = 60");
    await expect(k.engine.retryCard(card.id)).rejects.toMatchObject({ status: 409, code: "order_budget_exhausted" });
    setOrder("calls = 0, status = 'discarded'");
    await expect(k.engine.retryCard(card.id)).rejects.toMatchObject({ status: 409, code: "card_order_discarded" });
    // Attempts of another order of the card do not show up as this order's failed checks.
    // Last step on purpose: it breaks the attempts -> orders reference.
    k.db.exec("PRAGMA foreign_keys = OFF");
    k.db.prepare("UPDATE attempts SET order_id = 'ord_other' WHERE card_id = ?").run(card.id);
    expect((await k.engine.board(v.id)).cards.find((c) => c.card === "thumbnail")!.failed_checks).toEqual([]);
  });

  it("owner_retry is refused while the card has an open blocker", async () => {
    const k = kit();
    k.script.blockers.review = [{ scope: "privacy", rule: "privacy.face", role: "review.media_verdict" }];
    k.script.machineFailures.review = 4;
    await k.engine.start();
    const v = await k.engine.createVideo(k.order());
    await waitState(k, v.id, "review", "needs_owner");
    await settle(k);
    await expect(k.engine.retryCard(getCard(k.db, v.id, "review")!.id)).rejects.toMatchObject({ status: 409, code: "card_has_open_blockers" });
  });

  it("covers every transition of contracts/state-machine.json", () => {
    const missing = ROWS.filter((r) => !r.keys.some((key) => seen.has(key))).map((r) => r.label);
    expect(ROWS).toHaveLength(21);
    expect(missing).toEqual([]);
  });
});
