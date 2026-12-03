// Channel input parsing, the /shorts/<id> probe (S5) and the metered read's unit accounting.
import { describe, expect, it } from "vitest";
import { parseChannelRef } from "../src/channel-ref.ts";
import { meteredRead } from "../src/quota.ts";
import { httpShortsProbe, isShort } from "../src/shorts.ts";
import { channel, NOW, openDb, sqliteLedger, video } from "./helpers.ts";
import { makeFake } from "./helpers.ts";

describe("channel input", () => {
  it("accepts channel URLs, @handles and UC ids", () => {
    const uc = "UCabcdefghijklmnopqrstuv";
    expect(parseChannelRef(uc)).toEqual({ id: uc });
    expect(parseChannelRef(`https://www.youtube.com/channel/${uc}/videos`)).toEqual({ id: uc });
    expect(parseChannelRef("youtube.com/@SomeOne")).toEqual({ handle: "@SomeOne" });
    expect(parseChannelRef("https://m.youtube.com/@한국채널")).toEqual({ handle: "@한국채널" });
    expect(parseChannelRef("@handle.name")).toEqual({ handle: "@handle.name" });
    expect(parseChannelRef("https://vimeo.com/@x")).toBeNull();
    expect(parseChannelRef("https://www.youtube.com/watch?v=abc")).toBeNull();
  });
});

describe("shorts probe", () => {
  it("treats 200 as a Short and a redirect to /watch as a regular video", async () => {
    const seen: { url: string; method: string; redirect: string }[] = [];
    const answers: Record<string, [number, string | null]> = {
      short0000aa: [200, null],
      long0000aaa: [303, "https://www.youtube.com/watch?v=long0000aaa"],
      consent0aaa: [302, "https://consent.youtube.com/m?continue=x"],
      gone000aaaa: [404, null],
    };
    const probe = httpShortsProbe(async (url, init) => {
      seen.push({ url, method: init.method, redirect: init.redirect });
      const [status, location] = answers[url.split("/").at(-1) as string] as [number, string | null];
      return { status, headers: { get: (name: string) => (name === "location" ? location : null) } };
    });
    await expect(probe.isShortsUrl("consent0aaa")).rejects.toThrow(/302 to https:\/\/consent/);
    expect(await probe.isShortsUrl("short0000aa")).toBe(true);
    expect(await probe.isShortsUrl("long0000aaa")).toBe(false);
    await expect(probe.isShortsUrl("gone000aaaa")).rejects.toThrow(/HTTP 404/);
    expect(seen.find((s) => s.url.endsWith("short0000aa"))).toEqual({ url: "https://www.youtube.com/shorts/short0000aa", method: "HEAD", redirect: "manual" });
  });

  it("probes only videos of at most 180 s", async () => {
    const calls: string[] = [];
    const probe = { isShortsUrl: async (id: string) => (calls.push(id), true) };
    expect(await isShort({ id: "a", durationMs: 180_001 }, probe, 180_000)).toBe(false);
    expect(await isShort({ id: "b", durationMs: 180_000 }, probe, 180_000)).toBe(true);
    expect(calls).toEqual(["b"]);
  });
});

describe("metered read", () => {
  it("splits videos.list into 50-id requests and records each request once", async () => {
    const db = openDb();
    const ch = channel("m");
    const many = Array.from({ length: 120 }, (_, i) => video(ch.id, `m${i}`, 10, 1));
    const fake = makeFake({ channels: [ch], uploads: { [ch.uploadsPlaylistId]: many } });
    const ledger = sqliteLedger(db);
    const read = meteredRead(fake, ledger, "insight", () => NOW);
    expect((await read.getVideos(many.map((v) => v.id))).length).toBe(120);
    await read.searchChannels("q", 5);
    expect(fake.requestsOf("videos.list").length).toBe(3);
    expect(ledger.unitsOn("2026-11-13", { method: "videos.list" })).toBe(3); // NOW is 2026-11-13 in Pacific time
    expect(ledger.unitsOn("2026-11-13", { method: "search.list", purpose: "insight" })).toBe(1);
    expect(ledger.unitsOn("2026-11-14")).toBe(0);
    db.close();
  });
});
