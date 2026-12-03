import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { EditorAsset, EditorMusicClip, EditorProject, SequencedMusic } from '../../../contracts/editor.ts';
import { sequenceMusic } from '../../../contracts/editor.ts';
import { MIX_LIMITER, joinArgs, musicMixGraph } from '../src/editor/render.ts';
import { db, decode, ff, studio, tone } from './editor-render-audio-fixture.ts';

const MUSIC_HZ = 440, SPEECH_HZ = 2000, MUSIC_AMP = 0.2;
/** First sample whose magnitude exceeds `level`, in ms. */
const onsetMs = (x: Float32Array, level: number, fromMs = 0) => { for (let i = fromMs * 48; i < x.length; i++) if (Math.abs(x[i]!) > level) return i / 48; return -1; };

describe('music bed in the export: pure graph', () => {
  const seq = (m: Partial<SequencedMusic> & Pick<SequencedMusic, 'id' | 'seqStartMs' | 'seqEndMs' | 'inMs'>): SequencedMusic =>
    ({ assetId: 'x', startMs: m.seqStartMs, outMs: m.inMs + m.seqEndMs - m.seqStartMs, ...m });
  it('leaves the last FFmpeg command line exactly as it was when there is no music', () => {
    // The exact argument list the export used before music existed.
    const before = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-filter_threads', '2', '-filter_complex_threads', '2',
      '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', 'video.list', '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', 'audio.list', '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy', '-video_track_timescale', '90000', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', 'finished.mp4'];
    expect(joinArgs('audio.list', null)).toEqual(before);
    expect(joinArgs('audio.list', 'loudnorm=X')).toEqual([...before.slice(0, 29), '-af', 'loudnorm=X', ...before.slice(29)]);
    expect(joinArgs('mix.list', null)).toEqual(before.map((a) => (a === 'audio.list' ? 'mix.list' : a)));
  });
  it('builds the exact-depth ducking graph for ducked clips and bypasses it for the others', () => {
    const graph = musicMixGraph([
      seq({ id: 'a', seqStartMs: 1000, seqEndMs: 11500, inMs: 500, gainDb: -6, duck: true }),
      seq({ id: 'b', seqStartMs: 0, seqEndMs: 900, inMs: 2500, fadeInMs: 100, fadeOutMs: 200 }),
    ], 12000);
    expect(graph).toBe([
      '[1:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=24000,asetpts=PTS-STARTPTS,apad,atrim=end_sample=504000,volume=-6dB,adelay=delays=48000S:all=1[m0]',
      '[2:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=72000,asetpts=PTS-STARTPTS,apad,atrim=end_sample=43200,afade=t=in:ss=0:ns=4800:curve=tri,afade=t=out:ss=33600:ns=9600:curve=tri[m1]',
      '[0:a:0]aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[voice][sc]',
      '[m0]asplit=2[mdry][mraw]', '[mraw]apad[mwet]', '[sc]dcshift=shift=0.000001[key]',
      '[mwet][key]sidechaingate=threshold=0.05:ratio=9000:range=0:knee=1:attack=20:release=400[mspeech]',
      '[mspeech]volume=-0.748811[mcut]', '[mdry][mcut]amix=inputs=2:duration=first:normalize=0[ducked]',
      '[voice][ducked][m1]amix=inputs=3:duration=first:normalize=0,apad,atrim=end_sample=576000[a]',
    ].join(';'));
    expect(musicMixGraph([seq({ id: 'b', seqStartMs: 0, seqEndMs: 1000, inMs: 0 })], 2000)).toBe(
      '[1:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=0,asetpts=PTS-STARTPTS,apad,atrim=end_sample=48000[m0];' +
      '[0:a:0]aformat=sample_fmts=fltp:channel_layouts=stereo[voice];[voice][m0]amix=inputs=2:duration=first:normalize=0,apad,atrim=end_sample=96000[a]');
    const two = musicMixGraph([seq({ id: 'a', seqStartMs: 0, seqEndMs: 1000, inMs: 0, duck: true }), seq({ id: 'b', seqStartMs: 1000, seqEndMs: 2000, inMs: 0, duck: true })], 2000);
    expect(two).toContain('[m0][m1]amix=inputs=2:duration=longest:normalize=0,asplit=2[mdry][mraw]');
    expect(two).toContain('[voice][ducked]amix=inputs=2:duration=first:normalize=0,apad,atrim=end_sample=96000[a]');
  });
});

