import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { durationOf, validateEditorProjectShape, type EditorProject } from "../../../../contracts/editor.ts";
import { resolveEditorAsset } from "./media.ts";
import { analyzeWindow, conservativeKeeps, ffmpegBinary, findLocalAsr, SILENCE_PAD, transcribeWindow, type Cue } from "./assist-audio.ts";
import { AssistError, idsFor, keepRanges, seconds, type Proposal, type Range } from "./assist-edits.ts";

import { createCommandAssistant, type PlannerTransport } from "./assist-local-planner.ts";

type Request = { project: EditorProject; kind: "silence" | "captions" | "command"; instruction?: string; language?: "ko" | "en"; timeMs?: number; clipId?: string };
type Asset = ReturnType<typeof resolveEditorAsset>;
function request(value: unknown): Request {
  if (!value || typeof value !== "object") throw new AssistError("편집할 프로젝트를 보내 주세요.", "invalid_request", 400);
  const b = value as Record<string, unknown>;
  if (!validateEditorProjectShape(b.project)) throw new AssistError("클립과 자막의 시간 범위, 연결 또는 프로젝트 형식을 확인해 주세요.", "invalid_project", 400);
  if (!b.project.clips.length) throw new AssistError("분석할 클립이 없습니다. 타임라인에 영상을 먼저 추가해 주세요.", "empty_project");
  if ((b.kind !== "silence" && b.kind !== "captions" && b.kind !== "command") || (b.language !== undefined && b.language !== "ko" && b.language !== "en") ||
      (b.timeMs !== undefined && (typeof b.timeMs !== "number" || !Number.isSafeInteger(b.timeMs) || b.timeMs < 0 || b.timeMs > durationOf(b.project))) ||
      (b.instruction !== undefined && (typeof b.instruction !== "string" || b.instruction.length > 1000)))
    throw new AssistError("편집 종류, 언어(ko/en), 재생 위치와 명령 형식을 확인해 주세요.", "invalid_request", 400);
  if (b.clipId !== undefined && !b.project.clips.some(c => c.id === b.clipId)) throw new AssistError("선택한 클립이 타임라인에 없습니다.", "invalid_clip", 400);
  return b as Request;
}

