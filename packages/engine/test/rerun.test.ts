// AC7 property test: on a published video, every re-order and selection change re-runs exactly the cards of the
// plan 4.5 rule 3 table (computed by the engine through input digests and early cutoff, not looked up), asks for
// delete_reupload exactly on the rows that say so, and the 6 non-reorderable cards answer 409.
import { afterAll, describe, expect, it } from "vitest";
import type { CardName, Selection, SelectionSlotPattern } from "@studio/contracts";
import { HttpError } from "../src/errors.ts";
import { all } from "../src/db.ts";
import { predictRerun } from "../src/rerun.ts";
import { getCard } from "../src/store.ts";
import { createTestKit, type TestKit } from "../src/testing/index.ts";
import { settle, toAwaitingApproval, waitFor, waitState } from "./helpers.ts";

const ALL: CardName[] = ["preflight", "cut", "transcript", "audio", "captions", "motion", "thumbnail", "metadata", "assemble", "review", "render", "upload", "listing", "shorts", "publish", "wrapup"];
const AFTER_ASSEMBLE: CardName[] = ["assemble", "review", "render", "upload", "listing", "shorts", "publish"];
type Row = { label: string; trigger: { kind: "reorder"; card: CardName } | { kind: "selection"; slots: SelectionSlotPattern[] }; reruns: CardName[]; deleteReupload: boolean };
// Plan 4.5 rule 3 (12 rows); wrapup re-runs after publish whenever it had already run.
const TABLE: Row[] = [
  { label: "cut", trigger: { kind: "reorder", card: "cut" }, reruns: ALL.filter((c) => c !== "preflight"), deleteReupload: true },
  { label: "transcript", trigger: { kind: "reorder", card: "transcript" }, reruns: ["transcript", "captions", "motion", "thumbnail", "metadata", "assemble", "review", "render", "upload", "listing", "shorts", "publish"], deleteReupload: true },
  { label: "audio", trigger: { kind: "reorder", card: "audio" }, reruns: ["audio", ...AFTER_ASSEMBLE], deleteReupload: true },
  { label: "captions", trigger: { kind: "reorder", card: "captions" }, reruns: ["captions", ...AFTER_ASSEMBLE], deleteReupload: true },
  { label: "motion", trigger: { kind: "reorder", card: "motion" }, reruns: ["motion", ...AFTER_ASSEMBLE], deleteReupload: true },
  { label: "metadata", trigger: { kind: "reorder", card: "metadata" }, reruns: ["metadata", "review", "listing", "shorts", "publish"], deleteReupload: false },
  { label: "thumbnail", trigger: { kind: "reorder", card: "thumbnail" }, reruns: ["thumbnail", "review", "listing", "publish"], deleteReupload: false },
  { label: "review", trigger: { kind: "reorder", card: "review" }, reruns: ["review", "render", "listing", "publish"], deleteReupload: false },
  { label: "shorts", trigger: { kind: "reorder", card: "shorts" }, reruns: ["shorts", "publish"], deleteReupload: true },
  { label: "wrapup", trigger: { kind: "reorder", card: "wrapup" }, reruns: ["wrapup"], deleteReupload: false },
  { label: "caption style / motion pick", trigger: { kind: "selection", slots: ["captions.style", "motion.seg.*"] }, reruns: AFTER_ASSEMBLE, deleteReupload: true },
  { label: "title / thumbnail pick", trigger: { kind: "selection", slots: ["meta.title", "thumbnail.pick"] }, reruns: ["listing", "publish"], deleteReupload: false },
];
const NON_REORDERABLE: CardName[] = ["preflight", "assemble", "render", "upload", "listing", "publish"];
const PICK: Record<SelectionSlotPattern, Selection> = {
  "captions.style": { slot: "captions.style", value: "cs_2" },
  "motion.seg.*": { slot: "motion.seg.1", value: "mc_1_b" },
  "meta.title": { slot: "meta.title", value: "mt_2" },
  "thumbnail.pick": { slot: "thumbnail.pick", value: "th_2" },
};
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();

const kits: TestKit[] = [];
afterAll(async () => {
  for (const k of kits) {
    await k.engine.stop();
    k.db.close();
  }
});

async function published(): Promise<{ k: TestKit; id: string }> {
  const k = createTestKit();
  kits.push(k);
  await k.engine.start();
  const id = await toAwaitingApproval(k);
  await k.publishing.approve(id);
  k.engine.kick();
  await waitState(k, id, "wrapup", "done");
  await settle(k);
  return { k, id };
}

