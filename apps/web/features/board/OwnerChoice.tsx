// Popup of a card that waits for the owner with no question to answer (change 022): what failed on its last attempt
// and the choices left, "한 번 더 시도" (POST /cards/:id/retry), "자세히 보기" (the side panel) and "닫기".
import { useEffect, useState } from "react";
import type { CardName, CardView } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { CARD_INFO, attemptText } from "./cardInfo.ts";

/** Plain words for the checks the owner is most likely to meet; other checks show their own detail. */
const CHECK_TEXT: Record<string, string> = {
  "upload.marker": "업로드한 영상에서 확인용 태그(sx-…)를 다시 읽지 못했습니다. 영상은 비공개로 올라가 있습니다.",
  "upload.exists": "채널에서 업로드한 영상을 찾지 못했습니다.",
  "upload.private": "업로드한 영상이 비공개 상태로 확인되지 않았습니다.",
};

const SEVERITY: Record<string, string> = { blocker: "막힘", major: "중요", minor: "가벼움" };

type Props = { id: CardName; view: CardView | undefined; onRetried: () => void; onDetails: () => void; onClose: () => void };

export function OwnerChoice({ id, view, onRetried, onDetails, onClose }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const info = CARD_INFO[id];
  const checks = view?.failed_checks ?? [];
  const canRetry = view?.state === "needs_owner";

  async function retry() {
    if (!view) return;
    setBusy(true);
    try {
      await api.post<CardView>(`/cards/${view.id}/retry`);
      onRetried();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`${info.name} 결정`} onClick={onClose} data-testid="owner-choice">
      <div className="modal modal-narrow" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <strong>{info.name} · 결정 필요</strong>
          <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="닫기" title="닫기 (Esc)">
            ✕
          </button>
        </div>
        <p className="muted">
          {!view
            ? "불러오는 중…"
            : checks.length > 0
              ? `${attemptText(view.attempt)}까지 해 봤지만 아래 확인을 통과하지 못해 멈췄습니다.`
              : `${attemptText(view.attempt)}까지 해 봤지만 끝내지 못해 멈췄습니다.`}
        </p>
        {checks.length > 0 && (
          <ul className="choice-checks" data-testid="owner-choice-checks">
            {checks.map((c) => (
              <li key={c.id}>
                <span className={`pill${c.severity === "minor" ? "" : " pill-warn"}`}>{SEVERITY[c.severity] ?? c.severity}</span>
                <span>
                  {CHECK_TEXT[c.id] ?? c.detail}
                  <span className="muted mono choice-id">{c.id}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {canRetry && <p className="muted">한 번 더 시도하면 이 카드를 마지막 한 번 다시 돌립니다. 또 실패하면 여기로 돌아옵니다.</p>}
        {error && <p role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            닫기
          </button>
          <button type="button" className="btn btn-ghost" onClick={onDetails} data-testid="owner-choice-details">
            자세히 보기
          </button>
          {canRetry && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void retry()} data-testid="owner-choice-retry">
              한 번 더 시도
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
