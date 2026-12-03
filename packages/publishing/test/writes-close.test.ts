// Writer.close and Writer.settle (used by `pnpm ic3` before its after snapshot): a closed writer refuses new writes
// before any publish_actions row or request; settle waits for the writes already running, bounded.
import type { InsertVideoMeta } from "@studio/contracts";
import { CHUNK_QUANTUM } from "@studio/youtube/google/write";
import { describe, expect, it } from "vitest";
import { WritesClosedError } from "../src/index.ts";
import { makeHarness, tmpFile, VIDEO } from "./harness.ts";

const meta: InsertVideoMeta = { title: "제목", description: "설명", tags: ["a"], categoryId: "22", defaultLanguage: "ko", madeForKids: false };
const actionRows = (h: ReturnType<typeof makeHarness>) => (h.db.prepare("SELECT kind, status FROM publish_actions").all() as { kind: string; status: string }[]);

describe("Writer.close and settle", () => {
  it("settle waits for an upload in flight at close; a later write is refused with no row and no request", async () => {
    const h = makeHarness();
    const path = tmpFile(h.dataDir, "final.mp4", Buffer.alloc(CHUNK_QUANTUM + 7, 1));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let opened!: () => void;
    const sessionOpened = new Promise<void>((r) => (opened = r));
    const upload = h.pub.port(VIDEO, "upload").write.insertVideoPrivate(path, meta, "", {
      resumableUri: null,
      onSession: async () => {
        opened();
        await gate;
      },
    });
    await sessionOpened;
    h.pub.writer.close("test");
    const settling = h.pub.writer.settle(60_000);
    setTimeout(release, 20);
    const r = await settling;
    expect(r.settled).toEqual([`insert_video ${VIDEO}`]);
    expect(r.unsettled).toEqual([]);
    const id = await upload;
    expect(actionRows(h)).toEqual([{ kind: "insert_video", status: "done" }]);
    expect(h.api.uploads.includes(id)).toBe(true);

    const requests = h.api.log.length;
    await expect(h.pub.port(VIDEO, "listing").write.updateListing(id, { title: "t", description: "d", tags: [], localizations: {} })).rejects.toBeInstanceOf(WritesClosedError);
    await expect(h.pub.writer.revertToPrivate(VIDEO, id, "x")).rejects.toThrow("writes are closed: test");
    expect(actionRows(h)).toHaveLength(1);
    expect(h.api.log.length).toBe(requests);
  });

  it("settle gives up after its limit and names the write still running", async () => {
    const h = makeHarness();
    const path = tmpFile(h.dataDir, "final.mp4", Buffer.alloc(CHUNK_QUANTUM + 7, 1));
    let opened!: () => void;
    const sessionOpened = new Promise<void>((r) => (opened = r));
    void h.pub.port(VIDEO, "upload").write.insertVideoPrivate(path, meta, "", { resumableUri: null, onSession: () => (opened(), new Promise<void>(() => {})) });
    await sessionOpened;
    h.pub.writer.close("test");
    const r = await h.pub.writer.settle(30);
    expect(r).toMatchObject({ settled: [], unsettled: [`insert_video ${VIDEO}`] });
    expect(r.waitedMs).toBeGreaterThanOrEqual(25);
  });

  it("settle with nothing in flight returns at once", async () => {
    const h = makeHarness();
    expect(await h.pub.writer.settle(60_000)).toMatchObject({ settled: [], unsettled: [] });
  });
});
