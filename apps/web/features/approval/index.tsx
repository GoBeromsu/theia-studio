// /approval: the whole ApprovalBundle of one video on one screen (C6, AC29): final video, title, thumbnails, pinned
// comment text, check results and the per-blocker decision log with notes. The approve button stays locked while any
// machine_check blocker or any pending / "no" blocker is open, and while the server gate is not ready.
import { useMemo, useState } from "react";
import { Link, Route, Routes, useParams } from "react-router";
import type { Approval, ApprovalBundle, ApprovalRequest, BlockerDecision as BlockerDecisionRow } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { useApi } from "../../src/lib/useApi.ts";
import { VideoPicker } from "../../src/lib/VideoPicker.tsx";
import { BlockerDecision } from "../blockers/BlockerDecision.tsx";
import { fromBlockerView, isOpen } from "../blockers/model.ts";
import { useLiveBlockers } from "../blockers/useLiveBlockers.ts";

const GATE_LABEL: Record<ApprovalBundle["gate"], string> = {
  waiting: "listing/shorts 대기",
  locked: "잠김",
  ready: "승인 가능",
  approved: "승인됨",
};

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function DecisionLog({ rows }: { rows: readonly BlockerDecisionRow[] }) {
  if (rows.length === 0) return <div className="muted">결정 기록 없음</div>;
  return (
    <table className="table compact" data-testid="decision-log">
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} data-testid="decision-row">
            <td>{r.decision === "yes" ? "진행" : "진행 안 함"}</td>
            <td>{r.note ?? <span className="muted">메모 없음</span>}</td>
            <td className="mono">{r.sha256.slice(0, 12)}</td>
            <td className="muted">{r.at}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ApprovalView() {
  const { videoId = "" } = useParams();
  const bundle = useApi<ApprovalBundle>(`/videos/${videoId}/approval`);
  const seed = useMemo(() => bundle.data?.blockers.map(fromBlockerView) ?? null, [bundle.data]);
  const blockers = useLiveBlockers(videoId, seed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useSseEvent((event) => {
    if (event.video_id !== videoId) return;
    const relevant =
      event.type === "blocker.created" ||
      event.type === "blocker.decided" ||
      (event.type === "gate.state" && event.gate === "approval") ||
      event.type === "card.state";
    if (relevant) void bundle.reload();
  });

  const b = bundle.data;
  const openBlockers = blockers.filter(isOpen);
  const lockReasons: string[] = [];
  if (b && b.gate !== "ready" && b.gate !== "approved") lockReasons.push(`관문 상태: ${GATE_LABEL[b.gate]}`);
  if (openBlockers.some((x) => x.status === "machine_check")) lockReasons.push("기계 검사 실패가 열려 있습니다");
  if (openBlockers.some((x) => x.status === "pending")) lockReasons.push("결정을 기다리는 문제가 있습니다");
  if (openBlockers.some((x) => x.status === "no")) lockReasons.push("'진행 안 함'으로 결정한 문제가 있습니다");
  const approved = b?.gate === "approved" && b.approval?.valid === true;
  const locked = !b || approved || lockReasons.length > 0;

  async function approve() {
    if (!b) return;
    const body: ApprovalRequest = { digest: b.digest };
    setBusy(true);
    try {
      await api.post<Approval>(`/videos/${videoId}/approval`, body);
      setError(null);
      await bundle.reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  if (bundle.error) {
    return (
      <section>
        <h1>승인</h1>
        <p role="alert">{bundle.error}</p>
      </section>
    );
  }
  if (!b) return <p>불러오는 중…</p>;

  const history = new Map(b.blockers.map((v) => [v.blocker.id, v.decisions]));

  const checkRows = b.checks.flatMap((c) => [
    ...c.machine.map((row, i) => ({ key: `${c.card}:${i}:${row.id}`, card: c.card, id: row.id, mono: true, pass: row.pass, label: row.pass ? "통과" : `실패 (${row.severity})`, detail: row.detail })),
    ...(c.verdict === null
      ? []
      : [{ key: `${c.card}:verdict`, card: c.card, id: "LLM 검증", mono: false, pass: c.verdict === "pass", label: c.verdict === "pass" ? "통과" : "실패", detail: "" }]),
  ]);
  const failed = checkRows.filter((r) => !r.pass).length;
  const gateTone = approved ? "done" : locked ? "locked" : "ready";

  return (
    <section data-testid="approval-screen">
      <h1 className="sr-only">승인</h1>

      <div className={`approve-bar approve-${gateTone}`} data-testid="approve-panel">
        <div className="approve-bar-main">
          <div className="approve-bar-title">
            <span className={`dot-state gate-tone-${gateTone}`} aria-hidden="true" />
            <span data-testid="approval-gate">{GATE_LABEL[b.gate]}</span>
            <span className="muted mono">묶음 지문 {b.digest.slice(0, 12)}</span>
          </div>
          {!approved && lockReasons.length > 0 && (
            <ul className="reasons" data-testid="lock-reasons">
              {lockReasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
          {b.approval && !b.approval.valid && <p className="fail">묶음이 바뀌어 이전 승인이 취소되었습니다. 다시 승인해야 합니다.</p>}
          {error && <p role="alert">{error}</p>}
        </div>
        <button type="button" className="primary" disabled={locked || busy} onClick={() => void approve()} data-testid="approve">
          {approved ? "승인됨" : "승인"}
        </button>
      </div>

      <div className="section" data-testid="bundle-final-video">
        <h2 className="section-title">최종 영상</h2>
        <div className="media-row">
          <video controls preload="metadata" src={`/api/videos/${videoId}/files/${b.final_video.path}`} />
          <dl className="kv">
            <dt>파일</dt>
            <dd className="mono">{b.final_video.path}</dd>
            <dt>길이</dt>
            <dd>{formatDuration(b.final_video.duration_ms)}</dd>
            <dt>sha256</dt>
            <dd className="muted mono">{b.final_video.sha256}</dd>
          </dl>
        </div>
      </div>

      <div className="section" data-testid="bundle-title">
        <h2 className="section-title">제목</h2>
        <dl className="kv">
          <dt>제목</dt>
          <dd>
            <strong>{b.title}</strong>
          </dd>
          <dt>설명</dt>
          <dd className="prose">{b.description}</dd>
          <dt>태그</dt>
          <dd className="muted">{b.tags.map((t) => `#${t}`).join(" ")}</dd>
        </dl>
      </div>

      <div className="section" data-testid="bundle-thumbnails">
        <h2 className="section-title">썸네일</h2>
        {b.thumbnails.length === 0 && <p className="muted">썸네일 없음</p>}
        <ul className="thumbs">
          {b.thumbnails.map((t) => (
            <li key={t.slot} data-testid="thumbnail">
              <img src={`/api/videos/${videoId}/files/${t.path}`} alt={`썸네일 ${t.slot.toUpperCase()}`} />
              <div className="thumb-cap">
                <strong>{t.slot.toUpperCase()}</strong> <span className="mono">{t.path}</span> <span className="muted mono">{t.sha256.slice(0, 12)}</span>
              </div>
            </li>
          ))}
        </ul>
      </div>

      <div className="section" data-testid="bundle-pinned-comment">
        <h2 className="section-title">고정 댓글</h2>
        {b.pinned_comment === null ? <p className="muted">고정 댓글 없음</p> : <p className="prose">{b.pinned_comment}</p>}
      </div>

      <div className="section" data-testid="bundle-checks">
        <h2 className="section-title">
          검사 결과{" "}
          <span className="muted">
            {checkRows.length - failed}개 통과{failed > 0 ? ` · ${failed}개 실패` : ""}
          </span>
        </h2>
        <table className="table">
          <thead>
            <tr>
              <th>카드</th>
              <th>검사</th>
              <th>결과</th>
              <th>내용</th>
            </tr>
          </thead>
          <tbody>
            {checkRows.map((r) => (
              <tr key={r.key} data-testid="check-row">
                <td className="nowrap">{r.card}</td>
                <td className={r.mono ? "mono nowrap" : "nowrap"}>{r.id}</td>
                <td className={`nowrap ${r.pass ? "pass" : "fail"}`}>
                  <span className={`dot-state ${r.pass ? "state-done" : "state-failed"}`} aria-hidden="true" />
                  {r.label}
                </td>
                <td>{r.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="section" data-testid="bundle-blockers">
        <h2 className="section-title">문제별 결정 기록</h2>
        {blockers.length === 0 && <p className="muted">문제 없음</p>}
        {blockers.map((x) => (
          <div key={x.id} className="bundle-blocker" data-testid="bundle-blocker" data-blocker-id={x.id}>
            <BlockerDecision blocker={x} onDecided={() => void bundle.reload()} />
            <DecisionLog rows={history.get(x.id) ?? []} />
          </div>
        ))}
      </div>

      <p>
        <Link to={`/board/${videoId}`}>← 보드</Link>
      </p>
    </section>
  );
}

export default function ApprovalScreen() {
  return (
    <Routes>
      <Route index element={<VideoPicker basePath="/approval" heading="승인" />} />
      <Route path=":videoId" element={<ApprovalView />} />
    </Routes>
  );
}

