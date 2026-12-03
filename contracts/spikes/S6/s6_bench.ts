// Spike S6 (WS4b): HyperFrames render time for the motion overlays of a 60 s video.
//   node contracts/spikes/S6/s6_bench.ts [--runs 3]
// Needs: pnpm install (tools/motion pulls hyperframes), ffmpeg/ffprobe on PATH, Chrome (puppeteer cache or system),
// `uv sync` in tools/media, and the git-ignored fixture media/fixture-60s.mp4 (contracts/fixtures/recording-60s.json).
// Writes everything under media/s6/ (git-ignored) and prints one JSON summary; makes no network writes (HyperFrames
// telemetry and update checks are off; the composition loads GSAP from a local copy).
//
// Steps
//   1. single renders: each template at the overlay box sizes the motion card uses (1920x1080 reference), 4 s at
//      30 fps, `runs` times each, in fresh out dirs (cold browser start every time; HyperFrames has no daemon mode).
//   2. parallel: the 6 renders of one 60 s video (3 segments x 2 candidates) run 1, 2, 3 and 6 at a time.
//   3. the motion card end to end on the fixture inputs with the real tool (scripted worker answer), wall time.
//   4. composite: the C9 render tool (real) burns one rendered ProRes 4444 overlay into the 60 s recording; the
//      frame inside the overlay window is compared with the frame outside it (alpha must keep the video visible).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonicalJson, sha256Hex } from "../../src/canonical.ts";
import { runMotionRender, type MotionSpec } from "../../../tools/motion/src/index.ts";

const repo = resolve(import.meta.dirname, "../../..");
const root = join(repo, "media", "s6");
const { values } = parseArgs({ options: { runs: { type: "string", default: "3" } } });
const runs = Number(values.runs);
const env = { ...process.env, STUDIO_TOOLS: "real" };
mkdirSync(root, { recursive: true });

const BOXES = { top_right: [730, 216], lower_third: [960, 172], top_left: [730, 216] } as const;
const SPECS: Record<string, MotionSpec> = {
  lower_third: { schema: "motion-spec/1", template: "lower_third", headline: "Captions follow the edit", subline: "nothing drifts out of sync", accent: "#E65028", text_color: "#FFFFFF", width: BOXES.lower_third[0], height: BOXES.lower_third[1], fps: 30, duration_ms: 4000 },
  keyword_pop: { schema: "motion-spec/1", template: "keyword_pop", headline: "자막이 따라온다", subline: "편집 타임라인 그대로", accent: "#2878E6", text_color: "#FFFFFF", width: BOXES.top_right[0], height: BOXES.top_right[1], fps: 30, duration_ms: 4000 },
  callout: { schema: "motion-spec/1", template: "callout", headline: "You approve first", subline: "nothing goes public alone", accent: "#8E44AD", text_color: "#111111", width: BOXES.top_left[0], height: BOXES.top_left[1], fps: 30, duration_ms: 4000 },
};

