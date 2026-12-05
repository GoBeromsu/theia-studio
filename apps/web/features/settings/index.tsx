// /settings: the app settings editor (GET/PUT /settings, C7). PUT sends only the keys the owner changed
// (SettingsPatch). transcribe_language is seeded as ko and must be confirmed by the owner (change 002).
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { DenoiseStrength, Settings, SettingsPatch } from "@studio/contracts";
import { api, errorText } from "../../src/lib/api.ts";
import { useApi } from "../../src/lib/useApi.ts";

// These are order worker IDs, not model providers. The server configures the local model independently.
const ADAPTER_LABELS: Record<string, string> = {
  "api-theia-work": "Theia 로컬 작업",
  "api-theia-verify": "Theia 로컬 검증",
  fake: "테스트용 작업 응답",
  "api-fake-verifier": "테스트용 검증 응답",
};

function OrderAdapterSelect({ role, value, onChange }: { role: "work" | "verify"; value: string; onChange: (value: string) => void }) {
  const choices = [`api-theia-${role}`, "fake", "api-fake-verifier"];
  return (
    <label>
      {role === "work" ? "작업 어댑터" : "검증 어댑터"}
      <br />
      <select value={value} onChange={(e) => onChange(e.target.value)} data-testid={`${role}-adapter`}>
        {!choices.includes(value) && <option value={value} disabled>{value} (이전 설정 · 새로 선택할 수 없음)</option>}
        {choices.map((id) => <option key={id} value={id}>{ADAPTER_LABELS[id]} ({id})</option>)}
      </select>
    </label>
  );
}
const LANGUAGE_PATTERN = "^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$";
const MINUTE = 60_000;

function settingsPatch(before: Settings, after: Settings): SettingsPatch {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(after) as (keyof Settings)[]) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) patch[key] = after[key];
  }
  return patch as SettingsPatch;
}

function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  testId,
  hint,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  testId: string;
  hint?: ReactNode;
}) {
  return (
    <label>
      {label}
      <br />
      <input type="number" required value={value} min={min} max={max} step={step} onChange={(e) => onChange(e.target.valueAsNumber)} data-testid={testId} />
      {hint && <span className="muted"> {hint}</span>}
    </label>
  );
}

