// My channel (AC13): video card grid, CTR and 30-second retention charts, and the diagnosis in stage order
// CTR -> 30 s drop-off -> topic. Under 1,000 impressions the diagnosis reads "데이터 부족". When the API gives no
// impressions and no CTR for a video (S5), the CTR stage turns into a "수동 입력" field.
import { useState } from "react";
import type { DiagnosisFinding, ManualCtr as ManualCtrRequest, MyVideoList, MyVideoStats, Settings } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { useApi } from "../../src/lib/useApi.ts";
import { PercentBarChart } from "./charts.tsx";


const STAGES: { stage: DiagnosisFinding["stage"]; label: string }[] = [
  { stage: "ctr", label: "클릭률" },
  { stage: "retention_30s", label: "30초 이탈" },
  { stage: "topic", label: "주제" },
];

const pct = (v: number | null) => (v === null ? "-" : `${(v * 100).toFixed(1)}%`);

function Finding({ f }: { f: DiagnosisFinding }) {
  return (
    <div data-testid="finding">
      <span className="mono">{f.slot}</span> → <span>{JSON.stringify(f.value)}</span>{" "}
      <span className="muted">
        ({f.evidence.metric} {f.evidence.value}
        {f.evidence.baseline !== null ? ` / 기준 ${f.evidence.baseline}` : ""})
      </span>
    </div>
  );
}

function ManualCtr({ video, baseline }: { video: MyVideoStats; baseline: number }) {
  const [value, setValue] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  async function save() {
    if (value === null || value < 0 || value > 100) return;
    try {
      await api.put<MyVideoStats>(`/insight/my-videos/${video.youtube_video_id}/manual-ctr`, { ctr: value / 100 } satisfies ManualCtrRequest);
      setError(null);
      setSaved(true);
    } catch (err) { setError(errorText(err)); }
  }
  return (
    <div data-testid="manual-ctr">
      <label style={{ margin: 0 }}>
        수동 입력 (클릭률 %, YouTube 스튜디오에서 확인){" "}
        <input
          type="number"
          min={0}
          max={100}
          step={0.1}
          value={value ?? ""}
          onChange={(e) => { setValue(Number.isNaN(e.target.valueAsNumber) ? null : e.target.valueAsNumber); setSaved(false); }}
          style={{ width: 70 }}
          data-testid="manual-ctr-input"
        />
      </label>
      <button type="button" onClick={() => void save()} disabled={value === null || value < 0 || value > 100} data-testid="manual-ctr-save">저장</button>
      {saved && <span role="status">저장됨</span>}
      {error && <p role="alert">{error}</p>}
      {value !== null && (
        <span className={value / 100 < baseline ? "fail" : "pass"} data-testid="manual-ctr-result">
          {" "}
          {value / 100 < baseline ? `기준 ${pct(baseline)} 미만: 썸네일과 제목부터 고칩니다` : `기준 ${pct(baseline)} 이상`}
        </span>
      )}
    </div>
  );
}

function Diagnosis({ video, settings }: { video: MyVideoStats; settings: Settings }) {
  if (video.impressions !== null && video.impressions < settings.insight.diagnosis.min_impressions) {
    return (
      <div data-testid="diagnosis" data-diagnosis="insufficient">
        <strong>데이터 부족</strong> <span className="muted">(노출 {video.impressions.toLocaleString()}회, {settings.insight.diagnosis.min_impressions.toLocaleString()}회 미만)</span>
      </div>
    );
  }
  const ctrUnavailable = video.impressions === null && video.ctr === null;
  return (
    <ol data-testid="diagnosis" data-diagnosis="stages" style={{ paddingLeft: 18, margin: 0 }}>
      {STAGES.map(({ stage, label }) => {
        const findings = video.findings.filter((f) => f.stage === stage);
        return (
          <li key={stage} data-testid={`stage-${stage}`}>
            <strong>{label}</strong>{" "}
            {stage === "ctr" && ctrUnavailable ? (
              <ManualCtr video={video} baseline={settings.diagnosis_baselines.ctr} />
            ) : findings.length === 0 ? (
              <span className="muted">고칠 점 없음</span>
            ) : (
              findings.map((f) => <Finding key={f.id} f={f} />)
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function MyChannel() {
  const videos = useApi<MyVideoList>("/insight/my-videos");
  const settings = useApi<Settings>("/settings");

  useSseEvent((event) => {
    if (event.type === "insight.job" && event.status === "done" && (event.kind === "analytics" || event.kind === "diagnose")) void videos.reload();
  });

  if (videos.error) return <p role="alert">{videos.error}</p>;
  if (settings.error) return <p role="alert">{settings.error}</p>;
  if (!videos.data || !settings.data) return <p>불러오는 중…</p>;
  const list = videos.data.videos;
  const config = settings.data;

  return (
    <div data-testid="my-channel">
      <h2>내 채널</h2>
      {list.length === 0 && <p className="muted">공개된 영상이 없습니다.</p>}
      <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 560px), 1fr))", marginBottom: "var(--ui-space-3)" }}>
        <PercentBarChart
          title="클릭률"
          testId="ctr-chart"
          baseline={settings.data.diagnosis_baselines.ctr}
          data={list.flatMap((v) => (v.ctr === null ? [] : [{ key: v.youtube_video_id, label: v.title, value: v.ctr }]))}
        />
        <PercentBarChart
          title="30초 시청 지속률"
          testId="retention-chart"
          baseline={settings.data.diagnosis_baselines.retention_30s}
          data={list.flatMap((v) => (v.retention_30s === null ? [] : [{ key: v.youtube_video_id, label: v.title, value: v.retention_30s }]))}
        />
      </div>
      <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 300px), 1fr))" }} data-testid="my-video-grid">
        {list.map((v) => (
          <div key={v.youtube_video_id} className="panel" data-testid="my-video" data-youtube-id={v.youtube_video_id}>
            <h3 style={{ marginTop: 0 }}>{v.title}</h3>
            <div className="muted">{v.published_at.slice(0, 10)}</div>
            <table>
              <tbody>
                <tr>
                  <td>조회수</td>
                  <td>{v.views.toLocaleString()}</td>
                </tr>
                <tr>
                  <td>노출</td>
                  <td>{v.impressions === null ? "-" : v.impressions.toLocaleString()}</td>
                </tr>
                <tr>
                  <td>클릭률</td>
                  <td>{pct(v.ctr)}</td>
                </tr>
                <tr>
                  <td>30초 지속률</td>
                  <td>{pct(v.retention_30s)}</td>
                </tr>
              </tbody>
            </table>
            <h4>진단</h4>
            <Diagnosis video={v} settings={config} />
          </div>
        ))}
      </div>
    </div>
  );
}
