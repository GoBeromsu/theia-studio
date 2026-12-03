// /evidence: every meta-layer output with its evidence links (AC15 screen part): next-video candidates (topic
// suggestions), edit-style candidates, common patterns and the owner's diagnosis findings. A link opens the named
// video with the metric it contributes: /evidence/ref/:id for reference videos, /evidence/my/:youtubeVideoId for the
// owner's own videos. No YouTube page or image is loaded; everything comes from C7 /insight/*.
import { Link, Route, Routes, useParams, useSearchParams } from "react-router";
import type { MyVideoList, PatternList, StyleSuggestion, StyleSuggestionList, TopicSuggestionList } from "@studio/contracts";
import { useApi } from "../../src/lib/useApi.ts";
import { EvidenceLinks, useEvidenceIndex } from "./EvidenceLinks.tsx";
import { findingRef, formatMetric, metricLabel, type EvidenceRef } from "./model.ts";

const refVideos = (ids: readonly string[]): EvidenceRef[] => ids.map((id) => ({ kind: "ref_video", id }));

const STYLE_LABEL: Record<StyleSuggestion["kind"], string> = {
  speech_rate: "말 속도(분당 단어)",
  hook_length: "훅 길이(ms)",
  caption_density: "자막 밀도(초당 단어)",
};

const STAGE_LABEL: Record<string, string> = { ctr: "클릭률", retention_30s: "30초 이탈", topic: "주제" };

function EvidenceHome() {
  const { index, error } = useEvidenceIndex();
  const topics = useApi<TopicSuggestionList>("/insight/topic-suggestions");
  const styles = useApi<StyleSuggestionList>("/insight/style-suggestions");
  const patterns = useApi<PatternList>("/insight/patterns");
  const mine = useApi<MyVideoList>("/insight/my-videos");
  const loadError = error ?? topics.error ?? styles.error ?? patterns.error ?? mine.error;
  const findings = mine.data?.videos.flatMap((v) => v.findings.map((f) => ({ video: v, finding: f }))) ?? [];

  return (
    <section data-testid="evidence-screen">
      <h1>근거</h1>
      {loadError && <p role="alert">{loadError}</p>}

      <div className="panel">
        <h2>다음 영상 후보</h2>
        {topics.data?.suggestions.length === 0 && <p className="muted">추천이 아직 없습니다</p>}
        {topics.data?.suggestions.map((s) => (
          <div key={s.id} data-testid="next-video-candidate" data-id={s.id}>
            <strong>{s.topic}</strong>
            <div className="muted">{s.rationale}</div>
            <EvidenceLinks refs={refVideos(s.evidence_video_ids)} index={index} />
          </div>
        ))}
      </div>

      <div className="panel">
        <h2>편집 스타일 후보</h2>
        {styles.data?.suggestions.map((s) => (
          <div key={s.id} data-testid="style-candidate" data-id={s.id}>
            <strong>
              {STYLE_LABEL[s.kind]} {s.value}
            </strong>
            <div className="muted">{s.rationale}</div>
            <EvidenceLinks refs={refVideos(s.evidence_video_ids)} index={index} />
          </div>
        ))}
      </div>

      <div className="panel">
        <h2>공통 패턴</h2>
        {patterns.data?.patterns.map((p) => (
          <div key={p.id} data-testid="pattern" data-id={p.id}>
            <strong>{p.kind}</strong> {p.summary}
            <EvidenceLinks refs={refVideos(p.evidence_video_ids)} index={index} />
          </div>
        ))}
      </div>

      <div className="panel">
        <h2>내 영상 진단</h2>
        {mine.data && findings.length === 0 && <p className="muted">진단 결과가 아직 없습니다</p>}
        {findings.map(({ video, finding }) => (
          <div key={finding.id} data-testid="diagnosis-finding" data-id={finding.id}>
            <strong>{STAGE_LABEL[finding.stage] ?? finding.stage}</strong> → 다음 영상 기본값 <span className="mono">{finding.slot}</span> = <span className="mono">{JSON.stringify(finding.value)}</span>
            <div className="muted">{video.title}</div>
            <EvidenceLinks refs={[findingRef(finding)]} index={index} />
          </div>
        ))}
      </div>
    </section>
  );
}

