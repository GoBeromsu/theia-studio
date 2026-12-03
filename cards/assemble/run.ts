// assemble (C11, WS4a, deterministic, no worker call): merges edl.base, edl.audio, audio.master, edl.captions and
// edl.overlays with the owner's selections (captions.style, motion.seg.<n>) into edl.resolved and renders the
// 960px proxy from it. The merge is a pure function of the input files and selections: the same inputs give a
// byte-identical edl.resolved (C1 canonical JSON). Machine checks re-run the merge and compare bytes, and check the
// proxy's duration, size and loudness against edl.resolved and audio.master.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CardContext, CardRunner, CaptionStyle, CheckRow, DefaultTaken, EdlAudio, EdlBase, EdlCaptions, EdlOverlays, EdlResolved, FileRef, OverlayCandidate, ResolvedOverlay, Selection, ToolRenderOut } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import {
  CardRun,
  PROXY_WIDTH,
  RENDER_LOUDNESS_MATCH_LU,
  aspectMatches,
  cardMachineChecks,
  inputJson,
  inputOf,
  outputOf,
  resolveDefault,
  renderReportFps,
  renderReportToleranceMs,
  row,
  sideJson,
  sourceSize,
} from "../preflight/ws4a-kit.ts";

const RENDER_REPORT = "proxy-render.json";
const EDL_RESOLVED_FILE = "edl-resolved.json";

export type RenderReport = Omit<ToolRenderOut, "video" | "schema">;

const bySlot = (a: Selection, b: Selection) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0);

/**
 * The rendered overlay asset of a motion candidate. Its composition file (edl.overlays FileRef, data-dir relative)
 * is JSON whose `asset` FileRef (data-dir relative) names the rendered image or clip (change 012). Both sha256 are
 * verified; the render tool gets the absolute asset path.
 */
async function overlayAsset(ctx: CardContext, c: OverlayCandidate): Promise<FileRef> {
  const compPath = join(ctx.dataDir, c.composition.path);
  if (!existsSync(compPath)) throw new Error(`assemble: composition ${c.composition.path} of ${c.candidate_id} is missing`);
  const compBytes = await readFile(compPath);
  if (sha256Hex(compBytes) !== c.composition.sha256) throw new Error(`assemble: composition ${c.composition.path} of ${c.candidate_id} does not match its sha256`);
  const asset = (JSON.parse(compBytes.toString("utf8")) as { asset?: FileRef }).asset;
  if (!asset || typeof asset.path !== "string" || typeof asset.sha256 !== "string") throw new Error(`assemble: composition of ${c.candidate_id} names no rendered asset`);
  const assetPath = join(ctx.dataDir, asset.path);
  if (!existsSync(assetPath) || sha256Hex(await readFile(assetPath)) !== asset.sha256) throw new Error(`assemble: overlay asset ${asset.path} of ${c.candidate_id} is missing or does not match its sha256`);
  return { path: assetPath, sha256: asset.sha256 };
}