/** Drives the change to the end: accepts the delete_reupload if asked, approves the new bundle if publish waits. */
async function finish(k: TestKit, id: string): Promise<void> {
  for (let round = 0; round < 3; round++) {
    await settle(k);
    const pending = k.publishing.confirmations.filter((c) => c.videoId === id && c.status === "pending");
    for (const c of pending) k.publishing.resolve(c.id, "accepted");
    await settle(k);
    if ((await k.engine.approvalGate(id)) === "ready") {
      await k.publishing.approve(id);
      k.engine.kick();
    }
    await settle(k);
  }
  await waitFor("wrapup done again", () => getCard(k.db, id, "wrapup")!.state === "done");
  await settle(k);
}

describe("AC7: re-run sets of the 4.5.3 table, computed by the engine", () => {
  for (const row of TABLE) {
    const triggers = row.trigger.kind === "reorder" ? [{ kind: "reorder" as const, card: row.trigger.card }] : row.trigger.slots.map((slot) => ({ kind: "selection" as const, slot }));
    for (const trigger of triggers) {
      const label = trigger.kind === "reorder" ? trigger.card : trigger.slot;
      it(`row "${row.label}" (${label})`, async () => {
        const { k, id } = await published();
        const before = new Set(all<{ id: string }>(k.db, "SELECT id FROM attempts WHERE video_id = ?", id).map((r) => r.id));
        const inserts = k.publishing.count("videos.insert");
        if (trigger.kind === "reorder") k.engine.reorder(getCard(k.db, id, trigger.card)!.id, { note: `owner asks again: ${label}` });
        else k.engine.putSelections(id, [PICK[trigger.slot]]);
        await finish(k, id);
        const rerun = all<{ id: string; card: CardName }>(k.db, "SELECT id, card FROM attempts WHERE video_id = ?", id)
          .filter((a) => !before.has(a.id))
          .map((a) => a.card);
        const expected = row.reruns.includes("publish") ? [...row.reruns, "wrapup"] : row.reruns;
        expect(sorted(rerun)).toEqual(sorted(expected));
        expect(sorted(rerun)).toEqual(sorted(predictRerun(trigger).cards));
        const asked = k.publishing.confirmations.filter((c) => c.videoId === id && c.kind === "delete_reupload");
        expect(asked.length).toBe(row.deleteReupload ? 1 : 0);
        if (row.deleteReupload) {
          const stored = all<{ order_id: string; status: string }>(k.db, "SELECT order_id, status FROM confirmations WHERE id = ?", asked[0]!.id)[0]!;
          expect(stored.order_id).toBeTruthy();
          expect(stored.status).toBe("accepted");
          const runs = k.contexts.filter((ctx) => (ctx.card === "upload" || ctx.card === "shorts") && ctx.confirmation);
          expect(runs.length).toBeGreaterThan(0);
          for (const ctx of runs) expect(ctx.confirmation).toMatchObject({ confirmationId: asked[0]!.id });
        }
        expect(k.publishing.count("videos.insert") - inserts).toBe(rerun.includes("upload") ? 1 : 0);
      });
    }
  }

  it("the 6 non-reorderable cards answer 409 and segments outside motion answer 400", async () => {
    const { k, id } = await published();
    for (const card of NON_REORDERABLE) {
      const err = (() => {
        try {
          k.engine.reorder(getCard(k.db, id, card)!.id, { note: "x" });
        } catch (e) {
          return e;
        }
        return null;
      })();
      expect(err, card).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(409);
      expect(() => predictRerun({ kind: "reorder", card })).toThrow(HttpError);
    }
    expect(() => k.engine.reorder(getCard(k.db, id, "captions")!.id, { segments: [1] })).toThrow(expect.objectContaining({ status: 400 }));
    const order = k.engine.reorder(getCard(k.db, id, "motion")!.id, { segments: [1] });
    expect(order.segments).toEqual([1]);
  });

  it("shorts waits for render to re-run after a captions re-order, so it runs (and uploads) once", async () => {
    const { k, id } = await published();
    const seen = k.contexts.length;
    k.engine.reorder(getCard(k.db, id, "captions")!.id, { note: "fix the first caption" });
    await finish(k, id);
    const runs = k.contexts.slice(seen).map((ctx) => ctx.card);
    expect(runs.filter((c) => c === "shorts")).toHaveLength(1);
    expect(runs.indexOf("shorts")).toBeGreaterThan(runs.indexOf("render"));
  });
});
