// POST /editor/publish/thumbnail over the repository's FakeYouTube only: no Keychain, Google API, or FFmpeg calls in the routes.
// The upload that the thumbnail targets is made through the real /editor/publish route into the editor's own ledger.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { FakeYouTube } from '@studio/youtube/fake';
import { HttpError } from '@studio/engine';
import type { EditorProject } from '../../../contracts/editor.ts';
import { recordingFixture } from './recording-fixture.ts';
import { createRuntime, type Runtime } from '../src/runtime.ts';
import { registerEditorPublish } from '../src/editor/publish.ts';
import { registerThumbnailPublish } from '../src/editor/thumbnail-publish.ts';
import { resolveThumbnail } from '../src/editor/thumbnail.ts';

vi.mock('node:child_process', async (loadOriginal) => ({
  ...await loadOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(() => { throw new Error('Unexpected subprocess in isolated publishing test'); }),
}));

const recording = recordingFixture("upload");
const ownerId = 'UCw0bOwner00000000000000'; // checked-in replayer fixture only
const otherId = 'UC' + 'b'.repeat(22);
const sim = { 'x-editor-publish-mode': 'simulation' };
const live = { 'x-editor-publish-mode': 'live', 'x-editor-channel-id': ownerId };
const renderId = 'test-export', thumbId = 'a'.repeat(32), secondThumb = 'b'.repeat(32);
const project: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, captions: [], clips: [{ id: 'c', assetId: 'fixture', inMs: 0, outMs: 1000 }] };
let root: string, rt: Runtime, channel: FakeYouTube, app: FastifyInstance;
async function start(ic3 = false) {
  rt = await createRuntime({ youtube: channel, env: { STUDIO_DB: join(root, 'app.db'), STUDIO_DATA_ROOT: root, STUDIO_RUNTIME: 'fake', STUDIO_YOUTUBE: 'fake', STUDIO_IC3: ic3 ? '1' : '0' } });
  app = Fastify();
  app.setErrorHandler((e, _r, reply) => e instanceof HttpError ? reply.code(e.status).send({ error: { code: e.code, message: e.message } }) : reply.code(500).send({ error: { code: 'internal' } }));
  registerEditorPublish(app, root, rt, async () => true); registerThumbnailPublish(app, root, rt, async () => true); await app.ready();
}
async function restart(ic3 = false) { await app.close(); rt.db.close(); await start(ic3); }
const requests = () => channel.requests.map((r) => r.endpoint);
/** sha256 of the image the fake channel holds for a video. */
const held = (id: string) => (channel as unknown as { thumbnails: Map<string, string> }).thumbnails.get(id);
const upload = async (headers: Record<string, string>) => {
  const r = await app.inject({ method: 'POST', url: '/editor/publish', headers, payload: { renderId, title: 'Shipping', description: '', confirmed: true } });
  expect(r.statusCode, r.body).toBe(200); return r.json<{ videoId: string }>().videoId;
};
const set = (values: Record<string, unknown>, headers: Record<string, string> = sim) =>
  app.inject({ method: 'POST', url: '/editor/publish/thumbnail', headers, payload: { thumbnailId: thumbId, confirmed: true, ...values } });
