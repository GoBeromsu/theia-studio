import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HttpError } from '@studio/engine';
import { registerEditorProjects } from '../src/editor/projects.ts';
const p = { version: 1, title: '1차 컷', aspect: '16:9', muted: false, clips: [], captions: [] };
let root: string;
function make() {
  const app = Fastify();
  app.setErrorHandler((err, _req, rep) => {
    if (err instanceof HttpError) return rep.status(err.status).send({ code: err.code });
    return rep.status(500).send({});
  });
  registerEditorProjects(app, root);
  return app;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cutroom-file-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
describe('revisioned editor projects', () => {
  it('reuses one starter, creates independent blank projects, and reopens them after a restart', async () => {
    const a = make();
    const create = async (starter: boolean) =>
      (await a.inject({ method: 'POST', url: '/editor/projects', payload: { project: p, starter } })).json();
    const f = await create(true);
    expect(f.revision).toBe(1);
    expect((await create(true)).id).toBe(f.id);
    expect((await create(false)).id).not.toBe(f.id);
    await a.close();
    const b = make();
    expect((await b.inject(`/editor/projects/${f.id}`)).json().project).toEqual(p);
    expect((await b.inject('/editor/projects')).json().projects).toHaveLength(2);
    await b.close();
  });
  it('lists the project group after a restart; ungrouping does not touch the edit', async () => {
    const a = make();
    const create = (collection: unknown) => a.inject({ method: 'POST', url: '/editor/projects', payload: { project: { ...p, collection } } });
    for (const invalid of ['', ' ', ' padded', 4, 'x'.repeat(61)]) expect((await create(invalid)).statusCode).toBe(400);
    const f = (await create('바다 시리즈')).json();
    await a.close();
    const b = make();
    expect((await b.inject('/editor/projects')).json().projects).toEqual([expect.objectContaining({ id: f.id, title: p.title, collection: '바다 시리즈' })]);
    expect((await b.inject({ method: 'PUT', url: '/editor/projects/' + f.id, payload: { revision: 1, project: p } })).json().project).toEqual(p);
    expect((await b.inject('/editor/projects')).json().projects[0]).not.toHaveProperty('collection');
    await b.close();
  });
  it('refuses a stale writer without losing the first tab’s changes', async () => {
    const a = make();
    const f = (await a.inject({ method: 'POST', url: '/editor/projects', payload: { project: p } })).json();
    const write = (title: string) =>
      a.inject({
        method: 'PUT',
        url: `/editor/projects/${f.id}`,
        payload: { revision: 1, project: { ...p, title } },
      });
    expect((await write('First')).json().revision).toBe(2);
    expect((await write('Other')).statusCode).toBe(409);
    expect((await a.inject(`/editor/projects/${f.id}`)).json().project.title).toBe('First');
    await a.close();
  });
  it('refuses dangling media, malformed edits, and arbitrary project filenames', async () => {
    const a = make();
    for (const q of [
      { ...p, captions: [{ id: 'c', clipId: 'ghost', startMs: 0, endMs: 1000, text: 'No' }] },
      { ...p, clips: [{ id: 'c', assetId: 'missing', inMs: 0, outMs: 1000 }] },
    ])
      expect(
        (await a.inject({ method: 'POST', url: '/editor/projects', payload: { project: q } })).statusCode,
      ).toBeGreaterThanOrEqual(400);
    expect((await a.inject('/editor/projects/other-file')).statusCode).toBe(404);
    await a.close();
  });
});
