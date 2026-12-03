import Fastify from 'fastify';
import { expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorRender, resolveEditorRender } from '../src/editor/render.ts';

export const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 512_000_000 });
/** Decoded export audio: left channel as floats at 48 kHz. */
export function decode(path: string): Float32Array {
  const raw = ff('-i', path, '-vn', '-ac', '2', '-ar', '48000', '-f', 's16le', 'pipe:1');
  const out = new Float32Array(raw.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = raw.readInt16LE(i * 4) / 32768;
  return out;
}
export const db = (v: number) => 20 * Math.log10(v);
/** Amplitude of the `hz` sine inside [fromMs, toMs): a single-bin DFT, so other tones and noise barely count. */
export function tone(x: Float32Array, hz: number, fromMs: number, toMs: number): number {
  let re = 0, im = 0; const a = fromMs * 48, b = toMs * 48, w = 2 * Math.PI * hz / 48000;
  for (let i = a; i < b; i++) { re += x[i]! * Math.cos(w * i); im -= x[i]! * Math.sin(w * i); }
  return 2 * Math.hypot(re, im) / (b - a);
}
/** A server on a temp data root with real FFmpeg; `upload` imports a synthesised file (video+audio or audio only). */
export async function studio(prefix: string) {
  const api = Fastify(); const root = await mkdtemp(join(tmpdir(), prefix));
  registerEditorMedia(api, root); registerEditorRender(api, root);
  /** `audio` is an aevalsrc expression for one channel (copied to both); `video` false => sound-only wav. */
  async function upload(name: string, seconds: number, audio: string, video = true): Promise<EditorAsset> {
    const file = join(root, name);
    const sound = ['-f', 'lavfi', '-i', `aevalsrc=${audio}|${audio}:c=stereo:s=48000:d=${seconds}`];
    if (video) ff('-f', 'lavfi', '-i', `color=0x405060:s=64x64:r=30:d=${seconds}`, ...sound, '-map', '0:v', '-map', '1:a', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file);
    else ff(...sound, '-c:a', 'pcm_s16le', file);
    const up = await api.inject({ method: 'POST', url: `/editor/assets?name=${name}`, headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201);
    return up.json<EditorAsset>();
  }
  async function render(p: EditorProject) {
    const started = performance.now();
    const res = await api.inject({ method: 'POST', url: '/editor/renders', payload: p }); expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<EditorRender>();
    for (let i = 0; i < 4800; i++) {
      const state = (await api.inject(`/editor/renders/${id}`)).json<EditorRender>();
      if (state.status === 'failed') throw Error(state.error);
      if (state.status === 'ready') {
        const job = JSON.parse(await readFile(join(root, 'renders', id, 'job.json'), 'utf8')) as { status: string; loudness?: { targetLufs: number; applied: boolean; ceilingDb?: number; outputLufs?: number; note?: string } };
        return { path: resolveEditorRender(root, id).path, job, ms: Math.round(performance.now() - started) };
      }
      await new Promise(r => setTimeout(r, 25));
    } throw Error('render timed out');
  }
  return { api, root, upload, render, close: async () => { await api.close(); await rm(root, { recursive: true, force: true }); } };
}
