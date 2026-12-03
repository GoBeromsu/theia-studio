// The `render` tool: motion-spec/1 -> HyperFrames composition -> overlay asset + preview still.
//   real:    HyperFrames CLI (`hyperframes render --format mov`, ProRes 4444 with alpha), then ffprobe for the
//            machine values and ffmpeg for the midpoint preview PNG. Telemetry and update checks are switched off;
//            the composition loads GSAP from a local copy, so the render makes no network request of its own.
//   fixture: a deterministic still RGBA PNG (asset and preview), no browser, no ffmpeg.
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { sha256Hex } from "@studio/contracts/canonical";
import type { FileRef } from "@studio/contracts";
import { hexRgb, panelPng } from "./png.ts";
import { GSAP_FILE, compositionHtml, textViolations } from "./templates.ts";
import type { MotionRenderIn, MotionRenderOut, MotionSpec } from "./types.ts";

export class ToolError extends Error {}

export interface RenderResult {
  output: MotionRenderOut;
  /** Failed check messages (exit 2 when non-empty). */
  failures: string[];
  files: FileRef[];
}

const require = createRequire(import.meta.url);

/** The pinned HyperFrames CLI and the GSAP copy it vendors (dist/vendor/npm/gsap@<version>/dist/gsap.min.js). */
function hyperframes(): { bin: string; version: string; gsap: string } {
  const pkgPath = require.resolve("hyperframes/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string; bin: Record<string, string> };
  const root = dirname(pkgPath);
  const vendor = join(root, "dist", "vendor", "npm");
  const gsapDir = readdirSync(vendor).find((d) => d.startsWith("gsap@"));
  if (!gsapDir) throw new ToolError(`hyperframes ${pkg.version} vendors no gsap under ${vendor}`);
  return { bin: join(root, pkg.bin.hyperframes!), version: pkg.version, gsap: join(vendor, gsapDir, "dist", "gsap.min.js") };
}

/** Environment for every HyperFrames run: no telemetry, no update check. */
export const HYPERFRAMES_ENV = { HYPERFRAMES_NO_TELEMETRY: "1", HYPERFRAMES_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1" } as const;

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-16000);
    });
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
  });
}

async function fileRef(path: string): Promise<FileRef> {
  return { path, sha256: sha256Hex(await readFile(path)) };
}

const expectedFrames = (spec: MotionSpec): number => Math.round((spec.duration_ms * spec.fps) / 1000);

async function writeProject(inp: MotionRenderIn, spec: MotionSpec, gsapSource: string | null): Promise<FileRef> {
  const project = join(inp.out_dir, `${inp.output}.project`);
  await mkdir(project, { recursive: true });
  const html = join(project, "index.html");
  await writeFile(html, compositionHtml(spec));
  if (gsapSource) await copyFile(gsapSource, join(project, GSAP_FILE));
  return fileRef(html);
}

export async function renderFixture(inp: MotionRenderIn, spec: MotionSpec): Promise<RenderResult> {
  const html = await writeProject(inp, spec, null);
  const png = panelPng(spec.width, spec.height, hexRgb(spec.accent));
  const assetPath = join(inp.out_dir, `${inp.output}.png`);
  const previewPath = join(inp.out_dir, `${inp.output}.preview.png`);
  await writeFile(assetPath, png);
  await writeFile(previewPath, png);
  const asset = await fileRef(assetPath);
  const preview = await fileRef(previewPath);
  const output: MotionRenderOut = {
    schema: "tool.motion-render.out/1",
    mode: "fixture",
    asset,
    preview,
    html,
    width: spec.width,
    height: spec.height,
    fps: spec.fps,
    duration_ms: spec.duration_ms,
    frame_count: expectedFrames(spec),
    renderer: { name: "fixture", version: "1" },
    render_ms: 0,
  };
  return { output, failures: textViolations(spec), files: [asset, preview, html] };
}

interface Probe {
  width: number;
  height: number;
  frames: number;
  codec: string;
  pixFmt: string;
}

async function probe(path: string): Promise<Probe> {
  const r = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=codec_name,pix_fmt,width,height,nb_read_packets", "-of", "json", path]);
  if (r.code !== 0) throw new ToolError(`ffprobe ${path} failed: ${r.stderr.trim()}`);
  const s = (JSON.parse(r.stdout) as { streams?: { codec_name: string; pix_fmt: string; width: number; height: number; nb_read_packets: string }[] }).streams?.[0];
  if (!s) throw new ToolError(`${path} has no video stream`);
  return { width: s.width, height: s.height, frames: Number(s.nb_read_packets), codec: s.codec_name, pixFmt: s.pix_fmt };
}

export async function renderReal(inp: MotionRenderIn, spec: MotionSpec): Promise<RenderResult> {
  const hf = hyperframes();
  const html = await writeProject(inp, spec, hf.gsap);
  const project = dirname(html.path);
  const assetPath = join(inp.out_dir, `${inp.output}.mov`);
  const started = Date.now();
  // One capture worker: the default (auto) calibrates for about 8 s on every run, longer than a 4 s overlay takes to
  // capture (S6). Callers run several renders side by side instead.
  const r = await run(process.execPath, [hf.bin, "render", project, "--format", "mov", "--fps", String(spec.fps), "--workers", "1", "-o", assetPath, "--quiet"], {
    cwd: project,
    env: { ...process.env, ...HYPERFRAMES_ENV },
  });
  const renderMs = Date.now() - started;
  if (r.code !== 0) throw new ToolError(`hyperframes render exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-4000)}`);
  const info = await probe(assetPath);
  const previewPath = join(inp.out_dir, `${inp.output}.preview.png`);
  const mid = (spec.duration_ms / 2000).toFixed(3);
  const p = await run("ffmpeg", ["-v", "error", "-y", "-ss", mid, "-i", assetPath, "-frames:v", "1", "-pix_fmt", "rgba", "-map_metadata", "-1", "-flags", "+bitexact", "-fflags", "+bitexact", previewPath]);
  if (p.code !== 0) throw new ToolError(`ffmpeg preview failed: ${p.stderr.trim()}`);
  const asset = await fileRef(assetPath);
  const preview = await fileRef(previewPath);
  const output: MotionRenderOut = {
    schema: "tool.motion-render.out/1",
    mode: "real",
    asset,
    preview,
    html,
    width: info.width,
    height: info.height,
    fps: spec.fps,
    duration_ms: Math.round((info.frames * 1000) / spec.fps),
    frame_count: info.frames,
    renderer: { name: "hyperframes", version: hf.version },
    render_ms: renderMs,
  };
  const failures = textViolations(spec);
  if (info.width !== spec.width || info.height !== spec.height) failures.push(`motion.size: rendered ${info.width}x${info.height}, spec ${spec.width}x${spec.height}`);
  if (Math.abs(info.frames - expectedFrames(spec)) > 1) failures.push(`motion.frames: rendered ${info.frames} frames, spec ${expectedFrames(spec)} (${spec.duration_ms} ms at ${spec.fps} fps)`);
  if (!info.pixFmt.startsWith("yuva") && !info.pixFmt.startsWith("rgba") && !info.pixFmt.startsWith("argb")) failures.push(`motion.alpha: asset pixel format ${info.pixFmt} has no alpha channel`);
  return { output, failures, files: [asset, preview, html] };
}
