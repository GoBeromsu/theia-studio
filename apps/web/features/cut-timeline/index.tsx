// /cut-timeline: the cut card's edl.base on a source-time timeline (AC25). Every removed range shows its
// removed[].reason; the owner can restore a removed range or re-request one range (removed or kept) with a note. Both
// go through C7 POST /videos/:id/owner-edits (kind restore | rerequest) and re-run from cut (plan 4.5 rule 3, first
// row). Segment order is fixed: there is no reorder or drag control on this screen.
import { useState } from "react";
import { Route, Routes, useParams } from "react-router";
import { rerunSet, type EdlBase, type OwnerEdit, type OwnerEditCreate, type OwnerEditList } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useApi } from "../../src/lib/useApi.ts";
import { ToolDefaults } from "../../src/lib/ToolDefaults.tsx";
import { CardStrip, RerunNote, findCard, useLiveBoard, useRoleJson } from "../captions-picker/cardData.tsx";
import { formatMs } from "../motion-picker/model.ts";
import { latestEdits, timelineItems, type TimelineItem } from "./model.ts";

const RERUN = rerunSet({ kind: "reorder", card: "cut" }).cards;

const KIND_LABEL: Record<string, string> = {
  silence: "침묵",
  filler: "군더더기 말",
  retake: "다시 찍음",
  mistake: "실수",
  off_topic: "주제 밖",
  other: "기타",
};

const EDIT_LABEL: Record<OwnerEdit["kind"], string> = { restore: "되살리기 요청됨", rerequest: "다시 주문됨" };

function TimelineBar({ items }: { items: readonly TimelineItem[] }) {
  return (
    <div data-testid="cut-timeline-bar" style={{ position: "relative", height: 36, background: "var(--track)", borderRadius: 4, margin: "12px 0" }}>
      {items.map((it) => (
        <div
          key={it.id}
          data-testid={it.kind === "kept" ? "timeline-segment" : "timeline-removed"}
          data-id={it.id}
          title={it.kind === "removed" ? `${it.id} · ${it.reason}` : it.id}
          style={{
            position: "absolute",
            top: it.kind === "kept" ? 4 : 0,
            bottom: it.kind === "kept" ? 4 : 0,
            left: `${it.leftPct}%`,
            width: `max(${it.widthPct}%, 2px)`,
            background: it.kind === "kept" ? "var(--accent)" : "var(--red)",
            borderRadius: 2,
          }}
        />
      ))}
    </div>
  );
}

function RangeRow({ item, edit, busy, onEdit }: { item: TimelineItem; edit: OwnerEdit | undefined; busy: boolean; onEdit: (body: OwnerEditCreate) => void }) {
  const [note, setNote] = useState("");
  const removed = item.kind === "removed";
  return (
    <tr data-testid={removed ? "removed-span" : "kept-segment"} data-id={item.id} data-edit={edit?.kind ?? ""}>
      <td className="mono">{item.id}</td>
      <td className="mono">
        {formatMs(item.startMs)}–{formatMs(item.endMs)}
      </td>
      <td>{removed ? <span className={"fail"}>잘림 · {KIND_LABEL[item.removedKind] ?? item.removedKind}</span> : <span className="pass">남김</span>}</td>
      <td data-testid={removed ? "removed-reason" : undefined}>{removed ? item.reason : ""}</td>
      <td>{edit && <span data-testid="edit-status">{EDIT_LABEL[edit.kind]}</span>}</td>
      <td>
        <div className="blocker-actions">
          {removed && (
            <button type="button" disabled={busy || edit?.kind === "restore"} onClick={() => onEdit({ kind: "restore", target_id: item.id })} data-testid="restore">
              되살리기
            </button>
          )}
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="다시 주문 메모" data-testid="rerequest-note" />
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              const n = note.trim();
              onEdit(n ? { kind: "rerequest", target_id: item.id, note: n } : { kind: "rerequest", target_id: item.id });
              setNote("");
            }}
            data-testid="rerequest"
          >
            이 구간 다시 주문
          </button>
        </div>
      </td>
    </tr>
  );
}

function CutTimelineView() {
  const { videoId = "" } = useParams();
  const board = useLiveBoard(videoId);
  const edl = useRoleJson<EdlBase>(videoId, findCard(board.data, "cut"), "edl.base");
  const edits = useApi<OwnerEditList>(`/videos/${videoId}/owner-edits`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<OwnerEdit | null>(null);

  async function edit(body: OwnerEditCreate) {
    setBusy(true);
    try {
      setSent(await api.post<OwnerEdit>(`/videos/${videoId}/owner-edits`, body));
      setError(null);
      await Promise.all([edits.reload(), board.reload()]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const items = edl.data ? timelineItems(edl.data) : [];
  const latest = latestEdits(edits.data?.owner_edits ?? []);
  const removedCount = items.filter((i) => i.kind === "removed").length;
  return (
    <section data-testid="cut-timeline">
      <h1>컷 타임라인</h1>
      <p className="muted mono">{videoId}</p>
      <CardStrip board={board.data} cards={RERUN.slice(0, 4)} videoId={videoId} />
      {(board.error ?? edits.error ?? edl.error) && <p role="alert">{board.error ?? edits.error ?? edl.error}</p>}
      {edl.missing && <p>cut 카드의 edl.base가 아직 없습니다.</p>}
      {error && <p role="alert">{error}</p>}
      {sent && <RerunNote cards={RERUN} skipped="preflight" />}
      {edl.data && (
        <>
          <p className="muted">
            원본 {formatMs(edl.data.source.duration_ms)} · 남긴 구간 {edl.data.segments.length}개 · 잘린 구간 {removedCount}개. 구간 순서는 바꾸지 않습니다.
          </p>
          <TimelineBar items={items} />
          <table data-testid="cut-ranges">
            <thead>
              <tr>
                <th>구간</th>
                <th>원본 시간</th>
                <th>상태</th>
                <th>잘린 이유</th>
                <th>요청</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((it) => (
                <RangeRow key={it.id} item={it} edit={latest.get(it.id)} busy={busy} onEdit={(body) => void edit(body)} />
              ))}
            </tbody>
          </table>
        </>
      )}
      {(edits.data?.owner_edits.length ?? 0) > 0 && (
        <div className="panel">
          <h2>소유자 요청 기록</h2>
          <ul>
            {edits.data!.owner_edits.map((e) => (
              <li key={e.id} data-testid="owner-edit" data-kind={e.kind} data-target={e.target_id}>
                <span className="mono">{e.target_id}</span> {EDIT_LABEL[e.kind]} {e.note && <span>· {e.note}</span>} <span className="muted">{e.created_at}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export default function CutTimelineScreen() {
  return (
    <Routes>
      <Route index element={<ToolDefaults tool="cut-timeline" />} />
      <Route path=":videoId" element={<CutTimelineView />} />
    </Routes>
  );
}
