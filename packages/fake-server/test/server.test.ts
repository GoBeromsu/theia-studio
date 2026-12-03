import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalBundle, CardBoard, SseEvent } from "@studio/contracts";
import { validatorFor, validatorForRef } from "@studio/workers-fake";
import { ROUTES, startFakeServer, type FakeServer } from "../src/server.ts";
import { REPO_ROOT, loadWorld, scriptNames } from "../src/world.ts";

let fake: FakeServer;
beforeAll(async () => {
  fake = await startFakeServer();
});
afterAll(async () => fake.close());
beforeEach(() => fake.reset());

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fake.url}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (res.headers.get("content-type")?.includes("application/json") ? await res.json() : await res.arrayBuffer()) as any };
};
const world = loadWorld();
const [V1, V2, V3] = world.videos.map((v) => v.id) as [string, string, string];
const motionCard = world.boards[V1]!.cards.find((c) => c.card === "motion")!.id;
const pendingBlocker = world.blockers.find((b) => b.video_id === V1)!.view.blocker.id;
const mcBlocker = world.blockers.find((b) => b.view.status === "machine_check")!.view.blocker.id;
const alpha = world.insight.channels[0]!;
const unregistered = Object.values(world.insight.catalog).find((e) => !world.insight.channels.some((c) => c.id === e.channel.id))!;

/** One successful call per C7 route, in routes.json order. */
const SUCCESS: Record<string, { path: string; body?: unknown }> = {
  "GET /videos": { path: "/videos" },
  "POST /videos": { path: "/videos", body: { source_path: "media/fixture-60s.mp4", title_hint: "new", settings: world.settings.default_order_settings } },
  "GET /videos/:id": { path: `/videos/${V1}` },
  "GET /videos/:id/files/*": { path: `/videos/${V1}/files/${world.bundles[V1]!.final_video.path}` },
  "GET /videos/:id/confirmations": { path: `/videos/${V1}/confirmations` },
  "GET /videos/:id/cards": { path: `/videos/${V1}/cards` },
  "POST /cards/:id/reorder": { path: `/cards/${motionCard}/reorder`, body: { note: "other motion", segments: [2] } },
  "POST /cards/:id/retry": { path: `/cards/${motionCard}/retry` },
  "GET /videos/:id/selections": { path: `/videos/${V1}/selections` },
  "PUT /videos/:id/selections": { path: `/videos/${V1}/selections`, body: { selections: [{ slot: "captions.style", value: "cs_bold" }] } },
  "GET /videos/:id/owner-edits": { path: `/videos/${V2}/owner-edits` },
  "POST /videos/:id/owner-edits": { path: `/videos/${V2}/owner-edits`, body: { kind: "rerequest", target_id: "seg_3" } },
  "GET /videos/:id/draft-gate": { path: `/videos/${V2}/draft-gate` },
  "POST /videos/:id/draft-gate": { path: `/videos/${V2}/draft-gate`, body: { action: "extend", extend_ms: 600000 } },
  "GET /videos/:id/candidates": { path: `/videos/${V1}/candidates?slot=motion.seg.*` },
  "GET /settings": { path: "/settings" },
  "PUT /settings": { path: "/settings", body: { transcribe_language: "en", budget: { order_alarm_calls: 20 } } },
  "GET /videos/:id/approval": { path: `/videos/${V1}/approval` },
  "POST /videos/:id/approval": { path: `/videos/${V1}/approval`, body: { digest: world.bundles[V1]!.digest } },
  "GET /confirmations/:id": { path: `/confirmations/${world.confirmations[0]!.id}` },
  "POST /confirmations/:id": { path: `/confirmations/${world.confirmations[0]!.id}`, body: { result: "accepted" } },
  "POST /blockers/:id/decision": { path: `/blockers/${pendingBlocker}/decision`, body: { decision: "yes", note: "fine" } },
  "GET /insight/channels": { path: "/insight/channels" },
  "POST /insight/channels": { path: "/insight/channels", body: { channel: `https://www.youtube.com/${unregistered.channel.handle}` } },
  "GET /insight/channels/:id/outliers": { path: `/insight/channels/${alpha.id}/outliers` },
  "GET /insight/patterns": { path: "/insight/patterns" },
  "GET /insight/my-videos": { path: "/insight/my-videos" },
  "POST /insight/my-videos/refresh": { path: "/insight/my-videos/refresh" },
  "POST /insight/channels/:id/refresh": { path: `/insight/channels/${alpha.id}/refresh` },
  "PUT /insight/my-videos/:youtube_video_id/manual-ctr": { path: `/insight/my-videos/${world.insight.my_videos[0]!.youtube_video_id}/manual-ctr`, body: { ctr: 0.04, impressions: 1200 } },
  "GET /insight/topic-suggestions": { path: "/insight/topic-suggestions" },
  "POST /insight/suggestions/refresh": { path: "/insight/suggestions/refresh" },
  "GET /insight/style-suggestions": { path: "/insight/style-suggestions" },
  "POST /insight/discover": { path: "/insight/discover", body: { query: "video editing workflow", dry_run: true } },
  "GET /insight/channel-suggestions": { path: "/insight/channel-suggestions" },
  "POST /insight/channel-suggestions/:id/register": { path: `/insight/channel-suggestions/${world.insight.channel_suggestions[0]!.id}/register` },
  "GET /insight/folders": { path: "/insight/folders" },
  "POST /insight/folders": { path: "/insight/folders", body: { name: "Thumbnails" } },
  "POST /insight/folders/:id/items": { path: `/insight/folders/${world.insight.folders[0]!.id}/items`, body: { kind: "channel", ref_id: alpha.id } },
  "DELETE /insight/folders/:id/items": { path: `/insight/folders/${world.insight.folders[0]!.id}/items`, body: { kind: "my_video", ref_id: "mineVid0003" } },
  "GET /insight/jobs/:id": { path: `/insight/jobs/${world.insight.jobs[0]!.id}` },
};

