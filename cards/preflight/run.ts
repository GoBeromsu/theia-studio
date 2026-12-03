// preflight (C11, WS4a): probes source.recording (C9 probe), asks the worker for editing notes on the probed
// facts and writes preflight.report (preflight-report/1, change 012). Machine checks block an unusable input:
// no video or audio stream, a recording too short to edit, audio below the transcription sample rate, or a file
// that is not the one the order named.
import type { CardRunner, CheckRow, ToolProbeOut } from "@studio/contracts";
import { CardRun, cardMachineChecks, inputOf, outputJson, row } from "./ws4a-kit.ts";
import { PREFLIGHT_WORK_SCHEMA, preflightPrompt, type PreflightWork } from "./prompt.ts";

/** Shortest recording worth editing. */
export const MIN_DURATION_MS = 3000;
/** Transcription (whisper) works on 16 kHz audio; less cannot be transcribed reliably. */
export const MIN_SAMPLE_RATE = 16_000;
/** Below this the video is not fit for a 2026 upload. */
export const MIN_HEIGHT = 360;
export const MIN_FPS = 15;

export type Severity = "blocker" | "major" | "minor";

export interface PreflightIssue {
  /** probe = measured from the file; worker = raised by the preflight worker. */
  source: "probe" | "worker";
  code: string;
  severity: Severity;
  detail: string;
}

/** preflight-report/1 (role preflight.report, change 012). */
export interface PreflightReport {
  schema: "preflight-report/1";
  source: Omit<ToolProbeOut, "schema">;
  /** False when any blocker issue exists. */
  usable: boolean;
  issues: PreflightIssue[];
  /** The worker's editing notes for later cards. */
  notes: string;
}

/** Problems that can be read off the probe alone. */
export function probeIssues(source: Omit<ToolProbeOut, "schema">): PreflightIssue[] {
  const out: PreflightIssue[] = [];
  const add = (code: string, severity: Severity, detail: string) => out.push({ source: "probe", code, severity, detail });
  if (source.duration_ms < MIN_DURATION_MS) add("duration_short", "blocker", `recording is ${source.duration_ms} ms; at least ${MIN_DURATION_MS} ms is needed`);
  if (source.video === null) add("no_video", "blocker", "the file has no video stream");
  else {
    if (source.video.height < MIN_HEIGHT) add("low_resolution", "major", `video is ${source.video.width}x${source.video.height}; at least ${MIN_HEIGHT} lines are needed`);
    if (source.video.fps < MIN_FPS) add("low_fps", "major", `video runs at ${source.video.fps} fps; at least ${MIN_FPS} fps is needed`);
  }
  if (source.audio === null) add("no_audio", "blocker", "the file has no audio stream");
  else {
    if (source.audio.sample_rate < MIN_SAMPLE_RATE) add("low_sample_rate", "blocker", `audio is ${source.audio.sample_rate} Hz; transcription needs at least ${MIN_SAMPLE_RATE} Hz`);
    if (source.audio.channels < 1) add("no_audio_channels", "blocker", "the audio stream has no channels");
  }
  return out;
}

/** A worker issue code as a check-row id segment (^[a-z0-9_]+$). */
export function slug(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "issue";
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const probe = await s.tool("probe", { schema: "tool.probe.in/1", source: s.input("source.recording").path });
    const { schema: _schema, ...source } = probe;
    const mechanical = probeIssues(source);
    const work = await s.work<PreflightWork>(preflightPrompt(ctx, source, mechanical), PREFLIGHT_WORK_SCHEMA);
    const issues: PreflightIssue[] = [...mechanical, ...work.issues.map((i) => ({ source: "worker" as const, code: slug(i.code), severity: i.severity, detail: i.detail }))];
    const report: PreflightReport = { schema: "preflight-report/1", source, usable: !issues.some((i) => i.severity === "blocker"), issues, notes: work.summary };
    await s.emitJson("preflight.report", "preflight-report.json", report);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return cardMachineChecks(ctx, out, async () => {
      const r = await outputJson<PreflightReport>(ctx, out, "preflight.report");
      const recording = inputOf(ctx, "source.recording");
      const rows: CheckRow[] = [
        row("preflight.schema", r.schema === "preflight-report/1", "blocker", `report schema ${r.schema}`),
        row("preflight.source_sha256", r.source.sha256 === recording.sha256, "blocker", `probed sha256 ${r.source.sha256} vs ordered source.recording ${recording.sha256}`, "preflight-report#/source/sha256"),
      ];
      // Re-derive the mechanical issues so a report that dropped one cannot pass.
      const expected = probeIssues(r.source).map((i) => i.code);
      const reported = r.issues.filter((i) => i.source === "probe").map((i) => i.code);
      rows.push(row("preflight.issues_complete", expected.every((c) => reported.includes(c)), "blocker", `probe issues [${expected.join(", ")}], reported [${reported.join(", ")}]`, "preflight-report#/issues"));
      const blockers = r.issues.filter((i) => i.severity === "blocker");
      rows.push(row("preflight.usable", r.usable && blockers.length === 0, "blocker", blockers.length === 0 ? "no blocking issue; the recording can be edited" : blockers.map((i) => `${i.code}: ${i.detail}`).join("; "), "preflight-report#/issues"));
      r.issues.forEach((issue, i) => {
        if (issue.severity !== "blocker") rows.push(row(`preflight.${issue.source}.${issue.code}`, false, issue.severity, issue.detail, `preflight-report#/issues/${i}`));
      });
      return rows;
    });
  },
};

export default runner;