let seq = 0;
async function renderOnce(spec: MotionSpec, tag: string): Promise<{ wall_ms: number; render_ms: number; sha256: string; bytes: number; frames: number }> {
  const dir = join(root, "bench", `${tag}-${seq++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const specPath = join(dir, "spec.json");
  const text = canonicalJson(spec);
  writeFileSync(specPath, text);
  const t0 = performance.now();
  const res = await runMotionRender({ schema: "tool.motion-render.in/1", out_dir: join(dir, "out"), spec: specPath, spec_sha256: sha256Hex(text), output: "overlay" }, { env });
  const wall = Math.round(performance.now() - t0);
  if (res.exitCode === 1) throw new Error(res.error);
  return { wall_ms: wall, render_ms: res.output.render_ms, sha256: res.output.asset.sha256, bytes: readFileSync(res.output.asset.path).length, frames: res.output.frame_count };
}

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, min: s[0]!, median: s[Math.floor(s.length / 2)]!, max: s[s.length - 1]! };
};

const summary: Record<string, unknown> = {
  machine: { cpu: cpus()[0]?.model, cores: cpus().length, ram_gb: Math.round(totalmem() / 2 ** 30), node: process.version, ffmpeg: execFileSync("ffmpeg", ["-version"]).toString().split("\n")[0] },
  hyperframes: JSON.parse(readFileSync(join(repo, "tools/motion/node_modules/hyperframes/package.json"), "utf8")).version,
};

// 1. single renders
const single: Record<string, unknown> = {};
for (const [name, spec] of Object.entries(SPECS)) {
  const r = [];
  for (let i = 0; i < runs; i++) r.push(await renderOnce(spec, name));
  single[name] = { size: `${spec.width}x${spec.height}`, frames: r[0]!.frames, wall_ms: stats(r.map((x) => x.wall_ms)), deterministic: new Set(r.map((x) => x.sha256)).size === 1, asset_kb: Math.round(r[0]!.bytes / 1024) };
}
summary.single = single;

// 2. parallel batches of the 6 renders of one video
const six: MotionSpec[] = [SPECS.keyword_pop!, SPECS.lower_third!, SPECS.lower_third!, SPECS.callout!, SPECS.callout!, SPECS.keyword_pop!].map((s, i) => ({ ...s, headline: `${s.headline} ${i + 1}` }));
const parallel: Record<string, number> = {};
for (const width of [1, 2, 3, 6]) {
  const t0 = performance.now();
  for (let i = 0; i < six.length; i += width) await Promise.all(six.slice(i, i + width).map((s) => renderOnce(s, `par${width}`)));
  parallel[`concurrency_${width}`] = Math.round(performance.now() - t0);
}
summary.six_renders_wall_ms = parallel;

// 3. motion card end to end (real tools/motion; fixture role inputs; scripted worker answer)
{
  const { createCardContext, fixtureMediaTools } = await import("../../../packages/workers-fake/src/index.ts");
  const { ScriptedWorker, stage } = await import("../../../cards/captions/test-kit.ts");
  const runCard = async (r: typeof motion, o: Parameters<typeof createCardContext>[0]) => {
    const h = await createCardContext(o);
    return { ...h, out: await r.run(h.ctx) };
  };
  const motion = (await import("../../../cards/motion/run.ts")).default;
  const dataDir = join(root, "card");
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  const work = JSON.parse(readFileSync(join(import.meta.dirname, "motion-work.json"), "utf8"));
  const prev = process.env.STUDIO_TOOLS;
  process.env.STUDIO_TOOLS = "real";
  const t0 = performance.now();
  const { out } = await runCard(motion, { card: "motion", dataDir, adapter: new ScriptedWorker({ motion: () => work }), tools: fixtureMediaTools(), inputs: stage("motion", dataDir) });
  const cardMs = Math.round(performance.now() - t0);
  const t1 = performance.now();
  await runCard(motion, { card: "motion", dataDir, adapter: new ScriptedWorker({ motion: () => work }), tools: fixtureMediaTools(), inputs: stage("motion", dataDir) });
  const restartMs = Math.round(performance.now() - t1);
  process.env.STUDIO_TOOLS = prev;
  const overlays = JSON.parse(readFileSync(join(dataDir, out.outputs[0]!.path), "utf8")) as { segments: { candidates: unknown[] }[] };
  summary.motion_card = { segments: overlays.segments.length, candidates: overlays.segments.reduce((n, g) => n + g.candidates.length, 0), wall_ms: cardMs, same_inputs_again_ms: restartMs };
}

// 4. composite one overlay into the 60 s recording with the real C9 render tool
{
  const src = join(repo, "media", "fixture-60s.mp4");
  if (!existsSync(src)) throw new Error("media/fixture-60s.mp4 is missing (see contracts/fixtures/recording-60s.json)");
  const srcSha = sha256Hex(readFileSync(src));
  const dir = join(root, "composite");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const asset = await renderOnce(SPECS.keyword_pop!, "composite");
  const assetPath = join(root, "bench", `composite-${seq - 1}`, "out", "overlay.mov");
  const edl = {
    schema: "edl-resolved/1",
    fragments: { edl_base: srcSha, edl_audio: srcSha, audio_master: srcSha, edl_captions: srcSha, edl_overlays: srcSha },
    selections: [{ slot: "motion.seg.1", value: "mc_1_g0a" }],
    duration_ms: 10000,
    segments: [{ id: "seg_1", src_in_ms: 10000, src_out_ms: 20000 }],
    cold_open: null,
    audio: { master: { path: src, sha256: srcSha }, ducking: [], bgm: null },
    captions: { style: { id: "cs_clean", label: "Clean", font: "Apple SD Gothic Neo", size_px: 52, color: "#FFFFFF", outline_color: "#000000", position: "bottom" }, cues: [] },
    overlays: [{ seg: 1, candidate_id: "mc_1_g0a", start_ms: 3000, end_ms: 7000, box: { x: 0.58, y: 0.06, w: 0.38, h: 0.2 }, asset: { path: assetPath, sha256: asset.sha256 } }],
  };
  writeFileSync(join(dir, "edl-resolved.json"), canonicalJson(edl));
  writeFileSync(join(dir, "render.in.json"), canonicalJson({ schema: "tool.render.in/1", out_dir: dir, edl_resolved: join(dir, "edl-resolved.json"), source: src, mode: "proxy", output: "composite.mp4" }));
  const t0 = performance.now();
  execFileSync("uv", ["run", "--directory", join(repo, "tools/media"), "studio-tool", "render", "--in", join(dir, "render.in.json"), "--out", join(dir, "render.out.json")], { env, stdio: "inherit" });
  const renderMs = Math.round(performance.now() - t0);
  for (const at of [1.5, 5.0]) execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(at), "-i", join(dir, "composite.mp4"), "-frames:v", "1", join(dir, `frame-${at}s.png`)]);
  summary.composite = { render_proxy_10s_ms: renderMs, frames: ["media/s6/composite/frame-1.5s.png (no overlay)", "media/s6/composite/frame-5s.png (overlay)"] };
}

writeFileSync(join(root, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