describe('music bed in the export (real FFmpeg)', () => {
  let s: Awaited<ReturnType<typeof studio>>, speech: EditorAsset, song: EditorAsset, songVideo: EditorAsset, quiet: EditorAsset;
  beforeAll(async () => {
    s = await studio('cutroom-music-');
    // Dialogue: 12 s, two 2 kHz bursts at [2,3.5) and [7,8.5) s, digital silence between them.
    speech = await s.upload('speech.mkv', 12, `0.3*sin(2*PI*${SPEECH_HZ}*t)*(between(t\\,2\\,3.4999)+between(t\\,7\\,8.4999))`);
    // Music: 20 s, silent for the first second, then a steady 440 Hz tone. Imported as a sound-only item and as a video.
    const tune = `${MUSIC_AMP}*sin(2*PI*${MUSIC_HZ}*t)*gte(t\\,1)`;
    song = await s.upload('song.wav', 20, tune, false);
    songVideo = await s.upload('song.mkv', 20, tune);
    quiet = await s.upload('quiet.mkv', 4, '0*t');
    expect(song).toMatchObject({ kind: 'audio', hasAudio: true }); expect(Math.abs(song.durationMs - 20000)).toBeLessThan(50);
    expect(songVideo).toMatchObject({ durationMs: 20000, hasAudio: true });
  }, 120_000);
  afterAll(async () => { await s?.close(); });
  const project = (music: EditorMusicClip[], extra: Partial<EditorProject> = {}): EditorProject =>
    ({ version: 1, title: 'music', aspect: '1:1', muted: false, clips: [{ id: 'c', assetId: speech.id, inMs: 0, outMs: 12000 }], captions: [], music, ...extra });

  it('puts ducked music at the asked gain, 12 dB lower under speech, back up within 600 ms, starting on the exact sample', async () => {
    const p = project([{ id: 'm', assetId: song.id, startMs: 1000, inMs: 500, outMs: 11000, gainDb: -6, duck: true }]);
    const plain = decode((await s.render(project([]))).path);
    const out = await s.render(p); const x = decode(out.path);
    expect(plain.length).toBe(12000 * 48); expect(x.length).toBe(12000 * 48); // 360 frames x 1600 samples
    const level = (from: number, to: number) => db(tone(x, MUSIC_HZ, from, to) / MUSIC_AMP);
    const open = level(4500, 6500), under = [level(2300, 3400), level(7300, 8400)], back = [level(4100, 4500), level(9100, 9500)];
    // Source tone starts 1000 ms into the song; inMs 500 and startMs 1000 put it at 1500 ms.
    const onset = onsetMs(x, 0.5 * MUSIC_AMP * 10 ** (-6 / 20));
    console.log(`ducked music: gap ${open.toFixed(2)} dB (asked -6), under speech ${under.map((v) => (v - open).toFixed(2)).join(' / ')} dB, 600 ms after speech ${back.map((v) => (v - open).toFixed(2)).join(' / ')} dB, onset ${onset.toFixed(3)} ms (asked 1500), render ${out.ms} ms`);
    expect(Math.abs(open + 6)).toBeLessThan(0.5);
    for (const v of under) expect(Math.abs(v - open + 12)).toBeLessThan(1.5);
    for (const v of back) expect(Math.abs(v - open)).toBeLessThan(1);
    expect(Math.abs(level(10000, 11400) + 6)).toBeLessThan(0.5); // steady to the end of the clip
    expect(Math.abs(onset - 1500)).toBeLessThanOrEqual(1);
    expect(tone(x, MUSIC_HZ, 200, 1400)).toBeLessThan(0.002); // nothing before the start
    expect(tone(x, MUSIC_HZ, 11600, 12000)).toBeLessThan(0.002); // nothing after the clip's end (11500)
    // The dialogue itself is untouched by the mix (no automatic level change).
    expect(Math.abs(db(tone(x, SPEECH_HZ, 2300, 3400) / tone(plain, SPEECH_HZ, 2300, 3400)))).toBeLessThan(0.3);
    expect(Math.abs(db(tone(x, SPEECH_HZ, 2300, 3400) / 0.3))).toBeLessThan(0.5);
  }, 120_000);

  it('does not duck music without duck, ramps its fades, and clamps a clip that runs past the end', async () => {
    const music: EditorMusicClip[] = [
      // A video-with-sound item as music, [2000,6000) of it at 0..4000: plays through the first burst.
      { id: 'free', assetId: songVideo.id, startMs: 0, inMs: 2000, outMs: 6000, fadeInMs: 1000, fadeOutMs: 1000 },
      // Would run to 16000; the sequence ends at 12000, where its (clamped) fade-out ends too.
      { id: 'tail', assetId: song.id, startMs: 6000, inMs: 2000, outMs: 12000, gainDb: 3, fadeOutMs: 1000, duck: true },
    ];
    const p = project(music);
    expect(sequenceMusic(p).map((m) => [m.seqStartMs, m.seqEndMs, m.outMs])).toEqual([[0, 4000, 6000], [6000, 12000, 8000]]);
    const out = await s.render(p); const x = decode(out.path);
    expect(x.length).toBe(12000 * 48);
    const amp = (from: number, to: number) => tone(x, MUSIC_HZ, from, to) / MUSIC_AMP;
    console.log(`plain music under speech ${db(amp(2200, 2900)).toFixed(2)} dB (asked 0); fade-in 250/500/750 ms ${[amp(240, 260), amp(490, 510), amp(740, 760)].map((v) => v.toFixed(3)).join(' ')}; ducked tail under speech ${db(amp(7300, 8400)).toFixed(2)} dB (asked 3-12), gap ${db(amp(9500, 10900)).toFixed(2)} dB (asked 3); render ${out.ms} ms`);
    // Fade-in [0,1000), full level under speech at [2000,3000), fade-out [3000,4000).
    expect(amp(0, 10)).toBeLessThan(0.03);
    expect(Math.abs(amp(240, 260) - 0.25)).toBeLessThan(0.03);
    expect(Math.abs(amp(490, 510) - 0.5)).toBeLessThan(0.03);
    expect(Math.abs(amp(740, 760) - 0.75)).toBeLessThan(0.03);
    expect(Math.abs(db(amp(1100, 1900)))).toBeLessThan(0.5);
    expect(Math.abs(db(amp(2200, 2900)))).toBeLessThan(0.5); // speech is playing: no ducking
    expect(Math.abs(amp(3240, 3260) - 0.75)).toBeLessThan(0.03);
    expect(Math.abs(amp(3490, 3510) - 0.5)).toBeLessThan(0.03);
    expect(Math.abs(amp(3740, 3760) - 0.25)).toBeLessThan(0.03);
    expect(amp(4100, 5900)).toBeLessThan(0.01); // the gap between the two music clips
    // The ducked clip in the same export: +3 dB in the gap, 12 dB lower under the second burst.
    expect(Math.abs(db(amp(9500, 10900)) - 3)).toBeLessThan(0.5);
    expect(Math.abs(db(amp(7300, 8400)) - (3 - 12))).toBeLessThan(1.5);
    const full = amp(9500, 10900);
    expect(Math.abs(amp(11490, 11510) / full - 0.5)).toBeLessThan(0.04); // fade-out [11000,12000) ends at the sequence end
    expect(amp(11980, 12000) / full).toBeLessThan(0.04);
  }, 120_000);

  it('runs the loudness pass on the mix, keeps a muted project silent, and skips items without sound', async () => {
    const music: EditorMusicClip[] = [{ id: 'm', assetId: song.id, startMs: 0, inMs: 1000, outMs: 13000, duck: true }];
    const loud = await s.render(project(music, { loudness: { targetLufs: -16 } }));
    const log = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-i', loud.path, '-vn', '-af', 'ebur128', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const lufs = Number(/I:\s+(-?[\d.]+) LUFS/.exec(log.slice(log.lastIndexOf('Summary:')))![1]);
    const x = decode(loud.path);
    console.log(`mix with loudness target -16: exported ${lufs} LUFS, job ${JSON.stringify(loud.job.loudness)}, render ${loud.ms} ms`);
    expect(loud.job.loudness).toMatchObject({ targetLufs: -16, applied: true });
    expect(Math.abs(lufs + 16)).toBeLessThan(1);
    expect(x.length).toBe(12000 * 48);
    // One linear gain for the whole mix: the 12 dB duck depth survives normalisation.
    expect(Math.abs(db(tone(x, MUSIC_HZ, 7300, 8400) / tone(x, MUSIC_HZ, 4500, 6500)) + 12)).toBeLessThan(1.5);

    const muted = decode((await s.render(project(music, { muted: true }))).path);
    expect(muted.length).toBe(12000 * 48);
    expect(muted.every((v) => v === 0)).toBe(true);

    // A video with no sound track used as music adds nothing and does not fail the export.
    const none = await s.render({ version: 1, title: 'n', aspect: '1:1', muted: false, captions: [], clips: [{ id: 'c', assetId: speech.id, inMs: 0, outMs: 4000 }],
      music: [{ id: 'q', assetId: quiet.id, startMs: 500, inMs: 0, outMs: 3000 }] });
    expect(decode(none.path).length).toBe(4000 * 48);
  }, 120_000);

  it('holds a hot voice + hot music sum under -1 dBFS when loudness is off, and leaves everything else alone', async () => {
    /** Sample peak of the export in dBFS, decoded as float so an overshoot above full scale would show. */
    const peakDb = (path: string) => {
      const raw = ff('-i', path, '-vn', '-ac', '2', '-ar', '48000', '-f', 'f32le', 'pipe:1'); let max = 0;
      for (let i = 0; i + 4 <= raw.length; i += 4) max = Math.max(max, Math.abs(raw.readFloatLE(i)));
      return db(max);
    };
    const hotVoice = await s.upload('hot.mkv', 6, `0.8*sin(2*PI*${SPEECH_HZ}*t)*between(t\\,1\\,4.9999)`);
    const hotSong = await s.upload('hot.wav', 8, `0.8*sin(2*PI*${MUSIC_HZ}*t)`, false);
    const hot = (music: EditorMusicClip[], extra: Partial<EditorProject> = {}): EditorProject =>
      ({ version: 1, title: 'hot', aspect: '1:1', muted: false, clips: [{ id: 'c', assetId: hotVoice.id, inMs: 0, outMs: 6000 }], captions: [], music, ...extra });
    const bed: EditorMusicClip[] = [{ id: 'm', assetId: hotSong.id, startMs: 0, inMs: 0, outMs: 6000, gainDb: 1 }];
    // 0.8 voice + 0.9 music = 1.7 at the peaks: 4.6 dB over full scale without the limiter.
    const out = await s.render(hot(bed)); const x = decode(out.path);
    const peak = peakDb(out.path);
    const alone = db(tone(x, MUSIC_HZ, 200, 800) / 0.8), together = db(tone(x, MUSIC_HZ, 2000, 4000) / 0.8), voice = db(tone(x, SPEECH_HZ, 2000, 4000) / 0.8);
    console.log(`limiter: hot mix peak ${peak.toFixed(2)} dBFS (ceiling -1); music alone ${alone.toFixed(2)} dB (asked +1 => limited to the ceiling), under the hot voice music ${together.toFixed(2)} dB / voice ${voice.toFixed(2)} dB; render ${out.ms} ms`);
    expect(x.length).toBe(6000 * 48); // sample count unchanged by the look-ahead
    expect(peak).toBeLessThanOrEqual(-0.9);
    expect(peak).toBeGreaterThan(-3); // limited, not turned down wholesale
    // It is gain reduction, not clipping: both tones are still there and were lowered together.
    expect(together).toBeLessThan(-3); expect(voice).toBeLessThan(-3); expect(Math.abs(together - 1 - voice)).toBeLessThan(1);

    // A mix that stays under the ceiling is not touched: same levels as asked.
    const calm = decode((await s.render(hot([{ id: 'm', assetId: hotSong.id, startMs: 0, inMs: 0, outMs: 6000, gainDb: -20 }], { clips: [{ id: 'c', assetId: hotVoice.id, inMs: 0, outMs: 6000, audio: { gainDb: -6 } }] }))).path);
    expect(Math.abs(db(tone(calm, MUSIC_HZ, 2000, 4000) / 0.8) + 20)).toBeLessThan(0.3);
    expect(Math.abs(db(tone(calm, SPEECH_HZ, 2000, 4000) / 0.8) + 6)).toBeLessThan(0.3);
    expect(Math.abs(onsetMs(calm, 0.2) - 1000)).toBeLessThanOrEqual(1); // the look-ahead is compensated: the voice still enters at 1000 ms

    // With a loudness target the limiter is not in the graph: loudnorm owns the ceiling.
    expect(musicMixGraph([{ id: 'a', assetId: 'x', startMs: 0, seqStartMs: 0, seqEndMs: 1000, inMs: 0, outMs: 1000 }], 1000, true)).toContain(`normalize=0,${MIX_LIMITER},apad,atrim=end_sample=48000[a]`);
    expect(musicMixGraph([{ id: 'a', assetId: 'x', startMs: 0, seqStartMs: 0, seqEndMs: 1000, inMs: 0, outMs: 1000 }], 1000)).not.toContain('alimiter');
    expect(MIX_LIMITER).toBe('alimiter=level_in=1:level_out=1:limit=0.891251:attack=5:release=50:asc=0:level=0:latency=1');
    const normalised = await s.render(hot(bed, { loudness: { targetLufs: -14 } }));
    expect(normalised.job.loudness).toMatchObject({ targetLufs: -14, applied: true });
    const lufs = (path: string) => { const log = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-i', path, '-vn', '-af', 'ebur128', '-f', 'null', '-'], { encoding: 'utf8' }).stderr; return Number(/I:\s+(-?[\d.]+) LUFS/.exec(log.slice(log.lastIndexOf('Summary:')))![1]); };
    // The unlimited sum measures above 0 LUFS, which loudnorm cannot take as input: the pass shifts it down first.
    console.log(`hot mix with loudness -14: measured ${JSON.stringify(normalised.job.loudness)}, exported ${lufs(normalised.path)} LUFS, peak ${peakDb(normalised.path).toFixed(2)} dBFS`);
    expect((normalised.job.loudness as { measuredLufs?: number }).measuredLufs).toBeGreaterThan(0);
    expect(Math.abs(lufs(normalised.path) + 14)).toBeLessThan(1);
    expect(peakDb(normalised.path)).toBeLessThanOrEqual(-0.5);

    // No music: the export is byte-identical with and without an (empty) music list, and the mix stage never ran.
    const bare = await s.render(hot([])), bare2 = await s.render({ ...hot([]), music: undefined });
    const a = await readFile(bare.path), b = await readFile(bare2.path);
    expect(a.equals(b)).toBe(true);
    expect(existsSync(join(dirname(bare.path), 'work', 'mix.wav'))).toBe(false);
    // And it is not limited: a single hot voice that fits full scale keeps its level.
    expect(Math.abs(db(tone(decode(bare.path), SPEECH_HZ, 2000, 4000) / 0.8))).toBeLessThan(0.3);
  }, 180_000);

  it('refuses music that is missing or longer than its source before queueing', async () => {
    const post = (music: EditorMusicClip[]) => s.api.inject({ method: 'POST', url: '/editor/renders', payload: project(music) });
    const long = await post([{ id: 'm', assetId: song.id, startMs: 0, inMs: 0, outMs: 30000 }]);
    expect(long.statusCode).toBe(400); expect(long.json()).toMatchObject({ error: { code: 'editor_invalid_project' } });
    expect((await post([{ id: 'm', assetId: 'nope', startMs: 0, inMs: 0, outMs: 1000 }])).statusCode).toBe(404);
  });
});
