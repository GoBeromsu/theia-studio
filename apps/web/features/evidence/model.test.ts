import { describe, expect, it } from "vitest";
import type { MyVideoStats, RefVideo } from "@studio/contracts";
import { evidenceHref, evidenceLabel, findingRef, formatMetric, type EvidenceIndex } from "./model.ts";

const ref: RefVideo = {
  id: "ref_1",
  channel_id: "ch_1",
  youtube_video_id: "alphaVid004",
  title: "My whole editing workflow",
  published_at: "2026-10-01T00:00:00Z",
  thumbnail_url: "https://fake.youtube.local/thumb/alphaVid004/default.jpg",
  views: 1_200_000,
  age_bucket: "d31_90",
  score: 2.5,
  is_short: false,
  snapshot_at: "2026-11-14T08:00:00Z",
};
const finding = { id: "find_1", youtube_video_id: "mineVid0002", stage: "ctr" as const, slot: "thumbnail.text_length", value: 3, evidence: { metric: "impressionsClickThroughRate", value: 0.061, baseline: 0.08 }, created_at: "2026-11-14T08:00:00Z" };
const mine = { youtube_video_id: "mineVid0002", title: "Why my videos lose viewers at 30 seconds", findings: [finding] } as unknown as MyVideoStats;
const index: EvidenceIndex = { refVideos: new Map([["ref_1", { video: ref, channelTitle: "Alpha Edits" }]]), myVideos: new Map([["mineVid0002", mine]]) };

describe("evidence links", () => {
  it("names the reference video and its outlier score", () => {
    expect(evidenceLabel({ kind: "ref_video", id: "ref_1" }, index)).toEqual({ video: "My whole editing workflow (Alpha Edits)", metric: "아웃라이어 점수 2.5배 · 조회수 1,200,000" });
    expect(evidenceHref({ kind: "ref_video", id: "ref_1" })).toBe("/evidence/ref/ref_1?metric=score");
  });

  it("names the owner's video and the diagnosis metric against its baseline", () => {
    const r = findingRef(finding);
    expect(evidenceLabel(r, index)).toEqual({ video: "Why my videos lose viewers at 30 seconds", metric: "클릭률 6.1% (기준 8%)" });
    expect(evidenceHref(r)).toBe("/evidence/my/mineVid0002?metric=impressionsClickThroughRate");
    expect(evidenceLabel({ ...r, baseline: null } as typeof r, index)?.metric).toBe("클릭률 6.1%");
  });

  it("returns null for a video that is not in the index", () => {
    expect(evidenceLabel({ kind: "ref_video", id: "ref_unknown" }, index)).toBeNull();
    expect(evidenceLabel({ kind: "my_video", youtube_video_id: "nope", metric: "ctr", value: 0.1, baseline: 0.05 }, index)).toBeNull();
  });

  it("formats rates, percentages, scores and counts", () => {
    expect(formatMetric("ctr", 0.0812)).toBe("8.1%");
    expect(formatMetric("retention_30s", 0.5)).toBe("50%");
    expect(formatMetric("averageViewPercentage", 41.53)).toBe("41.5%");
    expect(formatMetric("score", 1.875)).toBe("1.875배");
    expect(formatMetric("impressions", 42000)).toBe("42,000");
    expect(formatMetric("ctr", null)).toBe("없음");
  });
});
