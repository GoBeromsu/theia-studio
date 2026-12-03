// AC30: discovery shows a cost preview, calls search.list only on an explicit run within the daily cap, excludes
// registered channels, carries evidence, and registers a candidate in one click. AC14: ledger equals call count.
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChannelRegistered, ChannelSuggestionList, DiscoverResult } from "@studio/contracts";
import insightRoutes from "../routes/index.ts";
import { DISCOVER_CAP_SETTING, deriveQueries } from "../src/discover.ts";
import { assertSchema, channel, harness, ledgerCounts, logCounts, setSetting, video, type Harness } from "./helpers.ts";

const A = channel("A", 120_000);
const E = channel("E", 90_000);
const B = channel("B", 150_000);
const D = channel("D", 20_000_000);
const F = channel("F", 3_000);
const G = channel("G", 110_000);

function uploads(ch: typeof A, views: number, outliers: { title: string; tags: string[] }[] = []) {
  const list = Array.from({ length: 12 }, (_, i) => video(ch.id, `${ch.title}-${i}`, 10 + i * 3, views));
  outliers.forEach((o, i) => list.push(video(ch.id, `${ch.title}-out${i}`, 12 + i, views * 10, 600_000, { title: o.title, tags: o.tags })));
  return list;
}

let h: Harness;
let app: FastifyInstance;

beforeEach(async () => {
  h = harness({
    channels: [A, E, B, D, F, G],
    uploads: {
      [A.uploadsPlaylistId]: uploads(A, 1000, [
        { title: "Sourdough bread starter guide", tags: ["sourdough", "baking"] },
        { title: "Sourdough bread scoring", tags: ["sourdough", "baking"] },
        { title: "Bread oven tips", tags: ["sourdough", "baking"] },
      ]),
      [E.uploadsPlaylistId]: uploads(E, 800),
      [B.uploadsPlaylistId]: uploads(B, 1200),
      [D.uploadsPlaylistId]: uploads(D, 2_000_000),
      [F.uploadsPlaylistId]: uploads(F, 40),
      [G.uploadsPlaylistId]: uploads(G, 900),
    },
    sections: { [A.id]: [{ id: "sec1", type: "multipleChannels", channelIds: [B.id, G.id, E.id] }] },
    search: { sourdough: [B, D], baking: [D, A], bread: [F] },
  });
  app = Fastify();
  await app.register(insightRoutes, { insight: h.insight, suggest: h.suggest });
  await h.insight.registerChannel(A.id);
  await h.insight.registerChannel(E.id);
  await h.insight.idle();
  setSetting(h.db, DISCOVER_CAP_SETTING, 100);
});

afterEach(async () => {
  await app.close();
  h.db.close();
});

const discover = (payload: object) => app.inject({ method: "POST", url: "/insight/discover", payload });
const suggestions = async () => assertSchema<ChannelSuggestionList>("ChannelSuggestionList", (await app.inject({ method: "GET", url: "/insight/channel-suggestions" })).json()).suggestions;

