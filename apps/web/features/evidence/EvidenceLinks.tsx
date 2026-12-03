// Reusable evidence-link view (AC15): renders each EvidenceRef as a link that names the video and the number, and
// opens /evidence/ref/<id> or /evidence/my/<youtube id> with that metric highlighted. Insight suggestions, diagnoses
// and card screens (e.g. the captions picker) use it.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import type { InsightChannelList, MyVideoList, RefVideoList } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { evidenceHref, evidenceLabel, type EvidenceIndex, type EvidenceRef, type RefVideoEntry } from "./model.ts";

/** Reference videos of every registered channel and the owner's videos, read through C7 /insight/*. */
export function useEvidenceIndex(): { index: EvidenceIndex | null; error: string | null; reload: () => Promise<void> } {
  const [index, setIndex] = useState<EvidenceIndex | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const [{ channels }, { videos: mine }] = await Promise.all([api.get<InsightChannelList>("/insight/channels"), api.get<MyVideoList>("/insight/my-videos")]);
      const outliers = await Promise.all(channels.map((c) => api.get<RefVideoList>(`/insight/channels/${c.id}/outliers`)));
      const refVideos = new Map<string, RefVideoEntry>();
      channels.forEach((c, i) => {
        for (const video of outliers[i]!.videos) refVideos.set(video.id, { video, channelTitle: c.title });
      });
      setIndex({ refVideos, myVideos: new Map(mine.map((m) => [m.youtube_video_id, m])) });
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);
  useEffect(() => void reload(), [reload]);
  return { index, error, reload };
}

function refKey(ref: EvidenceRef): string {
  return ref.kind === "ref_video" ? `ref:${ref.id}` : `my:${ref.youtube_video_id}:${ref.metric}`;
}

function LinkList({ refs, index }: { refs: readonly EvidenceRef[]; index: EvidenceIndex }) {
  return (
    <ul className="evidence-links" data-testid="evidence-links">
      {refs.map((ref) => {
        const label = evidenceLabel(ref, index);
        const id = ref.kind === "ref_video" ? ref.id : ref.youtube_video_id;
        if (!label) {
          return (
            <li key={refKey(ref)} data-testid="evidence-missing" className="muted">
              근거 영상 <span className="mono">{id}</span>을 찾지 못했습니다 (등록되지 않은 채널)
            </li>
          );
        }
        return (
          <li key={refKey(ref)}>
            근거:{" "}
            <Link to={evidenceHref(ref)} data-testid="evidence-link" data-kind={ref.kind} data-target={id}>
              <span data-testid="evidence-link-video">{label.video}</span> · <span data-testid="evidence-link-metric">{label.metric}</span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** Evidence links; pass `index` when many lists share one page, otherwise the component loads its own. */
export function EvidenceLinks({ refs, index }: { refs: readonly EvidenceRef[]; index?: EvidenceIndex | null }) {
  if (refs.length === 0) return <p className="muted">근거 없음</p>;
  if (index !== undefined) return index ? <LinkList refs={refs} index={index} /> : <p className="muted">근거 불러오는 중…</p>;
  return <SelfLoadingLinks refs={refs} />;
}

function SelfLoadingLinks({ refs }: { refs: readonly EvidenceRef[] }) {
  const { index, error } = useEvidenceIndex();
  if (error) return <p role="alert">{error}</p>;
  if (!index) return <p className="muted">근거 불러오는 중…</p>;
  return <LinkList refs={refs} index={index} />;
}
