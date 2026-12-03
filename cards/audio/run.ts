// audio (C11, WS4a): cuts the source audio by edl.base, denoises it at the order's strength, normalizes it to the
// order's loudness target and, when the order picks background music, mixes it in, so audio.master is the final mix
// (BGM is mixed here, not in render). Writes edl.audio and audio.master. Machine checks re-measure audio.master with
// loudness-measure against the target (AC24).
//
// No worker call on an order. A re-order with an owner note makes one work call (change 018): the worker turns the
// note into loudness target, denoise strength and BGM gain; the answer is checked against the allowed ranges (the
// order-settings schema), stored as cards/audio/note-settings.json and, when it passes, replaces the order's values
// for this run and its machine checks.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CardContext, CardRunner, CheckRow, DenoiseStrength, EdlAudio, EdlDuck, OrderSettings, ToolLoudnessMeasureOut } from "@studio/contracts";
import { canonicalJson } from "@studio/contracts/canonical";
import { CardRun, type WorkerSchema, cardMachineChecks, fence, loudnessRows, loudnessTarget, measureLoudness, outputJson, outputOf, resolveOrderSetting, row, sideJson } from "../preflight/ws4a-kit.ts";

/** Processing ceiling: 0.5 dB under the AC24 limit of -1 dBTP, headroom for the AAC encode in render. */
export const PROCESS_TRUE_PEAK_DBTP = -1.5;
/** After a BGM mix, a loudness further than this from the target triggers one corrected voice pass. */
export const BGM_RECALIBRATE_LU = 0.3;
/** edl.audio must state the same loudness as a fresh measurement of audio.master within this. */
export const MEASURE_REPEAT_LU = 0.2;

interface AudioPlan {
  target: ReturnType<typeof loudnessTarget>;
  denoise: { value: DenoiseStrength; entry: ReturnType<typeof resolveOrderSetting>["entry"] };
  bgm: { value: OrderSettings["bgm"]; entry: ReturnType<typeof resolveOrderSetting>["entry"] };
}

/** The order's audio settings, with the defaults taken for missing ones (the same in run and machineChecks). */
export function audioPlan(ctx: CardContext): AudioPlan {
  return {
    target: loudnessTarget(ctx),
    denoise: resolveOrderSetting(ctx, "denoise_strength", "audio.denoise_strength", "low", "light denoise removes room hiss without a processed voice"),
    bgm: resolveOrderSetting(ctx, "bgm", "audio.bgm", null, "no background music unless the order picks a track"),
  };
}

/** Allowed ranges of a note's settings: the order-settings schema (loudness -40..0 LUFS, BGM gain at most 0 dB). */
export const NOTE_RANGES = { loudness_target_lufs: { min: -40, max: 0 }, bgm_gain_db: { min: -60, max: 0 } } as const;
const DENOISE: DenoiseStrength[] = ["off", "low", "medium", "high"];
export const NOTE_SETTINGS_FILE = "note-settings.json";

export interface AudioNoteAnswer {
  loudness_target_lufs: number;
  denoise_strength: DenoiseStrength;
  /** null keeps the order's BGM gain (or no BGM); a number sets the gain of the order's track. */
  bgm_gain_db: number | null;
  /** true drops the order's background music. */
  bgm_off: boolean;
  reason: string;
}

/** Work schema of the note call (OpenAI strict mode; ranges are machine-checked, not left to the schema). */
export const AUDIO_NOTE_SCHEMA: WorkerSchema = {
  title: "AudioNoteSettings",
  type: "object",
  additionalProperties: false,
  required: ["loudness_target_lufs", "denoise_strength", "bgm_gain_db", "bgm_off", "reason"],
  properties: {
    loudness_target_lufs: { type: "number" },
    denoise_strength: { type: "string", enum: DENOISE },
    bgm_gain_db: { type: ["number", "null"] },
    bgm_off: { type: "boolean" },
    reason: { type: "string" },
  },
};

/** note-settings.json: the note, the worker's answer, the range problems and the settings it led to. */
export interface NoteSettingsFile {
  schema: "audio-note-settings/1";
  note: string;
  answer: AudioNoteAnswer;
  problems: string[];
  applied: { loudness_target_lufs: number; denoise_strength: DenoiseStrength; bgm: OrderSettings["bgm"] } | null;
}