export default function SettingsScreen() {
  const loaded = useApi<Settings>("/settings");
  const [form, setForm] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (loaded.data) setForm(loaded.data);
  }, [loaded.data]);

  async function save(patch: SettingsPatch, done: string) {
    setBusy(true);
    try {
      const saved = await api.put<Settings>("/settings", patch);
      loaded.setData(saved);
      setForm(saved);
      setError(null);
      setMessage(done);
    } catch (err) {
      setError(errorText(err));
      setMessage(null);
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!form || !loaded.data) return;
    const patch = settingsPatch(loaded.data, form);
    if (Object.keys(patch).length === 0) {
      setMessage("바뀐 값이 없습니다.");
      return;
    }
    void save(patch, "저장했습니다.");
  }

  if (loaded.error) return <p role="alert">{loaded.error}</p>;
  if (!form) return <p>불러오는 중…</p>;

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setForm({ ...form, [key]: value });
  const order = form.default_order_settings;

  return (
    <section>
      <h1>설정</h1>
      <form onSubmit={submit} data-testid="settings-form">
        <div className="panel" data-testid="transcribe-language-panel">
          <h2>전사 언어</h2>
          <label>
            기본 전사 언어 (BCP 47, 자동 감지 안 함)
            <br />
            <input
              required
              pattern={LANGUAGE_PATTERN}
              value={form.transcribe_language}
              onChange={(e) => set("transcribe_language", e.target.value)}
              data-testid="transcribe-language"
            />
          </label>
          <p className="muted">처음 값은 ko입니다. 녹화 언어가 맞는지 확인해 주세요.</p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void save({ transcribe_language: form.transcribe_language }, `전사 언어를 ${form.transcribe_language}(으)로 확인했습니다.`)}
            data-testid="confirm-transcribe-language"
          >
            이 언어로 확인
          </button>
        </div>

        <div className="panel">
          <h2>초안 확정과 실행</h2>
          <NumberField
            label="초안 확정 대기 (분)"
            value={form.draft_gate_timeout_ms / MINUTE}
            min={1}
            onChange={(v) => set("draft_gate_timeout_ms", Math.round(v * MINUTE))}
            testId="draft-timeout-min"
          />
          <NumberField label="영상당 동시 카드 수" value={form.concurrency_per_video} min={1} onChange={(v) => set("concurrency_per_video", v)} testId="concurrency" />
          <NumberField
            label="사용량 제한 대기 상한 (분)"
            value={form.rate_limit_wait_cap_ms / MINUTE}
            min={1}
            onChange={(v) => set("rate_limit_wait_cap_ms", Math.round(v * MINUTE))}
            testId="rate-limit-cap-min"
          />
          <NumberField label="쇼츠 개수" value={form.shorts_count} min={0} onChange={(v) => set("shorts_count", v)} testId="shorts-count" />
          <OrderAdapterSelect role="work" value={form.work_adapter} onChange={(id) => set("work_adapter", id)} />
          <OrderAdapterSelect role="verify" value={form.verify_adapter} onChange={(id) => set("verify_adapter", id)} />
          <p className="muted">Theia는 작업과 검증을 별도 세션에서 실행합니다. 모델은 서버의 LM Studio 또는 Ollama 설정을 따릅니다. 테스트 어댑터는 모델을 호출하지 않습니다.</p>
          <label>
            데이터 폴더
            <br />
            <input required size={40} value={form.data_root} onChange={(e) => set("data_root", e.target.value)} data-testid="data-root" />
          </label>
        </div>

        <div className="panel">
          <h2>호출 예산</h2>
          <NumberField
            label="주문당 경보 (호출)"
            value={form.budget.order_alarm_calls}
            min={1}
            onChange={(v) => set("budget", { ...form.budget, order_alarm_calls: v })}
            testId="budget-order-alarm"
          />
          <NumberField
            label="주문당 상한 (호출)"
            value={form.budget.order_cap_calls}
            min={1}
            onChange={(v) => set("budget", { ...form.budget, order_cap_calls: v })}
            testId="budget-order-cap"
          />
          <NumberField
            label="영상 누적 경보 (호출)"
            value={form.budget.video_alarm_calls}
            min={1}
            onChange={(v) => set("budget", { ...form.budget, video_alarm_calls: v })}
            testId="budget-video-alarm"
          />
        </div>

        <div className="panel">
          <h2>주문 기본값</h2>
          <NumberField
            label="음량 목표 (LUFS)"
            value={order.loudness_target_lufs}
            min={-40}
            max={0}
            step={0.5}
            onChange={(v) => set("default_order_settings", { ...order, loudness_target_lufs: v })}
            testId="default-loudness"
            hint="허용 ±1 LUFS, true peak -1 dBTP 이하"
          />
          <label>
            잡음 제거 강도
            <br />
            <select
              value={order.denoise_strength}
              onChange={(e) => set("default_order_settings", { ...order, denoise_strength: e.target.value as DenoiseStrength })}
              data-testid="default-denoise"
            >
              <option value="off">끔</option>
              <option value="low">약하게</option>
              <option value="medium">보통</option>
              <option value="high">강하게</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={order.bgm !== null}
              onChange={(e) => set("default_order_settings", { ...order, bgm: e.target.checked ? { track: "", gain_db: -20 } : null })}
              data-testid="default-bgm-on"
            />{" "}
            배경 음악(BGM)
          </label>
          {order.bgm && (
            <>
              <label>
                BGM 파일
                <br />
                <input
                  required
                  size={40}
                  value={order.bgm.track}
                  onChange={(e) => order.bgm && set("default_order_settings", { ...order, bgm: { ...order.bgm, track: e.target.value } })}
                  data-testid="default-bgm-track"
                />
              </label>
              <NumberField
                label="BGM 음량 (dB)"
                value={order.bgm.gain_db}
                max={0}
                onChange={(v) => order.bgm && set("default_order_settings", { ...order, bgm: { ...order.bgm, gain_db: v } })}
                testId="default-bgm-gain"
              />
            </>
          )}
        </div>

        <div className="panel">
          <h2>채널 발굴</h2>
          <NumberField
            label="하루 발굴 할당량 (단위)"
            value={form.discover_daily_quota_units}
            min={0}
            onChange={(v) => set("discover_daily_quota_units", v)}
            testId="discover-quota"
          />
        </div>

        <button type="submit" disabled={busy} data-testid="settings-save">
          저장
        </button>{" "}
        {message && <span data-testid="settings-message">{message}</span>}
        {error && <p role="alert">{error}</p>}
      </form>
    </section>
  );
}
