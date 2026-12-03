import type { InsertVideoMeta } from "@studio/contracts";
import { CHUNK_QUANTUM } from "@studio/youtube/google/write";
import { describe, expect, it, vi } from "vitest";
import type { PrivacyAlarm } from "../src/index.ts";
import { ledgerMethods, makeHarness, seedReady, tmpFile, VIDEO, type Harness } from "./harness.ts";

const meta: InsertVideoMeta = { title: "제목", description: "", tags: [], categoryId: "22", defaultLanguage: "ko", madeForKids: false };

async function upload(h: Harness, name: string): Promise<string> {
  const f = tmpFile(h.dataDir, name, Buffer.alloc(CHUNK_QUANTUM + 10, 2));
  return h.pub.port(VIDEO, "upload").write.insertVideoPrivate(f, meta, "", { resumableUri: null, onSession: async () => {} });
}

describe("privacy_watch (4.5 rule 7)", () => {
  it("reverts an app upload that went public without approval, records the row and raises an alarm", async () => {
    const alarms: PrivacyAlarm[] = [];
    const h = makeHarness({ onPrivacyAlarm: (a) => alarms.push(a) });
    const watched = await upload(h, "a.mp4");
    const untouched = await upload(h, "b.mp4");
    const foreign = h.api.addVideo({ privacyStatus: "public" }); // not uploaded by the app: not watched
    h.api.setPrivacyOutOfBand(watched, "public");

    const obs = await h.pub.privacyWatch.checkOnce();
    expect(obs.sort((a, b) => a.youtubeVideoId.localeCompare(b.youtubeVideoId))).toEqual(
      [
        { youtubeVideoId: watched, videoId: VIDEO, observed: "public", approvedPublic: false, action: "reverted" },
        { youtubeVideoId: untouched, videoId: VIDEO, observed: "private", approvedPublic: false, action: "none" },
      ].sort((a, b) => a.youtubeVideoId.localeCompare(b.youtubeVideoId)),
    );
    expect(h.api.videos.get(watched)?.status?.privacyStatus).toBe("private");
    expect(h.api.videos.get(foreign)?.status?.privacyStatus).toBe("public");
    expect(alarms).toMatchObject([{ youtubeVideoId: watched, action: "reverted", observed: "public" }]);
    expect(h.db.prepare("SELECT action, approved_public FROM privacy_watch ORDER BY action").all()).toEqual([
      { action: "none", approved_public: 0 },
      { action: "reverted", approved_public: 0 },
    ]);
    expect(h.db.prepare("SELECT status FROM publish_actions WHERE kind = 'revert_to_private'").all()).toEqual([{ status: "done" }]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM quota_ledger WHERE purpose = 'privacy_watch'").get()).toEqual({ n: 1 });
    expect(ledgerMethods(h)).toEqual(h.api.log.map((r) => r.method));
  });

  it("leaves an approved public video alone", async () => {
    const h = makeHarness();
    seedReady(h);
    const id = await upload(h, "a.mp4");
    await h.pub.guard.recordApproval(VIDEO, await h.pub.guard.currentDigest(VIDEO));
    const port = h.pub.port(VIDEO, "publish");
    await port.write.setPrivacy(id, "public", await port.requireApproved(VIDEO, "set_privacy"));
    const obs = await h.pub.privacyWatch.checkOnce();
    expect(obs).toEqual([{ youtubeVideoId: id, videoId: VIDEO, observed: "public", approvedPublic: true, action: "none" }]);
    expect(h.api.videos.get(id)?.status?.privacyStatus).toBe("public");
  });

  it("runs every 15 minutes by default", async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness();
      const spy = vi.spyOn(h.pub.privacyWatch, "checkOnce").mockResolvedValue([]);
      const stop = h.pub.startPrivacyWatch();
      expect(spy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(spy).toHaveBeenCalledTimes(2);
      stop();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