/** Range problems of a note answer against the order's settings (empty when it may be applied). */
export function noteProblems(a: AudioNoteAnswer, bgm: OrderSettings["bgm"]): string[] {
  const p: string[] = [];
  const t = NOTE_RANGES.loudness_target_lufs;
  if (!Number.isFinite(a.loudness_target_lufs) || a.loudness_target_lufs < t.min || a.loudness_target_lufs > t.max) p.push(`loudness_target_lufs ${a.loudness_target_lufs} outside ${t.min}..${t.max} LUFS`);
  if (!DENOISE.includes(a.denoise_strength)) p.push(`denoise_strength ${String(a.denoise_strength)} is not one of ${DENOISE.join(", ")}`);
  if (a.bgm_gain_db !== null) {
    const g = NOTE_RANGES.bgm_gain_db;
    if (!Number.isFinite(a.bgm_gain_db) || a.bgm_gain_db < g.min || a.bgm_gain_db > g.max) p.push(`bgm_gain_db ${a.bgm_gain_db} outside ${g.min}..${g.max} dB`);
    if (!bgm && !a.bgm_off) p.push("bgm_gain_db set but the order has no background music track");
  }
  return p;
}

/** The settings a valid note answer leads to. */
export function applyNote(a: AudioNoteAnswer, bgm: OrderSettings["bgm"]): NonNullable<NoteSettingsFile["applied"]> {
  const nextBgm = a.bgm_off || !bgm ? null : a.bgm_gain_db === null ? bgm : { track: bgm.track, gain_db: a.bgm_gain_db };
  return { loudness_target_lufs: a.loudness_target_lufs, denoise_strength: a.denoise_strength, bgm: nextBgm };
}

function noteTask(note: string, plan: AudioPlan): string {
  const current = { loudness_target_lufs: plan.target.value, denoise_strength: plan.denoise.value, bgm: plan.bgm.value ? { gain_db: plan.bgm.value.gain_db } : null };
  return [
    "The owner re-ordered the audio of this video with the note in the data block. Turn it into audio settings.",
    `Current settings: ${JSON.stringify(current)}.`,
    `- loudness_target_lufs: integrated loudness target, ${NOTE_RANGES.loudness_target_lufs.min}..${NOTE_RANGES.loudness_target_lufs.max} LUFS; keep the current value unless the note asks for louder or quieter audio (one step is about 1-2 LU).`,
    `- denoise_strength: one of ${DENOISE.join(", ")}; keep the current value unless the note is about noise, hiss, hum or a processed voice.`,
    `- bgm_gain_db: null keeps the background music gain; a number (${NOTE_RANGES.bgm_gain_db.min}..${NOTE_RANGES.bgm_gain_db.max} dB) sets it when the note asks for louder or quieter music. Only when the current settings have music.`,
    "- bgm_off: true only when the note asks to remove the background music.",
    "- reason: one sentence that names what in the note led to each change.",
    fence("owner-note", note),
  ].join("\n");
}

