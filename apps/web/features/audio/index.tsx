// /audio: the audio card's edl.audio (loudness target and measurement, true peak, denoise, BGM, ducking) with a player
// for audio.master. The owner changes the sound with a note: POST /cards/:id/reorder { note }, which the audio card
// turns into loudness target, denoise strength and BGM gain within the order-settings ranges (change 018).
import { useState } from "react";
import { Route, Routes, useParams } from "react-router";
import { rerunSet, type EdlAudio, type Order, type ReorderRequest } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { ToolDefaults } from "../../src/lib/ToolDefaults.tsx";
import { CardStrip, RerunNote, fileUrl, findCard, useLiveBoard, useRoleJson } from "../captions-picker/cardData.tsx";

const RERUN = rerunSet({ kind: "reorder", card: "audio" }).cards;

const DENOISE_LABEL: Record<string, string> = { off: "끔", low: "약하게", medium: "보통", high: "강하게" };

function db(n: number, unit: string): string {
  return `${n.toFixed(1)} ${unit}`;
}

function AudioView() {
  const { videoId = "" } = useParams();
  const board = useLiveBoard(videoId);
  const card = findCard(board.data, "audio");
  const edl = useRoleJson<EdlAudio>(videoId, card, "edl.audio");
  const master = card?.outputs.find((o) => o.role === "audio.master")?.path ?? null;
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<Order | null>(null);

  async function send() {
    if (!card || note.trim() === "") return;
    setBusy(true);
    try {
      const body: ReorderRequest = { note: note.trim() };
      setSent(await api.post<Order>(`/cards/${card.id}/reorder`, body));
      setNote("");
      setError(null);
      await board.reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const a = edl.data;
  return (
    <section data-testid="audio">
      <h1>오디오</h1>
      <p className="muted mono">{videoId}</p>
      <CardStrip board={board.data} cards={RERUN.slice(0, 4)} videoId={videoId} />
      {(board.error ?? edl.error) && <p role="alert">{board.error ?? edl.error}</p>}
      {edl.missing && <p>audio 카드의 edl.audio가 아직 없습니다.</p>}
      {error && <p role="alert">{error}</p>}
      {sent && <RerunNote cards={RERUN} skipped="cut" />}
      {master && (
        <div className="panel">
          <audio controls preload="none" src={fileUrl(videoId, master)} data-testid="audio-master" style={{ width: "100%" }} />
        </div>
      )}
      {a && (
        <table data-testid="audio-settings">
          <tbody>
            <tr>
              <th>목표 음량</th>
              <td className="mono">{db(a.loudness.target_lufs, "LUFS")}</td>
            </tr>
            <tr>
              <th>측정 음량</th>
              <td className="mono">{db(a.loudness.measured_lufs, "LUFS")}</td>
            </tr>
            <tr>
              <th>최고 피크</th>
              <td className="mono">{db(a.loudness.true_peak_dbtp, "dBTP")}</td>
            </tr>
            <tr>
              <th>잡음 제거</th>
              <td>{DENOISE_LABEL[a.denoise.strength] ?? a.denoise.strength}</td>
            </tr>
            <tr>
              <th>배경 음악</th>
              <td>{a.bgm ? `${a.bgm.track} · ${db(a.bgm.gain_db, "dB")}` : "없음"}</td>
            </tr>
            <tr>
              <th>말할 때 음악 줄임</th>
              <td>{a.ducking.length}구간</td>
            </tr>
          </tbody>
        </table>
      )}
      {card && (
        <div className="panel">
          <h2>소리 바꾸기</h2>
          <p className="muted">메모를 보내면 audio 카드가 음량, 잡음 제거, 배경 음악 크기를 정해 다시 돕니다.</p>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="예: 목소리를 조금 더 크게, 잡음 제거는 약하게"
            aria-label="오디오 메모"
            data-testid="audio-note"
            rows={3}
            style={{ width: "100%" }}
          />
          <button type="button" disabled={busy || note.trim() === ""} onClick={() => void send()} data-testid="audio-send">
            다시 돌리기
          </button>
        </div>
      )}
    </section>
  );
}

export default function AudioScreen() {
  return (
    <Routes>
      <Route index element={<ToolDefaults tool="audio" />} />
      <Route path=":videoId" element={<AudioView />} />
    </Routes>
  );
}
