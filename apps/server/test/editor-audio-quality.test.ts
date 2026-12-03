// analyze_audio_quality, compare_audio and enhance_audio on synthetic FFmpeg audio. No model, no real recordings.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ff, skillStudio, voice, type Studio } from './editor-skill-fixture.ts';

let s: Studio; let bin: string;
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const pictureMd5 = (file: string) => ff('-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-').toString().trim();
const codes = (body: { findings: { code: string }[] }) => body.findings.map((f) => f.code);
/** A stand-in for the mlx-audio Python: answers the import probe, and "enhances" with the FFmpeg filter given. */
const fakePython = (name: string, filter: string) => {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/bash\nif [ "$1" = "-c" ]; then exit 0; fi\nffmpeg -hide_banner -loglevel error -nostdin -y -i "$3" ${filter} -c:a pcm_s24le "$4" || exit 1\necho '{"engine":"fake","wet":'"$6"'}'\n`);
  chmodSync(file, 0o755);
  return file;
};
beforeAll(async () => { s = await skillStudio(); bin = mkdtempSync(join(tmpdir(), 'theia-fakepy-')); });
afterAll(async () => { delete process.env.THEIA_AUDIO_PYTHON; await s.close(); rmSync(bin, { recursive: true, force: true }); });

describe('analyze_audio_quality', () => {
  it('measures a clean voice-like recording and reports no problem', async () => {
    const a = await s.media('clean.mkv', 6, voice(6, 'lt(mod(t,2),1.2)')); // 1.2 s of tone, 0.8 s pause
    const r = await s.call('analyze_audio_quality', { asset_id: a.id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.duration_ms).toBeGreaterThan(5800); expect(r.body.duration_ms).toBeLessThan(6200);
    expect(r.body.integrated_lufs).toBeGreaterThan(-40); expect(r.body.integrated_lufs).toBeLessThan(-10);
    expect(r.body.true_peak_db).toBeLessThan(-6);
    expect(r.body.clipped_ratio).toBe(0);
    expect(r.body.speech_level_db - r.body.noise_floor_db).toBeGreaterThan(15); // tone vs the noise in the pauses
    expect(r.body.high_band_share_db).toBeLessThan(-25);
    expect(r.body.side_mid_ratio_db).toBeNull(); // identical channels: no side signal at all
    expect(codes(r.body)).toEqual([]);
    expect(r.body.thresholds).toMatchObject({ high_band_hz: 6000, true_peak_db: -1 });
  });
  it('names clipping, hiss and very wide stereo, each with the number and the threshold', async () => {
    const clipped = await s.media('clip.mkv', 3, 'sine=f=220:r=48000:d=3,volume=30dB,pan=stereo|c0=c0|c1=c0[a]');
    const c = (await s.call('analyze_audio_quality', { asset_id: clipped.id })).body;
    expect(codes(c)).toContain('clipping');
    const f = c.findings.find((x: { code: string }) => x.code === 'clipping');
    expect(f.value).toBeGreaterThan(1); expect(f.threshold).toBe(0.01); expect(f.message).toMatch(/clipping: .*% of samples/);
    expect(c.clipped_ratio).toBeGreaterThan(0.01);

    const hissy = await s.media('hiss.mkv', 3, 'anoisesrc=c=white:r=48000:a=0.1:d=3:seed=3,pan=stereo|c0=c0|c1=c0[a]');
    const h = (await s.call('analyze_audio_quality', { asset_id: hissy.id })).body;
    expect(codes(h)).toContain('hiss'); expect(h.high_band_share_db).toBeGreaterThan(-6);

    const wide = await s.media('wide.mkv', 3, 'sine=f=220:r=48000:d=3,volume=0.3,pan=stereo|c0=c0|c1=-1*c0[a]');
    const w = (await s.call('analyze_audio_quality', { asset_id: wide.id })).body;
    expect(codes(w)).toContain('wide_stereo'); expect(w.side_mid_ratio_db).toBeGreaterThan(10);
    expect(w.findings.find((x: { code: string }) => x.code === 'wide_stereo').threshold).toBe(-3);
  });
  it('measures a range, a project, and refuses unclear arguments', async () => {
    const a = await s.media('half.mkv', 4, voice(4, 'lt(t,2)')); // tone for 2 s, then only faint noise
    const loud = (await s.call('analyze_audio_quality', { asset_id: a.id, from_ms: 0, to_ms: 2000 })).body;
    const quiet = (await s.call('analyze_audio_quality', { asset_id: a.id, from_ms: 2200, to_ms: 4000 })).body;
    expect(loud.duration_ms).toBe(2000);
    expect(loud.speech_level_db - quiet.speech_level_db).toBeGreaterThan(15);
    const id = await s.project({ clips: [{ id: 'c1', assetId: a.id, inMs: 0, outMs: 2000 }, { id: 'c2', assetId: a.id, inMs: 500, outMs: 1500 }] });
    const p = (await s.call('analyze_audio_quality', { project_id: id })).body;
    expect(p.duration_ms).toBe(3000); expect(p.previous_render).toBeNull(); expect(p.source.project_id).toBe(id);
    expect((await s.call('analyze_audio_quality', {})).body.error.code).toBe('invalid_arguments');
    expect((await s.call('analyze_audio_quality', { asset_id: a.id, project_id: id })).status).toBe(400);
    expect((await s.call('analyze_audio_quality', { asset_id: a.id, from_ms: 900, to_ms: 900 })).body.error.path).toBe('to_ms');
    expect((await s.call('analyze_audio_quality', { asset_id: 'nope' })).body.error).toMatchObject({ code: 'unknown_asset', path: 'asset_id' });
    expect((await s.call('analyze_audio_quality', { asset_id: a.id, extra: 1 })).status).toBe(400);
  });
});

describe('compare_audio', () => {
  it('catches a "noise reducer" that added energy above 6 kHz (the bug of 2026-12-03)', async () => {
    const source = await s.media('src.mkv', 6, voice(6));
    // The same recording, but from 2 s to 3 s the processing added high-band noise (what the broken enhancer did).
    const broken = await s.media('broken.mkv', 6, `${voice(6).replace('[a]', '[v]')};anoisesrc=c=white:r=48000:a=0.05:d=6:seed=9,highpass=f=8000,volume='between(t,2,3)':eval=frame,pan=stereo|c0=c0|c1=c0[x];[v][x]amix=inputs=2:normalize=0[a]`);
    const r = await s.call('compare_audio', { a: { asset_id: source.id }, b: { asset_id: broken.id } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.windows_compared).toBe(6);
    expect(r.body.high_band_diff_db.max).toBeGreaterThan(10);
    expect(r.body.high_band_diff_db.max_at_ms).toBeGreaterThanOrEqual(2000); expect(r.body.high_band_diff_db.max_at_ms).toBeLessThan(4000);
    expect(Math.abs(r.body.high_band_diff_db.median)).toBeLessThan(3); // most windows are untouched
    const flag = r.body.flags.find((f: { code: string }) => f.code === 'high_band_rise');
    expect(flag.message).toMatch(/^b has up to \+\d+(\.\d)? dB more energy above 6 kHz than a .*likely distortion/);
    expect(flag.threshold).toBe(1);
    expect(r.body.worst_windows[0].at_ms).toBeGreaterThanOrEqual(2000);
    // The other direction and the identity raise no such flag.
    const back = (await s.call('compare_audio', { a: { asset_id: broken.id }, b: { asset_id: source.id } })).body;
    expect(back.flags.map((f: { code: string }) => f.code)).not.toContain('high_band_rise');
    const same = (await s.call('compare_audio', { a: { asset_id: source.id }, b: { asset_id: source.id }, window_ms: 500 })).body;
    expect(same.flags).toEqual([]); expect(same.windows_compared).toBe(12); expect(same.level_diff_db.max).toBe(0);
  });
  it('reports a level change, a length difference and bad references', async () => {
    const a = await s.media('la.mkv', 4, voice(4)), b = await s.media('lb.mkv', 3, voice(3).replace("volume='2*(1)'", "volume='4*(1)'"));
    const r = (await s.call('compare_audio', { a: { asset_id: a.id }, b: { asset_id: b.id } })).body;
    const by = Object.fromEntries(r.flags.map((f: { code: string; value: number }) => [f.code, f.value]));
    expect(by.level_shift).toBeGreaterThan(4); expect(by.level_shift).toBeLessThan(7.5); // twice the amplitude = +6 dB
    expect(by.length_differs).toBeLessThan(-900);
    expect((await s.call('compare_audio', { a: { asset_id: a.id }, b: {} })).body.error).toMatchObject({ code: 'invalid_arguments', path: 'b' });
    expect((await s.call('compare_audio', { a: { asset_id: a.id }, b: { render_id: 'none' } })).body.error).toMatchObject({ code: 'unknown_render', path: 'b.render_id' });
    expect((await s.call('compare_audio', { a: { asset_id: a.id } })).status).toBe(400);
  });
  it('compares a project with its previous export', async () => {
    const a = await s.media('exp.mkv', 3, voice(3));
    const id = await s.project({ title: '내보낸 영상', clips: [{ id: 'c1', assetId: a.id, inMs: 0, outMs: 3000 }] });
    const queued = await s.call('render', { project_id: id }); expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    for (let i = 0; i < 2400; i++) { const st = (await s.call('render_status', { render_id: queued.body.render_id })).body; if (st.status === 'ready') break; if (st.status === 'failed') throw new Error(JSON.stringify(st)); await new Promise((ok) => setTimeout(ok, 25)); }
    const q = (await s.call('analyze_audio_quality', { project_id: id })).body;
    expect(q.previous_render).toMatchObject({ render_id: queued.body.render_id });
    const cmp = (await s.call('compare_audio', { a: { project_id: id }, b: { render_id: queued.body.render_id } })).body;
    expect(cmp.windows_compared).toBe(3); expect(cmp.flags.map((f: { code: string }) => f.code)).not.toContain('high_band_rise');
  });
});

describe('enhance_audio', () => {
  it('fails with the install hint when the local runtime is missing', async () => {
    const a = await s.media('e0.mkv', 2, voice(2));
    process.env.THEIA_AUDIO_PYTHON = join(bin, 'not-installed');
    const r = await s.call('enhance_audio', { asset_id: a.id });
    expect(r.status).toBe(503);
    expect(r.body.error).toMatchObject({ code: 'audio_runtime_missing' }); expect(r.body.error.hint).toContain('uv tool install mlx-audio');
    expect((await s.call('enhance_audio', { asset_id: a.id, wet: 1.5 })).status).toBe(400);
  });
  it('registers a NEW item with the picture copied and the source untouched when the result is not worse', async () => {
    const a = await s.media('e1.mkv', 4, `${voice(4).replace('[a]', '[v]')};anoisesrc=c=white:r=48000:a=0.02:d=4:seed=5,pan=stereo|c0=c0|c1=c0[x];[v][x]amix=inputs=2:normalize=0[a]`);
    const sourceFile = join(s.root, 'assets', a.id, 'media.mp4'), before = sha(sourceFile);
    process.env.THEIA_AUDIO_PYTHON = fakePython('good', '-af lowpass=f=4000');
    const r = await s.call('enhance_audio', { asset_id: a.id, wet: 0.5 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ registered: true, source_asset_id: a.id, wet: 0.5, engine: { engine: 'fake', wet: 0.5 } });
    expect(r.body.asset_id).not.toBe(a.id);
    expect(r.body.comparison.high_band_diff_db.max).toBeLessThan(1);
    expect(sha(sourceFile)).toBe(before);
    const made = join(s.root, 'assets', r.body.asset_id, 'media.mp4');
    expect(pictureMd5(made)).toBe(pictureMd5(sourceFile)); // stream copy: the same packets
    const media = (await s.call('list_media')).body.media as { asset_id: string; name: string; has_audio: boolean }[];
    expect(media.find((m) => m.asset_id === r.body.asset_id)).toMatchObject({ name: 'e1.mkv · 소리 정리', has_audio: true });
    expect((await s.app.inject(`/editor/assets/${r.body.asset_id}/poster`)).statusCode).toBe(200);
    expect(readdirSync(join(s.root, 'assets')).filter((n) => n.startsWith('.'))).toEqual([]);
  });
  it('refuses to register a result with more energy above 6 kHz, and returns the numbers', async () => {
    const a = await s.media('e2.mkv', 4, voice(4));
    const count = readdirSync(join(s.root, 'assets')).length;
    process.env.THEIA_AUDIO_PYTHON = fakePython('bad', `-filter_complex "anoisesrc=c=white:r=48000:a=0.05:d=4:seed=2,highpass=f=8000[n];[0:a][n]amix=inputs=2:duration=first:normalize=0"`);
    const r = await s.call('enhance_audio', { asset_id: a.id });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatchObject({ code: 'enhance_rejected', registered: false, threshold_db: 1, wet: 0.7 });
    expect(r.body.error.max_high_band_rise_db).toBeGreaterThan(10);
    expect(r.body.error.comparison.flags[0].code).toBe('high_band_rise');
    expect(r.body.error.hint).toContain('nothing was registered');
    expect(readdirSync(join(s.root, 'assets')).length).toBe(count);
    expect(existsSync(join(s.root, 'assets', a.id, 'media.mp4'))).toBe(true);
  });
});

describe('analyze_audio_quality on a long edit', () => {
  it('measures a project with more than 100 clips, with the same duration and level as its few-clip equivalent', async () => {
    const a = await s.media('long.mkv', 30, voice(30));
    // 120 clips of 200 ms with 50 ms removed between them, and the same audio as 3 long clips minus nothing: compare totals.
    const many = Array.from({ length: 120 }, (_v, i) => ({ id: `m${i}`, assetId: a.id, inMs: i * 250, outMs: i * 250 + 200 }));
    const few = [{ id: 'f0', assetId: a.id, inMs: 0, outMs: 24_000 }];
    const [long, short] = [await s.project({ clips: many }), await s.project({ clips: few })];
    const r = await s.call('analyze_audio_quality', { project_id: long }), q = await s.call('analyze_audio_quality', { project_id: short });
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(q.status).toBe(200);
    expect(Math.abs(r.body.duration_ms - 24_000)).toBeLessThan(200);
    expect(Math.abs(r.body.integrated_lufs - q.body.integrated_lufs)).toBeLessThan(1);
  }, 120_000);
});
