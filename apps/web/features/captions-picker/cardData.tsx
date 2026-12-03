// Shared by the WS6b picker screens (captions-picker, motion-picker, cut-timeline): the video's card board kept live
// from SSE card.state, role files read through the C7 media route, and a status strip of the cards a change re-runs.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import type { CardBoard, CardName, CardState, CardView, Role } from "@studio/contracts";
import { API_BASE, errorText } from "../../src/lib/api.ts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { useApi } from "../../src/lib/useApi.ts";

export const STATE_LABEL: Record<CardState, string> = {
  blocked: "대기",
  ready: "준비",
  running: "실행 중",
  verifying: "검증 중",
  done: "끝",
  failed: "실패",
  needs_owner: "소유자 확인",
  rate_limited: "사용량 대기",
  held: "보류",
  stale: "다시 돌 예정",
};

/** URL of a file under the video's data folder (C7 GET /videos/:id/files/*, change 010). */
export function fileUrl(videoId: string, relPath: string): string {
  return `${API_BASE}/videos/${encodeURIComponent(videoId)}/files/${relPath.split("/").map(encodeURIComponent).join("/")}`;
}

/** GET /videos/:id/cards, with every card.state event for this video applied as it arrives. */
export function useLiveBoard(videoId: string) {
  const board = useApi<CardBoard>(`/videos/${videoId}/cards`);
  const { setData } = board;
  useSseEvent((event) => {
    if (event.type !== "card.state" || event.video_id !== videoId) return;
    setData((b) => b && { ...b, cards: b.cards.map((c) => (c.card === event.card ? { ...c, state: event.to, attempt: event.attempt } : c)) });
  });
  return board;
}

export function findCard(board: CardBoard | null, card: CardName): CardView | undefined {
  return board?.cards.find((c) => c.card === card);
}

/** The JSON content of one role file a card wrote, fetched through the media route. null while loading. */
export function useRoleJson<T>(videoId: string, card: CardView | undefined, role: Role) {
  const path = card?.outputs.find((o) => o.role === role)?.path ?? null;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (path === null) return;
    try {
      const res = await fetch(fileUrl(videoId, path));
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      setData((await res.json()) as T);
      setError(null);
    } catch (err) {
      setError(`${role} 파일을 읽지 못했습니다 (${errorText(err)})`);
    }
  }, [videoId, path, role]);
  useEffect(() => void load(), [load]);
  return { data, error, path, missing: card !== undefined && path === null };
}

/** Live states of the cards a change touches, plus the cards the re-run table says will run again. */
export function CardStrip({ board, cards, videoId }: { board: CardBoard | null; cards: readonly CardName[]; videoId: string }) {
  return (
    <div className="panel" data-testid="card-strip">
      {cards.map((name) => {
        const c = findCard(board, name);
        return (
          <span key={name} data-testid="strip-card" data-card={name} data-state={c?.state ?? ""} style={{ marginRight: 12 }}>
            {name} <span className={`state state-${c?.state ?? "none"}`}>{c ? STATE_LABEL[c.state] : "없음"}</span>
          </span>
        );
      })}
      <Link to={`/board/${videoId}`} data-testid="board-link">
        보드
      </Link>
    </div>
  );
}

export function RerunNote({ cards, skipped }: { cards: readonly CardName[]; skipped: CardName }) {
  return (
    <p data-testid="rerun-note">
      다시 도는 카드: <span className="mono">{cards.join(", ")}</span>. {skipped}는 다시 돌지 않습니다.
    </p>
  );
}
