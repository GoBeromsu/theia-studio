// Right-side detail panel for one card or gate on the board: what it does, where it is, open decisions and its files.
// Opened by clicking a kanban card or a graph node; closed with the close button or Esc.
import { useEffect } from "react";
import { Link } from "react-router";
import type { CardView } from "@studio/contracts";
import { BlockerDecision } from "../blockers/BlockerDecision.tsx";
import { DraftControls, DraftVideo } from "../draft/index.tsx";
import { fileUrl } from "../captions-picker/cardData.tsx";
import { CARD_INFO, MAX_ATTEMPTS, ago } from "./cardInfo.ts";
import { gateOpen } from "./Kanban.tsx";
import { LockIcon, STATE_LABEL, type CardNodeData, type GateNodeData } from "./nodes.tsx";

type Props = {
  id: string;
  data: CardNodeData | GateNodeData;
  view: CardView | undefined;
  videoId: string;
  onClose: () => void;
};

export function CardPanel({ id, data, view, videoId, onClose }: Props) {
  const info = CARD_INFO["card" in data ? data.card : data.gate];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <aside className="side-panel" data-testid="card-panel" data-card={id} aria-label={`${info.name} 자세히`}>
      <div className="side-panel-head">
        <span className="muted">{info.stage}</span>
        <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="패널 닫기" title="닫기 (Esc)">
          ✕
        </button>
      </div>
      <h2 className="side-panel-title">
        {"gate" in data && <LockIcon open={gateOpen(data.state)} />} {info.name}
        <span className="mono muted side-panel-id">{id}</span>
      </h2>
      <p className="side-panel-what">{info.what}</p>

      <dl className="side-panel-props">
        <dt>상태</dt>
        <dd>
          {"gate" in data ? (
            <span>{gateOpen(data.state) ? "열림" : "잠김"}</span>
          ) : (
            <span className={`state state-${data.state ?? "none"}`}>{data.state ? STATE_LABEL[data.state] : "아직 시작 안 함"}</span>
          )}
        </dd>
        {"card" in data && (
          <>
            <dt>시도</dt>
            <dd>
              {data.attempt > 0 ? `${data.attempt}번째` : "아직 없음"}
              <span className="muted"> · 실패하면 최대 {MAX_ATTEMPTS}번까지 다시 시도</span>
            </dd>
          </>
        )}
        {view?.updated_at && (
          <>
            <dt>마지막 변경</dt>
            <dd>{ago(view.updated_at)}</dd>
          </>
        )}
      </dl>

      {id === "draft" && (
        <>
          <section className="side-panel-section">
            <h3>초안 영상</h3>
            <DraftVideo videoId={videoId} />
          </section>
          <section className="side-panel-section">
            <h3>확정</h3>
            <DraftControls videoId={videoId} />
          </section>
        </>
      )}

      {"card" in data && (
        <section className="side-panel-section">
          <h3>결정할 문제 {data.blockers.length > 0 && <span className="muted">{data.blockers.length}</span>}</h3>
          {data.blockers.length === 0 ? (
            <p className="muted">없음</p>
          ) : (
            data.blockers.map((b) => <BlockerDecision key={b.id} blocker={b} compact />)
          )}
        </section>
      )}

      {view && view.outputs.length > 0 && (
        <section className="side-panel-section">
          <h3>만든 파일</h3>
          <ul className="side-panel-files">
            {view.outputs.map((o) => (
              <li key={o.role}>
                <a href={fileUrl(videoId, o.path)} target="_blank" rel="noreferrer">
                  {o.role}
                </a>
                <span className="mono muted">{o.path.split("/").pop()}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {info.screen && id !== "draft" && (
        <Link className="btn btn-primary side-panel-go" to={`/${info.screen}/${videoId}`}>
          {info.name} 화면 열기
        </Link>
      )}
    </aside>
  );
}
