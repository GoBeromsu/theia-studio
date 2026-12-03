import { expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EditorAsset, EditorProject } from '../../../contracts/editor.ts';
import type { RenderStats } from '../src/editor/render.ts';
import { ff, studio } from './editor-render-audio-fixture.ts';

/** A studio (temp data root, real FFmpeg) that can import any file FFmpeg can synthesise. */
export async function avStudio(prefix: string) {
  const s = await studio(prefix);
  /** `args` are FFmpeg arguments that produce the file (inputs, filters, codecs), without the output path. */
  async function make(name: string, ...args: string[]): Promise<EditorAsset> {
    const file = join(s.root, name); ff(...args, file);
    const up = await s.api.inject({ method: 'POST', url: `/editor/assets?name=${name}`, headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201);
    return up.json<EditorAsset>();
  }
  const render = async (p: EditorProject) => { const r = await s.render(p); return { ...r, stats: (r.job as unknown as { render: RenderStats }).render }; };
  return { ...s, make, render };
}
/** Flat H.264 4:2:0 picture (remuxed by the import, so the master is this file's video). */
export const h264 = ['-c:v', 'libx264', '-crf', '4', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
/** Frames of an export as packed RGB (FFmpeg's own yuv -> rgb24), chosen by a `select` expression on n. */
export function framesRgb(path: string, select: string, w: number, h: number): Buffer[] {
  const raw = ff('-i', path, '-vf', `select='${select}'`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
  expect(raw.length % (w * h * 3)).toBe(0);
  return Array.from({ length: raw.length / (w * h * 3) }, (_, i) => raw.subarray(i * w * h * 3, (i + 1) * w * h * 3));
}
/** Mean RGB of the (2r+1)^2 pixels around (x, y). */
export function rgbAt(frame: Buffer, w: number, x: number, y: number, r = 2): [number, number, number] {
  const sum = [0, 0, 0];
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) for (let k = 0; k < 3; k++) sum[k]! += frame[((y + j) * w + x + i) * 3 + k]!;
  return sum.map(v => v / (2 * r + 1) ** 2) as [number, number, number];
}
/** The stored luma plane (no range or matrix conversion) of every frame matching `select`. */
export function framesY(path: string, select: string, w: number, h: number): Buffer[] {
  const raw = ff('-i', path, '-vf', `select='${select}',extractplanes=y`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1');
  expect(raw.length % (w * h)).toBe(0);
  return Array.from({ length: raw.length / (w * h) }, (_, i) => raw.subarray(i * w * h, (i + 1) * w * h));
}
/** Stored luma of EVERY frame at one pixel (mean of a 4x4 block whose top-left is x, y). */
export function lumaTrack(path: string, x: number, y: number): number[] {
  const raw = ff('-i', path, '-vf', `extractplanes=y,crop=4:4:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1');
  return Array.from({ length: raw.length / 16 }, (_, i) => raw.subarray(i * 16, i * 16 + 16).reduce((a, b) => a + b, 0) / 16);
}

import { mkdir } from 'node:fs/promises';
import { clipFirstSourceMs, frameAt, frameShownAt } from '../../../contracts/editor-clock.ts';
import { clipAudioPart, clipVideoGraph, seekSeconds, type ClipContext, type ExtraInput } from '../src/editor/render.ts';
import { resolveEditorAsset } from '../src/editor/media.ts';
import { localInput } from '../src/editor/media-tools.ts';
/** The ClipContext render.ts builds for clip `i` (same arithmetic as renderSegment), in its own work folder. */
export async function clipContext(root: string, project: EditorProject, i: number): Promise<ClipContext & { path: string }> {
  const c = project.clips[i]!, offset = project.clips.slice(0, i).reduce((n, k) => n + k.outMs - k.inMs, 0);
  const [width, height] = ({ '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] } as const)[project.aspect];
  const { asset, path } = resolveEditorAsset(root, c.assetId), seek = seekSeconds(c.inMs);
  const dir = join(root, `ctx-${Math.random().toString(36).slice(2)}`); await mkdir(dir, { recursive: true });
  return { root, project, clip: c, index: i, offset, width, height, dir, seek, path, hasAudio: asset.hasAudio, graphics: [],
    startFrame: Math.max(0, frameShownAt(clipFirstSourceMs(c.inMs, offset) - seek * 1000)), frames: frameAt(offset + c.outMs - c.inMs) - frameAt(offset) };
}
/** Runs ONE segment's audio graph exactly as the export does (same inputs, same numbering) and returns the left channel. */
export async function segmentAudio(x: ClipContext & { path: string }): Promise<Float32Array> {
  const video = x.frames ? await clipVideoGraph(x) : null, audio = await clipAudioPart(x);
  const extra: ExtraInput[] = [...(video?.inputs ?? []), ...audio.inputs.filter(e => !video?.inputs.includes(e))];
  const raw = ff(...localInput, '-ss', String(x.seek), '-t', String((x.clip.outMs + 250) / 1000 - x.seek), '-i', x.path, ...extra.flatMap(e => e.args), '-filter_complex', audio.graph, '-map', '[a]', '-f', 's16le', 'pipe:1');
  const out = new Float32Array(raw.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = raw.readInt16LE(i * 4) / 32768;
  return out;
}
