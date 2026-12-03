// Change 021 end to end (decisions-studio.ts), fake worker script review-decision: the review card fails all 3
// attempts with two hard blockers and a major media row (needs_owner); the owner answers through
// POST /blockers/:id/decision, as the web UI does. One yes and one no: review stays needs_owner and no attempt starts.
// The no changed to yes: one more review attempt gets the decisions and passes, and the video goes on to a private
// upload, listing and shorts (awaiting_approval).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reviewNeedsOwner, studio, until, type Studio } from "./decisions-studio.ts";

let s: Studio;

beforeAll(async () => {
  s = await studio("review-decision");
  await reviewNeedsOwner(s);
}, 300_000);

afterAll(async () => {
  await s?.close();
});

describe("owner decisions resume a needs_owner review (change 021)", { timeout: 240_000 }, () => {
  it("review failed 3 times with the same two pending blockers", async () => {
    expect(s.reviewAttempts()).toBe(3);
    const review = await s.card("review");
    expect(review.open_blockers.map((b) => [b.blocker.rule, b.status]).sort()).toEqual([["policy.music_claim", "pending"], ["privacy.face", "pending"]]);
  });

  it("one answered no: review stays needs_owner, no attempt starts, the note is kept", async () => {
    const open = (await s.card("review")).open_blockers;
    const [first, second] = [open[0]!.blocker, open[1]!.blocker];
    await s.decide(first.id, "yes");
    await s.settle();
    expect((await s.card("review")).state).toBe("needs_owner");
    await s.decide(second.id, "no", "replace the music first");
    await s.settle();
    const review = await s.card("review");
    expect(review.state).toBe("needs_owner");
    expect(s.reviewAttempts()).toBe(3);
    expect(review.open_blockers.map((b) => [b.blocker.id, b.status])).toEqual([[second.id, "no"]]);
    expect(s.rt.db.prepare("SELECT decision, note FROM blocker_decisions WHERE blocker_id = ?").all(second.id)).toEqual([{ decision: "no", note: "replace the music first" }]);
    expect(await s.status()).toBe("producing");
  });

  it("both yes: review passes on the next attempt and the video reaches awaiting_approval", async () => {
    const no = (await s.card("review")).open_blockers[0]!.blocker;
    await s.decide(no.id, "yes", "licensed track");
    await until("awaiting_approval", async () => (await s.status()) === "awaiting_approval");
    expect(s.reviewAttempts()).toBe(4);
    expect(await s.card("review")).toMatchObject({ state: "done", attempt: 3, open_blockers: [] });
    for (const name of ["upload", "listing", "shorts"]) expect((await s.card(name)).state).toBe("done");
    // The passing attempt reports the same two blockers (same ids), both decided yes, so neither is open.
    const passed = s.rt.db.prepare("SELECT output_json FROM attempts WHERE video_id = ? AND card = 'review' AND status = 'passed'").get(s.videoId) as { output_json: string };
    const ids = (JSON.parse(passed.output_json) as { hard_blockers: { id: string }[] }).hard_blockers.map((b) => b.id);
    expect(ids).toHaveLength(2);
    expect(ids).toContain(no.id);
  });
});