function thumbnail(id: string, bytes: string) {
  const dir = join(root, 'thumbnails', id); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'thumb.jpg'), Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.from(bytes)]));
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id, width: 1280, height: 720 }));
}
const actions = () => { const db = new DatabaseSync(join(root, 'publishing/ledger.sqlite'), { readOnly: true }); try { return db.prepare("SELECT kind,status,target_youtube_id,request_json,readback_json FROM publish_actions WHERE kind='set_thumbnail' ORDER BY rowid").all(); } finally { db.close(); } };
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'editor-thumb-publish-')); const dir = join(root, 'renders', renderId); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ id: renderId, status: 'ready', progress: 100 })); writeFileSync(join(dir, 'project.json'), JSON.stringify(project));
  writeFileSync(join(dir, 'captions.srt'), ''); copyFileSync(recording(), join(dir, 'video.mp4'));
  thumbnail(thumbId, 'one'); thumbnail(secondThumb, 'two');
  channel = new FakeYouTube(); await start();
});
afterEach(async () => { await app.close(); rt.db.close(); rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe('editor thumbnail upload boundary', () => {
  it('refuses bad requests, missing consent, a missing mode and unknown thumbnails before any journal or request', async () => {
    for (const [values, status, code] of [
      [{ videoId: 'abc', path: '/tmp/x.jpg' }, 400, 'invalid_request'], [{ videoId: 'abc', allowExternal: true }, 400, 'invalid_request'], [{ videoId: '../x' }, 400, 'invalid_request'], [{ videoId: 7 }, 400, 'invalid_request'],
      [{ videoId: 'abc', thumbnailId: '../etc' }, 400, 'invalid_request'], [{ videoId: 'abc', confirmed: false }, 409, 'approval_required'], [{ videoId: 'abc', confirmed: 'true' }, 409, 'approval_required'],
      [{ videoId: 'abc', thumbnailId: 'c'.repeat(32) }, 404, 'thumbnail_missing'],
    ] as const) {
      const r = await set(values); expect([r.statusCode, r.json().error.code], JSON.stringify(values)).toEqual([status, code]); expect(r.json().error.message).toMatch(/[가-힣]/);
    }
    for (const headers of [{}, { 'x-editor-publish-mode': 'disabled' }] as Record<string, string>[]) expect((await set({ videoId: 'abc' }, headers)).json().error.code).toBe('upload_mode_required');
    expect((await set({ videoId: 'abc' }, live)).json().error.code).toBe('upload_mode_changed');
    const raw = await app.inject({ method: 'POST', url: '/editor/publish/thumbnail', headers: { ...sim, 'content-type': 'application/json' }, payload: 'broken json, never echoed' });
    expect(raw.statusCode).toBe(400); expect(raw.body).not.toContain('never echoed');
    expect(requests()).toEqual([]); expect(existsSync(join(root, 'publishing'))).toBe(false); expect(spawn).not.toHaveBeenCalled();
  });

  it('is ledger-only: a video this editor did not upload is refused without a journal, a request or a quota charge', async () => {
    const foreign = await channel.insertVideoPrivate(join(root, 'renders', renderId, 'video.mp4'), { title: 'x', description: '', tags: [], defaultLanguage: 'en', categoryId: '28', madeForKids: false }, 'sx-foreign', { resumableUri: null, onSession: async () => {} });
    const before = requests().length;
    const none = await set({ videoId: foreign });
    expect([none.statusCode, none.json().error.code]).toEqual([404, 'video_not_uploaded']); expect(existsSync(join(root, 'publishing'))).toBe(false);
    const ours = await upload(sim); const mark = requests().length;
    // The journal exists now, and still only its own completed upload is a target.
    const still = await set({ videoId: foreign });
    expect([still.statusCode, still.json().error.code]).toEqual([404, 'video_not_uploaded']);
    expect((await set({ videoId: 'never-uploaded' })).json().error.code).toBe('video_not_uploaded');
    expect(requests().length).toBe(mark); expect(requests().slice(before)).not.toContain('thumbnails.set'); expect(actions()).toEqual([]);
    expect(held(foreign)).toBeUndefined(); expect(ours).not.toBe(foreign);
  });

  it('simulation: sets the stored JPEG once through the guarded writer with readback, journals it, and replays on retry and after restart', async () => {
    const videoId = await upload(sim); const before = requests().length;
    const r = await set({ videoId }); expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ videoId, thumbnailId: thumbId, simulated: true }); expect(r.headers['cache-control']).toBe('no-store');
    expect(requests().slice(before)).toEqual(['thumbnails.set', 'videos.list']);
    const file = resolveThumbnail(root, thumbId).path;
    expect(channel.requests[before]?.args).toMatchObject({ id: videoId, file });
    expect(held(videoId)).toBe(createHash('sha256').update(Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.from('one')])).digest('hex'));
    expect(actions()).toEqual([{ kind: 'set_thumbnail', status: 'done', target_youtube_id: videoId, request_json: JSON.stringify({ file }), readback_json: expect.stringContaining('thumbnailUrl') }]);
    // Main app tables stay untouched; the daily quota total still counts the calls.
    expect(rt.db.prepare('SELECT count(*) AS n FROM publish_actions').get()?.n).toBe(0);
    expect(rt.publishing.ledger.daily().requests).toBe(4);
    const mark = requests().length;
    expect((await set({ videoId })).json()).toEqual(r.json());
    await restart(); expect(await rt.publishing.recoverPending()).toEqual([]);
    expect((await set({ videoId })).json()).toEqual(r.json());
    expect(requests().length).toBe(mark); expect(actions()).toHaveLength(1);
    // A different thumbnail is a new, journalled write; going back to the first one is one too.
    expect((await set({ videoId, thumbnailId: secondThumb })).statusCode).toBe(200);
    expect((await set({ videoId, thumbnailId: secondThumb })).statusCode).toBe(200);
    expect((await set({ videoId })).statusCode).toBe(200);
    expect(requests().filter((x) => x === 'thumbnails.set')).toHaveLength(3); expect(actions().map((a) => a.status)).toEqual(['done', 'done', 'done']);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('finishes an interrupted attempt on retry instead of adding a second journal row', async () => {
    const videoId = await upload(sim);
    const fail = vi.spyOn(channel, 'setThumbnail').mockRejectedValueOnce(new Error('socket hang up at /private/path'));
    const broken = await set({ videoId });
    expect([broken.statusCode, broken.json().error.code]).toEqual([502, 'thumbnail_unconfirmed']); expect(broken.body).not.toContain('private/path');
    expect(actions().map((a) => a.status)).toEqual(['pending']);
    fail.mockRestore();
    expect((await set({ videoId })).statusCode).toBe(200);
    expect(actions().map((a) => a.status)).toEqual(['done']); expect(held(videoId)).toBeTruthy();
  });

  it('live: needs the verified channel, re-reads it before writing and on replay, and never crosses modes', async () => {
    const simulated = await upload(sim);
    rt.editorPublishMode = 'live'; // pinned replayer and local presence stub: no credentials, no HTTP
    const h = { 'x-editor-publish-mode': 'live' };
    for (const headers of [h, { ...h, 'x-editor-channel-id': 'invalid' }]) expect((await set({ videoId: simulated }, headers)).json().error.code).toBe('channel_required');
    // A simulated upload is never a live target.
    const crossed = await set({ videoId: simulated }, live); expect([crossed.statusCode, crossed.json().error.code]).toEqual([409, 'approval_changed']);
    expect((await set({ videoId: simulated }, sim)).json().error.code).toBe('upload_mode_changed');
    expect(requests()).not.toContain('thumbnails.set');
    // A live upload needs a fresh export id in this ledger: use a second render folder.
    const dir = join(root, 'renders', 'live-export'); mkdirSync(dir);
    for (const f of ['job.json', 'project.json', 'captions.srt', 'video.mp4']) copyFileSync(join(root, 'renders', renderId, f), join(dir, f));
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ id: 'live-export', status: 'ready', progress: 100 }));
    const up = await app.inject({ method: 'POST', url: '/editor/publish', headers: live, payload: { renderId: 'live-export', title: 'Live', description: '', confirmed: true } });
    expect(up.statusCode, up.body).toBe(200); const videoId = up.json<{ videoId: string }>().videoId;
    let before = requests().length;
    expect((await set({ videoId }, { ...h, 'x-editor-channel-id': otherId })).json().error.code).toBe('approval_channel_changed'); expect(requests().length).toBe(before);
    const get = vi.spyOn(channel, 'getChannel');
    get.mockResolvedValueOnce({ id: otherId, title: 'other', handle: '@other', uploadsPlaylistId: 'UUfixture', subscriberCount: 0 });
    expect((await set({ videoId }, live)).json().error.code).toBe('channel_changed');
    get.mockRejectedValueOnce(new Error('secret provider response'));
    const blocked = await set({ videoId }, live); expect(blocked.json().error.code).toBe('channel_lookup_failed'); expect(blocked.body).not.toContain('secret provider');
    expect(requests()).not.toContain('thumbnails.set'); expect(actions()).toEqual([]);
    before = requests().length;
    const ok = await set({ videoId }, live); expect(ok.statusCode, ok.body).toBe(200); expect(ok.json()).toEqual({ videoId, thumbnailId: thumbId, simulated: false });
    expect(requests().slice(before)).toEqual(['channels.list', 'thumbnails.set', 'videos.list']);
    before = requests().length;
    expect((await set({ videoId }, live)).json()).toEqual(ok.json()); expect(requests().slice(before)).toEqual(['channels.list']);
    get.mockResolvedValueOnce(null); expect((await set({ videoId }, live)).json().error.code).toBe('channel_missing');
    expect(requests().filter((x) => x === 'thumbnails.set')).toHaveLength(1);
  });

  it('is closed in IC3 mode and after writes close', async () => {
    const videoId = await upload(sim);
    rt.publishing.writer.close('test'); expect((await set({ videoId })).json().error.code).toBe('upload_disabled');
    await restart(true);
    expect((await set({ videoId })).json().error.code).toBe('upload_disabled');
    expect(requests()).not.toContain('thumbnails.set');
  });
});
