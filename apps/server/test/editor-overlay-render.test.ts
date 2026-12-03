import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { overlayOpacityAt, overlayRect, sequenceOverlays, type EditorAsset, type EditorClip, type EditorOverlay, type EditorProject } from '../../../contracts/editor.ts';
import { frameAt, frameMs, frameShownAt } from '../../../contracts/editor-clock.ts';
import { clipAudioGraph, clipAudioPart, clipVideoFilters, clipVideoGraph } from '../src/editor/render.ts';
import { overlayParts } from '../src/editor/render-overlay.ts';
import { segmentKey } from '../src/editor/render-cache.ts';
import { avStudio, clipContext, framesY, h264, lumaTrack, segmentAudio } from './editor-av-fixture.ts';
import { db, decode, tone } from './editor-render-audio-fixture.ts';

process.env.CUTROOM_ENCODER = 'x264'; // the reference encoder: pixels are compared
const W = 1920, H = 1080, aac = ['-c:a', 'aac', '-b:a', '192k'];
const rms = (x: Float32Array, a: number, b: number) => { let s = 0; for (let i = a; i < b; i++) s += x[i]! * x[i]!; return Math.sqrt(s / (b - a)); };

describe('overlays (V2 / V3) in the export', () => {
  let s: Awaited<ReturnType<typeof avStudio>>, base: EditorAsset, ramp: EditorAsset, flat: EditorAsset, song: EditorAsset;
  let baseY = 0, flatY = 0; const rampY = (sourceFrame: number) => 16 + 2 * sourceFrame;
  beforeAll(async () => {
    s = await avStudio('cutroom-overlay-');
    // Base: flat dark picture with a quiet 300 Hz tone. Ramp: luma 16 + 2 x frame number (a frame counter) with a 1 kHz tone
    // that starts at source 1.2 s. Flat: a 4:3 light grey picture, no sound.
    base = await s.make('base.mp4', '-f', 'lavfi', '-i', 'color=c=0x203040:s=320x180:r=30:d=4', '-f', 'lavfi', '-i', 'aevalsrc=0.05*sin(2*PI*300*t)|0.05*sin(2*PI*300*t):s=48000:d=4', ...h264, ...aac);
    ramp = await s.make('ramp.mp4', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=30:d=4,geq=lum=16+2*N:cb=128:cr=128', '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*1000*t)*gte(t,1.2)|0.3*sin(2*PI*1000*t)*gte(t,1.2)':s=48000:d=4", ...h264, ...aac);
    flat = await s.make('flat.mp4', '-f', 'lavfi', '-i', 'color=c=0xC8C8C8:s=160x120:r=30:d=4', ...h264);
    song = await s.make('song.wav', '-f', 'lavfi', '-i', 'aevalsrc=0.1*sin(2*PI*440*t)|0.1*sin(2*PI*440*t):s=48000:d=3', '-c:a', 'pcm_s16le');
    baseY = lumaTrack(join(s.root, 'base.mp4'), 100, 100)[30]!; flatY = lumaTrack(join(s.root, 'flat.mp4'), 60, 60)[30]!;
    expect(lumaTrack(join(s.root, 'ramp.mp4'), 60, 40).slice(0, 100).every((y, n) => Math.abs(y - rampY(n)) <= 0.5)).toBe(true); // the counter survives its own encode
  }, 120_000);
  afterAll(async () => { await s?.close(); });
  const clips = (audio?: EditorClip['audio']): EditorClip[] => [[0, 1000], [1500, 2500], [2000, 3000]].map(([inMs, outMs], i) => ({ id: `c${i}`, assetId: base.id, inMs: inMs!, outMs: outMs!, ...(audio ? { audio } : {}) }));
  const project = (overlays: EditorOverlay[], over: Partial<EditorProject> = {}): EditorProject => ({ version: 1, title: 'overlay', aspect: '16:9', muted: false, clips: clips(), captions: [], ...(overlays.length ? { overlays } : {}), ...over });
  const pip = (): EditorOverlay => ({ id: 'o1', assetId: ramp.id, lane: 2, startMs: 500, inMs: 1000, outMs: 3000, x: 0.7, y: 0.3, scale: 0.25 });

  it('leaves a project without overlays on the old graphs, inputs and cache keys', async () => {
    const p = project([], { clips: clips({ gainDb: -3 }) });
    for (const i of [0, 1, 2]) {
      const x = await clipContext(s.root, p, i), v = await clipVideoGraph(x), a = await clipAudioPart(x);
      const legacy = `[0:v:0]fps=30:start_time=0,tpad=stop_mode=clone:stop_duration=2,trim=start_frame=${x.startFrame}:end_frame=${x.startFrame + 30},setpts=PTS-STARTPTS,` +
        'scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p[v]';
      expect(v).toEqual({ graph: legacy, inputs: [] }); expect(v.graph).toBe('[0:v:0]' + (await clipVideoFilters(x)).join(',') + '[v]');
      expect(a).toEqual({ graph: clipAudioGraph(p, x.clip, true, x.seek), inputs: [] });
      expect(a.graph).toBe(`[0:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=s16:channel_layouts=stereo,atrim=start_sample=${(x.clip.inMs - x.seek * 1000) * 48},asetpts=PTS-STARTPTS,apad,atrim=end_sample=48000,volume=-3dB[a]`);
      expect(await overlayParts(x)).toEqual([]);
      // No `extra` reaches the key: a plain segment's key is a function of exactly what it was before overlays existed.
      const k = { kind: 'video' as const, tool: 't', sources: [{ id: 'a', bytes: 1, mtimeMs: 1 }], inputArgs: ['-ss', '0'], graph: v.graph, outputArgs: ['-c:v', 'libx264'] };
      expect(segmentKey({ ...k, ...((v as { extra?: Record<string, unknown> }).extra ? { extra: {} } : {}) })).toBe(segmentKey({ ...k, graph: legacy }));
    }
  });

  it('splits one overlay across three clips: shared input per segment, exact frame windows, both key inputs change with it', async () => {
    const p = project([pip()]), o = sequenceOverlays(p)[0]!;
    const windows: [number, number][] = [];
    for (const i of [0, 1, 2]) {
      const x = await clipContext(s.root, p, i), parts = await overlayParts(x), v = await clipVideoGraph(x), a = await clipAudioPart(x);
      expect(parts.length).toBe(1); windows.push([parts[0]!.n0 + 30 * i, parts[0]!.n1 + 30 * i]);
      expect(v.inputs).toEqual([parts[0]!.input]); expect(a.inputs[0]).toBe(v.inputs[0]); // one FFmpeg input for picture and sound
      expect(v.extra).toEqual({ overlayInputs: [parts[0]!.keyArgs] }); expect(a.extra).toEqual(v.extra);
      expect(v.graph).toContain(`[b0][ov0]overlay=x=1104:y=189:format=yuv420:eof_action=pass:enable='between(n,${parts[0]!.n0},${parts[0]!.n1 - 1})'[v]`);
      expect(a.graph).toMatch(/\[1:a:0\].*\[oa0\];\[dlg\]\[oa0\]amix=inputs=2:duration=first:normalize=0,.*atrim=end_sample=48000\[a\]$/);
    }
    expect(windows).toEqual([[15, 30], [30, 60], [60, 75]]); expect([frameAt(o.seqStartMs), frameAt(o.seqEndMs)]).toEqual([15, 75]);
  });

  it('draws the overlay at the predicted rectangle, on exactly its frames, with the right source frame across both cuts', async () => {
    const p = project([pip()]), o = sequenceOverlays(p)[0]!, rect = overlayRect(o, { w: 160, h: 90 }, { w: W, h: H });
    expect(rect).toEqual({ width: 480, height: 270, left: 1104, top: 189 });
    const out = await s.render(p);
    expect(out.stats.video.encoded).toBe(3);
    const inside = lumaTrack(out.path, rect.left + rect.width / 2, rect.top + rect.height / 2), outside = lumaTrack(out.path, 200, 800);
    expect(inside.length).toBe(90);
    let worst = 0;
    for (let g = 0; g < 90; g++) {
      const on = g >= frameAt(o.seqStartMs) && g < frameAt(o.seqEndMs);
      // Global frame g shows overlay source time inMs + frameMs(g) - seqStartMs: on the frame counter that is one exact luma value.
      const want = on ? rampY(frameShownAt(o.inMs + frameMs(g) - o.seqStartMs)) : baseY;
      worst = Math.max(worst, Math.abs(inside[g]! - want));
      expect(Math.abs(inside[g]! - want), `frame ${g}`).toBeLessThanOrEqual(1); // 2 luma steps per source frame: within 1 = the exact frame
      expect(Math.abs(outside[g]! - baseY)).toBeLessThanOrEqual(1);
    }
    expect(inside[14]).toBeCloseTo(baseY, 0); expect(inside[15]).toBeCloseTo(rampY(30), 0); expect(inside[74]).toBeCloseTo(rampY(89), 0); expect(inside[75]).toBeCloseTo(baseY, 0);
    expect([inside[29], inside[30], inside[59], inside[60]].map(v => Math.round(v!))).toEqual([44, 45, 74, 75].map(rampY)); // continuous over the cuts at frames 30 and 60
    // Edges: scan the row and the column through the centre of frame 40.
    const y = framesY(out.path, 'eq(n,40)', W, H)[0]!, lit = (px: number, py: number) => Math.abs(y[py * W + px]! - baseY) > 8;
    const row = rect.top + rect.height / 2, col = rect.left + rect.width / 2;
    const xs = Array.from({ length: W }, (_, i) => i).filter(i => lit(i, row)), ys = Array.from({ length: H }, (_, i) => i).filter(i => lit(col, i));
    const edges = { left: xs[0]!, right: xs.at(-1)! + 1, top: ys[0]!, bottom: ys.at(-1)! + 1 };
    console.log(`overlay rect: predicted ${JSON.stringify(rect)}, measured ${JSON.stringify(edges)}; worst luma error over 90 frames ${worst.toFixed(2)}; render ${out.ms} ms`);
    expect(Math.abs(edges.left - rect.left)).toBeLessThanOrEqual(1); expect(Math.abs(edges.right - rect.left - rect.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(edges.top - rect.top)).toBeLessThanOrEqual(1); expect(Math.abs(edges.bottom - rect.top - rect.height)).toBeLessThanOrEqual(1);
    expect(xs.length).toBe(edges.right - edges.left); expect(ys.length).toBe(edges.bottom - edges.top);
    // Sound through the real export (AAC): nothing before the overlay's tone, the full 0.3 tone over both cuts, nothing after it.
    const x = decode(out.path); expect(x.length).toBe(3000 * 48);
    const level = (a: number, b: number) => tone(x, 1000, a, b);
    console.log(`overlay tone: before ${db(level(100, 650) / 0.3).toFixed(1)} dB, over cut 1 ${db(level(900, 1100) / 0.3).toFixed(2)} dB, over cut 2 ${db(level(1900, 2100) / 0.3).toFixed(2)} dB, after ${db(level(2550, 2950) / 0.3).toFixed(1)} dB`);
    expect(db(level(100, 650) / 0.3)).toBeLessThan(-40); expect(db(level(2550, 2950) / 0.3)).toBeLessThan(-40);
    for (const [a, b] of [[750, 950], [900, 1100], [1900, 2100], [2200, 2450]] as const) expect(Math.abs(db(level(a, b) / 0.3))).toBeLessThan(0.5);
    expect(Math.abs(db(tone(x, 300, 200, 2800) / 0.05))).toBeLessThan(0.5); // the dialogue is still there at unity
    // Cache: shortening the overlay to 500..1800 ms leaves clip 0's part as it was (cached), changes clip 1's and frees clip 2.
    const shorter = await s.render(project([{ ...pip(), outMs: 2300 }]));
    expect(shorter.stats.video).toEqual({ encoded: 2, cached: 1 }); expect(shorter.stats.audio).toEqual({ encoded: 2, cached: 1 });
  }, 300_000);

  it('applies opacity and linear fades at every frame (a fade crossing a cut continues), V3 above V2', async () => {
    const v2: EditorOverlay = { id: 'v2', assetId: flat.id, lane: 2, startMs: 600, inMs: 0, outMs: 1200, x: 0.3, y: 0.6, scale: 0.2, opacity: 0.5, fadeInMs: 600, fadeOutMs: 300 };
    const v3: EditorOverlay = { id: 'v3', assetId: ramp.id, lane: 3, startMs: 900, inMs: 0, outMs: 600, x: 0.3, y: 0.6, scale: 0.1, muted: true };
    const p = project([v3, v2]), [a, b] = sequenceOverlays(p).sort((m, n) => m.lane - n.lane) as [typeof v2 & { seqStartMs: number; seqEndMs: number }, typeof v3 & { seqStartMs: number; seqEndMs: number }];
    const r2 = overlayRect(a, { w: 160, h: 120 }, { w: W, h: H }), r3 = overlayRect(b, { w: 160, h: 90 }, { w: W, h: H });
    expect(r2).toEqual({ width: 384, height: 288, left: 384, top: 504 }); expect(r3).toEqual({ width: 192, height: 108, left: 480, top: 594 });
    const out = await s.render(p);
    const corner = lumaTrack(out.path, r2.left + 20, r2.top + 20), centre = lumaTrack(out.path, r3.left + r3.width / 2, r3.top + r3.height / 2);
    let worst = 0; const seen: string[] = [];
    for (let g = 0; g < 90; g++) {
      const t = frameMs(g), on2 = g >= frameAt(600) && g < frameAt(1800), on3 = g >= frameAt(900) && g < frameAt(1500);
      const alpha = on2 ? overlayOpacityAt(a, a.inMs + t - a.seqStartMs) : 0, want = baseY + alpha * (flatY - baseY);
      worst = Math.max(worst, Math.abs(corner[g]! - want));
      expect(Math.abs(corner[g]! - want), `frame ${g} alpha ${alpha}`).toBeLessThanOrEqual(2);
      if ([18, 24, 29, 30, 33, 36, 45, 48, 51, 53].includes(g)) seen.push(`${g}:${alpha.toFixed(3)}→${((corner[g]! - baseY) / (flatY - baseY)).toFixed(3)}`);
      // V3 is opaque and drawn last: its frame counter shows through wherever it is on, whatever V2 does underneath.
      if (on3) expect(Math.abs(centre[g]! - rampY(frameShownAt(b.inMs + t - b.seqStartMs))), `v3 frame ${g}`).toBeLessThanOrEqual(1);
      else expect(Math.abs(centre[g]! - want)).toBeLessThanOrEqual(2);
    }
    console.log(`overlay opacity (frame:contract→measured) ${seen.join(' ')}; worst luma error ${worst.toFixed(2)}; render ${out.ms} ms`);
    expect(overlayOpacityAt(a, 400)).toBeCloseTo(0.5 * 400 / 600, 6); // frame 30 (the cut at 1000 ms) is 400 ms into the 600 ms fade
    expect(tone(decode(out.path), 1000, 950, 1450)).toBeLessThan(0.002); // v3 is muted
  }, 300_000);

  it('places overlay sound at exact samples: three segments joined equal one uncut segment, fades and mute included', async () => {
    const o: EditorOverlay = { ...pip(), fadeInMs: 800, fadeOutMs: 700 }; // fade-in 500..1300 crosses the cut at 1000; fade-out 1800..2500 crosses 2000
    const cut = project([o], { clips: clips({ muted: true }) }), whole = project([o], { clips: [{ id: 'w', assetId: base.id, inMs: 0, outMs: 3000, audio: { muted: true } }] });
    const pieces = await Promise.all([0, 1, 2].map(async i => segmentAudio(await clipContext(s.root, cut, i))));
    expect(pieces.map(x => x.length)).toEqual([48000, 48000, 48000]);
    const joined = Float32Array.from([...pieces[0]!, ...pieces[1]!, ...pieces[2]!]), one = await segmentAudio(await clipContext(s.root, whole, 0));
    expect(one.length).toBe(144000);
    let diff = 0; for (let i = 0; i < 144000; i++) diff = Math.max(diff, Math.abs(joined[i]! - one[i]!));
    // Source 1.2 s (where the tone starts) sits at sequence 700 ms = sample 33600.
    let onset = 0; while (onset < 144000 && Math.abs(one[onset]!) < 0.004) onset++;
    console.log(`overlay audio: joined vs uncut max difference ${(diff * 32768).toFixed(1)} LSB; tone onset at sample ${onset} (expected 33600)`);
    expect(diff * 32768).toBeLessThanOrEqual(2);
    expect(Math.abs(onset - 33600)).toBeLessThanOrEqual(96); // 2 ms: the AAC master's own onset smear
    expect(rms(one, 0, 24000)).toBe(0); expect(rms(one, 120000, 144000)).toBe(0); // silent outside 500..2500 ms: the clips are muted, the overlay is not
    // Linear fades in overlay time: gain at sequence ms t is the contract's fade (opacity does not scale sound).
    const seq = sequenceOverlays(cut)[0]!;
    for (const t of [900, 1100, 1250, 1600, 1900, 2100, 2400]) {
      const want = 0.3 * overlayOpacityAt(seq, seq.inMs + t - seq.seqStartMs), got = tone(one, 1000, t - 10, t + 10);
      expect(Math.abs(got - want), `gain at ${t} ms`).toBeLessThan(0.006);
    }
    for (const p of [project([{ ...o, muted: true }], { clips: clips({ muted: true }) }), project([o], { muted: true })]) {
      const x = await clipContext(s.root, p, 1), part = await clipAudioPart(x);
      expect(part.inputs).toEqual([]); expect(rms(await segmentAudio(x), 0, 48000)).toBe(0);
    }
  }, 120_000);

  it('refuses overlay assets that are missing, sound-only or too short before a job is queued', async () => {
    const post = (p: EditorProject) => s.api.inject({ method: 'POST', url: '/editor/renders', payload: p });
    const short = await post(project([{ ...pip(), outMs: 4500 }])); expect(short.statusCode).toBe(400); expect(short.json().error.code).toBe('editor_invalid_project');
    const sound = await post(project([{ ...pip(), assetId: song.id }])); expect(sound.statusCode).toBe(400); expect(sound.json().error.code).toBe('editor_invalid_project');
    expect((await post(project([{ ...pip(), assetId: '00000000-0000-4000-8000-000000000000' }]))).statusCode).toBe(404);
    // Past the end of the sequence: accepted and simply not shown (overlays do not ripple with cuts, like music).
    const beyond = await s.render(project([{ ...pip(), startMs: 2900 }, { ...pip(), id: 'o2', lane: 3, startMs: 5000 }]));
    expect(beyond.stats.clips).toBe(3); expect(lumaTrack(beyond.path, 1344, 324).map(y => Math.abs(y - baseY) > 8)).toEqual(Array.from({ length: 90 }, (_, g) => g >= 87));
  }, 120_000);
});
