// Reference channels (AC11, AC12 score part): register by URL / @handle / UC id with POST /insight/channels, then
// show the channel's videos with their outlier scores as soon as GET /insight/channels/:id/outliers returns them.
// Collection progress arrives as SSE insight.job; every update re-reads the list.
import { useEffect, useState, type FormEvent } from "react";
import type { ChannelRegistered, InsightChannel, InsightChannelList, RefVideoList } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { useApi, type ApiState } from "../../src/lib/useApi.ts";

function Outliers({ channel, refreshKey }: { channel: InsightChannel; refreshKey: number }) {
  const outliers = useApi<RefVideoList>(`/insight/channels/${channel.id}/outliers`);
  const { reload } = outliers;
  useEffect(() => {
    if (refreshKey > 0) void reload();
  }, [refreshKey, reload]);
  if (outliers.error) return <p role="alert">{outliers.error}</p>;
  if (!outliers.data) return <p className="muted">불러오는 중…</p>;
  if (outliers.data.videos.length === 0) return <p className="muted" data-testid="outliers-empty">아직 수집된 영상이 없습니다.</p>;
  const videos = [...outliers.data.videos].sort((a, b) => b.score - a.score);
  return (
    <table data-testid="outliers">
      <thead>
        <tr>
          <th>점수</th>
          <th>제목</th>
          <th>조회수</th>
          <th>나이 구간</th>
          <th>게시</th>
        </tr>
      </thead>
      <tbody>
        {videos.map((v) => (
          <tr key={v.id} data-testid="outlier-row">
            <td data-testid="outlier-score">
              <strong>{v.score.toFixed(1)}×</strong>
            </td>
            <td>
              <a href={`https://www.youtube.com/watch?v=${v.youtube_video_id}`} target="_blank" rel="noreferrer">
                {v.title}
              </a>
              {v.is_short && <span className="muted"> (쇼츠)</span>}
            </td>
            <td>{v.views.toLocaleString()}</td>
            <td>{v.age_bucket}</td>
            <td className="muted">{v.published_at.slice(0, 10)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ReferenceChannels({ channels }: { channels: ApiState<InsightChannelList> }) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Record<string, string>>({});
  const [refreshKey, setRefreshKey] = useState(0);

  useSseEvent((event) => {
    if (event.type !== "insight.job") return;
    setJobs((m) => ({ ...m, [event.job_id]: event.status }));
    if (event.kind === "collect_channel") {
      void channels.reload();
      setRefreshKey((k) => k + 1);
    }
  });

  async function register(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.post<ChannelRegistered>("/insight/channels", { channel: input.trim() });
      setJobs((m) => ({ ...m, [res.job.id]: res.job.status }));
      setInput("");
      setError(null);
      setOpen(res.channel.id);
      await channels.reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel" data-testid="reference-channels">
      <h2>레퍼런스 채널</h2>
      <form onSubmit={(e) => void register(e)}>
        <input
          required
          size={50}
          placeholder="https://www.youtube.com/@handle 또는 UC..."
          value={input}
          onChange={(e) => setInput(e.target.value)}
          data-testid="channel-input"
        />{" "}
        <button type="submit" disabled={busy} data-testid="channel-register">
          등록
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {channels.error && <p role="alert">{channels.error}</p>}
      <ul data-testid="channel-list">
        {channels.data?.channels.map((c) => (
          <li key={c.id} data-testid="channel" data-channel-id={c.id}>
            <button type="button" onClick={() => setOpen(open === c.id ? null : c.id)} data-testid="channel-toggle">
              {open === c.id ? "▾" : "▸"}
            </button>{" "}
            <strong>{c.title}</strong> {c.handle && <span className="muted">{c.handle}</span>}{" "}
            <span className="muted">
              영상 {c.video_count}개 · {c.source === "discovery" ? "발굴로 등록" : "직접 등록"} ·{" "}
              {c.last_collected_at ? `수집 ${c.last_collected_at}` : "수집 중"}
            </span>
            {open === c.id && <Outliers channel={c} refreshKey={refreshKey} />}
          </li>
        ))}
      </ul>
      {Object.entries(jobs).length > 0 && (
        <p className="muted" data-testid="insight-jobs">
          작업: {Object.entries(jobs).map(([id, status]) => `${id.slice(-6)} ${status}`).join(", ")}
        </p>
      )}
    </div>
  );
}
