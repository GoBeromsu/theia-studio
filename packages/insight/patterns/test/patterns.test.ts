// Title-pattern rules: at least MIN_SUPPORT outliers, at least half of them, and more common than among the rest.
import { describe, expect, it } from "vitest";
import type { ScoredRefVideo } from "../data.ts";
import { titlePatterns } from "../patterns.ts";
import { stableId, terms } from "../text.ts";

let n = 0;
const v = (title: string, outlier: boolean): ScoredRefVideo => {
  n++;
  const yt = `vid${String(n).padStart(8, "0")}`;
  return { ref_video_id: `rv_${n}`, youtube_video_id: yt, channel_id: "ch_a", title, published_at: "2026-11-01T00:00:00Z", duration_ms: 600_000, score: outlier ? 5 : 1, views: 1, outlier };
};

describe("title patterns", () => {
  it("needs two outliers before reporting anything", () => {
    expect(titlePatterns([v("7 tips", true), v("plain", false)])).toEqual([]);
  });

  it("reports a feature only when it is more common among outliers than among the other videos", () => {
    const out = titlePatterns([v("7 tips?", true), v("9 ways?", true), v("3 days", false), v("4 nights", false), v("5 more?", false)]);
    expect(out.map((p) => p.key)).toEqual(["question", "length"]); // numbers: 100% vs 100% -> not a pattern
    const question = out[0]!;
    expect(question.summary).toBe("2 of 2 outlier videos (100%) have a question in the title vs 33% of 3 other scored videos.");
    expect(question.evidence.map((e) => [e.metric, e.value])).toEqual([
      ["outlier_score", 5],
      ["outlier_score", 5],
    ]);
    expect(question.id).toBe(stableId("pat", "title:question"));
  });

  it("drops stopwords and plain numbers from topic terms and keeps Korean words", () => {
    expect(terms("Why your iPhone 17 camera looks BAD (fix it)")).toEqual(["iphone", "camera", "looks", "bad", "fix"]);
    expect(terms("아이폰 카메라 설정 진짜 꿀팁 5가지")).toEqual(["아이폰", "카메라", "설정", "꿀팁", "5가지"]);
  });
});
