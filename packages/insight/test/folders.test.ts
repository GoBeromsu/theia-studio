// Folders (plan section 3): named folders of reference videos, channels and the owner's videos.
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { Folder, FolderList } from "@studio/contracts";
import insightRoutes from "../routes/index.ts";
import { assertSchema, channel, harness, video, ytVideoId, type Harness } from "./helpers.ts";

const ref = channel("fref");
const me = channel("fme");
let h: Harness;
afterEach(() => h?.db.close());

describe("folders", () => {
  it("creates folders and adds and removes reference videos, channels and my videos", async () => {
    h = harness({
      channels: [ref, me],
      mineChannelId: me.id,
      uploads: {
        [ref.uploadsPlaylistId]: Array.from({ length: 6 }, (_, i) => video(ref.id, `f${i}`, 10 + i, 100)),
        [me.uploadsPlaylistId]: [video(me.id, "mine0", 20, 100)],
      },
    });
    const { channel: ch } = await h.insight.registerChannel(ref.id);
    h.insight.refreshMyVideos();
    await h.insight.idle();
    const app = Fastify();
    await app.register(insightRoutes, { insight: h.insight, suggest: h.suggest });

    expect((await app.inject({ method: "POST", url: "/insight/folders", payload: { name: "" } })).statusCode).toBe(400);
    const created = assertSchema<Folder>("Folder", (await app.inject({ method: "POST", url: "/insight/folders", payload: { name: "Hooks to steal" } })).json());
    expect(created).toMatchObject({ name: "Hooks to steal", items: [] });

    const rv = h.insight.outliers(ch.id)[0];
    const add = (payload: object) => app.inject({ method: "POST", url: `/insight/folders/${created.id}/items`, payload });
    expect((await add({ kind: "ref_video", ref_id: rv?.id })).statusCode).toBe(200);
    expect((await add({ kind: "channel", ref_id: ch.id })).statusCode).toBe(200);
    expect((await add({ kind: "my_video", ref_id: ytVideoId("mine0") })).statusCode).toBe(200);
    expect((await add({ kind: "channel", ref_id: ch.id })).statusCode).toBe(200); // idempotent
    expect((await add({ kind: "ref_video", ref_id: "rv_missing" })).statusCode).toBe(404);
    expect((await add({ kind: "bogus", ref_id: "x" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/insight/folders/fld_00000000000000000000000000/items", payload: { kind: "channel", ref_id: ch.id } })).statusCode).toBe(404);

    const list = assertSchema<FolderList>("FolderList", (await app.inject({ method: "GET", url: "/insight/folders" })).json());
    expect(list.folders[0]?.items).toEqual([
      { kind: "ref_video", ref_id: rv?.id },
      { kind: "channel", ref_id: ch.id },
      { kind: "my_video", ref_id: ytVideoId("mine0") },
    ]);

    const removed = await app.inject({ method: "DELETE", url: `/insight/folders/${created.id}/items`, payload: { kind: "channel", ref_id: ch.id } });
    expect(removed.statusCode).toBe(200);
    const after = assertSchema<Folder>("Folder", removed.json());
    expect(after.items.map((i) => i.kind)).toEqual(["ref_video", "my_video"]);
    expect(() => h.insight.removeFolderItem(created.id, { kind: "channel", ref_id: ch.id })).toThrow(/not in folder/);
    await app.close();
  });
});
