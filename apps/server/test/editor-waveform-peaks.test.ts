import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as tools from '../src/editor/media-tools.ts';
import { registerEditorWaveformPeaks } from '../src/editor/waveform-peaks.ts';

// Every source and cache lives in this test's mkdtemp. No import, settings, demo edits, or live HTTP.
describe('loopback editor waveform ranges', () => {
  let root: string, master: string;
  const api = Fastify(), decoded = Buffer.alloc(48_000 * 4), path = '/editor/media/tone/waveform?';
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ed-wave-')); const dir = join(root, 'assets', 'tone');
    await mkdir(dir, { recursive: true }); master = join(dir, 'media.m4a');
    for (let i = 0; i < 48_000; i++) {
      const v = i < 12000 ? Math.round(8000 * Math.sin(2 * Math.PI * 400 * i / 48000)) : i >= 36000 ? Math.round(24000 * Math.sin(2 * Math.PI * 1000 * i / 48000)) : 0;
      // Invert the right channel: an incorrect mono average would make both tones vanish.
      decoded.writeInt16LE(v, i * 4); decoded.writeInt16LE(-v, i * 4 + 2);
    }
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0', '-threads', '1', '-c:a', 'alac', master], { input: decoded });
    await writeFile(join(dir, 'asset.json'), JSON.stringify({ id: 'tone', kind: 'audio', hasAudio: true, durationMs: 1000 }));
    registerEditorWaveformPeaks(api, root);
  });
  afterAll(async () => { await api.close(); await rm(root, { recursive: true, force: true }); });
  it('rejects bad bins, unsorted, duplicated or stale ranges before building anything', async () => {
    for (const q of ['from=0&bins=2', 'from=-1&to=20&bins=1', 'from=1.5&to=2&bins=1', 'from=0&to=0&bins=1', 'from=0&to=10&bins=0', 'from=0&to=2&bins=3', 'from=0&to=9999&bins=2049', 'from=0&from=1&to=5&bins=1', 'from=0&to=2&bins=1&file=other', 'from=0&to=2&bins=1&fingerprint=bad']) expect((await api.inject(path + q)).statusCode, q).toBe(400);
    expect((await api.inject(path + 'from=900&to=1001&bins=1')).statusCode).toBe(416);
    expect((await api.inject(path + `from=0&to=2&bins=1&fingerprint=${'0'.repeat(64)}`)).statusCode).toBe(409);
    expect(await readdir(root)).toEqual(['assets']);
  });
  it('one concurrent decode, exact half-open source ranges, silence and distinct tone levels; persisted reuse and stale fingerprint rejection', async () => {
    const spy = vi.spyOn(tools, 'mediaTool'), cold = Fastify(); registerEditorWaveformPeaks(cold, root);
    try {
      const [all, silent, detail, ...shared] = await Promise.all(['from=0&to=1000&bins=4','from=250&to=750&bins=17','from=247&to=753&bins=98', ...Array<string>(101).fill('from=99&to=111&bins=1')].map(q => api.inject(path + q)));
      expect([all, silent, detail, ...shared].every(r => r!.statusCode === 200)).toBe(true);
      expect(all!.json()).toMatchObject({ encoding: 's16', min: [-8000,0,0,-24000], max: [8000,0,0,24000] });
      expect(silent!.json().min.concat(silent!.json().max)).toEqual(Array(34).fill(0));
      for (let i = 0; i < 98; i++) {
        const a = 247 + Math.floor(506*i/98), b = 247 + Math.floor(506*(i+1)/98); let lo = 32767, hi = -32768;
        for (let n = a*48*4; n < b*48*4; n+=2) { const x = decoded.readInt16LE(n); lo=Math.min(lo,x); hi=Math.max(hi,x); }
        expect([detail!.json().min[i],detail!.json().max[i]]).toEqual([lo,hi]);
      }
      expect((await cold.inject(path + 'from=750&to=999&bins=7')).json().max).toEqual(Array(7).fill(24000));
      expect(spy.mock.calls.filter(c=>c[0]==='ffmpeg')).toHaveLength(1);
      expect(await readdir(join(root,'waveform-cache'))).toEqual(['tone.bin']);
      await utimes(master, new Date(100_000), new Date(200_000));
      expect((await api.inject(path + 'from=0&to=20&bins=2&fingerprint=' + all!.json().fingerprint)).statusCode).toBe(409);
      expect((await api.inject(path + 'from=0&to=20&bins=2')).json().fingerprint).not.toBe(all!.json().fingerprint);
      expect(spy.mock.calls.filter(c=>c[0]==='ffmpeg')).toHaveLength(2);
    } finally { spy.mockRestore(); await cold.close(); }
  });
});
