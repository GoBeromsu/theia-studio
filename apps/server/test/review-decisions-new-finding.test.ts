// Change 021 end to end (decisions-studio.ts), fake worker script review-decision-new-finding: review fails 3 times on
// two hard blockers (needs_owner); the owner answers both yes, but the attempt with the decisions reports a new
// finding. Review passes, the new blocker is pending and holds upload, listing and shorts: no YouTube write.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reviewNeedsOwner, studio, until, type Studio } from "./decisions-studio.ts";

let s: Studio;

beforeAll(async () => {
  s = await studio("review-decision-new-finding");
  await reviewNeedsOwner(s);
}, 300_000);

afterAll(async () => {
  await s?.close();
});

describe("a new finding after the owner's decisions still blocks (change 021)", { timeout: 240_000 }, () => {
  it("upload, listing and shorts are held on the new blocker", async () => {
    expect(s.reviewAttempts()).toBe(3);
    for (const b of (await s.card("review")).open_blockers) await s.decide(b.blocker.id, "yes");
    await until("review done", async () => (await s.card("review")).state === "done");
    await until("upload held", async () => (await s.card("upload")).state === "held");
    await s.settle();
    expect(s.reviewAttempts()).toBe(4);
    expect((await s.card("review")).open_blockers.map((b) => [b.blocker.rule, b.status])).toEqual([["privacy.plate", "pending"]]);
    for (const name of ["listing", "shorts"]) expect(["held", "blocked"]).toContain((await s.card(name)).state);
    expect(await s.status()).not.toBe("awaiting_approval");
    expect(s.rt.db.prepare("SELECT count(*) AS n FROM publish_actions WHERE video_id = ?").get(s.videoId)).toEqual({ n: 0 });
  });
});