/** SSE reader over fetch: collects parsed events until `count` arrive. */
async function readEvents(query: string, count: number, headers: Record<string, string> = {}): Promise<{ id: string; event: string; data: SseEvent }[]> {
  const ac = new AbortController();
  const res = await fetch(`${fake.url}/events${query}`, { headers, signal: ac.signal });
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const reader = res.body!.getReader();
  const out: { id: string; event: string; data: SseEvent }[] = [];
  let buf = "";
  const timer = setTimeout(() => ac.abort(), 3000);
  try {
    while (out.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const f = Object.fromEntries(block.split("\n").filter((l) => !l.startsWith(":") && l.includes(": ")).map((l) => [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)]));
        if (f.data) out.push({ id: f.id!, event: f.event!, data: JSON.parse(f.data) as SseEvent });
      }
    }
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return out;
}

describe("fake server REST (C7)", () => {
  it("has a successful call for every route in contracts/routes.json", () => {
    expect(Object.keys(SUCCESS).sort()).toEqual(ROUTES.map((r) => `${r.method} ${r.path}`).sort());
  });

  for (const r of ROUTES) {
    const key = `${r.method} ${r.path}`;
    it(`${key} answers 200 with a valid ${r.response.split("/").pop()}`, async () => {
      if (key === "POST /videos/:id/approval") for (const b of world.blockers.filter((x) => x.video_id === V1)) expect((await call("POST", `/blockers/${b.view.blocker.id}/decision`, { decision: "yes" })).status).toBe(200);
      if (key === "POST /videos/:id/approval") await new Promise((r) => setTimeout(r, 20));
      if (key === "POST /cards/:id/retry") expect((await call("POST", "/__fake/emit", { type: "card.state", video_id: V1, at: new Date().toISOString(), card: "motion", from: "failed", to: "needs_owner", attempt: 3 })).status).toBe(200);
      const s = SUCCESS[key]!;
      const res = await call(r.method, s.path, s.body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      if (r.response === "file") {
        expect(res.body.byteLength).toBeGreaterThan(0);
        return;
      }
      const v = validatorForRef(r.response);
      expect(v(res.body), JSON.stringify(v.errors)).toBe(true);
    });
  }

  it("answers documented errors with a valid ApiError", async () => {
    const apiError = validatorForRef("api/engine.schema.json#/$defs/ApiError");
    const preflight = world.boards[V1]!.cards.find((c) => c.card === "preflight")!.id;
    const cut = world.boards[V1]!.cards.find((c) => c.card === "cut")!.id;
    const cases: [string, string, unknown, number][] = [
      ["GET", "/videos/vid_01JW0B99999999999999999999", undefined, 404],
      ["POST", "/videos", { source_path: "" }, 400],
      ["POST", "/videos", { source_path: "/tmp/missing.mov", settings: world.settings.default_order_settings }, 404],
      ["POST", `/cards/${preflight}/reorder`, {}, 409],
      ["POST", `/cards/${cut}/reorder`, { segments: [1] }, 400],
      ["POST", "/cards/card_01JW0B99999999999999999999/reorder", {}, 404],
      ["POST", `/cards/${cut}/retry`, undefined, 409],
      ["POST", "/cards/card_01JW0B99999999999999999999/retry", undefined, 404],
      ["PUT", `/videos/${V1}/selections`, { selections: [{ slot: "thumbnail.pick", value: "th_z" }] }, 409],
      ["POST", `/videos/${V1}/owner-edits`, { kind: "restore", target_id: "rm_99" }, 404],
      ["POST", `/videos/${V1}/draft-gate`, { action: "hold" }, 409],
      ["GET", `/videos/${V2}/approval`, undefined, 409],
      ["POST", `/videos/${V1}/approval`, { digest: world.bundles[V1]!.digest }, 409],
      ["POST", `/blockers/${mcBlocker}/decision`, { decision: "yes" }, 409],
      ["POST", `/blockers/${pendingBlocker}/decision`, { decision: "maybe" }, 400],
      ["POST", "/blockers/hb_0000000000000000000000000000000000000000000000000000000000000000/decision", { decision: "yes" }, 404],
      ["POST", "/insight/channels", { channel: `https://www.youtube.com/${alpha.handle}` }, 409],
      ["POST", "/insight/channels", { channel: "@nobody-here" }, 404],
      ["POST", "/insight/discover", { query: "x", seed_channel_ids: [], dry_run: false, extra: 1 }, 400],
      ["GET", "/insight/jobs/job_01JW0B99999999999999999999", undefined, 404],
      ["GET", "/nope", undefined, 404],
      ["DELETE", "/videos", undefined, 405],
    ];
    for (const [method, path, body, status] of cases) {
      const res = await call(method, path, body);
      expect(res.status, `${method} ${path} ${JSON.stringify(res.body)}`).toBe(status);
      expect(apiError(res.body), `${method} ${path}`).toBe(true);
    }
    expect(fake.schemaFailures).toEqual([]);
  });

  it("deciding both V1 blockers yes opens the approval gate; the discover quota is enforced", async () => {
    for (const b of world.blockers.filter((x) => x.video_id === V1)) await call("POST", `/blockers/${b.view.blocker.id}/decision`, { decision: "yes" });
    await new Promise((r) => setTimeout(r, 20));
    const bundle = (await call("GET", `/videos/${V1}/approval`)).body as ApprovalBundle;
    expect(bundle.gate).toBe("ready");
    expect(bundle.blockers.every((b) => b.status === "yes" && b.decisions.length === 1)).toBe(true);
    const board = (await call("GET", `/videos/${V1}/cards`)).body as CardBoard;
    expect(board.cards.flatMap((c) => c.open_blockers)).toEqual([]);
    expect(board.gates).toContainEqual({ gate: "approval", state: "ready" });
    await call("PUT", "/settings", { discover_daily_quota_units: 50 });
    expect((await call("POST", "/insight/discover", { query: "youtube automation", dry_run: true })).status).toBe(409);
  });

  it("the V3 approval bundle stays locked by its machine_check blocker", async () => {
    const bundle = (await call("GET", `/videos/${V3}/approval`)).body as ApprovalBundle;
    expect(bundle.gate).toBe("locked");
    expect(bundle.blockers.map((b) => b.status)).toEqual(["machine_check"]);
  });

  it("sends permissive CORS headers and answers preflight", async () => {
    const res = await fetch(`${fake.url}/videos`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("streams fixture media with bounded, suffix and open ranges and rejects invalid paths/ranges", async () => {
    const path = `/videos/${V1}/files/${world.bundles[V1]!.final_video.path}`;
    const full = await fetch(`${fake.url}${path}`);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    const bytes = Buffer.from(await full.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(32);
    for (const [range, start, end] of [["bytes=0-31", 0, 31], ["bytes=-10", bytes.length - 10, bytes.length - 1], ["bytes=32-", 32, bytes.length - 1]] as const) {
      const response = await fetch(`${fake.url}${path}`, { headers: { range } });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/${bytes.length}`);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(start, end + 1));
    }
    for (const range of ["bytes=99999999-", "bytes=4-2", "bytes=-0", "bytes=", "bytes=0-1,4-5"]) {
      const response = await fetch(`${fake.url}${path}`, { headers: { range } });
      expect(response.status, range).toBe(416);
      expect(response.headers.get("content-range")).toBe(`bytes */${bytes.length}`);
    }
    expect((await call("GET", `/videos/${V1}/files/missing.mp4`)).status).toBe(404);
    expect((await call("GET", `/videos/${V1}/files/cards%2F..%2Fsecret`)).status).toBe(400);
    expect((await call("GET", `/videos/${V1}/files/%2Fetc%2Fpasswd`)).status).toBe(400);
    const thumb = await fetch(`${fake.url}/videos/${V1}/files/${world.bundles[V1]!.thumbnails[0]!.path}`);
    // The role fixture is a STUDIO_TOOLS=fixture placeholder: it is served as a decodable PNG coloured by it.
    expect(thumb.headers.get("content-type")).toBe("image/png");
    const png = Buffer.from(await thumb.arrayBuffer());
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const other = Buffer.from(await (await fetch(`${fake.url}/videos/${V1}/files/${world.bundles[V1]!.thumbnails[1]!.path}`)).arrayBuffer());
    expect(other.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(other.equals(png)).toBe(false);
  });

  it("filters persisted confirmations, stores manual CTR and removes only the matching folder item", async () => {
    const confirmation = world.confirmations[0]!;
    expect((await call("GET", `/videos/${V1}/confirmations?status=pending`)).body.confirmations).toContainEqual(confirmation);
    await call("POST", `/confirmations/${confirmation.id}`, { result: "accepted" });
    expect((await call("GET", `/videos/${V1}/confirmations?status=pending`)).body.confirmations).toEqual([]);
    expect((await call("GET", `/videos/${V1}/confirmations?status=accepted`)).body.confirmations[0].order_id).toBe(confirmation.order_id);
    expect((await call("GET", `/videos/${V1}/confirmations?status=unknown`)).status).toBe(400);
    const myVideo = world.insight.my_videos[0]!;
    const url = `/insight/my-videos/${myVideo.youtube_video_id}/manual-ctr`;
    expect((await call("PUT", url, { ctr: 1.01 })).status).toBe(400);
    expect((await call("PUT", url, { ctr: 0, impressions: 0 })).body).toMatchObject({ ctr: 0, ctr_source: "manual", impressions: 0, diagnosis_status: "insufficient_data" });
    expect((await call("GET", "/insight/my-videos")).body.videos.find((v: { youtube_video_id: string }) => v.youtube_video_id === myVideo.youtube_video_id).ctr).toBe(0);
    const folder = world.insight.folders[0]!;
    const removed = folder.items[0]!;
    const response = await call("DELETE", `/insight/folders/${folder.id}/items`, removed);
    expect(response.body.items).toEqual(folder.items.slice(1));
    expect((await call("DELETE", `/insight/folders/${folder.id}/items`, removed)).body.items).toEqual(folder.items.slice(1));
  });

  it("previews both search calls and quota units without consuming quota", async () => {
    const input = { query: "editing", seed_channel_ids: [], dry_run: true };
    const preview = await call("POST", "/insight/discover", input);
    const calls = world.settings.insight.discover.queries_per_run;
    expect(preview.body).toMatchObject({ job: null, quota: { estimated_search_calls: calls, estimated_units: calls * world.insight.discover.units.search } });
    expect((await call("POST", "/insight/discover", input)).body).toEqual(preview.body);
    const run = await call("POST", "/insight/discover", { ...input, dry_run: false });
    expect(run.body.quota.remaining_today).toBe(preview.body.quota.remaining_today - preview.body.quota.estimated_units);
  });
});

describe("fake server SSE (C7, 12 event types)", () => {
  const validate = validatorFor("SseEvent");
  const perType = Object.fromEntries(readdirSync(join(REPO_ROOT, "contracts/schemas/events")).map((f) => {
    const s = JSON.parse(readFileSync(join(REPO_ROOT, "contracts/schemas/events", f), "utf8")) as { $id: string; properties: { type: { const: string } } };
    return [s.properties.type.const, validatorForRef(`events/${f}`)];
  }));

  it("every scripted event of every script is a valid SseEvent and matches its own event schema", async () => {
    const types = new Set<string>();
    for (const name of scriptNames()) {
      fake.reset();
      const sent = (await call("POST", `/__fake/replay/${name}?speed=0`)).body.events as SseEvent[];
      expect(sent.length, name).toBeGreaterThan(0);
      for (const e of sent) {
        expect(validate(e), `${name}: ${JSON.stringify(validate.errors)}`).toBe(true);
        expect(perType[e.type]!(e), `${name} ${e.type}`).toBe(true);
        types.add(e.type);
      }
      expect(sent.map((e) => e.seq)).toEqual(sent.map((_, i) => i + 1));
    }
    expect([...types].sort()).toEqual(Object.keys(perType).sort());
    expect(Object.keys(perType)).toHaveLength(12);
  });

  it("streams events live with id = seq and event = type, filtered by video_id", async () => {
    const reading = readEvents(`?video_id=${V1}`, 2);
    await new Promise((r) => setTimeout(r, 50));
    await call("POST", "/__fake/replay/all-events?speed=0");
    const got = await reading;
    expect(got.every((g) => g.data.video_id === V1 && g.event === g.data.type && g.id === String(g.data.seq))).toBe(true);
    for (const g of got) expect(validate(g.data)).toBe(true);
  });

  it("replays the log after Last-Event-ID on reconnect", async () => {
    await call("POST", "/__fake/replay/insight-job?speed=0");
    const got = await readEvents("", 2, { "last-event-id": "1" });
    expect(got.map((g) => g.data.seq)).toEqual([2, 3]);
  });

  it("a replayed blocker.created can be decided; its machine_check twin locks approval and refuses decisions", async () => {
    const sent = (await call("POST", "/__fake/replay/blocker-created?speed=0")).body.events as SseEvent[];
    const [policy, mc] = sent as [Extract<SseEvent, { type: "blocker.created" }>, Extract<SseEvent, { type: "blocker.created" }>];
    const bundle = (await call("GET", `/videos/${V1}/approval`)).body as ApprovalBundle;
    expect(bundle.blockers.map((b) => b.blocker.id)).toEqual(expect.arrayContaining([policy.blocker_id, mc.blocker_id]));
    expect((await call("POST", `/blockers/${policy.blocker_id}/decision`, { decision: "no", note: "music stays out" })).status).toBe(200);
    expect((await call("POST", `/blockers/${mc.blocker_id}/decision`, { decision: "yes" })).status).toBe(409);
    await new Promise((r) => setTimeout(r, 20));
    const decided = fake.events.find((e) => e.type === "blocker.decided");
    expect(decided).toMatchObject({ blocker_id: policy.blocker_id, decision: "no", note: "music stays out" });
  });

  it("REST mutations emit their events (blocker.decided, gate.state, confirmation.resolved, card.state)", async () => {
    await call("POST", `/videos/${V2}/draft-gate`, { action: "confirm" });
    await call("POST", `/confirmations/${world.confirmations[0]!.id}`, { result: "declined" });
    await call("POST", `/cards/${motionCard}/reorder`, { segments: [1] });
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.events.map((e) => e.type)).toEqual(expect.arrayContaining(["gate.state", "confirmation.resolved", "card.state"]));
    for (const e of fake.events) expect(validate(e)).toBe(true);
  });

  it("rejects an invalid emitted event", async () => {
    const res = await call("POST", "/__fake/emit", { type: "card.state", video_id: V1, at: "2026-11-14T09:00:00Z", card: "nope", from: "ready", to: "done", attempt: 1 });
    expect(res.status).toBe(400);
  });
});

describe("fixtures", () => {
  it("world.json and the SSE scripts are up to date with the stub pipeline (pnpm --filter @studio/fake-server fixtures:world)", async () => {
    const { buildWorldFixtures } = await import("../scripts/build-world.ts");
    const { world: built, scripts } = await buildWorldFixtures();
    expect(built).toEqual(loadWorld());
    expect(Object.keys(scripts).sort()).toEqual(scriptNames());
    for (const [name, s] of Object.entries(scripts)) expect(s, name).toEqual(JSON.parse(readFileSync(join(REPO_ROOT, "contracts/fixtures/server/sse", `${name}.json`), "utf8")));
  }, 60_000);
});
