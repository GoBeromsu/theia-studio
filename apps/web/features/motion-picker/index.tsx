// /motion-picker: the motion card's recommended segments (AC23), each with its candidates. Pick and exclude write
// C7 PUT /videos/:id/selections (slot motion.seg.<n>, value null = exclude) and re-run from assemble; a per-segment
// re-request is POST /cards/:id/reorder with `segments: [n]`, which regenerates only that segment and keeps the other
// segments' candidates and choices (plan 4.5 rule 3, C2 edl-overlays).
import { useState } from "react";
import { Route, Routes, useParams } from "react-router";
import { rerunSet, type CandidateList, type EdlOverlays, type Order, type ReorderRequest, type SelectionList, type SelectionsResult } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useApi } from "../../src/lib/useApi.ts";
import { ToolDefaults } from "../../src/lib/ToolDefaults.tsx";
import { CardStrip, RerunNote, fileUrl, findCard, useLiveBoard, useRoleJson } from "../captions-picker/cardData.tsx";
import { formatMs, motionSegments, type MotionSegment } from "./model.ts";

const PICK_RERUN = rerunSet({ kind: "selection", slot: "motion.seg.*" }).cards;
const SEGMENT_RERUN = rerunSet({ kind: "reorder", card: "motion" }).cards;

type Notice = { kind: "selection"; result: SelectionsResult } | { kind: "rerequest"; seg: number; order: Order };

function SegmentPanel({ videoId, s, busy, onSelect, onRerequest }: { videoId: string; s: MotionSegment; busy: boolean; onSelect: (value: string | null) => void; onRerequest: (note: string) => void }) {
  const [note, setNote] = useState("");
  const pickedId = s.choice.kind === "picked" ? s.choice.candidateId : null;
  return (
    <div className="panel" data-testid="motion-segment" data-seg={s.seg} data-choice={s.choice.kind} data-picked={pickedId ?? ""}>
      <h2>
        구간 {s.seg}{" "}
        {s.startMs !== null && s.endMs !== null && (
          <span className="muted mono">
            {formatMs(s.startMs)}–{formatMs(s.endMs)}
          </span>
        )}
      </h2>
      {s.reason && <p className="muted">추천 이유: {s.reason}</p>}
      <p data-testid="segment-choice">{s.choice.kind === "excluded" ? "뺌" : s.choice.kind === "picked" ? `선택: ${pickedId}` : "선택 없음"}</p>
      <div className="grid">
        {s.candidates.map((c) => {
          const selected = pickedId === c.candidate_id;
          return (
            <div key={c.id} data-testid="motion-candidate" data-candidate-id={c.candidate_id} data-selected={selected} style={{ border: selected ? "2px solid var(--accent)" : "1px solid var(--border)", borderRadius: 6, padding: 6 }}>
              {/\.(mp4|webm|mov)$/i.test(c.preview_path) ? (
                <video src={fileUrl(videoId, c.preview_path)} muted controls preload="metadata" style={{ width: "100%" }} />
              ) : (
                <img src={fileUrl(videoId, c.preview_path)} alt={c.label} style={{ width: "100%" }} />
              )}
              <div>{c.label}</div>
              <button type="button" disabled={busy || selected} onClick={() => onSelect(c.candidate_id)} data-testid="pick-candidate">
                {selected ? "선택됨" : "고르기"}
              </button>
            </div>
          );
        })}
      </div>
      <div className="blocker-actions">
        <button type="button" disabled={busy || s.choice.kind === "excluded"} onClick={() => onSelect(null)} data-testid="exclude-segment">
          이 구간 빼기
        </button>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="다시 주문 메모(선택)" data-testid="rerequest-note" />
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            onRerequest(note.trim());
            setNote("");
          }}
          data-testid="rerequest-segment"
        >
          이 구간 다시 주문
        </button>
      </div>
    </div>
  );
}

function MotionView() {
  const { videoId = "" } = useParams();
  const board = useLiveBoard(videoId);
  const motion = findCard(board.data, "motion");
  const overlays = useRoleJson<EdlOverlays>(videoId, motion, "edl.overlays");
  const candidates = useApi<CandidateList>(`/videos/${videoId}/candidates?card=motion&slot=motion.seg.*`);
  const selections = useApi<SelectionList>(`/videos/${videoId}/selections`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const segments = candidates.data && selections.data ? motionSegments(candidates.data.candidates, overlays.data, selections.data.selections) : [];

  async function run(action: () => Promise<Notice>) {
    setBusy(true);
    try {
      setNotice(await action());
      setError(null);
      await Promise.all([selections.reload(), candidates.reload(), board.reload()]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const select = (s: MotionSegment, value: string | null) =>
    run(async () => {
      const body: SelectionList = { selections: [{ slot: s.slot, value }] };
      return { kind: "selection", result: await api.put<SelectionsResult>(`/videos/${videoId}/selections`, body) };
    });

  const rerequest = (s: MotionSegment, note: string) =>
    run(async () => {
      if (!motion) throw new Error("motion 카드가 보드에 없습니다");
      const body: ReorderRequest = note ? { segments: [s.seg], note } : { segments: [s.seg] };
      return { kind: "rerequest", seg: s.seg, order: await api.post<Order>(`/cards/${motion.id}/reorder`, body) };
    });

  const loadError = candidates.error ?? selections.error ?? board.error;
  return (
    <section data-testid="motion-picker">
      <h1>모션 그래픽</h1>
      <p className="muted mono">{videoId}</p>
      <CardStrip board={board.data} cards={["motion", ...PICK_RERUN.slice(0, 3)]} videoId={videoId} />
      {loadError && <p role="alert">{loadError}</p>}
      {overlays.error && <p className="muted">{overlays.error}. 구간 시간과 이유 없이 후보만 보여 줍니다.</p>}
      {error && <p role="alert">{error}</p>}
      {notice?.kind === "selection" && notice.result.order && <RerunNote cards={PICK_RERUN} skipped="motion" />}
      {notice?.kind === "rerequest" && (
        <p data-testid="rerequest-notice">
          구간 {notice.seg}만 다시 주문했습니다 (주문 <span className="mono">{notice.order.id}</span>). 다른 구간의 후보와 선택은 그대로입니다. 다시 도는 카드:{" "}
          <span className="mono">{SEGMENT_RERUN.join(", ")}</span>
        </p>
      )}
      {candidates.data && segments.length === 0 && <p>추천 구간이 아직 없습니다. motion 카드가 끝나면 나옵니다.</p>}
      {segments.map((s) => (
        <SegmentPanel key={s.seg} videoId={videoId} s={s} busy={busy} onSelect={(v) => void select(s, v)} onRerequest={(note) => void rerequest(s, note)} />
      ))}
    </section>
  );
}

export default function MotionPickerScreen() {
  return (
    <Routes>
      <Route index element={<ToolDefaults tool="motion-picker" />} />
      <Route path=":videoId" element={<MotionView />} />
    </Routes>
  );
}
