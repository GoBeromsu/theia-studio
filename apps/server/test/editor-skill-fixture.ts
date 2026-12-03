// Shared fixture for the audio-quality, cut-tool and skill tests: a temp data root, real FFmpeg, synthetic lavfi media only.
import Fastify, { type FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorAsset, EditorProject } from '../../../contracts/editor.ts';
import { registerEditorAssist } from '../src/editor/assist.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { registerEditorRender } from '../src/editor/render.ts';
import { registerEditorTools, type EditorToolset, type ToolServices } from '../src/editor/tools.ts';
import { analyzeLoudness, analyzeSilence } from '../src/editor/analysis.ts';

export const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
export interface Studio {
  app: FastifyInstance; root: string; toolset: EditorToolset;
  /** `audio` = lavfi filter graph ending in a stereo 48 kHz stream labelled [a]; video is a flat 64x64 picture. */
  media: (name: string, seconds: number, audio: string) => Promise<EditorAsset>;
  project: (p: Partial<EditorProject> & Pick<EditorProject, 'clips'>) => Promise<string>;
  call: (name: string, args?: unknown) => Promise<{ status: number; body: any }>;
  close: () => Promise<void>;
}
export async function skillStudio(services: Partial<ToolServices> = {}, before?: (app: FastifyInstance, root: string) => void): Promise<Studio> {
  const root = mkdtempSync(join(tmpdir(), 'theia-skill-')), app = Fastify();
  app.setErrorHandler((err, _req, rep) => rep.status(err instanceof HttpError ? err.status : ((err as { statusCode?: number }).statusCode ?? 500)).send({ error: { code: (err as { code?: string }).code, message: (err as Error).message } }));
  before?.(app, root);
  registerEditorMedia(app, root); registerEditorRender(app, root); registerEditorProjects(app, root); await registerEditorAssist(app, root);
  const toolset = registerEditorTools(app, root, { analyzeLoudness, analyzeSilence, ...services });
  await app.ready();
  return {
    app, root, toolset,
    media: async (name, seconds, audio) => {
      const file = join(root, name);
      ff('-f', 'lavfi', '-i', `color=0x405060:s=64x64:r=30:d=${seconds}`, '-filter_complex', audio, '-map', '0:v', '-map', '[a]', '-t', String(seconds), '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file);
      const up = await app.inject({ method: 'POST', url: `/editor/assets?name=${name}`, headers: { 'content-type': 'application/octet-stream' }, payload: readFileSync(file) });
      expect(up.statusCode, up.body).toBe(201);
      return up.json<EditorAsset>();
    },
    project: async (p) => {
      const r = await app.inject({ method: 'POST', url: '/editor/projects', payload: { project: { version: 1, title: '테스트 영상', aspect: '16:9', muted: false, captions: [], ...p } } });
      expect(r.statusCode, r.body).toBeLessThan(300);
      return r.json().id as string;
    },
    call: async (name, args = {}) => { const r = await app.inject({ method: 'POST', url: `/editor/tools/${name}`, payload: args as object }); return { status: r.statusCode, body: r.json() }; },
    close: async () => { await app.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
/** Voice-like test signal: a 220 Hz tone with a little pink noise, both channels alike. */
export const voice = (seconds: number, gate = '1') => `sine=f=220:r=48000:d=${seconds},volume='2*(${gate})':eval=frame[t];anoisesrc=c=pink:r=48000:a=0.01:d=${seconds}:seed=7,lowpass=f=3000[n];[t][n]amix=inputs=2:normalize=0,pan=stereo|c0=c0|c1=c0[a]`;
