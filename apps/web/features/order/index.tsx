// /order: one order for one recording (POST /videos, C7) with the audio settings of AC24: loudness target (default
// -14 LUFS, ±1, true peak -1 dBTP or lower), noise-reduction strength and BGM on/off. Defaults come from
// /settings default_order_settings.
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import type { DenoiseStrength, OrderCreate, OrderSettings, Settings, Video } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useApi } from "../../src/lib/useApi.ts";

const DENOISE: { value: DenoiseStrength; label: string }[] = [
  { value: "off", label: "끔" },
  { value: "low", label: "약하게" },
  { value: "medium", label: "보통" },
  { value: "high", label: "강하게" },
];

export default function OrderScreen() {
  const navigate = useNavigate();
  const settings = useApi<Settings>("/settings");
  const [sourcePath, setSourcePath] = useState("");
  const [titleHint, setTitleHint] = useState("");
  const [loudness, setLoudness] = useState(-14);
  const [denoise, setDenoise] = useState<DenoiseStrength>("medium");
  const [bgmOn, setBgmOn] = useState(false);
  const [bgmTrack, setBgmTrack] = useState("");
  const [bgmGain, setBgmGain] = useState(-20);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = settings.data?.default_order_settings;
    if (!d) return;
    setLoudness(d.loudness_target_lufs);
    setDenoise(d.denoise_strength);
    setBgmOn(d.bgm !== null);
    if (d.bgm) {
      setBgmTrack(d.bgm.track);
      setBgmGain(d.bgm.gain_db);
    }
  }, [settings.data]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const orderSettings: OrderSettings = {
      loudness_target_lufs: loudness,
      denoise_strength: denoise,
      bgm: bgmOn ? { track: bgmTrack, gain_db: bgmGain } : null,
    };
    const body: OrderCreate = { source_path: sourcePath.trim(), settings: orderSettings };
    if (titleHint.trim() !== "") body.title_hint = titleHint.trim();
    setBusy(true);
    try {
      const video = await api.post<Video>("/videos", body);
      navigate(`/board/${video.id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h1>주문</h1>
      <form className="panel" onSubmit={(e) => void submit(e)} data-testid="order-form">
        <label>
          녹화본 경로
          <br />
          <input required size={60} value={sourcePath} onChange={(e) => setSourcePath(e.target.value)} placeholder="~/Movies/rec.mov" data-testid="source-path" />
        </label>
        <label>
          제목 힌트 (선택)
          <br />
          <input size={60} value={titleHint} onChange={(e) => setTitleHint(e.target.value)} data-testid="title-hint" />
        </label>
        <fieldset>
          <legend>오디오</legend>
          <label>
            음량 목표 (LUFS)
            <br />
            <input
              type="number"
              min={-40}
              max={0}
              step={0.5}
              required
              value={loudness}
              onChange={(e) => setLoudness(e.target.valueAsNumber)}
              data-testid="loudness"
            />{" "}
            <span className="muted">허용 ±1 LUFS, true peak -1 dBTP 이하</span>
          </label>
          <label>
            잡음 제거 강도
            <br />
            <select value={denoise} onChange={(e) => setDenoise(e.target.value as DenoiseStrength)} data-testid="denoise">
              {DENOISE.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            <input type="checkbox" checked={bgmOn} onChange={(e) => setBgmOn(e.target.checked)} data-testid="bgm-on" /> 배경 음악(BGM)
          </label>
          {bgmOn && (
            <>
              <label>
                BGM 파일
                <br />
                <input required size={60} value={bgmTrack} onChange={(e) => setBgmTrack(e.target.value)} data-testid="bgm-track" />
              </label>
              <label>
                BGM 음량 (dB, 0 이하)
                <br />
                <input type="number" max={0} step={1} required value={bgmGain} onChange={(e) => setBgmGain(e.target.valueAsNumber)} data-testid="bgm-gain" />
              </label>
            </>
          )}
        </fieldset>
        <button type="submit" disabled={busy} data-testid="order-submit">
          주문하기
        </button>
        {error && <p role="alert">{error}</p>}
        {settings.error && <p role="alert">설정을 읽지 못했습니다: {settings.error}</p>}
      </form>
    </section>
  );
}
