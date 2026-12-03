// One "latest decision" rule (@studio/contracts compareDecisions): the engine (open blockers, owner_decided) and the
// publishing guard (blocker status) read the same blocker_decisions rows and agree on a same-millisecond yes/no.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { HardBlocker } from "@studio/contracts";
import { computeOpenBlockers, decisionRows, latestDecisions, openDb } from "@studio/engine";
import { BlockerDecisions } from "@studio/publishing";

const root = mkdtempSync(join(tmpdir(), "studio-decision-tie-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const VIDEO = "vid_01JCZ0000000000000000000AB";
const SHA = "a".repeat(64);
const blocker = { id: "hb_tie", scope: "privacy", rule: "privacy.face", target: { role: "review.media_verdict", sha256: SHA } } as unknown as HardBlocker;

describe("same-millisecond decisions", () => {
  it("engine and publishing pick the same latest row: the one written last, not the greater id", () => {
    const db = openDb(join(root, "studio.db"));
    try {
      const at = "2026-11-15T00:00:00.000Z";
      db.prepare("INSERT INTO videos (id, status, source_path, created_at, updated_at) VALUES (?, 'producing', 'x.mov', ?, ?)").run(VIDEO, at, at);
      const insert = db.prepare("INSERT INTO blocker_decisions (id, blocker_id, video_id, decision, note, sha256, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)");
      const publishing = new BlockerDecisions(db, { emit: () => {} } as never);
      const engineSays = () => {
        const latest = latestDecisions(decisionRows(db, VIDEO)).get(`${blocker.id}|${SHA}`)!.decision;
        const open = computeOpenBlockers(new Map([["review", [blocker]]]), decisionRows(db, VIDEO));
        return { latest, open: open.length };
      };
      // "no" with the greater id first, then "yes" with the smaller id in the same millisecond: yes is the latest.
      insert.run("bd_ZZZ", blocker.id, VIDEO, "no", SHA, at);
      insert.run("bd_AAA", blocker.id, VIDEO, "yes", SHA, at);
      expect(publishing.latest(blocker.id, SHA)).toBe("yes");
      expect(engineSays()).toEqual({ latest: "yes", open: 0 });
      // And back to no, again in the same millisecond with a smaller id.
      insert.run("bd_000", blocker.id, VIDEO, "no", SHA, at);
      expect(publishing.latest(blocker.id, SHA)).toBe("no");
      expect(engineSays()).toEqual({ latest: "no", open: 1 });
      expect(publishing.history(blocker.id).map((d) => d.id)).toEqual(["bd_ZZZ", "bd_AAA", "bd_000"]);
    } finally {
      db.close();
    }
  });
});