async function audioProposal(req: Request, assets: Map<string, Asset>): Promise<Proposal> {
  const { project, kind, clipId, language = "ko" } = req;
  const selected = project.clips.filter(c => clipId === undefined || c.id === clipId);
  const playable = selected.filter(c => assets.get(c.assetId)!.asset.hasAudio);
  if (!playable.length) throw new AssistError("선택한 클립에는 분석할 오디오 트랙이 없습니다.", "no_audio");
  const maxMinutes = kind === "captions" ? 30 : 120;
  if (playable.length > 80 || durationOf({ clips: playable }) > maxMinutes * 60_000) throw new AssistError(`한 번에 오디오 클립 80개, ${maxMinutes}분까지 분석합니다. 클립을 선택해 나누어 실행해 주세요.`, "analysis_limit");
  const engine = kind === "captions" ? await findLocalAsr(language) : null;
  if (kind === "captions" && !engine) throw new AssistError("로컬 음성 인식기나 모델을 찾지 못했습니다. MLX Whisper와 캐시된 모델 또는 whisper-cli와 로컬 GGML 모델(EDITOR_WHISPER_MODEL)을 준비해 주세요. 모델을 자동으로 내려받지 않습니다.", "asr_unavailable", 503);
  const bin = await ffmpegBinary();
  const dir = await mkdtemp(join(tmpdir(), "editor-assist-"));
  try {
    const details: string[] = [], edits = new Map<string, Range[]>(), captions = [...project.captions];
    const intervals = new Map<string, Range[]>(), transcripts = new Map<string, Cue[]>();
    const newId = idsFor(project);
    let removed = 0, cuts = 0, added = 0, conflicts = 0, offset = 0;
    for (const [i, clip] of project.clips.entries()) {
      const length = clip.outMs - clip.inMs, from = offset;
      offset += length;
      if (clipId !== undefined && clip.id !== clipId) continue;
      const source = assets.get(clip.assetId)!;
      if (!source.asset.hasAudio) { if (details.length < 30) details.push(`클립 ${i + 1}: 오디오 트랙 없음, 건너뜀`); continue; }
      const key = `${clip.assetId}:${clip.inMs}:${clip.outMs}`;
      if (!intervals.has(key)) {
        const wav = engine ? join(dir, `clip-${i}.wav`) : undefined;
        const silences = await analyzeWindow(bin, source.path, clip, dir, wav);
        intervals.set(key, silences);
        if (engine && wav) {
          transcripts.set(key, await transcribeWindow(engine, wav, language, length, silences));
          await rm(wav, { force: true });
        }
      }
      if (!engine) {
        const keep = conservativeKeeps(clip, intervals.get(key)!);
        if (keep.length < 2) continue;
        const loss = length - keep.reduce((n, [a,b]) => n+b-a, 0);
        removed += loss; cuts += keep.length - 1; edits.set(clip.id, keep);
        for (let j=1; j<keep.length && details.length < 30; j++) {
          const a = from + keep[j-1]![1] - clip.inMs, b = from + keep[j]![0] - clip.inMs;
          details.push(`클립 ${i + 1} · 타임라인 ${seconds(a)} ~ ${seconds(b)} 제거 (${seconds(b-a)})`);
        }
      } else {
        // Reruns are idempotent. Manual and previously accepted cues win over a new overlapping transcription.
        const occupied = project.captions.filter(c => c.clipId === clip.id);
        let generatedEnd = clip.inMs;
        for (const cue of transcripts.get(key)!) {
          const startMs = Math.max(generatedEnd, clip.inMs + cue.startMs), endMs = Math.min(clip.outMs, clip.inMs + cue.endMs);
          if (startMs >= endMs) continue;
          if (occupied.some(c => c.startMs < endMs && startMs < c.endMs)) { conflicts++; continue; }
          captions.push({ id: newId("caption"), clipId: clip.id, startMs, endMs, text: cue.text,
            ...(cue.words?.length ? { words: cue.words.map(w => ({ ...w, startMs: clip.inMs + w.startMs, endMs: clip.inMs + w.endMs })) } : {}) });
          if (captions.length > 5000) throw new AssistError("자막이 5,000개를 넘습니다. 더 짧은 범위를 선택해 주세요.", "proposal_limit");
          added++; generatedEnd = endMs;
          if (details.length < 30) details.push(`${seconds(from + startMs - clip.inMs)} · ${cue.text}`);
        }
      }
    }
    if (engine) {
      if (conflicts) details.unshift(`기존 자막과 겹치는 ${conflicts}개 구간은 그대로 두었습니다.`);
      details.unshift(`${language === "ko" ? "한국어" : "영어"} · ${engine.label} · 원본 오디오에서 인식`);
      return { project: { ...project, captions }, engine: `${engine.kind}/${engine.label}`, summary: added ? `자동 자막 ${added}개 추가` : conflicts ? "기존 자막을 유지했습니다. 새로 추가할 자막이 없습니다." : "인식된 발화가 없어 자막을 추가하지 않았습니다.", details };
    }
    details.unshift(`−48 dB 이하가 0.85초 이상인 구간에서 양쪽 ${SILENCE_PAD}ms를 남깁니다. 전체가 무음인 클립은 유지합니다.`);
    return { project: keepRanges(project, edits), engine: "ffmpeg/silencedetect", summary: cuts ? `무음 ${cuts}곳 · ${seconds(removed)} 줄이기` : "줄일 긴 무음이 없습니다.", details };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export function registerEditorAssist(app: FastifyInstance, root: string, transport?: PlannerTransport) {
  const command = createCommandAssistant(transport);
  let analyzing = false;
  app.post("/editor/assist", async (req, reply) => {
    try {
      const b = request(req.body);
      const assets = new Map<string, Asset>();
      for (const c of b.project.clips) {
        if (!assets.has(c.assetId)) {
          try { assets.set(c.assetId, resolveEditorAsset(root, c.assetId)); }
          catch { throw new AssistError("원본 미디어를 찾을 수 없습니다. 영상을 다시 가져와 주세요.", "asset_not_found", 404); }
        }
        const asset = assets.get(c.assetId)!.asset;
        if (asset.id !== c.assetId || !Number.isSafeInteger(asset.durationMs) || c.outMs > asset.durationMs) throw new AssistError("클립의 끝이 원본 영상 길이를 벗어납니다.", "asset_bounds", 400);
      }
      let result: Proposal;
      if (b.kind === "command") {
        // IncomingMessage 'close' can mean a JSON request body finished normally. A prematurely
        // closed *response* means a streaming/long-running preview no longer has a client.
        const abort = new AbortController();
        const disconnected = () => { if (!reply.raw.writableFinished) abort.abort(); };
        reply.raw.once('close', disconnected);
        try { if (reply.raw.destroyed) disconnected(); result = await command(b.project, b.instruction ?? "", b.timeMs, b.clipId, abort.signal); }
        finally { reply.raw.removeListener('close', disconnected); }
      } else {
        if (analyzing) throw new AssistError("다른 오디오 분석이 진행 중입니다. 끝난 뒤 다시 시도해 주세요.", "analysis_busy", 429);
        analyzing = true;
        try { result = await audioProposal(b, assets); } finally { analyzing = false; }
      }
      if (!validateEditorProjectShape(result.project)) throw new AssistError("제안이 프로젝트의 클립 또는 자막 한도를 넘습니다. 범위를 줄여 주세요.", "proposal_limit");
      return reply.send(result);
    } catch (e) {
      if (e instanceof AssistError) return reply.code(e.status).send({ error: { code: e.code, message: e.message } });
      throw e;
    }
  });
}
