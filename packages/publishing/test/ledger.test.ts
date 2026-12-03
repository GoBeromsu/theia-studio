import { describe, expect, it } from "vitest";
import { makeHarness, seedReady, VIDEO } from "./harness.ts";

describe("insight quota ledger port", () => {
  it("inserts an approved comment while private, records 50 units and confirms its id through readback", async () => {
    const h = makeHarness();
    seedReady(h);
    const id = h.api.addVideo({});
    const port = h.pub.port(VIDEO, "publish");
    expect(port.studio(async () => { throw new Error("unused"); })).toBeNull();
    await expect(port.requireApproved(VIDEO, "insert_comment")).rejects.toThrow();
    expect(h.api.count("commentThreads.insert")).toBe(0);
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    const token = await port.requireApproved(VIDEO, "insert_comment");
    const commentId = await port.write.insertComment(id, "approved text", token);
    expect((await port.read.listOwnerComments(id)).find((c) => c.id === commentId)?.text).toBe("approved text");
    const action = h.db.prepare("SELECT id, kind, status, readback_json FROM publish_actions WHERE kind = 'insert_comment'").get() as { id: string; kind: string; status: string; readback_json: string };
    expect(action).toMatchObject({ kind: "insert_comment", status: "done" });
    expect(JSON.parse(action.readback_json)).toMatchObject({ id: commentId, text: "approved text" });
    expect(h.db.prepare("SELECT method, units FROM quota_ledger WHERE publish_action_id = ? ORDER BY rowid").all(action.id)).toEqual([
      { method: "commentThreads.insert", units: 50 }, { method: "commentThreads.list", units: 1 },
    ]);
  });
  it("records unbound requests on Pacific days and filters units", () => {
    const h = makeHarness();
    const ledger = h.pub.ledger;
    ledger.record({ api: "data", method: "videos.list", units: 2, purpose: "insight" }, new Date("2026-07-01T06:59:59Z"));
    ledger.record({ api: "data", method: "search.list", units: 3, purpose: "discover" }, new Date("2026-07-01T07:00:00Z"));
    ledger.record({ api: "analytics", method: "reports.query", units: 4, purpose: "insight" }, new Date("2026-07-01T07:00:01Z"));
    expect(ledger.unitsOn("2026-06-30")).toBe(2);
    expect(ledger.unitsOn("2026-07-01")).toBe(7);
    expect(ledger.unitsOn("2026-07-01", { purpose: "discover" })).toBe(3);
    expect(ledger.unitsOn("2026-07-01", { method: "reports.query", purpose: "insight" })).toBe(4);
    expect(ledger.unitsOn("2026-07-01", { method: "search.list", purpose: "insight" })).toBe(0);
    expect(ledger.unitsOn("2026-07-02")).toBe(0);
    expect(h.db.prepare("SELECT publish_action_id FROM quota_ledger").all()).toEqual([{ publish_action_id: null }, { publish_action_id: null }, { publish_action_id: null }]);
  });
});