/** The settings of this run: the order's, or a noted re-order's applied note settings (run and machineChecks alike). */
async function effectiveSettings(ctx: CardContext, plan: AudioPlan): Promise<{ target: number; denoise: DenoiseStrength; bgm: OrderSettings["bgm"]; note: NoteSettingsFile | null }> {
  const note = ctx.reorder?.note?.trim() && existsSync(join(ctx.dataDir, "cards", "audio", NOTE_SETTINGS_FILE)) ? await sideJson<NoteSettingsFile>(ctx, NOTE_SETTINGS_FILE) : null;
  if (note?.applied && note.note === ctx.reorder?.note?.trim()) return { target: note.applied.loudness_target_lufs, denoise: note.applied.denoise_strength, bgm: note.applied.bgm, note };
  return { target: plan.target.value, denoise: plan.denoise.value, bgm: plan.bgm.value, note: note && note.note === ctx.reorder?.note?.trim() ? note : null };
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const plan = audioPlan(ctx);
    for (const p of [plan.target, plan.denoise, plan.bgm]) if (p.entry) s.defaults.push(p.entry);
    let target = plan.target.value;
    let denoise = plan.denoise.value;
    let bgm = plan.bgm.value;
    const note = ctx.reorder?.note?.trim();
    if (note) {
      const answer = await s.work<AudioNoteAnswer>(noteTask(note, plan), AUDIO_NOTE_SCHEMA);
      const problems = noteProblems(answer, bgm);
      const applied = problems.length === 0 ? applyNote(answer, bgm) : null;
      const file: NoteSettingsFile = { schema: "audio-note-settings/1", note, answer, problems, applied };
      await s.writeJson(s.rel(NOTE_SETTINGS_FILE), file);
      if (applied) ({ loudness_target_lufs: target, denoise_strength: denoise, bgm } = applied);
    }
    const truePeak = s.takeDefault("audio.true_peak_dbtp", PROCESS_TRUE_PEAK_DBTP, "processing ceiling -1.5 dBTP, 0.5 dB under the AC24 limit of -1 dBTP for the AAC encode in render");
    const ducking: EdlDuck[] = [];
    s.defaults.push({ key: "audio.ducking", value: ducking, reason: "no voice ducking ranges: the voice is the programme; BGM sits under it at the order's gain" });

    const source = s.input("source.recording").path;
    const edlBase = s.input("edl.base").path;
    const voicePass = (lufs: number, n: number) =>
      s.tool("audio-process", { schema: "tool.audio-process.in/1", source, edl_base: edlBase, target_lufs: lufs, true_peak_dbtp: truePeak, denoise, ducking, output: n === 1 ? "voice.wav" : "voice-corrected.wav" }, n === 1 ? "audio-process" : "audio-process-corrected");
    let voice = await voicePass(target, 1);
    let masterPath = voice.master.path;
    let measured: Pick<ToolLoudnessMeasureOut, "integrated_lufs" | "true_peak_dbtp"> = { integrated_lufs: voice.integrated_lufs, true_peak_dbtp: voice.true_peak_dbtp };
    if (bgm) {
      const mix = async (voicePath: string, n: number) => {
        const mixed = await s.tool("bgm-mix", { schema: "tool.bgm-mix.in/1", voice: voicePath, track: bgm.track, gain_db: bgm.gain_db, ducking: [], output: n === 1 ? "audio-master.wav" : "audio-master-corrected.wav" }, n === 1 ? "bgm-mix" : "bgm-mix-corrected");
        const m = await s.tool("loudness-measure", { schema: "tool.loudness-measure.in/1", audio: mixed.mixed.path }, n === 1 ? "loudness-mix" : "loudness-mix-corrected");
        return { path: mixed.mixed.path, m };
      };
      let mixed = await mix(voice.master.path, 1);
      const off = mixed.m.integrated_lufs - target;
      if (Math.abs(off) > BGM_RECALIBRATE_LU) {
        // The music adds loudness; lower the voice by the measured excess once and mix again.
        voice = await voicePass(target - off, 2);
        mixed = await mix(voice.master.path, 2);
      }
      masterPath = mixed.path;
      measured = mixed.m;
    }

    const edl: EdlAudio = {
      schema: "edl-audio/1",
      loudness: { target_lufs: target, measured_lufs: Math.min(0, measured.integrated_lufs), true_peak_dbtp: Math.min(0, measured.true_peak_dbtp) },
      denoise: { strength: denoise },
      ducking,
      bgm,
    };
    await s.emitJson("edl.audio", "edl-audio.json", edl);
    await s.emitFile("audio.master", masterPath);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return cardMachineChecks(ctx, out, async () => {
      const plan = audioPlan(ctx);
      const eff = await effectiveSettings(ctx, plan);
      const target = eff.target;
      const from = eff.note?.applied ? "owner note" : "order";
      const edl = await outputJson<EdlAudio>(ctx, out, "edl.audio");
      const measured = await measureLoudness(ctx, outputOf(ctx, out, "audio.master").path, "audio-master");
      const rows: CheckRow[] = loudnessRows("audio", "audio.master", measured, target, "edl-audio#/loudness");
      if (ctx.reorder?.note?.trim()) {
        const n = eff.note;
        rows.push(row("audio.note_settings", n !== null && n.applied !== null, "major", n === null ? "the noted re-order wrote no note-settings.json" : n.applied ? `note -> ${JSON.stringify(n.applied)} (${n.answer.reason})` : `note answer outside the allowed ranges: ${n.problems.join("; ")}`, `cards/audio/${NOTE_SETTINGS_FILE}`));
      }
      rows.push(row("audio.order_target", edl.loudness.target_lufs === target, "blocker", `edl.audio target ${edl.loudness.target_lufs} LUFS, ${from} ${target} LUFS`, "edl-audio#/loudness/target_lufs"));
      rows.push(row("audio.order_denoise", edl.denoise.strength === eff.denoise, "blocker", `denoise ${edl.denoise.strength}, ${from} ${eff.denoise}`, "edl-audio#/denoise"));
      rows.push(row("audio.order_bgm", canonicalJson(edl.bgm) === canonicalJson(eff.bgm), "blocker", `bgm ${JSON.stringify(edl.bgm)}, ${from} ${JSON.stringify(eff.bgm)}`, "edl-audio#/bgm"));
      if (measured.ok) {
        const diff = Math.abs(measured.m.integrated_lufs - edl.loudness.measured_lufs);
        rows.push(row("audio.measure_repeat", diff <= MEASURE_REPEAT_LU, "major", `edl.audio states ${edl.loudness.measured_lufs} LUFS, audio.master measures ${measured.m.integrated_lufs} LUFS (±${MEASURE_REPEAT_LU})`, "edl-audio#/loudness/measured_lufs"));
      }
      return rows;
    });
  },
};

export default runner;