/** The deterministic merge: edl.resolved and the defaults it took, from ctx inputs and selections only. */
export async function mergeEdl(ctx: CardContext): Promise<{ resolved: EdlResolved; defaults: DefaultTaken[] }> {
  const base = await inputJson<EdlBase>(ctx, "edl.base");
  const audio = await inputJson<EdlAudio>(ctx, "edl.audio");
  const captions = await inputJson<EdlCaptions>(ctx, "edl.captions");
  const overlays = await inputJson<EdlOverlays>(ctx, "edl.overlays");
  const master = inputOf(ctx, "audio.master");
  const defaults: DefaultTaken[] = [];

  const selections = ctx.selections.filter((sel) => sel.slot === "captions.style" || /^motion\.seg\.[0-9]+$/.test(sel.slot)).sort(bySlot);
  for (let i = 1; i < selections.length; i++) if (selections[i]!.slot === selections[i - 1]!.slot) throw new Error(`assemble: two selections for ${selections[i]!.slot}`);
  const pick = (slot: string) => selections.find((sel) => sel.slot === slot);

  const styleSel = pick("captions.style");
  const styleOf = (id: string) => captions.styles.find((st) => st.id === id);
  let style: CaptionStyle;
  if (styleSel) {
    const id = styleSel.value ?? captions.default_style;
    const found = styleOf(id);
    if (!found) throw new Error(`assemble: captions.style ${id} is not a candidate`);
    style = found;
  } else {
    const fallback = resolveDefault(ctx, "captions.style", captions.default_style, "no captions.style selection; edl.captions default_style");
    const chosen = typeof fallback.value === "string" ? styleOf(fallback.value) : undefined;
    if (chosen) {
      style = chosen;
      defaults.push(fallback.entry);
    } else {
      style = styleOf(captions.default_style)!;
      if (!style) throw new Error(`assemble: edl.captions default_style ${captions.default_style} is not one of its styles`);
      defaults.push({ key: "captions.style", value: style.id, reason: `owner default ${JSON.stringify(fallback.value)} is not a candidate of this video; edl.captions default_style` });
    }
  }
  // A null captions.style selection turns burned-in captions off.
  const cues = styleSel && styleSel.value === null ? [] : captions.cues;

  const resolvedOverlays: ResolvedOverlay[] = [];
  for (const seg of [...overlays.segments].sort((a, b) => a.seg - b.seg)) {
    const slot = `motion.seg.${seg.seg}`;
    const sel = pick(slot);
    if (sel && sel.value === null) continue;
    // No selection: the owner default for this slot (an earlier approved video's pick, AC26) when it names one of
    // this segment's candidates (null drops the segment), else the motion card's first candidate.
    const owner = sel ? undefined : resolveDefault(ctx, slot as DefaultTaken["key"], undefined as unknown, "");
    const ownerValue = owner && ctx.ownerDefaults[slot] ? owner.value : undefined;
    if (ownerValue === null) {
      defaults.push({ ...owner!.entry, value: null });
      continue;
    }
    const ownerCandidate = typeof ownerValue === "string" ? seg.candidates.find((c) => c.candidate_id === ownerValue) : undefined;
    const candidate = sel ? seg.candidates.find((c) => c.candidate_id === sel.value) : (ownerCandidate ?? seg.candidates[0]);
    if (!candidate) throw new Error(`assemble: ${slot} value ${String(sel?.value)} is not a candidate`);
    if (!sel && ownerCandidate) defaults.push(owner!.entry);
    else if (!sel) defaults.push({ key: slot, value: candidate.candidate_id, reason: `no ${slot} selection; the motion card's first candidate` });
    resolvedOverlays.push({ seg: seg.seg, start_ms: seg.start_ms, end_ms: seg.end_ms, box: seg.box, candidate_id: candidate.candidate_id, asset: await overlayAsset(ctx, candidate) });
  }

  const coldMs = base.cold_open ? base.cold_open.src_out_ms - base.cold_open.src_in_ms : 0;
  const resolved: EdlResolved = {
    schema: "edl-resolved/1",
    fragments: {
      edl_base: inputOf(ctx, "edl.base").sha256,
      edl_audio: inputOf(ctx, "edl.audio").sha256,
      audio_master: master.sha256,
      edl_captions: inputOf(ctx, "edl.captions").sha256,
      edl_overlays: inputOf(ctx, "edl.overlays").sha256,
    },
    selections,
    duration_ms: coldMs + base.segments.reduce((sum, seg) => sum + seg.src_out_ms - seg.src_in_ms, 0),
    segments: base.segments,
    cold_open: base.cold_open,
    audio: { master: { path: master.path, sha256: master.sha256 }, ducking: audio.ducking, bgm: audio.bgm },
    captions: { style, cues },
    overlays: resolvedOverlays,
  };
  return { resolved, defaults };
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const { resolved, defaults } = await mergeEdl(ctx);
    s.defaults.push(...defaults);
    const resolvedOut = await s.emitJson("edl.resolved", EDL_RESOLVED_FILE, resolved);
    const proxy = await s.tool("render", { schema: "tool.render.in/1", source: s.input("source.recording").path, edl_resolved: s.abs(resolvedOut.path), mode: "proxy", output: "proxy.mp4" });
    const { video: _video, schema: _schema, ...report } = proxy;
    await s.writeJson(s.rel(RENDER_REPORT), report satisfies RenderReport);
    await s.emitFile("proxy", proxy.video.path);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return cardMachineChecks(ctx, out, async () => {
      const file = outputOf(ctx, out, "edl.resolved");
      const resolved = JSON.parse(await readFile(file.path, "utf8")) as EdlResolved;
      const base = await inputJson<EdlBase>(ctx, "edl.base");
      const audio = await inputJson<EdlAudio>(ctx, "edl.audio");
      const report = await sideJson<RenderReport>(ctx, RENDER_REPORT);
      const rows: CheckRow[] = [];

      const again = sha256Hex(canonicalJson((await mergeEdl(ctx)).resolved));
      rows.push(row("assemble.deterministic", again === file.sha256, "blocker", `re-merged edl.resolved ${again} vs written ${file.sha256}`, "edl-resolved"));
      const sameCut = canonicalJson(resolved.segments) === canonicalJson(base.segments) && canonicalJson(resolved.cold_open) === canonicalJson(base.cold_open);
      rows.push(row("assemble.segments_match", sameCut, "blocker", `${resolved.segments.length} segments and cold open copied from edl.base in source order`, "edl-resolved#/segments"));
      const sum = (resolved.cold_open ? resolved.cold_open.src_out_ms - resolved.cold_open.src_in_ms : 0) + resolved.segments.reduce((n, seg) => n + seg.src_out_ms - seg.src_in_ms, 0);
      rows.push(row("assemble.duration_sum", sum === resolved.duration_ms, "blocker", `ranges add up to ${sum} ms, duration_ms ${resolved.duration_ms}`, "edl-resolved#/duration_ms"));
      const fragmentsOk =
        resolved.fragments.edl_base === inputOf(ctx, "edl.base").sha256 &&
        resolved.fragments.edl_audio === inputOf(ctx, "edl.audio").sha256 &&
        resolved.fragments.audio_master === inputOf(ctx, "audio.master").sha256 &&
        resolved.fragments.edl_captions === inputOf(ctx, "edl.captions").sha256 &&
        resolved.fragments.edl_overlays === inputOf(ctx, "edl.overlays").sha256 &&
        resolved.audio.master.sha256 === inputOf(ctx, "audio.master").sha256;
      rows.push(row("assemble.fragments", fragmentsOk, "blocker", "fragment sha256 and the pinned audio.master equal this run's inputs", "edl-resolved#/fragments"));
      const badCues = resolved.captions.cues.filter((c, i) => c.start_ms >= c.end_ms || c.end_ms > resolved.duration_ms || (i > 0 && resolved.captions.cues[i - 1]!.start_ms > c.start_ms));
      rows.push(row("assemble.cues_in_range", badCues.length === 0, "major", badCues.length === 0 ? `${resolved.captions.cues.length} cues inside ${resolved.duration_ms} ms, in order` : `out of range or order: ${badCues.map((c) => c.id).join(", ")}`, "edl-resolved#/captions/cues"));
      const badOverlays = resolved.overlays.filter((o) => o.start_ms >= o.end_ms || o.end_ms > resolved.duration_ms);
      rows.push(row("assemble.overlays_in_range", badOverlays.length === 0, "major", badOverlays.length === 0 ? `${resolved.overlays.length} overlays inside the timeline` : `out of range: ${badOverlays.map((o) => `seg ${o.seg}`).join(", ")}`, "edl-resolved#/overlays"));

      const tolerance = renderReportToleranceMs(report);

      rows.push(row("assemble.proxy_duration", Math.abs(report.duration_ms - resolved.duration_ms) <= tolerance, "blocker", `proxy ${report.duration_ms} ms vs edl.resolved ${resolved.duration_ms} ms (±${tolerance} ms at ${renderReportFps(report).toFixed(2)} fps)`, "edl-resolved#/duration_ms"));
      rows.push(row("assemble.proxy_width", report.width === PROXY_WIDTH, "major", `proxy ${report.width}x${report.height}, width ${PROXY_WIDTH} expected`, null));
      const size = await sourceSize(ctx);
      rows.push(size.ok ? row("assemble.proxy_aspect", aspectMatches(report, size), "major", `proxy ${report.width}x${report.height} vs source ${size.width}x${size.height}`, null) : row("assemble.proxy_aspect", false, "major", size.detail, null));
      const lufsDiff = Math.abs(report.integrated_lufs - audio.loudness.measured_lufs);
      rows.push(row("assemble.proxy_loudness", lufsDiff <= RENDER_LOUDNESS_MATCH_LU, "major", `proxy ${report.integrated_lufs} LUFS vs audio.master ${audio.loudness.measured_lufs} LUFS (±${RENDER_LOUDNESS_MATCH_LU} LU)`, "edl-audio#/loudness/measured_lufs"));
      return rows;
    });
  },
};

export default runner;
