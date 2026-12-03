// Product path with a real face: a still of a vlog frame becomes a 20 s clip, uploaded like any source, and the candidates
// route must compose around the detected face: face found, title block clear of the head, picture never covered, same twice.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HttpError } from '@studio/engine';
import type { EditorAsset, EditorProject } from '../../../contracts/editor.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { registerEditorProjects } from '../src/editor/projects.ts';
import { overlaps } from '../src/editor/thumbnail-compose.ts';
import { registerEditorThumbnails, resolveThumbnail, type ThumbnailCandidate } from '../src/editor/thumbnail.ts';
import type { AppDeps } from '../src/runtime.ts';

const localPortrait = process.env.CUTROOM_TEST_FACE_IMAGE;
// Genuine portraits belong to the operator. Nothing resembling a user's source frame is shipped in Git.
describe.skipIf(process.platform !== 'darwin' || !localPortrait)('candidates around an opted-in local portrait', () => {
let root: string, app: FastifyInstance, asset: EditorAsset;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cutroom-thumb-face-'));
  app = Fastify();
  app.setErrorHandler((e, _r, reply) => e instanceof HttpError ? reply.code(e.status).send({ error: { code: e.code } }) : reply.code(500).send({ error: { code: 'internal' } }));
  registerEditorMedia(app, root); registerEditorProjects(app, root);
  registerEditorThumbnails(app, root, { publishing: { guard: { ic3: false }, writer: { closed: false } }, editorPublishMode: 'disabled' } as unknown as AppDeps, async () => true);
  await app.ready();
  const file = join(root, 'face.mkv');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-loop', '1', '-framerate', '10', '-t', '20', '-i', resolve(localPortrait!), '-f', 'lavfi', '-i', 'sine=f=330:d=20',
    '-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-c:a', 'aac', '-shortest', file]);
  const up = await app.inject({ method: 'POST', url: '/editor/assets?name=face.mkv', headers: { 'content-type': 'application/octet-stream' }, payload: readFileSync(file) });
  expect(up.statusCode, up.body).toBe(201);
  asset = up.json<EditorAsset>();
}, 120_000);
afterAll(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
const project = (): EditorProject => ({ version: 1, title: '얼굴 시험', aspect: '16:9', muted: false, clips: [{ id: 'c1', assetId: asset.id, inMs: 0, outMs: 20_000 }], captions: [] });

  it('finds the face, composes around it, keeps the title off the head and gives the same files twice', async () => {
    const ask = () => app.inject({ method: 'POST', url: '/editor/thumbnails/candidates', payload: { project: project(), title: 'Can AI Find\nMy Notes?', count: 1 } });
    const r = await ask();
    expect(r.statusCode, r.body).toBe(201);
    const [c] = r.json().candidates as ThumbnailCandidate[];
    expect(c!.face.status).toBe('one'); expect(c!.face.confidence).toBeGreaterThan(0.6);
    const { meta } = resolveThumbnail(root, c!.thumbnailId), k = meta.compose!;
    expect(k.head, 'the face-aware concept must keep a head box').not.toBeNull();
    expect(['scene', 'split', 'band']).toContain(k.concept);
    expect(overlaps(k.textBlock, k.head!, 12)).toBe(false);
    expect(k.titleSize).toBeGreaterThanOrEqual(72);
    const again = (await ask()).json().candidates as ThumbnailCandidate[];
    expect(again[0]!.thumbnailId).toBe(c!.thumbnailId);
  }, 240_000);
});
