import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeHarness, seedReady, VIDEO } from "./harness.ts";

it.each(["listing/yt.listing", "shorts/shorts.files", "shorts/shorts.meta"])("rejects invalid %s role files", async (role) => {
  const h = makeHarness();
  seedReady(h);
  writeFileSync(join(h.dataDir, VIDEO, "cards", `${role}.json`), JSON.stringify({ schema: "wrong" }));
  await expect(h.pub.bundles.current(VIDEO)).rejects.toThrow(/invalid .* role file/);
});

it("uses the latest passed output when a newer attempt failed", async () => {
  const h = makeHarness();
  seedReady(h);
  const before = await h.pub.bundles.current(VIDEO);
  h.db.prepare(`INSERT INTO attempts (id, card_id, video_id, card, order_id, attempt, status, input_digest, output_json, started_at)
    VALUES ('att_failed', 'card_listing', ?, 'listing', 'ord_1', 2, 'failed', 'x', NULL, '2027-01-01T00:00:00Z')`).run(VIDEO);
  h.db.prepare("UPDATE cards SET current_attempt_id = 'att_failed' WHERE id = 'card_listing'").run();
  expect((await h.pub.bundles.current(VIDEO)).digest).toBe(before.digest);
});
