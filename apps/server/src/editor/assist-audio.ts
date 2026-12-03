import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AssistError, type Clip, type Range } from "./assist-edits.ts";
import type { WordTime } from '../../../../contracts/editor-word-alignment.ts';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const dirs = () => [...new Set([...(process.env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", join(homedir(), ".local/bin"), "/usr/local/bin", "/usr/bin"].filter(isAbsolute))];
async function executable(name: string, preferred: string[] = []) {
  for (const file of [...preferred, ...dirs().map((d) => join(d, name))]) {
    try { await access(file, constants.X_OK); if ((await stat(file)).isFile()) return file; } catch { /* optional installation */ }
  }
  return null;
}
const bigFile = async (p: string, bytes: number) => { try { const f = await stat(p); return f.isFile() && f.size >= bytes; } catch { return false; } };
const entries = async (p: string) => readdir(p).catch(() => [] as string[]);
export type LocalAsr = { kind: "mlx-whisper" | "whisper-cli"; bin: string; model: string; label: string };

/** Only local, already-materialized model files. Never pass a repository name to a model loader. */
export async function findLocalAsr(language: "ko" | "en"): Promise<LocalAsr | null> {
  const mode = process.env.EDITOR_ASR ?? "auto";
  const ggml = process.env.EDITOR_WHISPER_MODEL;
  if (mode === "mlx" || (mode === "auto" && !ggml)) {
    const bin = await executable("mlx_whisper", [join(repo, ".venv/bin/mlx_whisper"), join(repo, "tools/media/.venv/bin/mlx_whisper")]);
    if (bin) {
      const hub = process.env.HF_HUB_CACHE ?? process.env.HUGGINGFACE_HUB_CACHE ?? join(process.env.HF_HOME ?? join(homedir(), ".cache/huggingface"), "hub");
      const candidates: { path: string; label: string }[] = [];
      if (process.env.EDITOR_MLX_MODEL && isAbsolute(process.env.EDITOR_MLX_MODEL)) candidates.push({ path: process.env.EDITOR_MLX_MODEL, label: basename(process.env.EDITOR_MLX_MODEL) });
      if (!process.env.EDITOR_MLX_MODEL) for (const name of ["whisper-large-v3-turbo", "whisper-large-v3-mlx", "whisper-medium-mlx", "whisper-small-mlx", "whisper-base-mlx", "whisper-tiny"]) {
        const parent = join(hub, `models--mlx-community--${name}`, "snapshots");
        for (const hash of (await entries(parent)).sort()) if (/^[a-f0-9]{40}$/.test(hash)) candidates.push({ path: join(parent, hash), label: `${name}@${hash.slice(0, 8)}` });
      }
      for (const c of candidates) {
        if (await bigFile(join(c.path, "config.json"), 10) && (await bigFile(join(c.path, "weights.safetensors"), 1_000_000) || await bigFile(join(c.path, "weights.npz"), 1_000_000)))
          return { kind: "mlx-whisper", bin, model: c.path, label: c.label };
      }
    }
  }
  if (mode === "whisper-cli" || mode === "auto") {
    const bin = await executable("whisper-cli");
    if (bin) {
      const files = ggml && isAbsolute(ggml) ? [ggml] : [];
      if (!ggml) for (const p of [join(homedir(), ".cache/whisper.cpp"), join(homedir(), ".cache/whisper"), "/opt/homebrew/share/whisper.cpp/models", "/usr/local/share/whisper.cpp/models"]) {
        for (const f of (await entries(p)).sort()) if (/^ggml-[\w.-]+\.bin$/.test(f)) files.push(join(p, f));
      }
      for (const f of files) if ((language !== "ko" || !/\.en[.-]/.test(basename(f))) && await bigFile(f, 10_000_000))
        return { kind: "whisper-cli", bin, model: f, label: basename(f) };
    }
  }
  return null;
}

export async function ffmpegBinary() {
  const bin = await executable("ffmpeg");
  if (!bin) throw new AssistError("FFmpeg가 없어 오디오를 분석할 수 없습니다. 로컬 FFmpeg 설치와 PATH를 확인해 주세요.", "ffmpeg_unavailable", 503);
  return bin;
}
async function localRun(bin: string, args: string[], cwd: string, timeout: number, label: string) {
  // Deliberately do not forward provider credentials or allow proxies/model downloads. No shell, even for captions.
  const env = { HOME: homedir(), PATH: dirs().join(delimiter), TMPDIR: cwd, LANG: "en_US.UTF-8", LC_ALL: "C", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", TOKENIZERS_PARALLELISM: "false", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "2", VECLIB_MAXIMUM_THREADS: "2" };
  try { return await exec(bin, args, { cwd, env, timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }); }
  catch (e) {
    const timedOut = (e as NodeJS.ErrnoException & { killed?: boolean }).killed;
    throw new AssistError(timedOut ? `${label} 시간이 초과됐습니다. 클립을 나누어 다시 시도해 주세요.` : `${label}에 실패했습니다. 로컬 도구와 원본의 오디오 트랙을 확인해 주세요.`, timedOut ? "analysis_timeout" : "analysis_failed", timedOut ? 504 : 422);
  }
}
export const SILENCE_PAD = 180;
/** Use only filter diagnostic records, not arbitrary container tags. FFmpeg times are relative to the requested window. */
export function silenceRanges(log: string, duration: number): Range[] {
  const out: Range[] = [];
  let start: number | undefined;
  const rows = /^\[(?:Parsed_)?silencedetect(?:_\d+)? @ [^\]\n]+\] silence_(start|end):\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gmi;
  for (const m of log.matchAll(rows)) {
    const ms = Math.max(0, Math.min(duration, Math.round(Number(m[2]) * 1000)));
    if (m[1] === "start") start = ms;
    if (m[1] === "end" && start !== undefined) { if (ms > start) out.push([start, ms]); start = undefined; }
  }
  // Do not assume an unclosed interval extends to video end; there may be no audio there.
  return out;
}
export async function analyzeWindow(bin: string, file: string, clip: Clip, dir: string, wav?: string) {
  const duration = clip.outMs - clip.inMs;
  const t = (duration / 1000).toFixed(3);
  // Input seek is accurate when transcoding. first_pts retains delayed audio relative to VIDEO time.
  const filter = `aresample=16000:async=1:first_pts=0,atrim=duration=${t},silencedetect=noise=${wav ? "-60dB:d=0.10" : "-48dB:d=0.85"}`;
  const { stderr } = await localRun(bin, ["-hide_banner", "-nostdin", "-nostats", "-loglevel", "info", "-threads", "2", "-filter_threads", "2", "-protocol_whitelist", "file", "-format_whitelist", "mov", "-ss", (clip.inMs / 1000).toFixed(3), "-t", t, "-i", file, "-map", "0:a:0", "-vn", "-sn", "-dn", "-af", filter, ...(wav ? ["-map_metadata", "-1", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", wav] : ["-f", "null", "-"])], dir, 120_000, "오디오 분석");
  return silenceRanges(stderr, duration);
}
const allQuiet = (ranges: readonly Range[], duration: number) => ranges.some(([a, b]) => a <= 10 && b >= duration - 15);
export function conservativeKeeps(clip: Clip, silence: readonly Range[]): Range[] {
  const duration = clip.outMs - clip.inMs;
  if (allQuiet(silence, duration)) return [[clip.inMs, clip.outMs]]; // a deliberate silent slide is not a pause between speech
  const keeps: Range[] = [];
  let cursor = clip.inMs;
  for (const [a, b] of silence) {
    const lo = clip.inMs + a + SILENCE_PAD, hi = clip.inMs + b - SILENCE_PAD;
    if (hi <= lo || lo < cursor || hi > clip.outMs) continue;
    keeps.push([cursor, lo]); cursor = hi;
  }
  if (cursor < clip.outMs) keeps.push([cursor, clip.outMs]);
  return keeps;
}

export type Cue = { startMs: number; endMs: number; text: string; words?: WordTime[] };
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";
/** Read timed words if available. Never fabricate text or timestamps when an engine returns no usable result. */
export function readCues(result: unknown, kind: LocalAsr["kind"], duration: number): Cue[] {
  const cues: Cue[] = [];
  const add = (start: unknown, end: unknown, raw: unknown, scale: number, words?: WordTime[]) => {
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) || typeof raw !== "string") return;
    const startMs = Math.max(0, Math.round(start * scale)), endMs = Math.min(duration, Math.round(end * scale));
    const text = raw.trim();
    if (endMs > startMs && /[\p{L}\p{N}]/u.test(text) && text.length <= 2000 && !/^\[(?:BLANK_AUDIO|MUSIC|SILENCE)\]$/i.test(text)) cues.push({ startMs, endMs, text, ...(words?.length ? {words} : {}) });
  };
  if (!record(result)) throw new AssistError("음성 인식 결과 형식이 올바르지 않습니다.", "invalid_asr_output");
  const segments = kind === "mlx-whisper" ? result.segments : result.transcription;
  if (!Array.isArray(segments)) throw new AssistError("시간 정보가 포함된 음성 인식 결과를 읽을 수 없습니다.", "invalid_asr_output");
  for (const s of segments) if (record(s)) {
    if (kind === "whisper-cli") { if (record(s.offsets)) add(s.offsets.from, s.offsets.to, s.text, 1); continue; }
    if ((typeof s.compression_ratio === "number" && s.compression_ratio > 2.4) || (typeof s.no_speech_prob === "number" && s.no_speech_prob > 0.6 && typeof s.avg_logprob === "number" && s.avg_logprob < -1)) continue;
    if (!Array.isArray(s.words) || !s.words.length) { add(s.start, s.end, s.text, 1000); continue; }
    let first = 0, last = 0, text = "", words:WordTime[] = [];
    const flush = () => { if (text) add(first, last, text, 1000, words); text = ""; words=[]; };
    for (const w of s.words) if (record(w) && typeof w.word === "string" && typeof w.start === "number" && typeof w.end === "number" && w.end >= w.start) {
      if (text && (w.end - first > 4.5 || w.start - last > 0.6 || text.length + w.word.length > 42)) flush();
      if (!text) first = w.start;
      text += w.word; last = w.end;
      const word=w.word.trim(), startMs=Math.max(0,Math.round(w.start*1000),words.at(-1)?.endMs??0), endMs=Math.min(duration,Math.round(w.end*1000));
      if(word && word.length<=256 && endMs>startMs) words.push({word,startMs,endMs});
      if (/[.!?。！？]$/.test(text.trim())) flush();
    }
    flush();
  }
  return cues;
}

export async function transcribeWindow(engine: LocalAsr, wav: string, language: "ko" | "en", duration: number, silence: Range[]) {
  if (allQuiet(silence, duration) || !await bigFile(wav, 3200)) return [];
  const cwd = dirname(wav), stem = wav.slice(0, -4);
  const args = engine.kind === "mlx-whisper" ? [wav, "--model", engine.model, "--language", language, "--task", "transcribe", "--temperature", "0", "--condition-on-previous-text", "False", "--word-timestamps", "True", "--verbose", "False", "--output-format", "json", "--output-dir", cwd] : ["-m", engine.model, "-l", language, "-f", wav, "-oj", "-of", stem, "-ml", "42", "-sow"];
  await localRun(engine.bin, args, cwd, 12 * 60_000, "로컬 음성 인식");
  const result = `${stem}.json`;
  try {
    if ((await stat(result)).size > 12 * 1024 * 1024) throw new Error("size");
    return readCues(JSON.parse(await readFile(result, "utf8")), engine.kind, duration).filter((c) => !silence.some(([a,b]) => c.startMs >= a && c.endMs <= b));
  } catch (e) { if (e instanceof AssistError) throw e; throw new AssistError("음성 인식기가 시간 자막 파일을 만들지 못했습니다. 모델과 실행 파일을 확인해 주세요.", "invalid_asr_output"); }
}
