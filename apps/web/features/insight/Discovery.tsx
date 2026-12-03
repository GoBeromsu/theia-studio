// Channel discovery (AC30): the owner first sees the estimated quota cost (POST /insight/discover dry_run=true), and
// only then may press "발굴" (dry_run=false). Candidates come with their evidence (featured-channels basis or search
// query), already registered channels are left out, and one click registers a candidate as a reference channel.
import { useState, type FormEvent } from "react";
import type { ChannelRegistered, ChannelSuggestionList, DiscoverRequest, DiscoverResult, InsightChannelList } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { useApi, type ApiState } from "../../src/lib/useApi.ts";

export function Discovery({ channels }: { channels: ApiState<InsightChannelList> }) {
  const suggestions = useApi<ChannelSuggestionList>("/insight/channel-suggestions");
  const [query, setQuery] = useState("");
  const [seeds, setSeeds] = useState<string[]>([]);
  const [preview, setPreview] = useState<{ request: DiscoverRequest; quota: DiscoverResult["quota"] } | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobStatus, setJobStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useSseEvent((event) => {
    if (event.type !== "insight.job" || event.job_id !== jobId) return;
    setJobStatus(event.status);
    if (event.status === "done") void suggestions.reload();
  });

  function request(): DiscoverRequest {
    const req: DiscoverRequest = { dry_run: true };
    if (query.trim() !== "") req.query = query.trim();
    if (seeds.length > 0) req.seed_channel_ids = seeds;
    return req;
  }

  async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    try {
      const result = await fn();
      setError(null);
      return result;
    } catch (err) {
      setError(errorText(err));
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function showCost(e: FormEvent) {
    e.preventDefault();
    const req = request();
    const res = await run(() => api.post<DiscoverResult>("/insight/discover", req));
    if (res) setPreview({ request: req, quota: res.quota });
  }

  async function discover() {
    if (!preview) return;
    const res = await run(() => api.post<DiscoverResult>("/insight/discover", { ...preview.request, dry_run: false } satisfies DiscoverRequest));
    if (!res) return;
    setPreview(null);
    setJobId(res.job?.id ?? null);
    setJobStatus(res.job?.status ?? null);
    await suggestions.reload();
  }

  async function register(id: string) {
    const res = await run(() => api.post<ChannelRegistered>(`/insight/channel-suggestions/${id}/register`));
    if (!res) return;
    await Promise.all([suggestions.reload(), channels.reload()]);
  }

  const channelTitle = new Map(channels.data?.channels.map((c) => [c.id, c.title]) ?? []);
  const candidates = (suggestions.data?.suggestions ?? []).filter((s) => !s.registered).sort((a, b) => b.rank_score - a.rank_score);
  const hasInput = query.trim() !== "" || seeds.length > 0;
  const overQuota = preview !== null && preview.quota.estimated_units > preview.quota.remaining_today;

  return (
    <div className="panel" data-testid="discovery">
      <h2>채널 발굴</h2>
      <form onSubmit={(e) => void showCost(e)}>
        <label>
          검색어
          <br />
          <input
            size={40}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPreview(null);
            }}
            data-testid="discover-query"
          />
        </label>
        {(channels.data?.channels.length ?? 0) > 0 && (
          <fieldset>
            <legend>추천 채널 묶음을 볼 레퍼런스 채널</legend>
            {channels.data?.channels.map((c) => (
              <label key={c.id} style={{ display: "inline-block", marginRight: 12 }}>
                <input
                  type="checkbox"
                  checked={seeds.includes(c.id)}
                  onChange={(e) => {
                    setSeeds((s) => (e.target.checked ? [...s, c.id] : s.filter((x) => x !== c.id)));
                    setPreview(null);
                  }}
                  data-testid="discover-seed"
                />{" "}
                {c.title}
              </label>
            ))}
          </fieldset>
        )}
        <button type="submit" disabled={busy || !hasInput} data-testid="discover-preview">
          예상 비용 보기
        </button>
      </form>

      {preview && (
        <div className="panel" data-testid="discover-cost">
          예상 비용 <strong data-testid="discover-estimated">{preview.quota.estimated_units}</strong> 단위 ·{" "}
          검색 호출 <strong data-testid="discover-search-calls">{preview.quota.estimated_search_calls}</strong>회 ·{" "}
          오늘 남은 할당량 <strong data-testid="discover-remaining">{preview.quota.remaining_today}</strong> 단위{" "}
          <button type="button" disabled={busy || overQuota} onClick={() => void discover()} data-testid="discover-run">
            발굴
          </button>
          {overQuota && <p className="fail">오늘 남은 할당량을 넘습니다.</p>}
        </div>
      )}
      {jobStatus && (
        <p className="muted" data-testid="discover-job">
          발굴 작업: {jobStatus}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {suggestions.error && <p role="alert">{suggestions.error}</p>}

      <h3>후보 채널</h3>
      {suggestions.data && candidates.length === 0 && <p className="muted">후보가 없습니다.</p>}
      <ul data-testid="suggestions">
        {candidates.map((s) => (
          <li key={s.id} data-testid="suggestion" data-suggestion-id={s.id}>
            <strong>{s.title}</strong>{" "}
            <a className="muted" href={`https://www.youtube.com/channel/${s.youtube_channel_id}`} target="_blank" rel="noreferrer">
              {s.youtube_channel_id}
            </a>{" "}
            <span data-testid="suggestion-evidence">
              {s.basis === "featured" ? `근거: ${channelTitle.get(s.basis_ref) ?? s.basis_ref}의 추천 채널 묶음` : `근거: 검색어 "${s.basis_ref}"`}
            </span>{" "}
            <span className="muted">점수 {s.rank_score.toFixed(2)}</span>{" "}
            <button type="button" disabled={busy} onClick={() => void register(s.id)} data-testid="suggestion-register">
              등록
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
