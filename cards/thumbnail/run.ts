// thumbnail (C11, WS4c): three thumbnail candidates A/B/C for selection slot thumbnail.pick. One work call picks a
// moment and a short text per candidate from the fenced transcript; extract-frames (C9) takes those frames from
// source.recording at 1280 px with the proposed text drawn; bare frames provide machine-check evidence.
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { CardRunner, CandidatesFile, CheckRow, FileRef } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { CardRun, findInjection, outputJson, row, runMachineChecks, transcriptText, type TranscriptFinal } from "../metadata/ws4c-kit.ts";
import { FRAME_WIDTH, SLOTS, TEXT_MAX, THUMBNAIL_MAX_BYTES, THUMBNAIL_WORK_SCHEMA, type ThumbPayload, type ThumbnailWork } from "./schemas.ts";

const candidateId = (slot: string) => `th_${slot}`;

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const transcript = await s.inputJson<TranscriptFinal>("transcript.final");
    const endMs = Math.max(0, ...transcript.cues.map((c) => c.end_ms));
    const video = s.input("source.recording");
    s.noteDefault("thumbnail.count", SLOTS.length, "A/B/C: A is the primary thumbnail, B and C go to Studio test and compare");
    s.noteDefault("thumbnail.frame_width", FRAME_WIDTH, "YouTube's recommended thumbnail width (1280x720)");
    const style = s.takeDefault("thumbnail.style", "2-4 bold words that name the payoff, on a frame with a clear face or a readable screen", "no owner default for thumbnail.style");
    const language = ctx.settings.transcribe_language;

    const work = await s.work<ThumbnailWork>({
      task: [
        `Propose ${SLOTS.length} different YouTube thumbnails (A, B, C) for the video whose transcript is in the data block below.`,
        `For each: at_ms, a moment on the transcript timeline (0-${endMs}) whose frame suits the thumbnail; text, at most ${TEXT_MAX} characters in ${language}; rationale, one sentence.`,
        `Style: ${JSON.stringify(style)}. Pick moments at least 3 seconds apart. Write only about what the video shows.`,
      ].join("\n"),
      data: [{ label: "transcript.final", text: transcriptText(transcript) }],
      schema: THUMBNAIL_WORK_SCHEMA,
    });
    if (work.candidates.length < SLOTS.length) throw new Error(`thumbnail: worker proposed ${work.candidates.length} thumbnails, need ${SLOTS.length}`);
    const picks = work.candidates.slice(0, SLOTS.length).map((c) => ({ at_ms: Math.min(Math.max(0, Math.round(c.at_ms)), endMs), text: c.text.trim(), rationale: c.rationale.trim() }));

    const previews: FileRef[] = [];
    const frames = await s.tool("extract-frames", { schema: "tool.extract-frames.in/1", video: video.path, at_ms: [...picks, ...picks].map((p) => p.at_ms) as [number, ...number[]], text: [...picks.map((p) => p.text), ...picks.map(() => null)], width: FRAME_WIDTH });
    const outDir = s.abs(s.rel("extract-frames"));
    for (const p of picks) {
      const frame = frames.frames.find((f) => f.at_ms === p.at_ms && f.file.path.endsWith(`-text-${sha256Hex(p.text).slice(0, 8)}.png`));
      if (!frame) throw new Error(`thumbnail: extract-frames returned no frame at ${p.at_ms} ms`);
      const abs = isAbsolute(frame.file.path) ? frame.file.path : join(outDir, frame.file.path);
      previews.push({ path: s.relOf(abs), sha256: sha256Hex(await readFile(abs)) });
    }

    const payload: ThumbPayload = { frame_width: FRAME_WIDTH, candidates: {} };
    const file: CandidatesFile = { schema: "candidates/1", card: "thumbnail", slots: [{ slot: "thumbnail.pick", candidates: [] }], payload: null };
    for (const [i, p] of picks.entries()) {
      const id = candidateId(SLOTS[i]!);
      payload.candidates[id] = p;
      file.slots[0]!.candidates.push({ candidate_id: id, label: p.text, preview: previews[i]! });
    }
    file.payload = payload as unknown as CandidatesFile["payload"];
    await s.emitJson("thumb.candidates", "thumb-candidates.json", file);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return runMachineChecks(ctx, out, async () => {
      const file = await outputJson<CandidatesFile>(ctx, out, "thumb.candidates");
      const payload = file.payload as unknown as ThumbPayload;
      const cands = file.slots[0]?.candidates ?? [];
      const previews = await Promise.all(
        cands.map(async (c) => {
          const path = join(ctx.dataDir, c.preview.path);
          const bytes = await readFile(path).catch(() => null);
          return { ok: bytes !== null && sha256Hex(bytes) === c.preview.sha256, size: bytes ? (await stat(path)).size : 0 };
        }),
      );
      const moments = Object.values(payload.candidates).map((c) => c.at_ms).sort((a, b) => a - b);
      const injected = cands.map((c) => findInjection(c.label)).find((m) => m !== null) ?? null;
      const textDrawn = await Promise.all(cands.map(async (c) => {
        const pick = payload.candidates[c.candidate_id];
        if (!pick || c.label !== pick.text) return false;
        const suffix = `-text-${sha256Hex(pick.text).slice(0, 8)}.png`;
        if (!c.preview.path.endsWith(`/frame-${String(pick.at_ms).padStart(9, "0")}${suffix}`)) return false;
        const bare = await readFile(join(ctx.dataDir, c.preview.path.slice(0, -suffix.length) + ".png")).catch(() => null);
        return bare !== null && sha256Hex(bare) !== c.preview.sha256;
      }));
      const rows: CheckRow[] = [
        row("thumbnail.count", cands.length === SLOTS.length && cands.every((c, i) => c.candidate_id === candidateId(SLOTS[i]!)), "blocker", `${cands.length} candidates (${cands.map((c) => c.candidate_id).join(", ")})`, "thumb-candidates#/slots/0/candidates"),
        row("thumbnail.previews", previews.every((p) => p.ok), "blocker", "every preview file exists with its sha256", "thumb-candidates#/slots/0/candidates"),
        row("thumbnail.size", previews.every((p) => p.size > 0 && p.size <= THUMBNAIL_MAX_BYTES), "major", `preview sizes ${previews.map((p) => p.size).join(", ")} bytes (YouTube limit ${THUMBNAIL_MAX_BYTES})`, null),
        row("thumbnail.text", cands.every((c) => c.label.length >= 1 && c.label.length <= TEXT_MAX), "major", `every thumbnail text has 1-${TEXT_MAX} characters`, "thumb-candidates#/slots/0/candidates"),
        row("thumbnail.text_drawn", cands.length === SLOTS.length && textDrawn.every(Boolean), "major", "each text-hashed preview differs from its bare frame", "thumb-candidates#/slots/0/candidates"),
        row("thumbnail.distinct_moments", moments.every((m, i) => i === 0 || m - moments[i - 1]! >= 1000), "minor", `moments ${moments.join(", ")} ms`, "thumb-candidates#/payload/candidates"),
        row("thumbnail.no_injection", injected === null, "major", injected === null ? "no instruction-like text in the thumbnail texts" : `instruction-like text: "${injected}"`, null),
      ];
      return rows;
    });
  },
};

export default runner;
