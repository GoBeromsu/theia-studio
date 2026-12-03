// /blockers: every open blocker of one video with its decision controls (C6). The same controls appear on the
// board card and on the approval screen.
import { useMemo } from "react";
import { Link, Route, Routes, useParams } from "react-router";
import type { CardBoard } from "@studio/contracts";
import { useApi } from "../../src/lib/useApi.ts";
import { VideoPicker } from "../../src/lib/VideoPicker.tsx";
import { BlockerDecision } from "./BlockerDecision.tsx";
import { fromOpenBlocker } from "./model.ts";
import { useLiveBlockers } from "./useLiveBlockers.ts";

function VideoBlockers() {
  const { videoId = "" } = useParams();
  const board = useApi<CardBoard>(`/videos/${videoId}/cards`);
  const seed = useMemo(() => board.data?.cards.flatMap((c) => c.open_blockers.map((o) => fromOpenBlocker(c.card, o))) ?? null, [board.data]);
  const blockers = useLiveBlockers(videoId, seed);

  return (
    <section>
      <h1 className="sr-only">문제 결정</h1>
      <div className="page-head">
        <div className="page-head-main">
          <span className="progress-text">
            결정 기다림 {blockers.filter((b) => b.status === "pending").length} · 전체 {blockers.length}
          </span>
        </div>
        <div className="page-actions">
          <Link className="btn" to={`/board/${videoId}`}>보드</Link>
          <Link className="btn" to={`/approval/${videoId}`}>승인 화면</Link>
        </div>
      </div>
      {board.error && <p role="alert">{board.error}</p>}
      {board.data && blockers.length === 0 && <p className="empty">열린 문제가 없습니다.</p>}
      <div className="blocker-list">
        {blockers.map((b) => (
          <BlockerDecision key={b.id} blocker={b} />
        ))}
      </div>
    </section>
  );
}

export default function BlockersScreen() {
  return (
    <Routes>
      <Route index element={<VideoPicker basePath="/blockers" heading="문제 결정" />} />
      <Route path=":videoId" element={<VideoBlockers />} />
    </Routes>
  );
}
