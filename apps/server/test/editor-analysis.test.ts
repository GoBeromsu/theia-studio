import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject } from '../../../contracts/editor.ts';
import { registerEditorMedia } from '../src/editor/media.ts';
import { analyzeLoudness, analyzeSilence, clearAnalysisCache, parseLoudnorm } from '../src/editor/analysis.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);

describe('read-only clip analysis (real FFmpeg)', () => {
  const api = Fastify(); let root: string, tone: EditorAsset, silent: EditorAsset, quiet: EditorAsset;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-analysis-'));
    registerEditorMedia(api, root);
    const upload = async (name: string, ...args: string[]) => {
      const file = join(root, name); ff(...args, file);
      const up = await api.inject({ method: 'POST', url: `/editor/assets?name=${name}`, headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
      expect(up.statusCode, up.body).toBe(201); return up.json<EditorAsset>();
    };
    const video = ['-f', 'lavfi', '-i', 'color=black:s=64x64:r=30:d=6'];
    // Stereo 440 Hz at 0.15 (-16.5 dBFS peak) with digital silence over [2s, 4s).
    tone = await upload('tone.mkv', ...video, '-f', 'lavfi', '-i', 'aevalsrc=if(between(t\\,2\\,4)\\,0\\,0.15*sin(2*PI*440*t))|if(between(t\\,2\\,4)\\,0\\,0.15*sin(2*PI*440*t)):c=stereo:s=48000:d=6', '-c:v', 'ffv1', '-c:a', 'pcm_s16le');
    quiet = await upload('quiet.mkv', ...video, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '6', '-c:v', 'ffv1', '-c:a', 'pcm_s16le');
    silent = await upload('silent.mkv', ...video, '-c:v', 'ffv1');
    expect(tone.hasAudio).toBe(true); expect(silent.hasAudio).toBe(false);
  }, 120_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  const project = (clips: EditorProject['clips']): EditorProject => ({ version: 1, title: 'a', aspect: '1:1', muted: false, clips, captions: [] });

  it('measures integrated loudness and true peak per clip; no audio and digital silence are null', async () => {
    const p = project([
      { id: 'loud', assetId: tone.id, inMs: 0, outMs: 2000 },
      { id: 'mixed', assetId: tone.id, inMs: 0, outMs: 6000, audio: { muted: true } }, // edit settings are ignored: source is measured
      { id: 'none', assetId: silent.id, inMs: 0, outMs: 3000 },
      { id: 'zero', assetId: quiet.id, inMs: 0, outMs: 3000 },
    ]);
    const before = JSON.stringify(p);
    const out = await analyzeLoudness(root, p);
    expect(JSON.stringify(p)).toBe(before);
    expect(out.map((r) => r.clipId)).toEqual(['loud', 'mixed', 'none', 'zero']);
    // Sine at 0.15: peak -16.5 dBFS, stereo K-weighted loudness about -17.3 LUFS.
    expect(out[0]!.truePeakDb!).toBeGreaterThan(-17.6); expect(out[0]!.truePeakDb!).toBeLessThan(-15.4);
    expect(out[0]!.integratedLufs!).toBeGreaterThan(-18.5); expect(out[0]!.integratedLufs!).toBeLessThan(-16);
    // Gated integrated loudness ignores the silent third: within 1 LU of the all-tone clip.
    expect(Math.abs(out[1]!.integratedLufs! - out[0]!.integratedLufs!)).toBeLessThan(1);
    expect(out[2]).toEqual({ clipId: 'none', integratedLufs: null, truePeakDb: null });
    expect(out[3]).toEqual({ clipId: 'zero', integratedLufs: null, truePeakDb: null });
  });

  it('reports silence in sequence time, inside each clip, honouring the options', async () => {
    const p = project([
      { id: 'a', assetId: tone.id, inMs: 0, outMs: 6000 },      // silence at source [2000,4000) = sequence [2000,4000)
      { id: 'b', assetId: tone.id, inMs: 1000, outMs: 3000 },   // source [2000,3000) = sequence [7000,8000)
      { id: 'c', assetId: silent.id, inMs: 0, outMs: 1000 },    // no audio track: nothing measured
      { id: 'd', assetId: tone.id, inMs: 4500, outMs: 5500 },   // all tone
    ]);
    const out = await analyzeSilence(root, p);
    expect(out.map((r) => r.clipId)).toEqual(['a', 'b', 'c', 'd']);
    const near = (v: number, want: number) => expect(Math.abs(v - want)).toBeLessThanOrEqual(60);
    expect(out[0]!.ranges).toHaveLength(1); near(out[0]!.ranges[0]!.startMs, 2000); near(out[0]!.ranges[0]!.endMs, 4000);
    expect(out[1]!.ranges).toHaveLength(1); near(out[1]!.ranges[0]!.startMs, 7000); near(out[1]!.ranges[0]!.endMs, 8000);
    expect(out[1]!.ranges[0]!.endMs).toBeLessThanOrEqual(8000);
    expect(out[2]!.ranges).toEqual([]); expect(out[3]!.ranges).toEqual([]);
    // A 1 s stretch is shorter than a 1.5 s minimum; the 2 s stretch still counts.
    const strict = await analyzeSilence(root, p, { minMs: 1500 });
    expect(strict[0]!.ranges).toHaveLength(1); expect(strict[1]!.ranges).toEqual([]);
    // The 0.15 tone (-16.5 dB) itself is "silence" under a -10 dB threshold.
    const lax = await analyzeSilence(root, project([p.clips[3]!]), { thresholdDb: -10, minMs: 200 });
    expect(lax[0]!.ranges).toHaveLength(1); near(lax[0]!.ranges[0]!.startMs, 0); near(lax[0]!.ranges[0]!.endMs, 1000);
  });

  it('caches by asset and range: a repeat needs no FFmpeg, a new range does', async () => {
    clearAnalysisCache();
    const p = project([{ id: 'a', assetId: tone.id, inMs: 0, outMs: 1500 }]);
    const first = { loud: await analyzeLoudness(root, p), quiet: await analyzeSilence(root, p) };
    const path = process.env.PATH;
    process.env.PATH = '/nonexistent';
    try {
      // Same asset + range under another clip id and position: served from the cache.
      const again = project([{ id: 'x', assetId: silent.id, inMs: 0, outMs: 1000 }, { id: 'renamed', assetId: tone.id, inMs: 0, outMs: 1500 }]);
      expect((await analyzeLoudness(root, again))[1]).toEqual({ ...first.loud[0]!, clipId: 'renamed' });
      expect((await analyzeSilence(root, again))[1]).toEqual({ clipId: 'renamed', ranges: first.quiet[0]!.ranges.map((r) => ({ startMs: r.startMs + 1000, endMs: r.endMs + 1000 })) });
      await expect(analyzeLoudness(root, project([{ id: 'a', assetId: tone.id, inMs: 0, outMs: 1501 }]))).rejects.toMatchObject({ code: 'editor_tool_missing' });
    } finally { process.env.PATH = path; }
    // A failure is not cached.
    expect((await analyzeLoudness(root, project([{ id: 'a', assetId: tone.id, inMs: 0, outMs: 1501 }])))[0]!.integratedLufs).not.toBeNull();
  });

  it('stops when aborted and parses only finite loudnorm reports', async () => {
    const stop = new AbortController(); stop.abort();
    await expect(analyzeSilence(root, project([{ id: 'a', assetId: tone.id, inMs: 0, outMs: 1234 }]), undefined, stop.signal)).rejects.toBeTruthy();
    const block = (i: string) => `[Parsed_loudnorm_0 @ 0x1]\n{\n"input_i" : "${i}",\n"input_tp" : "-3.10",\n"input_lra" : "1.00",\n"input_thresh" : "-30.5",\n"target_offset" : "0.2"\n}\n`;
    expect(parseLoudnorm(block('-20.50'))).toEqual({ input_i: -20.5, input_tp: -3.1, input_lra: 1, input_thresh: -30.5, target_offset: 0.2 });
    expect(parseLoudnorm(block('-inf'))).toBeNull(); expect(parseLoudnorm('no report')).toBeNull(); expect(parseLoudnorm('[Parsed_loudnorm_0 @ 0x1]\n{ broken }')).toBeNull();
  });
});
