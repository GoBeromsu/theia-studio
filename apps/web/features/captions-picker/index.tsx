// /captions-picker: caption-style candidates (slot captions.style, AC22) previewed over the owner's own video, picked
// with one click through C7 PUT /videos/:id/selections. A pick re-runs from assemble; captions does not run again
// (plan 4.5 rule 3, last rows).
import { useEffect, useState } from "react";
import { Route, Routes, useParams } from "react-router";
import { rerunSet, type Candidate, type CandidateList, type CaptionStyle, type SelectionList, type SelectionsResult, type StyleSuggestionList } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useApi } from "../../src/lib/useApi.ts";
import { ToolDefaults } from "../../src/lib/ToolDefaults.tsx";
import { EvidenceLinks } from "../evidence/EvidenceLinks.tsx";
import { CardStrip, RerunNote, fileUrl, findCard, useLiveBoard } from "./cardData.tsx";

const SLOT = "captions.style";
const RERUN = rerunSet({ kind: "selection", slot: SLOT }).cards;

interface StylePreview {
  style: CaptionStyle;
  sample: string;
}

const isImage = (p: string) => /\.(png|jpe?g|webp)$/i.test(p);
const isVideo = (p: string) => /\.(mp4|webm|mov)$/i.test(p);

/** A JSON preview (captions card: `{style, sample}`) names the style and a sample cue; it is drawn over the owner's video. */
function StyleOverlay({ preview }: { preview: StylePreview }) {
  const { style } = preview;
  const top = style.position === "top" ? "6%" : style.position === "middle" ? "50%" : "auto";
  const bottom = style.position === "bottom" ? "8%" : "auto";
  const outline = style.outline_color;
  return (
    <div
      data-testid="caption-overlay"
      style={{
        position: "absolute",
        left: "5%",
        right: "5%",
        top,
        bottom,
        transform: style.position === "middle" ? "translateY(-50%)" : undefined,
        textAlign: "center",
        fontFamily: `${style.font}, system-ui, sans-serif`,
        fontWeight: 700,
        // size_px is on a 1920 px wide frame; cqw keeps it proportional to the preview width
        fontSize: `${(style.size_px / 1920) * 100}cqw`,
        color: style.color,
        textShadow: `-2px -2px 0 ${outline}, 2px -2px 0 ${outline}, -2px 2px 0 ${outline}, 2px 2px 0 ${outline}`,
        pointerEvents: "none",
      }}
    >
      {preview.sample}
    </div>
  );
}

function PreviewFrame({ videoId, candidate, videoPath }: { videoId: string; candidate: Candidate; videoPath: string | null }) {
  const path = candidate.preview_path;
  const [preview, setPreview] = useState<StylePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rendered = isImage(path) || isVideo(path);

  useEffect(() => {
    if (rendered) return;
    let live = true;
    fetch(fileUrl(videoId, path))
      .then(async (res) => {
        if (!res.ok) throw new Error(`${res.status}`);
        return (await res.json()) as StylePreview;
      })
      .then((p) => live && setPreview(p))
      .catch((err: unknown) => live && setError(`미리보기를 읽지 못했습니다 (${errorText(err)})`));
    return () => {
      live = false;
    };
  }, [videoId, path, rendered]);

  if (isImage(path)) return <img data-testid="rendered-preview" src={fileUrl(videoId, path)} alt={candidate.label} style={{ width: "100%" }} />;
  if (isVideo(path)) return <video data-testid="rendered-preview" src={fileUrl(videoId, path)} controls muted preload="metadata" style={{ width: "100%" }} />;
  return (
    <div style={{ position: "relative", aspectRatio: "16 / 9", background: "#000", containerType: "inline-size" }}>
      {videoPath ? (
        <video data-testid="owner-video" src={fileUrl(videoId, videoPath)} muted loop autoPlay playsInline preload="metadata" style={{ width: "100%", height: "100%", objectFit: "contain" }} />
      ) : (
        <p className="muted" style={{ color: "#ccc", padding: 8 }}>
          영상 미리보기(assemble proxy)가 아직 없습니다
        </p>
      )}
      {preview && <StyleOverlay preview={preview} />}
      {error && (
        <p role="alert" style={{ position: "absolute", top: 0, color: "#fff" }}>
          {error}
        </p>
      )}
    </div>
  );
}

function CaptionDensityEvidence() {
  const { data } = useApi<StyleSuggestionList>("/insight/style-suggestions");
  const density = data?.suggestions.filter((s) => s.kind === "caption_density") ?? [];
  if (density.length === 0) return null;
  return (
    <div className="panel" data-testid="caption-density">
      <h2>자막 밀도 추천</h2>
      {density.map((s) => (
        <div key={s.id}>
          초당 {s.value} 단어 · {s.rationale}
          <EvidenceLinks refs={s.evidence_video_ids.map((id) => ({ kind: "ref_video", id }))} />
        </div>
      ))}
    </div>
  );
}

function CaptionsView() {
  const { videoId = "" } = useParams();
  const board = useLiveBoard(videoId);
  const candidates = useApi<CandidateList>(`/videos/${videoId}/candidates?card=captions&slot=${SLOT}`);
  const selections = useApi<SelectionList>(`/videos/${videoId}/selections`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<SelectionsResult | null>(null);

  const current = selections.data?.selections.find((s) => s.slot === SLOT)?.value ?? null;
  const proxy = findCard(board.data, "assemble")?.outputs.find((o) => o.role === "proxy")?.path ?? null;
  const list = candidates.data?.candidates.filter((c) => c.slot === SLOT) ?? [];

  async function pick(candidateId: string) {
    setBusy(true);
    try {
      const body: SelectionList = { selections: [{ slot: SLOT, value: candidateId }] };
      setPicked(await api.put<SelectionsResult>(`/videos/${videoId}/selections`, body));
      setError(null);
      await Promise.all([selections.reload(), candidates.reload(), board.reload()]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const loadError = candidates.error ?? selections.error ?? board.error;
  return (
    <section data-testid="captions-picker">
      <h1>자막 스타일</h1>
      <p className="muted mono">{videoId}</p>
      <CardStrip board={board.data} cards={["captions", ...RERUN.slice(0, 3)]} videoId={videoId} />
      {loadError && <p role="alert">{loadError}</p>}
      {error && <p role="alert">{error}</p>}
      {picked?.order && <RerunNote cards={RERUN} skipped="captions" />}
      {candidates.data && list.length === 0 && <p>자막 스타일 후보가 아직 없습니다. captions 카드가 끝나면 나옵니다.</p>}
      <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(360px, 1fr))" }}>
        {list.map((c) => {
          const selected = current === c.candidate_id;
          return (
            <div key={c.id} className="panel" data-testid="caption-preview" data-candidate-id={c.candidate_id} data-selected={selected}>
              <PreviewFrame videoId={videoId} candidate={c} videoPath={proxy} />
              <p>
                <strong>{c.label}</strong> <span className="muted mono">{c.candidate_id}</span>
              </p>
              <button type="button" disabled={busy || selected} onClick={() => void pick(c.candidate_id)} data-testid="pick-style">
                {selected ? "선택됨" : "이 스타일로"}
              </button>
            </div>
          );
        })}
      </div>
      <CaptionDensityEvidence />
    </section>
  );
}

export default function CaptionsPickerScreen() {
  return (
    <Routes>
      <Route index element={<ToolDefaults tool="captions-picker" />} />
      <Route path=":videoId" element={<CaptionsView />} />
    </Routes>
  );
}
