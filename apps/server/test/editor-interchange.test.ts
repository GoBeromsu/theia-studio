import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorProject } from '../../../contracts/editor.ts';
import { interchangeEvents, projectEdl, projectOtio, reelNames, registerEditorInterchange, timecode, type InterchangeAssets } from '../src/editor/interchange.ts';

const A = 'a1b2c3d4-0000-4000-8000-000000000001', B = 'a1b2c3d4-0000-4000-8000-000000000002';
// Stored names may carry a path from the machine that imported them: only the file name may leave.
const assets: InterchangeAssets = {
  [A]: { name: '/Users/someone/Movies/Take 1.mp4', durationMs: 4000, hasAudio: true },
  [B]: { name: 'C:\\Footage\\b-roll.mov', durationMs: 2000, hasAudio: false },
};
const project: EditorProject = {
  version: 1, title: 'Demo cut', aspect: '16:9', muted: false,
  clips: [
    { id: 'one', assetId: A, inMs: 0, outMs: 1000, audio: { gainDb: -3 } },
    // 1034 ms long at sequence 1000: frames 30..60 (31 frames), first source frame 15.
    { id: 'two', assetId: B, inMs: 500, outMs: 1534 },
  ],
  captions: [{ id: 'cap', clipId: 'one', startMs: 0, endMs: 500, text: 'not exported here' }],
  markers: [{ id: 'm1', clipId: 'two', atMs: 1000, label: 'Beat' }, { id: 'm0', clipId: 'one', atMs: 0, label: 'Start' }],
};
const rt = (value: number) => ({ OTIO_SCHEMA: 'RationalTime.1', rate: 30, value });
const tr = (start: number, duration: number) => ({ OTIO_SCHEMA: 'TimeRange.1', duration: rt(duration), start_time: rt(start) });
const ref = (name: string, url: string, frames: number) =>
  ({ DEFAULT_MEDIA: { OTIO_SCHEMA: 'ExternalReference.1', metadata: {}, name, available_range: tr(0, frames), available_image_bounds: null, target_url: url } });
const marker = (name: string, at: number) => ({ OTIO_SCHEMA: 'Marker.2', metadata: {}, name, color: 'RED', marked_range: tr(at, 0), comment: '' });

