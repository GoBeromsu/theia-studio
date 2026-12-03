// motion (C11, WS4b). Recommends overlay segments on the edited timeline with at least 2 HyperFrames candidates each
// (selection slots motion.seg.<n>, AC23) and writes:
//   edl.overlays       edl-overlays/1: segments with box, reason and candidates; each candidate's composition file is
//                      motion-composition/1 (spec, generated HTML, rendered asset, preview), which assemble reads for
//                      the asset (FileRef relative to the video folder)
//   motion.candidates  candidates/1: one slot per segment, previews are midpoint stills of the rendered overlays
// One work call. A segment re-order (ctx.reorder.segments) asks the worker only for the named segments and copies
// every other segment, its candidates and their files byte for byte from the previous edl.overlays in cards/motion/,
// so their candidates and the owner's picks stay valid. Rendering goes through tools/motion (C9 conventions).
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CandidatesFile, CardRunner, EdlBase, EdlOverlays, FileRef, MotionComposition, OverlayBox, OverlayCandidate, OverlaySegment } from "@studio/contracts";
import { TEMPLATE_LIMITS, type MotionRenderIn, type MotionSpec, type MotionTemplate } from "@studio/motion-tool";
import { CardRun, dataBlock, editedDuration, fileMatches, inputJson, machineChecks, outputJson, row, toEdited, type JsonSchema } from "../captions/kit.ts";

/** transcript.final as the transcript card writes it (only these fields are read). */
interface TranscriptFinal {
  language: string;
  cues: { id: string; start_ms: number; end_ms: number; text: string }[];
}

const OVERLAYS_FILE = "edl-overlays.json";
const TEMPLATES: MotionTemplate[] = ["lower_third", "keyword_pop", "callout"];
export const ACCENTS = ["#E65028", "#2878E6", "#1DB954", "#FFB000", "#8E44AD", "#FFFFFF"] as const;
const LIGHT_ACCENTS = new Set<string>(["#FFB000", "#FFFFFF"]);

/** Placement of a segment's overlay (normalized OverlayBox). */
export const PLACEMENTS: Record<string, OverlayBox> = {
  top_right: { x: 0.58, y: 0.06, w: 0.38, h: 0.2 },
  top_left: { x: 0.04, y: 0.06, w: 0.38, h: 0.2 },
  lower_third: { x: 0.04, y: 0.68, w: 0.5, h: 0.16 },
};
/** Reference frame for overlay pixel sizes; the C9 render tool scales the asset into the box on the real frame. */
const REF_W = 1920;
const REF_H = 1080;
const MIN_SEG_MS = 1500;
const MIN_CANDIDATES = 2;
const MAX_CANDIDATES = 3;

const candidateSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["template", "headline", "subline", "accent"],
  properties: {
    template: { type: "string", enum: TEMPLATES },
    headline: { type: "string" },
    subline: { type: ["string", "null"] },
    accent: { type: "string", enum: [...ACCENTS] },
  },
};

/** Output schema of the work call (OpenAI strict mode, C3). */
export const MOTION_WORK_SCHEMA: JsonSchema = {
  title: "MotionWork",
  type: "object",
  additionalProperties: false,
  required: ["segments"],
  properties: {
    segments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["seg", "cue_id", "placement", "reason", "candidates"],
        properties: {
          seg: { type: "integer", description: "Segment number; on a segment re-request, the requested number." },
          cue_id: { type: "string", description: "The caption cue the overlay emphasizes (new recommendations only)." },
          placement: { type: "string", enum: Object.keys(PLACEMENTS) },
          reason: { type: "string" },
          candidates: { type: "array", description: `${MIN_CANDIDATES} candidates with different templates.`, items: candidateSchema },
        },
      },
    },
  },
};

export interface MotionWork {
  segments: { seg: number; cue_id: string; placement: string; reason: string; candidates: { template: MotionTemplate; headline: string; subline: string | null; accent: string }[] }[];
}

type WorkCandidate = MotionWork["segments"][number]["candidates"][number];

const generationOf = (c: OverlayCandidate): number => Number(/^mc_[0-9]+_g([0-9]+)[a-z]$/.exec(c.candidate_id)?.[1] ?? "0");
const even = (n: number): number => Math.max(64, Math.round(n / 2) * 2);
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isFps = (v: unknown): v is MotionSpec["fps"] => v === 24 || v === 25 || v === 30 || v === 50 || v === 60;

