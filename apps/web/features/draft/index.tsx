// /draft: the draft-confirmation gate (초안 확정) of one video. The countdown comes from GET /videos/:id/draft-gate and
// SSE draft.timer (remaining, paused); confirm / hold / release / extend go to POST /videos/:id/draft-gate.
import { useEffect, useState } from "react";
import { Link, Route, Routes, useParams } from "react-router";
import type { CardBoard, DraftGateAction, DraftGateState, DraftGateView } from "@studio/contracts";
import { fileUrl } from "../captions-picker/cardData.tsx";
import { api, errorText } from "../../src/lib/api.ts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { useApi } from "../../src/lib/useApi.ts";
import { VideoPicker } from "../../src/lib/VideoPicker.tsx";

const STATE_LABEL: Record<DraftGateState, string> = {
  waiting: "review 대기",
  counting: "시간 재는 중",
  held: "보류",
  open: "확정됨",
};

interface Timer {
  remainingMs: number | null;
  paused: boolean;
  /** Date.now() when remainingMs was received. */
  at: number;
}

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** The draft video itself: the 960px proxy the assemble card rendered, so the owner can watch it before confirming.
 * "크게 보기" opens it in a popup over the page; Esc or the backdrop closes it. */
export function DraftVideo({ videoId }: { videoId: string }) {
  const board = useApi<CardBoard>(`/videos/${videoId}/cards`);
  const [popup, setPopup] = useState(false);
  const proxy = board.data?.cards.find((c) => c.card === "assemble")?.outputs.find((o) => o.path.endsWith(".mp4"));
  useEffect(() => {
    if (!popup) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation(); // close only the popup, not the side panel around it
        setPopup(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [popup]);
  if (!proxy) {
    return <p className="muted">{board.data ? "아직 초안 영상이 없습니다. 합치기 카드가 끝나면 여기에 나옵니다." : "불러오는 중…"}</p>;
  }
  const src = fileUrl(videoId, proxy.path);
  return (
    <div className="draft-video">
      {!popup && <video key={src} src={src} controls preload="metadata" data-testid="draft-video" />}
      <button type="button" className="btn btn-ghost" onClick={() => setPopup(true)} data-testid="draft-video-popup">
        크게 보기
      </button>
      {popup && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="초안 영상" onClick={() => setPopup(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <strong>초안 영상</strong>
              <button type="button" className="btn btn-ghost" onClick={() => setPopup(false)} aria-label="닫기" title="닫기 (Esc)">
                ✕
              </button>
            </div>
            <video src={src} controls autoPlay />
          </div>
        </div>
      )}
    </div>
  );
}

/** State, countdown and confirm / hold / extend of the draft gate; used by the /draft page and the board side panel. */
export function DraftControls({ videoId }: { videoId: string }) {
  const gate = useApi<DraftGateView>(`/videos/${videoId}/draft-gate`);
  const [state, setState] = useState<DraftGateState | null>(null);
  const [timer, setTimer] = useState<Timer | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [extendMin, setExtendMin] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function applyView(view: DraftGateView) {
    setState(view.state);
    setTimer({ remainingMs: view.remaining_ms, paused: view.state !== "counting", at: Date.now() });
  }

  useEffect(() => {
    if (gate.data) applyView(gate.data);
  }, [gate.data]);

  useSseEvent((event) => {
    if (event.video_id !== videoId) return;
    if (event.type === "draft.timer") setTimer({ remainingMs: event.remaining_ms, paused: event.paused, at: Date.now() });
    if (event.type === "gate.state" && event.gate === "draft") setState(event.state as DraftGateState);
  });

  const ticking = timer !== null && !timer.paused && timer.remainingMs !== null && state === "counting";
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticking]);

  async function act(action: DraftGateAction) {
    setBusy(true);
    try {
      applyView(await api.post<DraftGateView>(`/videos/${videoId}/draft-gate`, action));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const remaining = timer?.remainingMs == null ? null : ticking ? timer.remainingMs - (now - timer.at) : timer.remainingMs;
  const closed = state !== "open";

  return (
    <>
      {gate.error && <p role="alert">{gate.error}</p>}
      <div className="draft-controls">
        <p>
          상태: <strong data-testid="draft-state">{state ? STATE_LABEL[state] : "-"}</strong>
          {timer?.paused && state !== "open" && (
            <span className="muted" data-testid="draft-paused">
              {" "}
              (멈춤)
            </span>
          )}
        </p>
        <p>
          남은 시간: <strong data-testid="draft-remaining">{remaining === null ? "-" : formatRemaining(remaining)}</strong>
          {gate.data && <span className="muted"> / 기본 {formatRemaining(gate.data.timeout_ms)}</span>}
        </p>
        {state === "open" && (
          <p className="gate-notice" data-testid="draft-open-notice">
            {gate.data?.opened_by === "timer" ? "기다리는 시간이 끝나 초안이 저절로 확정됐습니다." : "초안을 확정했습니다."} 렌더링이 이어서
            진행되므로 더 누를 버튼이 없습니다.
            {gate.data?.opened_at && <span className="muted"> ({new Date(gate.data.opened_at).toLocaleString()})</span>}
          </p>
        )}
        <div className="blocker-actions" hidden={state === "open"}>
          <button type="button" disabled={busy || (state !== "counting" && state !== "held")} onClick={() => void act({ action: "confirm" })} data-testid="draft-confirm">
            초안 확정
          </button>
          {state === "held" ? (
            <button type="button" disabled={busy} onClick={() => void act({ action: "release" })} data-testid="draft-release">
              보류 풀기
            </button>
          ) : (
            <button type="button" disabled={busy || !closed} onClick={() => void act({ action: "hold" })} data-testid="draft-hold">
              보류
            </button>
          )}
          <input
            type="number"
            min={1}
            value={extendMin}
            onChange={(e) => setExtendMin(e.target.valueAsNumber)}
            aria-label="연장 분"
            style={{ width: 70 }}
            data-testid="draft-extend-minutes"
          />
          <button
            type="button"
            disabled={busy || !closed || !(extendMin >= 1)}
            onClick={() => void act({ action: "extend", extend_ms: Math.round(extendMin * 60_000) })}
            data-testid="draft-extend"
          >
            분 연장
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
      </div>
    </>
  );
}

function DraftGate() {
  const { videoId = "" } = useParams();
  return (
    <section>
      <h1>초안 확정</h1>
      <p className="muted mono">{videoId}</p>
      <div className="panel">
        <h2>초안 영상</h2>
        <DraftVideo videoId={videoId} />
      </div>
      <div className="panel">
        <DraftControls videoId={videoId} />
      </div>
      <p>
        <Link to={`/board/${videoId}`}>보드</Link>
      </p>
    </section>
  );
}

export default function DraftScreen() {
  return (
    <Routes>
      <Route index element={<VideoPicker basePath="/draft" heading="초안 확정" />} />
      <Route path=":videoId" element={<DraftGate />} />
    </Routes>
  );
}
