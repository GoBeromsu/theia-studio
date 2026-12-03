// The owner's note on a "no" decision travels with the blocker (change 021): from the card board's open blockers and
// from the blocker.decided event, so the blockers screen shows why the card stays needs_owner.
import { describe, expect, it } from "vitest";
import type { OpenBlocker, SseEvent } from "@studio/contracts";
import { applyBlockerEvent, fromOpenBlocker } from "./model.ts";

const SHA = "a".repeat(64);
const blocker = {
  id: `hb_${"b".repeat(64)}`,
  scope: "policy",
  rule: "policy.music_claim",
  target: { role: "video.final", sha256: SHA },
  detail: "background music may be claimed",
} as OpenBlocker["blocker"];

describe("blocker notes", () => {
  it("keeps the note of a no from the open blockers, and none on a pending one", () => {
    expect(fromOpenBlocker("review", { blocker, status: "no", note: "replace the music first" })).toMatchObject({ status: "no", note: "replace the music first" });
    expect(fromOpenBlocker("review", { blocker, status: "pending" }).note).toBeUndefined();
  });

  it("takes the decision and its note from blocker.decided", () => {
    const list = [fromOpenBlocker("review", { blocker, status: "pending" })];
    const event = { type: "blocker.decided", video_id: "vid_1", at: "2026-11-14T00:00:00.000Z", seq: 1, blocker_id: blocker.id, scope: "policy", target: blocker.target, decision: "no", note: "not licensed" } as unknown as SseEvent;
    expect(applyBlockerEvent(list, "vid_1", event)[0]).toMatchObject({ status: "no", note: "not licensed" });
  });
});