/** Candidates for one segment: the worker's (distinct template+text, at most 3) filled to 2 with another template of the first text. */
export function segmentCandidates(list: WorkCandidate[]): { candidates: WorkCandidate[]; filled: number } {
  const out: WorkCandidate[] = [];
  for (const c of list) {
    if (!c.headline.trim() || out.some((o) => o.template === c.template && o.headline === c.headline)) continue;
    if (out.length < MAX_CANDIDATES) out.push({ ...c, headline: c.headline.trim(), subline: c.subline?.trim() || null });
  }
  let filled = 0;
  const first = out[0];
  if (!first) return { candidates: out, filled };
  for (const t of TEMPLATES) {
    if (out.length >= MIN_CANDIDATES) break;
    if (out.some((o) => o.template === t)) continue;
    const lim = TEMPLATE_LIMITS[t];
    out.push({ template: t, headline: [...first.headline].slice(0, lim.headline).join(""), subline: first.subline ? [...first.subline].slice(0, lim.subline).join("") : null, accent: first.accent });
    filled++;
  }
  return { candidates: out, filled };
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const transcript = await s.inputJson<TranscriptFinal>("transcript.final");
    const base = await s.inputJson<EdlBase>("edl.base");
    const total = editedDuration(base);
    const requested = ctx.reorder?.segments ?? null;
    const fps = s.takeDefault("motion.fps", 30 as MotionSpec["fps"], "no owner default; overlays render at 30 fps (the render tool resamples to the source rate)", isFps);
    const maxSegMs = s.takeDefault("motion.max_segment_ms", 4000, "no owner default; an overlay stays up to 4 s, long enough to read one line", isPosInt);

    // Edited-timeline cues the worker can anchor overlays to.
    const cueAt = new Map<string, { start_ms: number; end_ms: number; text: string }>();
    for (const cue of transcript.cues) {
      const at = toEdited(base, cue.start_ms, cue.end_ms);
      if (at && at.end_ms - at.start_ms >= MIN_SEG_MS) cueAt.set(cue.id, { ...at, text: cue.text });
    }

    const render = async (seg: number, generation: number, idx: number, c: WorkCandidate, box: OverlayBox, durationMs: number): Promise<OverlayCandidate> => {
      const letter = String.fromCharCode(97 + idx);
      const id = `mc_${seg}_g${generation}${letter}`;
      const spec: MotionSpec = {
        schema: "motion-spec/1",
        template: c.template,
        headline: c.headline,
        subline: c.subline,
        accent: c.accent,
        text_color: c.template === "callout" || (c.template === "keyword_pop" && LIGHT_ACCENTS.has(c.accent)) ? "#111111" : "#FFFFFF",
        width: even(box.w * REF_W),
        height: even(box.h * REF_H),
        fps,
        duration_ms: durationMs,
      };
      const specRef = await s.writeJson(s.rel(`compositions/${id}.spec.json`), spec);
      const job: MotionRenderIn = { schema: "tool.motion-render.in/1", out_dir: s.abs(s.rel(`render/${id}`)), spec: s.abs(specRef.path), spec_sha256: specRef.sha256, output: id };
      const res = await ctx.tools.run("motion-render", job, { signal: ctx.signal });
      if (res.exitCode === 1) throw new Error(`motion: tools/motion render of ${id} failed: ${res.error}`);
      if (res.exitCode === 2) s.toolCheck("tool.motion_render", `motion render of ${id} exited 2: check failed (see ${s.rel(`render/${id}`)})`);
      const composition: MotionComposition = {
        schema: "motion-composition/1",
        spec: specRef,
        html: s.refOf(res.output.html),
        asset: s.refOf(res.output.asset),
        preview: s.refOf(res.output.preview),
        renderer: res.output.renderer,
      };
      const label = `${c.template.replace("_", " ")}: ${c.headline}`;
      return { candidate_id: id, label, composition: await s.writeJson(s.rel(`compositions/${id}.json`), composition) };
    };

    let filledTotal = 0;
    const build = async (seg: number, generation: number, start: number, end: number, box: OverlayBox, reason: string, list: WorkCandidate[]): Promise<OverlaySegment> => {
      const { candidates, filled } = segmentCandidates(list);
      if (candidates.length < MIN_CANDIDATES) throw new Error(`motion: the worker gave segment ${seg} no usable candidate`);
      filledTotal += filled;
      // A segment's candidates render side by side (one HyperFrames capture worker each, S6).
      const rendered = await Promise.all(candidates.map((c, i) => render(seg, generation, i, c, box, end - start)));
      return { seg, start_ms: start, end_ms: end, box, reason, candidates: rendered as [OverlayCandidate, OverlayCandidate, ...OverlayCandidate[]] };
    };

    const limits = TEMPLATES.map((t) => `${t} (headline <= ${TEMPLATE_LIMITS[t].headline} chars, subline <= ${TEMPLATE_LIMITS[t].subline})`).join(", ");
    let segments: OverlaySegment[];
    if (requested) {
      const priorPath = s.abs(s.rel(OVERLAYS_FILE));
      if (!existsSync(priorPath)) throw new Error("motion: a segment re-order needs the previous edl.overlays in cards/motion/");
      const prior = JSON.parse(await readFile(priorPath, "utf8")) as EdlOverlays;
      for (const n of requested) if (!prior.segments.some((p) => p.seg === n)) throw new Error(`motion: segment ${n} does not exist`);
      const targets = prior.segments.filter((p) => requested.includes(p.seg));
      const previous = [];
      for (const p of targets) {
        const rejected = [];
        for (const c of p.candidates) {
          const comp = JSON.parse(await readFile(s.abs(c.composition.path), "utf8")) as MotionComposition;
          const spec = JSON.parse(await readFile(s.abs(comp.spec.path), "utf8")) as MotionSpec;
          rejected.push({ template: spec.template, headline: spec.headline, subline: spec.subline });
        }
        previous.push({ seg: p.seg, start_ms: p.start_ms, end_ms: p.end_ms, reason: p.reason, rejected });
      }
      const work = await s.work<MotionWork>(
        [
          `The owner asked for new motion graphic candidates for segment(s) ${requested.join(", ")} only. For each, return ${MIN_CANDIDATES} new candidates that differ from the rejected ones, with seg set to the segment number (cue_id and placement are ignored).`,
          `Templates: ${limits}. Accent colours: ${ACCENTS.join(", ")}.`,
          dataBlock("segments to redo", previous),
          dataBlock("edited-timeline cues", [...cueAt.values()]),
        ].join("\n"),
        MOTION_WORK_SCHEMA,
      );
      segments = [];
      for (const p of prior.segments) {
        if (!requested.includes(p.seg)) {
          segments.push(p);
          continue;
        }
        const answer = work.segments.find((w) => w.seg === p.seg);
        if (!answer) throw new Error(`motion: the worker returned no candidates for requested segment ${p.seg}`);
        segments.push(await build(p.seg, Math.max(...p.candidates.map(generationOf)) + 1, p.start_ms, p.end_ms, p.box, p.reason, answer.candidates));
      }
    } else {
      const perMinute = s.takeDefault("motion.segments_per_minute", 3, "no owner default; about one overlay every 20 s of edited video", isPosInt);
      const want = Math.max(1, Math.min(6, Math.round((total / 60_000) * perMinute)));
      const work = await s.work<MotionWork>(
        [
          `Recommend ${want} moments of this edited video that need a motion graphic (a key claim, a number, a step, a name), each anchored to one caption cue id, with ${MIN_CANDIDATES} candidates using different templates.`,
          `Templates: ${limits}. Placements: ${Object.keys(PLACEMENTS).join(", ")}. Accent colours: ${ACCENTS.join(", ")}. Write the text in the video's language (${transcript.language}). seg numbers are reassigned by time.`,
          dataBlock("cues", [...cueAt.entries()].map(([id, c]) => ({ cue_id: id, start_ms: c.start_ms, end_ms: c.end_ms, text: c.text }))),
        ].join("\n"),
        MOTION_WORK_SCHEMA,
      );
      const picked: { start: number; end: number; w: MotionWork["segments"][number] }[] = [];
      for (const w of work.segments) {
        const cue = cueAt.get(w.cue_id);
        if (!cue || !PLACEMENTS[w.placement]) continue;
        const start = cue.start_ms;
        const end = Math.min(cue.end_ms, start + maxSegMs, total);
        if (end - start < MIN_SEG_MS || picked.some((p) => start < p.end && p.start < end)) continue;
        picked.push({ start, end, w });
      }
      picked.sort((a, b) => a.start - b.start);
      if (picked.length === 0) throw new Error("motion: the worker recommended no usable segment (unknown cue ids, overlaps or too short)");
      segments = [];
      for (const [i, p] of picked.entries()) segments.push(await build(i + 1, 0, p.start, p.end, PLACEMENTS[p.w.placement]!, p.w.reason, p.w.candidates));
    }
    if (filledTotal > 0) s.noteDefault("motion.candidates", filledTotal, `the worker gave fewer than ${MIN_CANDIDATES} candidates for some segments; ${filledTotal} filled with another template of the first candidate's text`);

    const overlays: EdlOverlays = { schema: "edl-overlays/1", segments };
    await s.emitJson("edl.overlays", OVERLAYS_FILE, overlays);
    const candidates: CandidatesFile = {
      schema: "candidates/1",
      card: "motion",
      slots: await Promise.all(
        segments.map(async (seg) => ({
          slot: `motion.seg.${seg.seg}`,
          candidates: await Promise.all(seg.candidates.map(async (c) => ({ candidate_id: c.candidate_id, label: c.label, preview: (JSON.parse(await readFile(s.abs(c.composition.path), "utf8")) as MotionComposition).preview }))),
        })),
      ),
      payload: null,
    };
    await s.emitJson("motion.candidates", "motion-candidates.json", candidates);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return machineChecks(ctx, out, async () => {
      const overlays = await outputJson<EdlOverlays>(ctx, out, "edl.overlays");
      const cands = await outputJson<CandidatesFile>(ctx, out, "motion.candidates");
      const total = editedDuration(await inputJson<EdlBase>(ctx, "edl.base"));
      const segs = overlays.segments;
      const ids = segs.flatMap((g) => g.candidates.map((c) => c.candidate_id));
      const timing = segs.every((g, i) => g.start_ms + 500 <= g.end_ms && g.end_ms <= total && (i === 0 || segs[i - 1]!.end_ms <= g.start_ms));
      const files: boolean[] = [];
      for (const c of segs.flatMap((g) => g.candidates)) {
        if (!(await fileMatches(ctx, c.composition))) {
          files.push(false);
          continue;
        }
        const comp = JSON.parse(await readFile(join(ctx.dataDir, c.composition.path), "utf8")) as MotionComposition;
        files.push((await fileMatches(ctx, comp.asset)) && (await fileMatches(ctx, comp.preview)) && (await fileMatches(ctx, comp.spec)));
      }
      const slotsMatch = cands.slots.length === segs.length && cands.slots.every((sl, i) => sl.slot === `motion.seg.${segs[i]!.seg}` && sl.candidates.map((c) => c.candidate_id).join() === segs[i]!.candidates.map((c) => c.candidate_id).join());
      const previews = await Promise.all(cands.slots.flatMap((sl) => sl.candidates.map((c) => fileMatches(ctx, c.preview))));
      return [
        row("motion.candidates", segs.length > 0 && segs.every((g) => g.candidates.length >= MIN_CANDIDATES) && new Set(ids).size === ids.length, "blocker", `${segs.length} segments with ${segs.map((g) => g.candidates.length).join("/")} candidates, ids unique`, "edl-overlays#/segments"),
        row("motion.timing", timing, "blocker", `segments ordered, non-overlapping, at least 500 ms, inside the ${total} ms edited timeline`, "edl-overlays#/segments"),
        row("motion.assets", files.every(Boolean), "blocker", `${files.filter(Boolean).length} of ${files.length} compositions with their spec, rendered asset and preview intact`, "edl-overlays#/segments"),
        row("motion.slots", slotsMatch && previews.every(Boolean), "blocker", `${cands.slots.length} slots motion.seg.<n> matching edl.overlays, previews present`, "motion-candidates#/slots"),
      ];
    });
  },
};

export default runner;
