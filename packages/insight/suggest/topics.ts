// Topic suggestions (AC16 "주제 추천"): title terms shared by at least MIN_SUPPORT outlier videos, terms with the
// same videos merged into one topic, ranked by support then median outlier score. Click-through evidence follows S5:
// reference channels' CTR is not public, so their evidence is the outlier score; the owner's own CTR (Analytics or
// manual input, change 010) is linked when the owner has a video on the topic, and its absence is stated.
import { link, type EvidenceLink } from "../patterns/evidence.ts";
import type { MyVideo, ScoredRefVideo } from "../patterns/data.ts";
import { MIN_SUPPORT } from "../patterns/patterns.ts";
import { median, percent, round, stableId, terms } from "../patterns/text.ts";

export const MAX_TOPICS = 5;

export interface CtrEvidence {
  /** True when this topic links at least one CTR value of the owner's videos. */
  available: boolean;
  note: string;
}

export interface TopicEvidence {
  rank: number;
  basis: "outlier_title_terms";
  terms: string[];
  links: EvidenceLink[];
  ctr: CtrEvidence;
}

export interface TopicCandidate {
  id: string;
  topic: string;
  rationale: string;
  evidence: TopicEvidence;
}

export const CTR_NOTE = {
  reference: "Reference channels' CTR is not public; the outlier score (views / same-age median) stands in for it (S5).",
  mine: "Your CTR comes from YouTube Analytics or your manual input (change 010).",
  none: "No CTR for your videos on this topic: Analytics reports.query returns no impressions CTR (S5 section 4) and none was entered manually.",
} as const;

interface Group {
  terms: string[];
  videos: ScoredRefVideo[];
}

function groupsOf(outliers: ScoredRefVideo[]): Group[] {
  const byTerm = new Map<string, ScoredRefVideo[]>();
  for (const video of outliers) for (const term of terms(video.title)) byTerm.set(term, [...(byTerm.get(term) ?? []), video]);
  const byVideos = new Map<string, Group>();
  for (const [term, videos] of byTerm) {
    if (videos.length < MIN_SUPPORT) continue;
    const key = videos.map((v) => v.youtube_video_id).join(",");
    const group = byVideos.get(key) ?? { terms: [], videos };
    group.terms.push(term);
    byVideos.set(key, group);
  }
  const groups = [...byVideos.values()];
  for (const g of groups) {
    // Topic words in the order the top video's title says them.
    const order = terms((g.videos[0] as ScoredRefVideo).title);
    g.terms.sort((a, b) => order.indexOf(a) - order.indexOf(b) || a.localeCompare(b));
  }
  const medianScore = (g: Group) => median(g.videos.map((v) => v.score));
  return groups.sort(
    (a, b) => b.videos.length - a.videos.length || medianScore(b) - medianScore(a) || a.terms.join(" ").localeCompare(b.terms.join(" ")),
  );
}

function scores(videos: ScoredRefVideo[]): string {
  return videos.map((v) => round(v.score, 1).toFixed(1)).join(", ");
}

export function topicCandidates(scored: ScoredRefVideo[], mine: MyVideo[], ctrBaseline: number): TopicCandidate[] {
  const outliers = scored.filter((v) => v.outlier);
  const myMedianViews = mine.length > 0 ? median(mine.map((v) => v.views)) : null;
  return groupsOf(outliers)
    .slice(0, MAX_TOPICS)
    .map((group, i) => {
      const topic = group.terms.join(" ");
      const channels = new Set(group.videos.map((v) => v.channel_id)).size;
      const links = group.videos.map((v) => link(v.youtube_video_id, "outlier", "outlier_score", v.score));
      const covered = mine.filter((v) => terms(v.title).some((t) => group.terms.includes(t)));
      const withCtr = covered.filter((v) => v.ctr !== null);
      for (const v of covered) links.push(link(v.youtube_video_id, "mine", "views", v.views, myMedianViews === null ? {} : { baseline: myMedianViews }));
      for (const v of withCtr) links.push(link(v.youtube_video_id, "mine", "ctr", v.ctr as number, { baseline: ctrBaseline, source: v.ctr_source ?? "api" }));

      let mineText: string;
      if (covered.length === 0) mineText = " Not yet covered on your channel.";
      else if (withCtr.length > 0)
        mineText = ` Your ${covered.length} video(s) on it: CTR ${withCtr.map((v) => `${round((v.ctr as number) * 100, 1)}%`).join(", ")} vs the ${percent(ctrBaseline)} baseline.`;
      else mineText = ` Your ${covered.length} video(s) on it have no CTR yet (S5: enter it manually).`;

      const ctr: CtrEvidence =
        withCtr.length > 0 ? { available: true, note: `${CTR_NOTE.mine} ${CTR_NOTE.reference}` } : { available: false, note: `${CTR_NOTE.none} ${CTR_NOTE.reference}` };
      return {
        id: stableId("topic", topic),
        topic,
        rationale:
          `${group.videos.length} outlier videos across ${channels} channel(s) use "${topic}" ` +
          `(outlier scores ${scores(group.videos)}; median ${round(median(group.videos.map((v) => v.score)), 1).toFixed(1)}).${mineText}`,
        evidence: { rank: i + 1, basis: "outlier_title_terms", terms: group.terms, links, ctr },
      };
    });
}
