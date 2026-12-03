// One blocker with its one-click "진행 / 진행 안 함" pair and an optional note (C6, AC27). machine_check blockers
// show no decision buttons: only a later passing attempt closes them.
import { useState } from "react";
import type { BlockerDecision as BlockerDecisionRow, BlockerDecisionRequest, BlockerDecisionValue } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { SCOPE_LABEL, STATUS_LABEL, type LiveBlocker } from "./model.ts";

export function BlockerDecision({
  blocker,
  onDecided,
  compact = false,
}: {
  blocker: LiveBlocker;
  onDecided?: (row: BlockerDecisionRow) => void;
  compact?: boolean;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(decision: BlockerDecisionValue) {
    const body: BlockerDecisionRequest = note.trim() === "" ? { decision } : { decision, note: note.trim() };
    setBusy(true);
    try {
      const row = await api.post<BlockerDecisionRow>(`/blockers/${blocker.id}/decision`, body);
      setError(null);
      setNote("");
      onDecided?.(row);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const answered = blocker.status === "yes";
  return (
    <div className={`blocker blocker-${blocker.scope} blocker-status-${blocker.status}${compact ? " blocker-compact" : ""} nodrag nowheel`} data-testid="blocker" data-blocker-id={blocker.id} data-scope={blocker.scope}>
      <div className="blocker-body">
        <div className="blocker-head">
          <span className={`pill pill-${blocker.scope}`}>{SCOPE_LABEL[blocker.scope]}</span>
          <strong>{blocker.card}</strong>
          {!compact && blocker.rule && <span className="muted mono">{blocker.rule}</span>}
          {!compact && <span className="muted mono">{blocker.target.role}</span>}
          <span className="blocker-status" data-testid="blocker-status">
            {STATUS_LABEL[blocker.status]}
          </span>
        </div>
        <div className="blocker-detail">{blocker.detail}</div>
        {blocker.status === "no" && blocker.note && (
          <div className="muted" data-testid="decision-note-shown">
            메모: {blocker.note}
          </div>
        )}
        {!compact && !answered && <div className="muted mono blocker-target">{blocker.target.sha256.slice(0, 12)}</div>}
      </div>
      {blocker.scope === "machine_check" ? (
        <div className="muted blocker-side" data-testid="machine-check-note">
          결정 버튼 없음: 뒤 시도가 통과해야 풀립니다.
        </div>
      ) : (
        <div className="blocker-actions blocker-side">
          <button type="button" className="primary" disabled={busy} onClick={() => void decide("yes")} data-testid="decide-yes">
            진행
          </button>
          <button type="button" disabled={busy} onClick={() => void decide("no")} data-testid="decide-no">
            진행 안 함
          </button>
          <input
            type="text"
            placeholder="메모 (선택)"
            aria-label="메모"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            data-testid="decision-note"
          />
        </div>
      )}
      {error && (
        <div role="alert" className="fail">
          {error}
        </div>
      )}
    </div>
  );
}