describe('Cutroom interchange (30 fps integer edit clock)', () => {
  it('frames every clip exactly like the export', () => {
    expect(interchangeEvents(project, assets).map(({ srcIn, recIn, frames, available }) => ({ srcIn, recIn, frames, available }))).toEqual([
      { srcIn: 0, recIn: 0, frames: 30, available: 120 },
      { srcIn: 15, recIn: 30, frames: 31, available: 60 },
    ]);
    expect(timecode(0)).toBe('00:00:00:00'); expect(timecode(61)).toBe('00:00:02:01'); expect(timecode(108_000 + 1800 + 29)).toBe('01:01:00:29');
  });

  it('writes the exact OpenTimelineIO document for a two-clip project', () => {
    expect(projectOtio(project, assets)).toEqual({
      OTIO_SCHEMA: 'Timeline.1', metadata: { cutroom: { aspect: '16:9' } }, name: 'Demo cut', global_start_time: rt(0),
      tracks: {
        OTIO_SCHEMA: 'Stack.1', metadata: {}, name: 'tracks', source_range: null, effects: [], markers: [], enabled: true,
        children: [
          {
            OTIO_SCHEMA: 'Track.1', metadata: {}, name: 'V1', source_range: null, effects: [], markers: [], enabled: true, kind: 'Video',
            children: [
              { OTIO_SCHEMA: 'Clip.2', metadata: { cutroom: { clipId: 'one', assetId: A } }, name: 'Take 1.mp4', source_range: tr(0, 30), effects: [], markers: [marker('Start', 0)], enabled: true,
                media_references: ref('Take 1.mp4', 'Take%201.mp4', 120), active_media_reference_key: 'DEFAULT_MEDIA' },
              { OTIO_SCHEMA: 'Clip.2', metadata: { cutroom: { clipId: 'two', assetId: B } }, name: 'b-roll.mov', source_range: tr(15, 31), effects: [], markers: [marker('Beat', 30)], enabled: true,
                media_references: ref('b-roll.mov', 'b-roll.mov', 60), active_media_reference_key: 'DEFAULT_MEDIA' },
            ],
          },
          {
            OTIO_SCHEMA: 'Track.1', metadata: {}, name: 'A1', source_range: null, effects: [], markers: [], enabled: true, kind: 'Audio',
            children: [
              { OTIO_SCHEMA: 'Clip.2', metadata: { cutroom: { clipId: 'one', assetId: A, gainDb: -3 } }, name: 'Take 1.mp4', source_range: tr(0, 30), effects: [], markers: [], enabled: true,
                media_references: ref('Take 1.mp4', 'Take%201.mp4', 120), active_media_reference_key: 'DEFAULT_MEDIA' },
              // The second source has no audio track: a gap keeps the audio track in sync.
              { OTIO_SCHEMA: 'Gap.1', metadata: {}, name: '', source_range: tr(0, 31), effects: [], markers: [], enabled: true },
            ],
          },
        ],
      },
    });
    const text = JSON.stringify(projectOtio(project, assets));
    expect(text).not.toMatch(/Users|Footage|someone|not exported here/);
  });

  it('writes the exact CMX3600 EDL for a two-clip project', () => {
    expect(projectEdl(project, assets)).toBe([
      'TITLE: Demo cut',
      'FCM: NON-DROP FRAME',
      '',
      '001  A1B2C3D4 AA/V  C        00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00',
      '* FROM CLIP NAME: Take 1.mp4',
      '* LOC: 00:00:00:00 RED     Start',
      '',
      '002  A1B2C001 V     C        00:00:00:15 00:00:01:16 00:00:01:00 00:00:02:01',
      '* FROM CLIP NAME: b-roll.mov',
      '* LOC: 00:00:01:15 RED     Beat',
      '',
    ].join('\n'));
  });

  it('keeps reel names short, unique and stable; mute removes audio; zero-frame clips are skipped', () => {
    expect([...reelNames(['abc', 'abc', 'ABC-', 'a_b_c', '--']).entries()]).toEqual([['abc', 'ABC'], ['ABC-', 'ABC00001'], ['a_b_c', 'ABC00002'], ['--', 'AX']]);
    expect(projectEdl({ ...project, muted: true }, assets)).toContain('001  A1B2C3D4 V     C ');
    const muted = projectOtio({ ...project, clips: [{ ...project.clips[0]!, audio: { muted: true } }, project.clips[1]!] }, assets);
    expect(muted.tracks.children[1]!.children.map((c) => (c as { OTIO_SCHEMA: string }).OTIO_SCHEMA)).toEqual(['Gap.1', 'Gap.1']);
    // [34,40) holds no output frame (frames are stamped 34 and 67 -> frameAt(34)=1, frameAt(40)=2 holds one; [35,40) holds none).
    const tiny: EditorProject = { ...project, markers: [], captions: [], clips: [{ id: 'x', assetId: A, inMs: 0, outMs: 35 }, { id: 'y', assetId: A, inMs: 100, outMs: 105 }, { id: 'z', assetId: A, inMs: 200, outMs: 1160 }] };
    const ev = interchangeEvents(tiny, assets);
    expect(ev.map((e) => e.clipId)).toEqual(['x', 'z']);
    expect(ev.reduce((n, e) => n + e.frames, 0)).toBe(30); // 1000 ms in total = 30 frames, nothing lost or doubled
    expect(ev[1]!.recIn).toBe(ev[0]!.frames);
  });

  describe('routes', () => {
    const api = Fastify(); let root: string;
    const id = '11111111-2222-4333-8444-555555555555', asset = 'clipA';
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'cutroom-interchange-'));
      await mkdir(join(root, 'assets', asset), { recursive: true }); await mkdir(join(root, 'projects'));
      await writeFile(join(root, 'assets', asset, 'asset.json'), JSON.stringify({ id: asset, name: '한글 소스.mp4', width: 64, height: 64, durationMs: 3000, hasAudio: true, mediaUrl: '', posterUrl: '' }));
      await writeFile(join(root, 'assets', asset, 'media.mp4'), 'x');
      const p: EditorProject = { version: 1, title: 'Route', aspect: '1:1', muted: false, clips: [{ id: 'c', assetId: asset, inMs: 1000, outMs: 2000 }], captions: [] };
      await writeFile(join(root, 'projects', `${id}.json`), JSON.stringify({ id, revision: 3, updatedAt: '2026-01-01T00:00:00.000Z', project: p }));
      await writeFile(join(root, 'projects', '99999999-2222-4333-8444-555555555555.json'), JSON.stringify({ id: 'x', revision: 1, updatedAt: '', project: { ...p, clips: [{ id: 'c', assetId: 'gone', inMs: 0, outMs: 10 }] } }));
      registerEditorInterchange(api, root);
    });
    afterAll(async () => { await api.close(); await rm(root, { recursive: true, force: true }); });

    it('serves OTIO and EDL downloads without any local path', async () => {
      const otio = await api.inject(`/editor/projects/${id}/export.otio`);
      expect(otio.statusCode, otio.body).toBe(200);
      expect(otio.headers['content-type']).toContain('application/json');
      expect(otio.headers['content-disposition']).toBe(`attachment; filename="cutroom-${id}.otio"`);
      const doc = otio.json();
      expect(doc.tracks.children[0].children[0].source_range).toEqual(tr(30, 30));
      expect(doc.tracks.children[0].children[0].media_references.DEFAULT_MEDIA.target_url).toBe(encodeURIComponent('한글 소스.mp4'));
      expect(otio.body).not.toContain(root);
      const edl = await api.inject(`/editor/projects/${id}/export.edl`);
      expect(edl.statusCode).toBe(200);
      expect(edl.headers['content-type']).toContain('text/plain');
      expect(edl.body).toBe('TITLE: Route\nFCM: NON-DROP FRAME\n\n001  CLIPA    AA/V  C        00:00:01:00 00:00:02:00 00:00:00:00 00:00:01:00\n* FROM CLIP NAME: 한글 소스.mp4\n');
      expect(edl.body).not.toContain(root);
    });
    it('answers 404 for an unknown or malformed project and 409 when a source is gone', async () => {
      expect((await api.inject('/editor/projects/00000000-2222-4333-8444-555555555555/export.otio')).statusCode).toBe(404);
      expect((await api.inject('/editor/projects/..%2Fx/export.edl')).statusCode).toBe(404);
      expect((await api.inject('/editor/projects/99999999-2222-4333-8444-555555555555/export.edl')).statusCode).toBe(409);
    });
  });
});