describe("channel discovery", () => {
  it("previews the cost without spending anything", async () => {
    const before = h.fake.requests.length;
    const res = await discover({ dry_run: true });
    expect(res.statusCode).toBe(200);
    expect(assertSchema<DiscoverResult>("DiscoverResult", res.json())).toEqual({ quota: { estimated_units: 38, estimated_search_calls: 3, remaining_today: 100 }, job: null });
    expect(h.fake.requests.length).toBe(before);
    expect((await discover({ dry_run: true, query: "sourdough" })).json().quota).toEqual({ estimated_units: 35, estimated_search_calls: 1, remaining_today: 100 });
    expect(await suggestions()).toEqual([]);
  });

  it("runs featured + search on the owner's press, excludes registered channels and attaches evidence", async () => {
    const from = h.fake.requests.length;
    const res = await discover({ dry_run: false });
    expect(res.statusCode).toBe(200);
    const result = assertSchema<DiscoverResult>("DiscoverResult", res.json());
    expect(result.quota).toEqual({ estimated_units: 38, estimated_search_calls: 3, remaining_today: 100 });
    expect(result.job?.kind).toBe("discover");
    await h.insight.idle();
    expect(h.insight.job(result.job?.id as string).status).toBe("done");

    expect(h.fake.requestsOf("search.list").length).toBe(3);
    expect(new Set(h.fake.requests.filter((r) => r.endpoint === "search.list").map((r) => r.args.q))).toEqual(new Set(["sourdough", "baking", "bread"]));
    expect(ledgerCounts(h.db, "discover")).toEqual(logCounts(h.fake, from));

    const list = await suggestions();
    const channels = new Set(list.map((s) => s.youtube_channel_id));
    expect(channels).toEqual(new Set([B.id, D.id, F.id, G.id])); // A and E are registered
    expect(list.every((s) => !s.registered)).toBe(true);
    const evidence = list.filter((s) => s.youtube_channel_id === B.id).map((s) => `${s.basis}:${s.basis_ref}`);
    const aRow = h.insight.listChannels().find((c) => c.youtube_channel_id === A.id);
    expect(new Set(evidence)).toEqual(new Set([`featured:${aRow?.id}`, "search:sourdough"]));
    expect(list.find((s) => s.youtube_channel_id === G.id)).toMatchObject({ basis: "featured", title: G.title });
    // B: two sources, same subscriber band and similar views as the seeds -> ranked first.
    expect(list[0]?.youtube_channel_id).toBe(B.id);
    const rank = (id: string) => list.find((s) => s.youtube_channel_id === id)?.rank_score as number;
    expect(rank(B.id)).toBeGreaterThan(rank(D.id));
    expect(rank(G.id)).toBeGreaterThan(rank(F.id));
  });

  it("respects the daily cap with 409 and counts every discover request", async () => {
    await discover({ dry_run: false });
    await h.insight.idle();
    const spent = Number((h.db.prepare("SELECT SUM(units) AS u FROM quota_ledger WHERE purpose = 'discover'").get() as {u: number}).u);
    expect(spent).toBeGreaterThan(3);
    expect((await discover({ dry_run: true })).json().quota).toEqual({ estimated_units: 38, estimated_search_calls: 3, remaining_today: 100 - spent });
    setSetting(h.db, DISCOVER_CAP_SETTING, spent + 37);
    const before = h.fake.requests.length;
    expect((await discover({ dry_run: false })).statusCode).toBe(409);
    expect(h.fake.requests.length).toBe(before);
  });

  it("registers a candidate in one click", async () => {
    await discover({ dry_run: false });
    await h.insight.idle();
    const b = (await suggestions()).find((s) => s.youtube_channel_id === B.id);
    const res = await app.inject({ method: "POST", url: `/insight/channel-suggestions/${b?.id}/register` });
    expect(res.statusCode).toBe(200);
    const registered = assertSchema<ChannelRegistered>("ChannelRegistered", res.json());
    expect(registered.channel).toMatchObject({ youtube_channel_id: B.id, source: "discovery" });
    await h.insight.idle();
    expect(h.insight.outliers(registered.channel.id).length).toBeGreaterThan(0);
    expect((await suggestions()).filter((s) => s.youtube_channel_id === B.id).every((s) => s.registered)).toBe(true);
    expect((await app.inject({ method: "POST", url: `/insight/channel-suggestions/${b?.id}/register` })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/insight/channel-suggestions/sug_00000000000000000000000000/register" })).statusCode).toBe(404);

    // A later discovery does not suggest B again (registered).
    await discover({ dry_run: false, query: "sourdough" });
    await h.insight.idle();
    expect((await suggestions()).filter((s) => s.youtube_channel_id === B.id && !s.registered)).toEqual([]);
  });

  it("does not overspend when concurrent jobs share a preview budget", async () => {
    setSetting(h.db, DISCOVER_CAP_SETTING, 38);
    await Promise.all([discover({ dry_run: false }), discover({ dry_run: false }), discover({ dry_run: false })]);
    await h.insight.idle();
    const spent = Number((h.db.prepare("SELECT SUM(units) AS u FROM quota_ledger WHERE purpose = 'discover'").get() as { u: number }).u);
    expect(spent).toBeGreaterThan(0);
    expect(spent).toBeLessThanOrEqual(38);
  });

  it("rejects bad bodies and unknown seeds with 400 and runs only featured without outliers or a query", async () => {
    expect((await discover({})).statusCode).toBe(400);
    expect((await discover({ dry_run: true, seed_channel_ids: ["ch_00000000000000000000000000"] })).statusCode).toBe(400);
    const e = h.insight.listChannels().find((c) => c.youtube_channel_id === E.id);
    const res = (await discover({ dry_run: false, seed_channel_ids: [e?.id] })).json();
    expect(res.quota.estimated_search_calls).toBe(0); // E has no outliers
    await h.insight.idle();
    expect(h.fake.requestsOf("search.list").length).toBe(0);
    expect(h.fake.requestsOf("channelSections.list").length).toBe(1);
  });
});

describe("query derivation", () => {
  it("prefers terms shared by the most outlier titles and tags", () => {
    const q = deriveQueries(
      [
        { title: "How to bake sourdough", tags: ["baking"] },
        { title: "Sourdough 101", tags: ["Baking", "bread"] },
        { title: "The best oven", tags: [] },
      ],
      2,
    );
    expect(q).toEqual(["baking", "sourdough"]); // both in 2 videos; ties go by first appearance, tags before title words
  });
});
