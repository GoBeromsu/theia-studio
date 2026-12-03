// render (C11, WS4a, no worker call): renders edl.resolved once at full quality into video.final, after the draft
// gate and a passing review.media_verdict. Its bytes depend only on edl.resolved (which pins audio.master and the
// overlay assets) and source.recording. Machine checks hold video.final to the proxy's values: the duration of
// edl.resolved, the source aspect ratio and the loudness of audio.master, re-measured on video.final (AC24).
import type { CardRunner, CheckRow, EdlResolved, ToolRenderOut } from "@studio/contracts";
import {
  CardRun,
  RENDER_LOUDNESS_MATCH_LU,
  aspectMatches,
  cardMachineChecks,
  inputJson,
  inputOf,
  loudnessRows,
  loudnessTarget,
  measureLoudness,
  outputOf,
  renderReportFps,
  renderReportToleranceMs,
  row,
  sideJson,
  sourceSize,
} from "../preflight/ws4a-kit.ts";

const RENDER_REPORT = "final-render.json";

/** What render needs from review.media_verdict (review-verdict, WS4c). */
interface MediaVerdict {
  verdict: "pass" | "fail";
}

type RenderReport = Omit<ToolRenderOut, "video" | "schema">;

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const verdict = await s.inputJson<MediaVerdict>("review.media_verdict");
    if (verdict.verdict !== "pass") throw new Error(`render: review.media_verdict is ${verdict.verdict}; the final render waits for a passing media review`);
    const target = loudnessTarget(ctx);
    if (target.entry) s.defaults.push(target.entry);
    const final = await s.tool("render", { schema: "tool.render.in/1", source: s.input("source.recording").path, edl_resolved: s.input("edl.resolved").path, mode: "final", output: "final.mp4" });
    const { video: _video, schema: _schema, ...report } = final;
    await s.writeJson(s.rel(RENDER_REPORT), report satisfies RenderReport);
    await s.emitFile("video.final", final.video.path);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return cardMachineChecks(ctx, out, async () => {
      const resolved = await inputJson<EdlResolved>(ctx, "edl.resolved");
      const verdict = await inputJson<MediaVerdict>(ctx, "review.media_verdict");
      const report = await sideJson<RenderReport>(ctx, RENDER_REPORT);
      const master = inputOf(ctx, "audio.master");
      const target = loudnessTarget(ctx).value;
      const rows: CheckRow[] = [];
      rows.push(row("render.media_verdict", verdict.verdict === "pass", "blocker", `review.media_verdict is ${verdict.verdict}`, null));
      rows.push(row("render.master_pinned", resolved.audio.master.sha256 === master.sha256, "blocker", `edl.resolved pins audio.master ${resolved.audio.master.sha256}, input is ${master.sha256}`, "edl-resolved#/audio/master"));
      const tolerance = renderReportToleranceMs(report);
      rows.push(row("render.duration", Math.abs(report.duration_ms - resolved.duration_ms) <= tolerance, "blocker", `final ${report.duration_ms} ms vs edl.resolved ${resolved.duration_ms} ms (±${tolerance} ms at ${renderReportFps(report).toFixed(2)} fps, same as the proxy)`, "edl-resolved#/duration_ms"));
      const size = await sourceSize(ctx);
      rows.push(size.ok ? row("render.aspect", aspectMatches(report, size), "major", `final ${report.width}x${report.height} vs source ${size.width}x${size.height} (the proxy's aspect)`, null) : row("render.aspect", false, "major", size.detail, null));

      const finalLoudness = await measureLoudness(ctx, outputOf(ctx, out, "video.final").path, "video-final");
      rows.push(...loudnessRows("render", "video.final", finalLoudness, target, null));
      const masterLoudness = await measureLoudness(ctx, master.path, "audio-master");
      if (!finalLoudness.ok || !masterLoudness.ok) {
        rows.push(row("render.matches_master", false, "major", masterLoudness.ok ? "video.final could not be measured" : masterLoudness.detail, null));
      } else {
        const diff = Math.abs(finalLoudness.m.integrated_lufs - masterLoudness.m.integrated_lufs);
        rows.push(row("render.matches_master", diff <= RENDER_LOUDNESS_MATCH_LU, "major", `video.final ${finalLoudness.m.integrated_lufs} LUFS vs audio.master ${masterLoudness.m.integrated_lufs} LUFS (±${RENDER_LOUDNESS_MATCH_LU} LU)`, null));
      }
      return rows;
    });
  },
};

export default runner;