function MetricRow({ metric, value, highlighted, extra }: { metric: string; value: number | null; highlighted: boolean; extra?: string }) {
  return (
    <tr data-testid="evidence-metric" data-metric={metric} data-highlighted={highlighted} style={highlighted ? { background: "var(--accent-soft)", fontWeight: 600 } : undefined}>
      <td>{metricLabel(metric)}</td>
      <td data-testid="evidence-metric-value">{formatMetric(metric, value)}</td>
      <td className="muted">{extra ?? ""}</td>
    </tr>
  );
}

function RefVideoEvidence() {
  const { refId = "" } = useParams();
  const [search] = useSearchParams();
  const metric = search.get("metric") ?? "score";
  const { index, error } = useEvidenceIndex();
  const entry = index?.refVideos.get(refId);
  if (error) return <p role="alert">{error}</p>;
  if (!index) return <p>불러오는 중…</p>;
  if (!entry) return <p role="alert">근거 영상 {refId}을 찾지 못했습니다. 레퍼런스 채널이 등록되어 있는지 확인하세요.</p>;
  const v = entry.video;
  return (
    <section data-testid="evidence-detail" data-kind="ref_video" data-target={v.id}>
      <h1 data-testid="evidence-video-title">{v.title}</h1>
      <p className="muted">
        {entry.channelTitle} · <span className="mono">{v.youtube_video_id}</span> · 게시 {v.published_at} · {v.is_short ? "쇼츠" : "긴 영상"}
      </p>
      <table>
        <tbody>
          <MetricRow metric="score" value={v.score} highlighted={metric === "score"} extra={`같은 나이 구간(${v.age_bucket}) 채널 중앙값 대비`} />
          <MetricRow metric="views" value={v.views} highlighted={metric === "views"} extra={`스냅샷 ${v.snapshot_at}`} />
        </tbody>
      </table>
      <p>
        <Link to="/evidence">근거 목록</Link>
      </p>
    </section>
  );
}

function MyVideoEvidence() {
  const { youtubeVideoId = "" } = useParams();
  const [search] = useSearchParams();
  const metric = search.get("metric") ?? "";
  const mine = useApi<MyVideoList>("/insight/my-videos");
  const v = mine.data?.videos.find((x) => x.youtube_video_id === youtubeVideoId);
  if (mine.error) return <p role="alert">{mine.error}</p>;
  if (!mine.data) return <p>불러오는 중…</p>;
  if (!v) return <p role="alert">내 영상 {youtubeVideoId}을 찾지 못했습니다.</p>;
  const findingMetrics = new Set(v.findings.map((f) => f.evidence.metric));
  return (
    <section data-testid="evidence-detail" data-kind="my_video" data-target={v.youtube_video_id}>
      <h1 data-testid="evidence-video-title">{v.title}</h1>
      <p className="muted">
        <span className="mono">{v.youtube_video_id}</span> · 게시 {v.published_at} · 수집 {v.collected_at}
        {v.video_id && (
          <>
            {" "}
            · <Link to={`/board/${v.video_id}`}>스튜디오 보드</Link>
          </>
        )}
      </p>
      <table>
        <tbody>
          <MetricRow metric="impressions" value={v.impressions} highlighted={metric === "impressions"} />
          <MetricRow metric="ctr" value={v.ctr} highlighted={metric === "ctr"} extra={v.ctr_source === "manual" ? "소유자 입력" : undefined} />
          <MetricRow metric="retention_30s" value={v.retention_30s} highlighted={metric === "retention_30s"} />
          <MetricRow metric="views" value={v.views} highlighted={metric === "views"} />
          {v.findings
            .filter((f) => !["impressions", "ctr", "retention_30s", "views"].includes(f.evidence.metric))
            .map((f) => (
              <MetricRow key={f.id} metric={f.evidence.metric} value={f.evidence.value} highlighted={metric === f.evidence.metric} extra={`기준 ${formatMetric(f.evidence.metric, f.evidence.baseline)} · 진단 ${STAGE_LABEL[f.stage] ?? f.stage}`} />
            ))}
        </tbody>
      </table>
      {metric !== "" && !findingMetrics.has(metric) && !["impressions", "ctr", "retention_30s", "views"].includes(metric) && (
        <p className="muted">이 영상에 {metricLabel(metric)} 값이 없습니다.</p>
      )}
      <p>
        <Link to="/evidence">근거 목록</Link>
      </p>
    </section>
  );
}

export default function EvidenceScreen() {
  return (
    <Routes>
      <Route index element={<EvidenceHome />} />
      <Route path="ref/:refId" element={<RefVideoEvidence />} />
      <Route path="my/:youtubeVideoId" element={<MyVideoEvidence />} />
    </Routes>
  );
}
