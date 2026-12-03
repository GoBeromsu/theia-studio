// /confirm: owner confirmations for delete_reupload and auto_dub_change (C5, C6, C12 ConfirmationToken).
// Confirmations seed from each video's REST list and refresh on SSE; each is answered through /confirmations/:id.
// /confirm/:id opens one confirmation directly (e.g. from a link).
import { useState } from "react";
import { Link, Route, Routes, useParams } from "react-router";
import type { Confirmation, ConfirmationKind, ConfirmationResolve, ConfirmationList as ConfirmationListResponse, VideoList } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { useApi } from "../../src/lib/useApi.ts";

const KIND_LABEL: Record<ConfirmationKind, string> = {
  delete_reupload: "삭제 후 다시 올리기",
  auto_dub_change: "자동 더빙 변경",
};

const DECLINE_EFFECT: Record<ConfirmationKind, string> = {
  delete_reupload: "거절하면 이 재주문으로 바뀐 카드가 모두 앞 결과로 돌아가고 재주문은 버려집니다.",
  auto_dub_change: "거절하면 자동 더빙 설정을 바꾸지 않습니다.",
};

const STATUS_LABEL: Record<Confirmation["status"], string> = { pending: "확인 대기", accepted: "수락함", declined: "거절함" };

function ConfirmationCard({ id }: { id: string }) {
  const conf = useApi<Confirmation>(`/confirmations/${id}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useSseEvent((event) => {
    if (event.type === "confirmation.resolved" && event.confirmation_id === id) void conf.reload();
  });

  async function resolve(result: ConfirmationResolve["result"]) {
    setBusy(true);
    try {
      conf.setData(await api.post<Confirmation>(`/confirmations/${id}`, { result } satisfies ConfirmationResolve));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  if (conf.error) return <div className="panel" role="alert">{conf.error}</div>;
  const c = conf.data;
  if (!c) return <div className="panel">불러오는 중…</div>;
  return (
    <div className="panel" data-testid="confirmation" data-confirmation-id={c.id} data-kind={c.kind}>
      <h2>{KIND_LABEL[c.kind]}</h2>
      <p>{c.detail.summary}</p>
      <ul>
        {c.kind === "delete_reupload" && <li>긴 영상: {c.detail.long_video ? "지우고 다시 올림" : "그대로"}</li>}
        {c.detail.shorts.length > 0 && <li>쇼츠: {c.detail.shorts.join(", ")}</li>}
      </ul>
      <p className="muted">
        <Link to={`/board/${c.video_id}`}>{c.video_id}</Link> · {c.created_at}
      </p>
      <p>
        상태: <strong data-testid="confirmation-status">{STATUS_LABEL[c.status]}</strong>
        {c.resolved_at && <span className="muted"> {c.resolved_at}</span>}
      </p>
      {c.status === "pending" && (
        <>
          <p className="muted">{DECLINE_EFFECT[c.kind]}</p>
          <div className="blocker-actions">
            <button type="button" disabled={busy} onClick={() => void resolve("accepted")} data-testid="confirm-accept">
              수락
            </button>
            <button type="button" disabled={busy} onClick={() => void resolve("declined")} data-testid="confirm-decline">
              거절
            </button>
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function ConfirmationList() {
  const videos = useApi<VideoList>("/videos");

  return (
    <section>
      <h1>확인</h1>
      {videos.error && <p role="alert">{videos.error}</p>}
      {videos.data?.videos.map((v) => <VideoConfirmations key={v.id} videoId={v.id} />)}
    </section>
  );
}

function VideoConfirmations({ videoId }: { videoId: string }) {
  const list = useApi<ConfirmationListResponse>(`/videos/${videoId}/confirmations`);
  useSseEvent((event) => {
    if (event.video_id === videoId && (event.type === "confirmation.created" || event.type === "confirmation.resolved")) void list.reload();
  });
  const ids = list.data?.confirmations.map((c) => c.id) ?? [];
  return <>{list.error && <p role="alert">{list.error}</p>}{ids.map((id) => <ConfirmationCard key={id} id={id} />)}</>;
}

function OneConfirmation() {
  const { confirmationId = "" } = useParams();
  return (
    <section>
      <h1>확인</h1>
      <ConfirmationCard id={confirmationId} />
    </section>
  );
}

export default function ConfirmScreen() {
  return (
    <Routes>
      <Route index element={<ConfirmationList />} />
      <Route path=":confirmationId" element={<OneConfirmation />} />
    </Routes>
  );
}
