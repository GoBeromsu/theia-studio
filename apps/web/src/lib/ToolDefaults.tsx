// Global defaults page of one editing tool (자막, 모션, 컷 편집, 오디오), opened from the sidebar. Settings that apply
// to every new video live here; choices for one video are made on that video's screen, opened from its board.
// Values that have a global setting are edited with the same GET/PUT /settings the settings screen uses.
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { DenoiseStrength, OrderSettings, Settings, SettingsPatch, VideoList } from "@studio/contracts";
import { api, errorText } from "./api.ts";
import { useApi } from "./useApi.ts";

export type Tool = "captions-picker" | "motion-picker" | "cut-timeline" | "audio";

const TOOL: Record<Tool, { name: string; intro: string; learned: string }> = {
  "captions-picker": {
    name: "자막",
    intro: "모든 영상에 쓰는 자막 설정입니다.",
    learned: "자막 스타일은 승인한 영상에서 고른 스타일을 다음 영상의 기본값으로 이어 씁니다.",
  },
  "motion-picker": {
    name: "모션",
    intro: "모든 영상에 쓰는 모션 그래픽 설정입니다.",
    learned: "모션 스타일은 승인한 영상에서 고른 후보를 다음 영상의 기본값으로 이어 씁니다.",
  },
  "cut-timeline": {
    name: "컷 편집",
    intro: "모든 영상에 쓰는 컷 편집 설정입니다.",
    learned: "콜드 오픈 같은 컷 선택은 승인한 영상에서 고른 값을 다음 영상의 기본값으로 이어 씁니다.",
  },
  audio: {
    name: "오디오",
    intro: "새 영상을 주문할 때 처음 들어가는 오디오 기본값입니다. 주문 화면에서 영상마다 바꿀 수 있습니다.",
    learned: "",
  },
};

function useSettingsSave() {
  const loaded = useApi<Settings>("/settings");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  async function save(patch: SettingsPatch) {
    setBusy(true);
    try {
      loaded.setData(await api.put<Settings>("/settings", patch));
      setNote({ ok: true, text: "저장했습니다." });
    } catch (err) {
      setNote({ ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }
  return { settings: loaded.data, error: loaded.error, busy, note, save };
}

function Saved({ note }: { note: { ok: boolean; text: string } | null }) {
  if (!note) return null;
  return note.ok ? <span className="muted">{note.text}</span> : <span role="alert">{note.text}</span>;
}

function AudioDefaults() {
  const { settings, error, busy, note, save } = useSettingsSave();
  const [form, setForm] = useState<OrderSettings | null>(null);
  useEffect(() => {
    if (settings) setForm(settings.default_order_settings);
  }, [settings]);
  if (error) return <p role="alert">{error}</p>;
  if (!form || !settings) return <p className="muted">불러오는 중…</p>;
  const changed = JSON.stringify(form) !== JSON.stringify(settings.default_order_settings);
  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault();
        void save({ default_order_settings: form });
      }}
    >
      <h2>기본값</h2>
      <label>
        목표 음량 (LUFS)
        <br />
        <input
          type="number"
          required
          step={0.5}
          value={form.loudness_target_lufs}
          onChange={(e) => setForm({ ...form, loudness_target_lufs: e.target.valueAsNumber })}
          data-testid="tool-loudness"
        />
      </label>
      <label>
        잡음 줄이기
        <br />
        <select value={form.denoise_strength} onChange={(e) => setForm({ ...form, denoise_strength: e.target.value as DenoiseStrength })} data-testid="tool-denoise">
          <option value="off">끔</option>
          <option value="low">약하게</option>
          <option value="medium">보통</option>
          <option value="high">강하게</option>
        </select>
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={form.bgm !== null}
          onChange={(e) => setForm({ ...form, bgm: e.target.checked ? { track: "", gain_db: -20 } : null })}
          data-testid="tool-bgm-on"
        />{" "}
        배경 음악 깔기
      </label>
      {form.bgm && (
        <>
          <label>
            음악 파일
            <br />
            <input required size={40} value={form.bgm.track} onChange={(e) => form.bgm && setForm({ ...form, bgm: { ...form.bgm, track: e.target.value } })} />
          </label>
          <label>
            음악 크기 (dB)
            <br />
            <input
              type="number"
              required
              value={form.bgm.gain_db}
              onChange={(e) => form.bgm && setForm({ ...form, bgm: { ...form.bgm, gain_db: e.target.valueAsNumber } })}
            />
          </label>
        </>
      )}
      <div className="tool-actions">
        <button type="submit" className="btn btn-primary" disabled={busy || !changed}>
          저장
        </button>
        <Saved note={note} />
      </div>
    </form>
  );
}

function CaptionLanguage() {
  const { settings, error, busy, note, save } = useSettingsSave();
  const [lang, setLang] = useState("");
  useEffect(() => {
    if (settings) setLang(settings.transcribe_language);
  }, [settings]);
  if (error) return <p role="alert">{error}</p>;
  if (!settings) return <p className="muted">불러오는 중…</p>;
  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault();
        void save({ transcribe_language: lang });
      }}
    >
      <h2>자막 언어</h2>
      <label>
        받아쓰기와 자막에 쓰는 언어 (예: ko, en)
        <br />
        <input required pattern="^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$" value={lang} onChange={(e) => setLang(e.target.value)} data-testid="tool-language" />
      </label>
      <div className="tool-actions">
        <button type="submit" className="btn btn-primary" disabled={busy || lang === settings.transcribe_language}>
          저장
        </button>
        <Saved note={note} />
      </div>
    </form>
  );
}

function PerVideo({ tool, children }: { tool: Tool; children?: ReactNode }) {
  const { data } = useApi<VideoList>("/videos");
  const videos = data?.videos ?? [];
  return (
    <div className="panel">
      <h2>영상별로 고르기</h2>
      {children}
      <p className="muted">한 영상에서 고르려면 그 영상의 보드에서 카드를 눌러 화면을 여세요.</p>
      {videos.length > 0 && (
        <ul className="video-list" data-testid="video-list">
          {videos.map((v) => (
            <li key={v.id}>
              <Link to={`/${tool}/${v.id}`}>
                <span className={`dot-state video-${v.status}`} aria-hidden="true" />
                <span className="row-name">{v.title ?? v.source.path.split("/").pop()}</span>
                <span className="muted mono row-id">{v.id}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ToolDefaults({ tool }: { tool: Tool }) {
  const t = TOOL[tool];
  return (
    <section className="tool-defaults" data-testid="tool-defaults" data-tool={tool}>
      <h1 className="page-title">{t.name} 전역 설정</h1>
      <p className="muted">{t.intro}</p>
      {tool === "audio" && <AudioDefaults />}
      {tool === "captions-picker" && <CaptionLanguage />}
      {t.learned && (
        <div className="panel">
          <h2>스타일 기본값</h2>
          <p>{t.learned}</p>
          <ol>
            <li>영상 보드에서 {t.name} 카드를 눌러 화면을 엽니다.</li>
            <li>후보 중 하나를 고르고 영상을 승인합니다.</li>
            <li>그 선택이 다음 영상의 기본값이 됩니다.</li>
          </ol>
        </div>
      )}
      <PerVideo tool={tool} />
    </section>
  );
}
