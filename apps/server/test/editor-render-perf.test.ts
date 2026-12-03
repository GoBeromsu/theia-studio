import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EditorAsset, EditorProject, EditorRender } from '../../../contracts/editor.ts';
import { HDR_TO_SDR, hdrMasterKbps, importVideoArgs, registerEditorMedia, resolveEditorAsset } from '../src/editor/media.ts';
import { chooseEncoder, registerEditorRender, renderTestHooks, renderWorkers, resolveEditorRender, videoOutputArgs, videotoolboxAvailable, type RenderStats } from '../src/editor/render.ts';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
const probe = (path: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', path], { encoding: 'utf8' }));
/** Mean RGB of output frame n (decoded in order from the start: exact, no seeking). */
const frameRgb = (path: string, n: number, hw = false) => { const b = ff(...(hw ? ['-hwaccel', 'videotoolbox'] : []), '-i', path, '-vf', `select=eq(n\\,${n}),scale=2:2`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'); return [b[0]!, b[1]!, b[2]!]; };
const rms = (path: string, from: number, len: number) => {
  const d = ff('-i', path, '-vn', '-ac', '1', '-ar', '48000', '-af', `atrim=start=${from}:duration=${len}`, '-f', 's16le', 'pipe:1');
  let sum = 0; for (let i = 0; i < d.length; i += 2) sum += (d.readInt16LE(i) / 32768) ** 2; return Math.sqrt(sum / (d.length / 2));
};

describe('encoder choice, workers and import command (pure)', () => {
  it('keeps the x264 reference arguments and scales hardware bitrate by pixels', () => {
    expect(videoOutputArgs('x264', 'standard', 1920, 1080)).toEqual(['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-threads', '3', '-pix_fmt', 'yuv420p', '-video_track_timescale', '90000']);
    const vt = (q: 'draft' | 'standard' | 'high', w = 1920, h = 1080) => { const a = videoOutputArgs('videotoolbox', q, w, h); return a[a.indexOf('-b:v') + 1]; };
    expect([vt('draft'), vt('standard'), vt('high'), vt('standard', 1080, 1080)]).toEqual(['6000k', '12000k', '20000k', '6750k']);
    const args = videoOutputArgs('videotoolbox', 'standard', 1080, 1920).join(' ');
    expect(args).toContain('-pix_fmt yuv420p'); expect(args).toContain('-colorspace bt709 -color_primaries bt709 -color_trc bt709'); expect(args).toContain('-g 60');
  });
  it('uses x264 for auto under the test runner, for high quality, and whenever CUTROOM_ENCODER=x264', async () => {
    expect(await chooseEncoder({ encoder: 'auto', quality: 'standard' })).toBe('x264');
    expect(await chooseEncoder({ encoder: 'x264', quality: 'draft' })).toBe('x264');
    process.env.CUTROOM_ENCODER = 'x264';
    try { expect(await chooseEncoder({ encoder: 'videotoolbox', quality: 'standard' })).toBe('x264'); } finally { delete process.env.CUTROOM_ENCODER; }
    expect(await chooseEncoder({ encoder: 'videotoolbox', quality: 'standard' })).toBe(await videotoolboxAvailable() ? 'videotoolbox' : 'x264');
  });
  it('bounds workers by cores, threads and memory', () => {
    const G = 1024 ** 3;
    expect(renderWorkers('x264', 10, 14, 36 * G)).toBe(4); expect(renderWorkers('x264', 4, 8, 16 * G)).toBe(2); expect(renderWorkers('x264', 2, 2, 8 * G)).toBe(1);
    expect(renderWorkers('x264', 10, 14, 4 * G)).toBe(2); expect(renderWorkers('videotoolbox', 10, 14, 36 * G)).toBe(6); expect(renderWorkers('videotoolbox', 4, 8, 8 * G)).toBe(4);
    expect(renderWorkers('videotoolbox', 1, 1, 1 * G)).toBe(1);
    process.env.CUTROOM_RENDER_WORKERS = '3'; try { expect(renderWorkers('x264', 1, 1, G)).toBe(3); } finally { delete process.env.CUTROOM_RENDER_WORKERS; }
  });
  it('builds the import command: SDR unchanged, HDR tone-mapped on 8 filter threads, hardware when asked', () => {
    const audio = { index: 1, codec_type: 'audio', codec_name: 'aac' };
    const input = (video: object) => ({ video: { index: 0, codec_type: 'video', width: 1920, height: 1080, ...video }, audio, durationMs: 2000, width: 1920, height: 1080 }) as Parameters<typeof importVideoArgs>[0];
    const sdr = importVideoArgs(input({ codec_name: 'ffv1', pix_fmt: 'bgr0' }), 'in', 'out', false).join(' ');
    expect(sdr).toBe('-hide_banner -nostdin -loglevel error -y -filter_threads 2 -filter_complex_threads 2 -protocol_whitelist file -format_whitelist mov,matroska,webm,avi,mpegts,mpeg,flv,ogg,asf -threads 2 -i in -map 0:0 -map 0:1 -map_metadata -1 -map_chapters -1 ' +
      '-vf scale=ceil(iw/2)*2:ceil(ih/2)*2 -c:v libx264 -threads 3 -preset veryfast -crf 17 -pix_fmt yuv420p -c:a copy -t 2 -movflags +faststart -fs 8589934592 out');
    expect(importVideoArgs(input({ codec_name: 'h264', pix_fmt: 'yuv420p' }), 'in', 'out', true).join(' ')).toContain('-c:v copy');
    const hlg = { codec_name: 'hevc', pix_fmt: 'yuv420p10le', color_transfer: 'arib-std-b67', avg_frame_rate: '30/1' };
    const hard = importVideoArgs(input(hlg), 'in', 'out', true).join(' '), soft = importVideoArgs(input(hlg), 'in', 'out', false).join(' ');
    for (const a of [hard, soft]) { expect(a).toContain('-filter_threads 8'); expect(a).toContain(`-vf ${HDR_TO_SDR},scale=`); expect(a).toContain('-color_primaries bt709 -color_trc bt709 -colorspace bt709'); }
    expect(hard).toContain('-hwaccel videotoolbox'); expect(hard).toContain('-c:v h264_videotoolbox'); expect(hard).toContain('-b:v 16000k');
    expect(soft).not.toContain('videotoolbox'); expect(soft).toContain('-c:v libx264 -threads 6 -preset veryfast -crf 19');
    expect([hdrMasterKbps(3840, 2160, 30), hdrMasterKbps(1920, 1080, 60), hdrMasterKbps(320, 180, 30)]).toEqual([64000, 32000, 2000]);
  });
});

describe('parallel export, segment cache and hardware encode (real FFmpeg)', () => {
  let api = Fastify(), root: string, src: EditorAsset, vt = false;
  const N = 12;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-perf-')); registerEditorMedia(api, root); registerEditorRender(api, root);
    // 12 s: moving test pattern; red until 2.0 s then lime in a corner box, and a tone that starts at exactly 2.0 s.
    const file = join(root, 'src.mp4');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=12', '-f', 'lavfi', '-i', 'sine=f=880:d=10', '-filter_complex',
      "[0:v]drawbox=x=0:y=0:w=640:h=720:color=red:t=fill:enable='lt(t,2)',drawbox=x=0:y=0:w=640:h=720:color=lime:t=fill:enable='gte(t,2)',format=yuv420p[v];[1:a]adelay=2000:all=1[a]",
      '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-g', '30', '-crf', '12', '-c:a', 'aac', '-t', '12', file);
    const up = await api.inject({ method: 'POST', url: '/editor/assets?name=src.mp4', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
    expect(up.statusCode, up.body).toBe(201); src = up.json<EditorAsset>(); vt = await videotoolboxAvailable();
  }, 120_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  type Done = { id: string; ms: number; path: string; bytes: Buffer; stats: RenderStats; seen: number[] };
  async function render(p: EditorProject, query = ''): Promise<Done> {
    const t = performance.now(); const res = await api.inject({ method: 'POST', url: '/editor/renders' + query, payload: p }); expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<EditorRender>(); const seen: number[] = [];
    for (let i = 0; i < 6000; i++) {
      const state = (await api.inject(`/editor/renders/${id}`)).json<EditorRender>(); seen.push(state.progress);
      if (state.status === 'failed') throw Error(state.error);
      if (state.status === 'ready') {
        const ms = performance.now() - t, path = resolveEditorRender(root, id).path;
        return { id, ms, path, bytes: await readFile(path), stats: JSON.parse(await readFile(join(root, 'renders', id, 'job.json'), 'utf8')).render, seen };
      }
      await new Promise(r => setTimeout(r, 10));
    } throw Error('render timed out');
  }
  const project = (over: Partial<EditorProject> = {}): EditorProject => {
    const clips = Array.from({ length: N }, (_, i) => ({ id: `c${i}`, assetId: src.id, inMs: 1500 + (i * 700) % 8000, outMs: 2500 + (i * 700) % 8000 }));
    return { version: 1, title: 'perf', aspect: '16:9', muted: false, clips, captions: clips.map((c, i) => ({ id: `k${i}`, clipId: c.id, startMs: c.inMs + 100, endMs: c.inMs + 900, text: `자막 ${i}` })), ...over };
  };
  const withEnv = async <T,>(env: Record<string, string>, run: () => Promise<T>) => { for (const [k, v] of Object.entries(env)) process.env[k] = v; try { return await run(); } finally { for (const k of Object.keys(env)) delete process.env[k]; } };

  it('renders clips in parallel with the same bytes as one worker, in clip order, with monotonic progress', async () => {
    const serial = await withEnv({ CUTROOM_RENDER_CACHE: 'off', CUTROOM_RENDER_WORKERS: '1' }, () => render(project()));
    const parallel = await withEnv({ CUTROOM_RENDER_CACHE: 'off', CUTROOM_RENDER_WORKERS: '4' }, () => render(project()));
    expect(serial.stats).toMatchObject({ encoder: 'x264', quality: 'standard', workers: 1, clips: N, video: { encoded: N, cached: 0 }, audio: { encoded: N, cached: 0 }, fallback: [] });
    expect(parallel.stats.workers).toBe(4); expect(parallel.bytes.equals(serial.bytes)).toBe(true);
    for (const r of [serial, parallel]) { expect(r.seen).toEqual([...r.seen].sort((a, b) => a - b)); expect(r.seen.at(-1)).toBe(100); }
    const info = probe(parallel.path);
    expect(info.streams[0]).toMatchObject({ codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', nb_read_frames: String(N * 30) });
    expect(Number(info.streams[1].duration)).toBeCloseTo(N, 2);
    // Clip 0 is source 1.5-2.5 s: the box turns from red to lime on output frame 15 and the tone starts at 0.5 s.
    expect(frameRgb(parallel.path, 14)[0]).toBeGreaterThan(frameRgb(parallel.path, 14)[1]! + 40); expect(frameRgb(parallel.path, 15)[1]).toBeGreaterThan(frameRgb(parallel.path, 15)[0]! + 40);
    expect(rms(parallel.path, 0.40, 0.08)).toBeLessThan(0.005); expect(rms(parallel.path, 0.52, 0.08)).toBeGreaterThan(0.05);
    expect(existsSync(join(root, 'renders', parallel.id, 'work'))).toBe(false);
    console.info(`12 x 1 s clips at 1080p, x264, cache off: 1 worker ${Math.round(serial.ms)} ms, 4 workers ${Math.round(parallel.ms)} ms`);
  }, 180_000);

  it('reuses unchanged segments: the second render is at least 5x faster and bit-identical; one caption re-renders one clip', async () => {
    const p = project({ title: 'cache' }); for (const c of p.clips) c.outMs += 1500; // 2.5 s clips: more to encode, so the ratio is not timer noise
    const cold = await render(p), warm = await render(p);
    expect(cold.stats.video).toEqual({ encoded: N, cached: 0 }); expect(warm.stats).toMatchObject({ video: { encoded: 0, cached: N }, audio: { encoded: 0, cached: N } });
    expect(warm.bytes.equals(cold.bytes)).toBe(true); expect(cold.ms / warm.ms).toBeGreaterThanOrEqual(5);
    const edited = structuredClone(p); edited.captions[5]!.text = '바뀐 자막';
    const one = await render(edited);
    expect(one.stats).toMatchObject({ video: { encoded: 1, cached: N - 1 }, audio: { encoded: 0, cached: N } }); expect(one.bytes.equals(cold.bytes)).toBe(false);
    // An audio-only change leaves every picture segment alone.
    const louder = structuredClone(p); louder.clips[3]!.audio = { gainDb: -6 };
    expect((await render(louder)).stats).toMatchObject({ video: { encoded: 0, cached: N }, audio: { encoded: 1, cached: N - 1 } });
    // Moving a clip changes no segment that keeps its frame phase; here every clip is 1 s, so nothing is encoded again.
    const moved = structuredClone(p); moved.clips.push(moved.clips.shift()!);
    expect((await render(moved)).stats).toMatchObject({ video: { encoded: 0, cached: N }, audio: { encoded: 0, cached: N } });
    // A cached file that lost bytes is not served: that segment is encoded again and the export is the same file.
    const objects = join(root, 'render-cache', 'objects'), victim = (await readdir(objects)).filter(n => n.endsWith('.mp4'))[0]!;
    await truncate(join(objects, victim), 100);
    const healed = await render(p);
    expect(healed.stats.video.encoded).toBeLessThanOrEqual(1); expect(healed.bytes.equals(cold.bytes)).toBe(true);
    const caps = (await api.inject('/editor/renders/capabilities')).json();
    expect(caps).toMatchObject({ videotoolbox: vt, workers: expect.any(Number), cacheBytes: expect.any(Number) }); expect(caps.cacheBytes).toBeGreaterThan(100_000);
    console.info(`cold ${Math.round(cold.ms)} ms, warm ${Math.round(warm.ms)} ms (${(cold.ms / warm.ms).toFixed(1)}x), one caption changed ${Math.round(one.ms)} ms`);
  }, 180_000);

  it('validates encoder and quality, and quality changes the x264 settings', async () => {
    for (const q of ['?encoder=nvenc', '?quality=best']) expect((await api.inject({ method: 'POST', url: '/editor/renders' + q, payload: project() })).statusCode).toBe(400);
    const p = project({ title: 'q', clips: project().clips.slice(0, 2), captions: [] });
    const draft = await render(p, '?encoder=x264&quality=draft'), high = await render(p, '?quality=high');
    expect(draft.stats).toMatchObject({ encoder: 'x264', quality: 'draft' }); expect(high.stats).toMatchObject({ encoder: 'x264', quality: 'high' });
    expect(high.bytes.length).toBeGreaterThan(draft.bytes.length); expect(probe(draft.path).streams[0].nb_read_frames).toBe('60');
  }, 120_000);

  it('hardware encode keeps 30 fps, exact frame counts, A/V sync and BT.709 tags; a failed segment falls back to x264', async (ctx) => {
    if (!vt) return ctx.skip();
    const p = project({ title: 'vt' });
    const hard = await render(p, '?encoder=videotoolbox');
    expect(hard.stats).toMatchObject({ encoder: 'videotoolbox', workers: Math.min(6, N), video: { encoded: N, cached: 0 }, fallback: [] });
    const info = probe(hard.path), v = info.streams[0];
    expect(v).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '30/1', nb_read_frames: String(N * 30),
      color_space: 'bt709', color_transfer: 'bt709', color_primaries: 'bt709', color_range: 'tv' });
    expect(Number(v.start_time)).toBe(0); expect(Number(v.duration)).toBeCloseTo(N, 3); expect(Number(info.streams[1].duration)).toBeCloseTo(N, 2);
    expect(frameRgb(hard.path, 14)[0]).toBeGreaterThan(frameRgb(hard.path, 14)[1]! + 40); expect(frameRgb(hard.path, 15)[1]).toBeGreaterThan(frameRgb(hard.path, 15)[0]! + 40);
    expect(rms(hard.path, 0.40, 0.08)).toBeLessThan(0.005); expect(rms(hard.path, 0.52, 0.08)).toBeGreaterThan(0.05);
    // Every frame keeps its slot: presentation times are exactly n/30.
    const times = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts', '-of', 'csv=p=0', hard.path], { encoding: 'utf8' }).trim().split('\n').map(Number);
    expect(times).toEqual(Array.from({ length: N * 30 }, (_, n) => n * 3000));
    // Clips 2 and 7 refuse the hardware session: those two are x264, the export still decodes frame for frame.
    renderTestHooks.failVideotoolbox = i => i === 2 || i === 7;
    try {
      const mixed = await render(project({ title: 'vt-mixed', captions: [] }), '?encoder=videotoolbox&quality=draft');
      expect(mixed.stats).toMatchObject({ encoder: 'videotoolbox', fallback: [2, 7] });
      expect(probe(mixed.path).streams[0].nb_read_frames).toBe(String(N * 30));
      // Clip 2 is source 2.9-3.9 s (lime box, x264), clip 6 is source 5.7-6.7 s (lime), clip 0 starts red: software and hardware decoders agree.
      for (const hw of [false, true]) {
        const start = frameRgb(mixed.path, 3, hw), inFallback = frameRgb(mixed.path, 2 * 30 + 10, hw), after = frameRgb(mixed.path, 3 * 30 + 10, hw);
        expect(start[0]).toBeGreaterThan(start[1]! + 40); expect(inFallback[1]).toBeGreaterThan(inFallback[0]! + 40); expect(after[1]).toBeGreaterThan(after[0]! + 40);
      }
    } finally { delete renderTestHooks.failVideotoolbox; }
  }, 180_000);

  it('stops every worker when the server closes and leaves no temporary files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cutroom-abort-')); const other = Fastify(); registerEditorMedia(other, dir); registerEditorRender(other, dir);
    try {
      const up = await other.inject({ method: 'POST', url: '/editor/assets?name=src.mp4', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(join(root, 'src.mp4')) });
      const asset = up.json<EditorAsset>();
      const clips = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, assetId: asset.id, inMs: 0, outMs: 11000 }));
      const res = await withEnv({ CUTROOM_RENDER_CACHE: 'off' }, async () => {
        const r = await other.inject({ method: 'POST', url: '/editor/renders', payload: { version: 1, title: 'long', aspect: '16:9', muted: false, clips, captions: [] } });
        for (let i = 0; i < 400 && !existsSync(join(dir, 'renders', r.json().id, 'work', 'seg-1')); i++) await new Promise(d => setTimeout(d, 10));
        return r;
      });
      const id = res.json<EditorRender>().id; const running = () => { try { return execFileSync('pgrep', ['-f', dir], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length; } catch { return 0; } };
      await new Promise(d => setTimeout(d, 300)); expect(running()).toBeGreaterThanOrEqual(2);
      await other.close();
      for (let i = 0; i < 100 && running(); i++) await new Promise(d => setTimeout(d, 20));
      expect(running()).toBe(0);
      expect(JSON.parse(await readFile(join(dir, 'renders', id, 'job.json'), 'utf8'))).toMatchObject({ status: 'failed', failureCode: 'editor_render_interrupted' });
      expect((await readdir(join(dir, 'renders', id))).sort()).toEqual(['job.json', 'project.json']);
    } finally { await other.close().catch(() => {}); await rm(dir, { recursive: true, force: true }); }
  }, 120_000);

  it('imports an HLG source as an SDR BT.709 master with every frame', async () => {
    const hlg = join(root, 'hlg.mov');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=440:d=2', '-pix_fmt', 'yuv420p10le', '-c:v', 'libx265', '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc', '-tag:v', 'hvc1',
      '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-c:a', 'aac', hlg);
    const up = await api.inject({ method: 'POST', url: '/editor/assets?name=hlg.mov', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(hlg) });
    expect(up.statusCode, up.body).toBe(201);
    const v = probe(resolveEditorAsset(root, up.json<EditorAsset>().id).path).streams[0];
    expect(v).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', width: 640, height: 360, color_transfer: 'bt709', color_primaries: 'bt709', color_space: 'bt709', nb_read_frames: '60' });
    await withEnv({ CUTROOM_ENCODER: 'x264' }, async () => {
      const soft = await api.inject({ method: 'POST', url: '/editor/assets?name=hlg2.mov', headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(hlg) });
      expect(probe(resolveEditorAsset(root, soft.json<EditorAsset>().id).path).streams[0]).toMatchObject({ codec_name: 'h264', color_transfer: 'bt709', nb_read_frames: '60' });
    });
  }, 120_000);
});
