import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyCommands } from '../../../contracts/editor-commands.ts';
import { durationOf, sequenceCaptions, validateEditorProjectShape, type EditorAsset, type EditorProject } from '../../../contracts/editor.ts';
import { ROLE_GLOSSARY, ROLE_IDS, applyAll, expandGroups, glossary, glossaryLines, motionStyle, planRole, role, runRoleWindows, type RoleCall, type RoleId } from '../src/editor/agents.ts';
import { LONG_FORM, WINDOW_BUDGET, addressCommands, footage, halveWindow, onlyInsideWindow, planWindows, sentences } from '../src/editor/agents-windows.ts';
import { analyzeColor, analyzeSpectrum, clearAnalysisCache, colorStats, parseSpectrum } from '../src/editor/analysis.ts';
import { AssistError } from '../src/editor/assist-edits.ts';
import type { CrewJob, CrewPlan } from '../src/editor/crew.ts';
import type { DirectorBrief, RoleAnalysis, Sources } from '../src/editor/director-evidence.ts';
import { registerEditorDirector, type DirectorJob, type DirectorServices } from '../src/editor/director.ts';
import { registerEditorMedia } from '../src/editor/media.ts';

// Never a real provider: `run` is always a fake. The shape below is the owner's real case: one 24-minute vlog,
// 104 clips, 484 captions.
const SECRET = { title: 'SECRET_TITLE_9Q', file: 'SECRET_FILE_NAME_7X.mov', asset: 'privateassetid', clip: 'privclip', caption: 'privcap', word: '비밀낱말' };
const vlog = (clips = 104, captions = 484, clipMs = 13_846): EditorProject => {
  const p: EditorProject = { version: 1, title: SECRET.title, aspect: '16:9', muted: false, clips: [], captions: [] };
  let n = 0;
  for (let i = 0; i < clips; i++) {
    p.clips.push({ id: `${SECRET.clip}${i}`, assetId: SECRET.asset, inMs: i * clipMs, outMs: (i + 1) * clipMs });
    const per = Math.floor(captions / clips) + (i < captions % clips ? 1 : 0);
    for (let k = 0; k < per; k++) { n++; p.captions.push({ id: `${SECRET.caption}${n}`, clipId: `${SECRET.clip}${i}`, startMs: i * clipMs + 300 + k * 2500, endMs: i * clipMs + 300 + k * 2500 + 2000, text: `${SECRET.word} ${n}번째로 한 말은 이렇습니다${n % 3 === 0 ? '.' : ''}` }); }
  }
  return p;
};
const fakeSources = (p: EditorProject, path = '/nonexistent'): Sources => p.clips.map(() => ({ asset: { id: SECRET.asset, name: SECRET.file, durationMs: 86_400_000, hasAudio: true, width: 1920, height: 1080, peaks: [] } as unknown as EditorAsset, path })) as Sources;
const analysis = (): RoleAnalysis => ({
  loudness: async (p) => p.clips.map((c, i) => ({ clipId: c.id, integratedLufs: -20 - (i % 5), truePeakDb: -3 })),
  silence: async (p) => { let at = 0; return p.clips.map((c) => { const s = at; at += c.outMs - c.inMs; return { clipId: c.id, ranges: [{ startMs: s + 100, endMs: s + 250 }] }; }); },
  spectrum: async (p) => p.clips.map((c) => ({ clipId: c.id, noiseFloorDb: -47.3, rmsDb: -22, rumbleRatioDb: -8.4, sibilanceRatioDb: -10.2, spectralTiltDb: -33.1 })),
  color: async (p) => p.clips.map((c) => ({ clipId: c.id, lumaMean: 0.231, lumaContrast: 0.101, lumaLow: 0.02, lumaHigh: 0.61, clippedBlack: 0.01, clippedWhite: 0, castWarm: -0.083, castGreen: 0.012, saturationMean: 0.21, saturationHigh: 0.48 })),
});
type Sent = { prompt: string; data: any; images: string[] };
/** Run one role directly with a fake provider that answers from the window it was shown. */
async function runWith(id: RoleId, project: EditorProject, reply: (data: any, n: number, signal: AbortSignal) => unknown, o: Partial<RoleCall> & { shareText?: boolean; shareFrames?: boolean; sources?: Sources } = {}) {
  const sent: Sent[] = [], calls: { planned: number; done: number }[] = [];
  const brief: DirectorBrief = { project, instruction: '늘어지는 곳을 줄여줘', provider: 'fake', shareFrames: o.shareFrames ?? false, shareText: o.shareText ?? true, consent: true };
  const out = await runRoleWindows({
    role: id, brief, sources: o.sources ?? fakeSources(project), dir: tmpdir(), signal: new AbortController().signal, analysis: analysis(), stage: () => {},
    calls: (c) => calls.push(c), ...(o.languages ? { languages: o.languages } : {}), ...(o.callMs ? { callMs: o.callMs } : {}), ...(o.gate ? { gate: o.gate } : {}),
    run: async (req) => {
      const data = JSON.parse(req.prompt.slice(req.prompt.lastIndexOf('USER BRIEF AND MEASUREMENTS (JSON data):\n\n') + 41));
      sent.push({ prompt: req.prompt, data, images: req.images });
      const plan = await reply(data, sent.length, req.signal); if (plan instanceof Error) throw plan;
      return { plan, engine: 'fake/engine' };
    },
  });
  return { out, sent, calls };
}
const idMap = (p: EditorProject) => ({ clip: (alias: string) => p.clips[Number(alias.slice(1)) - 1]!.id, cap: (alias: string) => sequenceCaptions(p)[Number(alias.slice(3)) - 1]!.id });

describe('planning: windows from the project alone', () => {
  it('a short project is one call; the 24-minute vlog needs these calls per role', () => {
    const small = vlog(3, 6);
    for (const id of ROLE_IDS) expect(planRole(id, small, { shareText: true })).toEqual([{ index: 1, of: 1, startMs: 0, endMs: durationOf(small) }]);
    const p = vlog();
    expect(Object.fromEntries(ROLE_IDS.map((id) => [id, planRole(id, p, { shareText: true, languages: ['en'] }).length]))).toEqual({ cut: 2, audio: 2, caption: 2, motion: 2, translate: 9, color: 3 });
    expect(planRole('translate', p, { shareText: true, languages: ['en', 'ja', 'es'] }).length).toBe(10); // the reply grows with every language
    // Translate answers per caption and colour per clip: never more than 60 captions or 40 clips in one call.
    for (const w of planRole('translate', p, { shareText: true, languages: ['en'] })) expect(sequenceCaptions(p).filter((c) => c.seqStartMs >= w.startMs && c.seqStartMs < w.endMs).length).toBeLessThanOrEqual(60);
    { let at = 0; const starts = p.clips.map((c) => { const s0 = at; at += c.outMs - c.inMs; return s0; }); for (const w of planRole('color', p, { shareText: false })) expect(starts.filter((t) => t >= w.startMs && t < w.endMs).length).toBeLessThanOrEqual(40); }
    expect(LONG_FORM).toMatchObject({ clips: 500, minutes: 60 }); expect(WINDOW_BUDGET).toMatchObject({ chars: 60_000, outputChars: 12_000, maxMs: 720_000, captionsPerCall: 60, clipsPerCall: 40 });
  });
  it('windows are contiguous, cover the timeline, stay within 12 minutes and end on clip or sentence edges', () => {
    const p = vlog(150, 750), total = durationOf(p);
    const clipEdges = new Set<number>(); let at = 0; for (const c of p.clips) { clipEdges.add(at); at += c.outMs - c.inMs; }
    const sentenceEdges = new Set(sentences(p).map((s) => s.startMs));
    for (const id of ROLE_IDS) {
      const w = planRole(id, p, { shareText: true });
      expect(w[0]!.startMs).toBe(0); expect(w.at(-1)!.endMs).toBe(total);
      for (const [i, x] of w.entries()) {
        expect(x).toMatchObject({ index: i + 1, of: w.length });
        if (i) expect(x.startMs).toBe(w[i - 1]!.endMs);
        if (w.length > 1) expect(x.endMs - x.startMs).toBeLessThanOrEqual(WINDOW_BUDGET.maxMs);
        const edge = clipEdges.has(x.startMs) || (!['audio', 'color'].includes(id) && sentenceEdges.has(x.startMs));
        expect(edge, `${id} window ${i + 1} starts at ${x.startMs}`).toBe(true);
      }
      expect(planRole(id, p, { shareText: true })).toEqual(w); // deterministic
    }
  });
  it('one long take: split at sentence starts when it has captions, at the 12-minute marks when it has none and is too large', () => {
    const one = vlog(1, 484, 1_440_000);
    const w = planRole('cut', one, { shareText: true });
    expect(w.length).toBe(3);
    const starts = new Set(sentences(one).map((s) => s.startMs));
    for (const x of w.slice(1)) expect(starts.has(x.startMs)).toBe(true);
    expect(planRole('cut', vlog(1, 0, 1_440_000), { shareText: true })).toHaveLength(1); // little evidence: one call for 24 minutes
    const plain = planWindows(vlog(1, 0, 3_600_000), { kinds: ['silence', 'scene', 'captions'], clipAtomic: false, captionIds: false, shareText: true });
    expect(plain).toHaveLength(1);
    // Force the split with a dense caption load in the first half only: the empty second half is cut at 12-minute marks.
    const half = vlog(1, 0, 3_600_000);
    for (let n = 0; n < 1200; n++) half.captions.push({ id: `x${n}`, clipId: half.clips[0]!.id, startMs: n * 1000, endMs: n * 1000 + 900, text: '가나다라마바사아자차카타파하 가나다라마바사.' });
    const marks = planRole('cut', half, { shareText: true });
    expect(marks.length).toBeGreaterThan(3);
    for (const x of marks) expect(x.endMs - x.startMs).toBeLessThanOrEqual(WINDOW_BUDGET.maxMs);
    expect(marks.at(-1)!.endMs).toBe(3_600_000);
  });
  it('sentences merge caption lines until a full stop, a gap or a clip edge', () => {
    const p: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'a', assetId: 'A', inMs: 0, outMs: 10_000 }, { id: 'b', assetId: 'A', inMs: 10_000, outMs: 20_000 }], captions: [
      { id: '1', clipId: 'a', startMs: 0, endMs: 1000, text: '오늘은' }, { id: '2', clipId: 'a', startMs: 1100, endMs: 2000, text: '바다에 왔습니다.' },
      { id: '3', clipId: 'a', startMs: 2100, endMs: 3000, text: '바람이' }, { id: '4', clipId: 'a', startMs: 5000, endMs: 6000, text: '많이 붑니다' },
      { id: '5', clipId: 'b', startMs: 10_100, endMs: 11_000, text: '다음 장면' },
    ] };
    expect(sentences(p)).toEqual([
      { clipId: 'a', startMs: 0, endMs: 2000, text: '오늘은 바다에 왔습니다.', lines: 2 }, { clipId: 'a', startMs: 2100, endMs: 3000, text: '바람이', lines: 1 },
      { clipId: 'a', startMs: 5000, endMs: 6000, text: '많이 붑니다', lines: 1 }, { clipId: 'b', startMs: 10_100, endMs: 11_000, text: '다음 장면', lines: 1 },
    ]);
  });
});

describe('windowed runs with a fake provider', () => {
  it('three windows: one call each, in order, every caption shown exactly once, merged result equals one batch on the base', async () => {
    const p = vlog(150, 750), ids = idMap(p), before = structuredClone(p);
    expect(planRole('caption', p, { shareText: true })).toHaveLength(3);
    const expected: unknown[] = [];
    const { out, sent, calls } = await runWith('caption', p, (data) => {
      // Fix the first and delete the last caption of whatever window is shown.
      const first = data.captions[0], last = data.captions.at(-1);
      expected.push({ op: 'edit_caption', caption_id: ids.cap(first.caption_id), text: `고침 ${data.window.index}` }, { op: 'delete_captions', caption_ids: [ids.cap(last.caption_id)] });
      return { summary: `구간 ${data.window.index} 정리`, commands: [{ op: 'edit_caption', caption_id: first.caption_id, text: `고침 ${data.window.index}`, start_ms: null, end_ms: null }, { op: 'delete_captions', caption_ids: [last.caption_id] }] };
    });
    expect(sent.map((s) => s.data.window)).toEqual(planRole('caption', p, { shareText: true }).map((w) => ({ index: w.index, of: 3, startMs: w.startMs, endMs: w.endMs })));
    expect(calls).toEqual([{ planned: 3, done: 0 }, { planned: 3, done: 1 }, { planned: 3, done: 2 }, { planned: 3, done: 3 }]);
    // Aliases are numbered over the whole project and each caption is in exactly one window.
    const shown = sent.flatMap((s) => s.data.captions.map((c: any) => c.caption_id));
    expect(shown).toEqual(Array.from({ length: 750 }, (_, i) => `cap${i + 1}`));
    expect(sent[2]!.data.captions.at(-1).text).toContain('750번째'); // the end of a long video is visible
    for (const s of sent) { expect(s.prompt).toContain('## Window'); expect(JSON.stringify(s.data).length).toBeLessThan(WINDOW_BUDGET.chars * 1.2); }
    const one = applyCommands(p, expected, { assets: {} });
    expect(one.ok).toBe(true);
    expect(out.project).toEqual(one.ok && one.project);
    expect(out.batches).toHaveLength(3); expect(out.notes).toEqual([]); expect(out.said).toBe('구간 1 정리 구간 2 정리 구간 3 정리');
    expect(p).toEqual(before); // the submitted project is never mutated
  });
  it('re-addressing: a later window answers in base time and lands on the right footage after an earlier window shortened the timeline', { timeout: 180_000 }, async () => {
    const p = vlog(1, 484, 1_440_000); // one 24-minute take; source ms = base sequence ms
    const [w1, w2, w3] = planRole('cut', p, { shareText: true });
    const file = join(scratch, 'take.mkv');
    const { out, sent } = await runWith('cut', p, (data) => {
      const s = data.window.startMs;
      if (data.window.index === 1) return { summary: '앞을 줄임', commands: [{ op: 'ripple_delete', start_ms: 60_000, end_ms: 120_000 }] };
      // Window 2 uses the times it was shown (the timeline before window 1 removed a minute).
      if (data.window.index === 2) return { summary: '가운데를 줄임', commands: [{ op: 'ripple_delete', start_ms: s + 10_000, end_ms: s + 20_000 }, { op: 'split_clip', at_ms: s + 30_000 - 10_000 }] };
      return { summary: '끝을 줄임', commands: [{ op: 'ripple_trim', edge: 'end', at_ms: 1_430_000 }] };
    }, { sources: fakeSources(p, file) });
    expect(sent).toHaveLength(3);
    // Exactly the three source ranges are gone, wherever the pieces now sit on the timeline.
    expect(footage(out.project, 0, durationOf(out.project))).toBe(JSON.stringify([
      [SECRET.asset, 0, 60_000], [SECRET.asset, 120_000, w2!.startMs + 10_000], [SECRET.asset, w2!.startMs + 20_000, 1_430_000],
    ]));
    expect(durationOf(out.project)).toBe(1_440_000 - 60_000 - 10_000 - 10_000);
    // The split of window 2 is at base w2+30 s: 60 s earlier from window 1, 10 s earlier from its own delete (which the model accounted for).
    const starts: number[] = []; let at = 0; for (const c of out.project.clips) { starts.push(at); at += c.outMs - c.inMs; }
    expect(starts).toContain(w2!.startMs + 30_000 - 10_000 - 60_000);
    expect(out.project.clips.find((c) => c.inMs === w2!.startMs + 30_000)).toBeTruthy();
    expect(validateEditorProjectShape(out.project)).toBe(true);
    // Captions kept their text and stayed with their footage.
    expect(out.project.captions.length).toBeLessThan(484); expect(out.project.captions.at(-1)!.text).toContain('484번째');
    // Evidence: long form shows merged sentences, the last one included (it used to be cut off after about 20 minutes).
    expect(sent[0]!.data.captions).toBeUndefined();
    expect(sent[2]!.data.speech.at(-1).text).toContain('484번째');
    expect(sent.flatMap((s) => s.data.speech).length).toBe(sentences(p).length);
    expect(sent[1]!.data.clips[0]).toMatchObject({ clip_id: 'c1', partial: true });
    expect(w3!.endMs).toBe(1_440_000); expect(w1!.startMs).toBe(0);
    // Reordering is not offered in a windowed run.
    expect(sent[0]!.prompt).not.toContain('- move_clip ('); expect(sent[0]!.prompt).toContain('- ripple_delete (');
  });
  it('a cut over the window edge is clamped and reported; a window that reaches outside is refused while the others stand', { timeout: 180_000 }, async () => {
    const p = vlog(1, 484, 1_440_000), [w1, w2] = planRole('cut', p, { shareText: true });
    const { out } = await runWith('cut', p, (data) => {
      if (data.window.index === 1) return { summary: '경계를 넘음', commands: [{ op: 'ripple_delete', start_ms: w1!.endMs - 5000, end_ms: w1!.endMs + 5000 }, { op: 'split_clip', at_ms: w1!.endMs + 60_000 }] };
      if (data.window.index === 2) return { summary: '클립 통째로', commands: [{ op: 'delete_clips', clip_ids: ['c1'] }] }; // c1 is partial here
      return { summary: '없음', commands: [] };
    }, { sources: fakeSources(p, join(scratch, 'take.mkv')) });
    expect(footage(out.project, 0, durationOf(out.project))).toBe(JSON.stringify([[SECRET.asset, 0, w1!.endMs - 5000], [SECRET.asset, w1!.endMs, 1_440_000]]));
    expect(out.notes.filter((n) => n.startsWith('구간 1/3')).join('|')).toMatch(/삭제를 구간 경계.+맞췄습니다.+분할은 이 구간 밖이라 뺐습니다/);
    expect(out.notes.find((n) => n.startsWith('구간 2/3'))).toContain('[outside_window]');
    expect(out.batches).toHaveLength(2); expect(out.calls).toEqual({ planned: 3, done: 3 });
    expect(w2!.startMs).toBe(w1!.endMs);
    // Every window failing fails the role with the first error; a provider failure after a good window keeps that window.
    await expect(runWith('cut', p, () => ({ summary: 'x', commands: [{ op: 'delete_clips', clip_ids: ['c1'] }] }), { sources: fakeSources(p, join(scratch, 'take.mkv')) })).rejects.toBeInstanceOf(AssistError);
    const partial = await runWith('caption', vlog(150, 750), (_d, n) => (n === 2 ? Error('provider down') : { summary: '없음', commands: [] }));
    expect(partial.out.calls).toEqual({ planned: 3, done: 2 }); expect(partial.sent).toHaveLength(2); // a failed call still counts: it was spent
    expect(partial.out.failed).toMatchObject([{ index: 2, of: 3 }]);
    expect(partial.out.notes.join()).toContain('구간 2/3부터 구독 호출이 실패해 멈췄습니다');
    await expect(runWith('caption', vlog(150, 750), () => Error('provider down'))).rejects.toThrow('provider down');
  });
  it('addressing is a pure shift by the duration change, and a window may only change its own span', () => {
    const base = vlog(4, 0, 10_000), ctx = { assets: { [SECRET.asset]: { durationMs: 86_400_000 } } };
    const w = { index: 2, of: 2, startMs: 20_000, endMs: 40_000 };
    const cut = applyCommands(base, [{ op: 'ripple_delete', start_ms: 2000, end_ms: 5000 }], ctx); // an earlier window removed 3 s
    if (!cut.ok) throw Error(cut.error.hint);
    const a = addressCommands(cut.project, [{ op: 'ripple_delete', start_ms: 25_000, end_ms: 27_000 }, { op: 'ripple_trim', edge: 'start', at_ms: 31_000 }, { op: 'add_caption', start_ms: 35_000, end_ms: 36_000, text: 'x' }], { window: w, baseDurationMs: 40_000, clampGraphics: false, ctx });
    expect(a.commands).toEqual([{ op: 'ripple_delete', start_ms: 22_000, end_ms: 24_000 }, { op: 'ripple_delete', start_ms: 25_000, end_ms: 28_000 }, { op: 'add_caption', start_ms: 32_000, end_ms: 33_000, text: 'x' }]);
    expect(a.notes).toEqual([]);
    expect(addressCommands(cut.project, [{ op: 'move_clip', clip_id: base.clips[3]!.id, to_index: 0 }], { window: w, baseDurationMs: 40_000, clampGraphics: false, ctx }).fail).toMatchObject({ code: 'not_in_window' });
    const done = applyCommands(cut.project, a.commands.slice(0, 2), ctx); if (!done.ok) throw Error(done.error.hint);
    expect(onlyInsideWindow(cut.project, done.project, w, 40_000)).toBe(true);
    const outside = applyCommands(cut.project, [{ op: 'ripple_delete', start_ms: 1000, end_ms: 1500 }], ctx); if (!outside.ok) throw Error(outside.error.hint);
    expect(onlyInsideWindow(cut.project, outside.project, w, 40_000)).toBe(false);
    // A single call is not shifted or clamped.
    expect(addressCommands(cut.project, [{ op: 'ripple_delete', start_ms: 25_000, end_ms: 27_000 }], { window: null, baseDurationMs: 40_000, clampGraphics: false, ctx }).commands).toEqual([{ op: 'ripple_delete', start_ms: 25_000, end_ms: 27_000 }]);
  });
  it('privacy in long form: no title, file name, asset id or real id in any window; caption words only with shareText', async () => {
    const p = vlog();
    for (const id of ROLE_IDS.filter((x) => !role(x).evidence.includes('scene'))) {
      const open = await runWith(id, p, () => ({ summary: '없음', commands: [] }), { shareText: true });
      for (const s of open.sent) for (const secret of [SECRET.title, SECRET.file, SECRET.asset, SECRET.clip, SECRET.caption, '/nonexistent']) expect(s.prompt, `${id} ${secret}`).not.toContain(secret);
      expect(open.sent.some((s) => s.prompt.includes(SECRET.word))).toBe(role(id).evidence.includes('captions'));
      if (id === 'translate') continue; // cannot run without the words (refused at the route)
      const closed = await runWith(id, p, () => ({ summary: '없음', commands: [] }), { shareText: false });
      for (const s of closed.sent) { expect(s.prompt, id).not.toContain(SECRET.word); for (const secret of [SECRET.title, SECRET.file, SECRET.asset, SECRET.clip, SECRET.caption]) expect(s.prompt).not.toContain(secret); }
    }
  });
});

describe('roles: audio fx, colour, translate, motion style (fake provider)', () => {
  it('audio: measured spectrum is evidence; gain, fx, master apply; similar clips are one group row and one command', async () => {
    const p = vlog();
    const { out, sent } = await runWith('audio', p, (data) => ({ summary: '바람 소리를 줄이고 음량을 맞췄습니다', commands: data.window.index === 2 ? [
      { op: 'set_audio', clip_id: 'c104', gain_db: 2.5, muted: null, fade_in_ms: null, fade_out_ms: 300, clean: null },
      { op: 'set_audio_fx', clip_id: 'c104', preset: null, hpf_hz: 100, low_shelf_db: null, presence_db: 2, air_db: null, de_ess: 0.4, denoise: 0.3, gate_db: null, comp: true, comp_threshold_db: -18, comp_ratio: 3, comp_attack_ms: null, comp_release_ms: null, comp_makeup_db: null, clear: null },
      { op: 'set_master', limiter_db: -1, width_pct: null, clear: null },
    ] : [
      // One command for a group: gain to every clip, fade-in to its first, fade-out to its last.
      { op: 'set_audio', clip_id: 'grp1', gain_db: 3, muted: null, fade_in_ms: 200, fade_out_ms: 400, clean: null },
      { op: 'set_audio_fx', clip_id: 'grp1', hpf_hz: 90 },
    ] }), { shareText: false });
    expect(sent).toHaveLength(2);
    // Loudness in the fake goes -20, -21, -22, -23, -24, -20...: the first two are within 1 LU of the first, the third is not.
    const rows = sent[0]!.data.clips;
    expect(rows[0]).toMatchObject({ clip_id: 'grp1', clips: ['c1', 'c2'], clipCount: 2, startMs: 0, endMs: 27_692, shortestClipMs: 13_846, integratedLufs: -20.5, noiseFloorDb: -47.3, fx: null });
    expect(rows[0].sourceInMs).toBeUndefined(); expect(rows[0].silence).toHaveLength(2);
    expect(rows[1]).toMatchObject({ clip_id: 'grp3', clips: ['c3', 'c4'] }); expect(rows[2]).toMatchObject({ clip_id: 'c5', integratedLufs: -24 });
    expect(sent[0]!.data.clipGroups).toBeGreaterThan(10); expect(rows.length).toBeLessThan(52 * 0.7);
    expect(sent[0]!.prompt).toContain('## Clip groups');
    const last = sent[1]!.data.clips.at(-1);
    // A clip inside a group can still be addressed on its own (c104 below).
    expect(last).toMatchObject({ clip_id: 'grp103', clips: ['c103', 'c104'], integratedLufs: -22.5, truePeakDb: -3, noiseFloorDb: -47.3, rumbleRatioDb: -8.4, sibilanceRatioDb: -10.2, spectralTiltDb: -33.1, fx: null });
    expect(sent[0]!.data.master).toEqual({ limiter_db: null, width_pct: 100 });
    expect(sent[0]!.prompt).toContain('- set_audio_fx ('); expect(sent[0]!.prompt).toContain('- set_master ('); expect(sent[0]!.prompt).not.toContain('- add_music (');
    expect(sent[0]!.prompt).toContain('high-pass-filter (high-pass filter / 하이패스) (guidance)');
    expect(sent[0]!.prompt).toContain('YouTube publishes no official loudness target');
    expect(out.project.clips.slice(0, 3).map((c) => c.audio)).toEqual([{ gainDb: 3, fadeInMs: 200, fx: { hpfHz: 90 } }, { gainDb: 3, fadeOutMs: 400, fx: { hpfHz: 90 } }, undefined]);
    expect(out.batches[0]!.commands).toHaveLength(4); // two commands, expanded over two clips
    const clip = out.project.clips[103]!;
    expect(clip.audio).toMatchObject({ gainDb: 2.5, fadeOutMs: 300, fx: { hpfHz: 100, presenceDb: 2, deEss: 0.4, denoise: 0.3, comp: { thresholdDb: -18, ratio: 3 } } });
    expect(out.project.master).toEqual({ limiterDb: -1 });
    for (const s of sent) for (const secret of [SECRET.clip, SECRET.asset]) expect(s.prompt).not.toContain(secret);
    // Existing fx are shown in command field names; clips whose settings differ are not grouped together.
    const again = await runWith('audio', out.project, () => ({ summary: '없음', commands: [] }), { shareText: false });
    expect(again.sent[1]!.data.clips.at(-1).fx).toMatchObject({ hpf_hz: 100, de_ess: 0.4, comp: true, comp_threshold_db: -18 });
    expect(again.sent[0]!.data.clips.slice(0, 2).map((c: any) => c.clip_id)).toEqual(['c1', 'c2']); // c1 has a fade-in, c2 a fade-out
    // A fade alone on a group touches only its ends; an unknown group or a group on a foreign op is refused.
    const ends = await runWith('audio', p, (data) => ({ summary: '끝만', commands: data.window.index === 1 ? [{ op: 'set_audio', clip_id: 'grp1', fade_out_ms: 250 }] : [] }), { shareText: false });
    expect(ends.out.project.clips.slice(0, 2).map((c) => c.audio)).toEqual([undefined, { fadeOutMs: 250 }]); expect(ends.out.batches[0]!.commands).toHaveLength(1);
    await expect(runWith('audio', vlog(3, 0), () => ({ summary: 'x', commands: [{ op: 'set_audio', clip_id: 'grp9', gain_db: 1 }] }), { shareText: false })).rejects.toThrow(/\[unknown_id\]/);
    for (const bad of [{ op: 'add_music', asset_id: 'a1', start_ms: 0 }, { op: 'set_grade', clip_id: 'c1', exposure: 1 }, { op: 'set_sequence', loudness_lufs: -14 }])
      await expect(runWith('audio', vlog(3, 0), () => ({ summary: 'x', commands: [bad] }), { shareText: false })).rejects.toThrow(/\[op_not_allowed\]/);
  });
  it('color: 104 near-identical clips are three calls of at most 40 clips, one group row each, expanded to a set_grade per clip', async () => {
    const p = vlog(104, 0);
    const { out, sent } = await runWith('color', p, (data) => ({ summary: '밝게', commands: [{ op: 'set_grade', clip_id: data.clips[0].clip_id, exposure: 0.5, contrast: null, saturation: null, temperature: 12, tint: null, lift: null }, ...(data.window.index === 3 ? [{ op: 'set_video_fade', clip_id: data.clips[0].clip_id, fade_in_ms: null, fade_out_ms: 600 }] : [])] }), { shareText: false });
    expect(sent).toHaveLength(3);
    expect(sent.map((s) => s.data.clips.length)).toEqual([1, 1, 1]); // the fake measures every clip alike
    expect(sent.map((s) => s.data.clips[0].clipCount)).toEqual([40, 40, 24]);
    expect(sent[1]!.data.clips[0]).toMatchObject({ clip_id: 'grp41', lumaMean: 0.231, castWarm: -0.083, grade: null });
    expect(out.project.clips.every((c) => c.grade?.exposure === 0.5 && c.grade?.temperature === 12)).toBe(true);
    expect(out.project.clips.filter((c) => c.videoFade).map((c) => [c.id, c.videoFade])).toEqual([[`${SECRET.clip}103`, { outMs: 600 }]]); // fade-out on the last clip of the group only
    expect(out.batches.map((b) => b.commands.length)).toEqual([40, 40, 25]); expect(out.failed).toEqual([]);
    // A clip that measures differently stands alone and splits the run.
    const odd = analysis(); const base = odd.color!;
    odd.color = async (q, s) => (await base(q, s)).map((m, i) => (i === 5 ? { ...m, lumaMean: 0.6 } : m));
    const brief: DirectorBrief = { project: p, instruction: 'x', provider: 'fake', shareFrames: false, shareText: false, consent: true };
    const seen: any[] = [];
    await runRoleWindows({ role: 'color', brief, sources: fakeSources(p), dir: tmpdir(), signal: new AbortController().signal, analysis: odd, stage: () => {}, run: async (req) => { seen.push(JSON.parse(req.prompt.slice(req.prompt.lastIndexOf('USER BRIEF AND MEASUREMENTS (JSON data):\n\n') + 41))); return { plan: { summary: '없음', commands: [] }, engine: 'f' }; } });
    expect(seen[0].clips.map((c: any) => [c.clip_id, c.clipCount ?? 1])).toEqual([['grp1', 5], ['c6', 1], ['grp7', 34]]);
  });
  it('color: picture statistics are evidence; grade, look and fade apply; nothing else is allowed', async () => {
    const p = vlog(3, 0);
    const { out, sent } = await runWith('color', p, () => ({ summary: '어둡고 푸른 화면을 바로잡았습니다', commands: [
      { op: 'set_grade', clip_id: 'c1', exposure: 0.5, contrast: 10, saturation: null, temperature: 15, tint: null, lift: null },
      { op: 'set_look', clip_id: 'c2', look: 'warm-film' },
      { op: 'set_video_fade', clip_id: 'c3', fade_in_ms: null, fade_out_ms: 600 },
    ] }), { shareText: false, shareFrames: true });
    expect(sent[0]!.images).toEqual([]); // by numbers: never a still
    expect(sent[0]!.data.clips[0]).toMatchObject({ clip_id: 'c1', lumaMean: 0.231, lumaContrast: 0.101, castWarm: -0.083, castGreen: 0.012, saturationMean: 0.21, clippedWhite: 0, grade: null, look: null, videoFade: { fade_in_ms: 0, fade_out_ms: 0 } });
    expect(sent[0]!.prompt).toContain('You are the color specialist'); expect(sent[0]!.prompt).toContain('- set_grade ('); expect(sent[0]!.prompt).toContain('white-balance (');
    expect(out.project.clips.map((c) => [c.grade, c.look, c.videoFade])).toEqual([[{ exposure: 0.5, contrast: 10, temperature: 15 }, undefined, undefined], [undefined, 'warm-film', undefined], [undefined, undefined, { outMs: 600 }]]);
    for (const bad of [{ op: 'set_audio', clip_id: 'c1', muted: true }, { op: 'set_transform', clip_id: 'c1', zoom: 1.2, x: 0.5, y: 0.5 }, { op: 'ripple_delete', start_ms: 0, end_ms: 500 }])
      await expect(runWith('color', p, () => ({ summary: 'x', commands: [bad] }), { shareText: false })).rejects.toThrow(/\[op_not_allowed\]/);
    await expect(runWith('color', p, () => ({ summary: 'x', commands: [{ op: 'set_look', clip_id: 'c1', look: 'no-such-look' }] }), { shareText: false })).rejects.toBeInstanceOf(AssistError);
  });
  it('translate: one set_translations per language keeps ids and originals; other languages, ids and commands are refused', async () => {
    const p = vlog(2, 6), ids = idMap(p), before = structuredClone(p.captions);
    const { out, sent } = await runWith('translate', p, (data) => ({ summary: '영어와 일본어로 옮겼습니다', commands: data.targetLanguages.map((lang: string) => ({ op: 'set_translations', lang, entries: data.captions.map((c: any) => ({ caption_id: c.caption_id, text: `${lang}:${c.caption_id}` })) })) }), { languages: ['en', 'ja'] });
    expect(sent[0]!.data.targetLanguages).toEqual(['en', 'ja']); expect(sent[0]!.data.clips).toBeUndefined();
    expect(sent[0]!.data.captions[0]).toEqual({ caption_id: 'cap1', startMs: 300, endMs: 2300, text: p.captions[0]!.text });
    expect(sent[0]!.prompt).toContain('Translate into: en (English), ja (Japanese)'); expect(sent[0]!.prompt).toContain('- set_translations (');
    for (const op of ['edit_caption', 'add_caption', 'delete_captions', 'set_caption_lang', 'set_caption_style']) expect(sent[0]!.prompt).not.toContain(`- ${op} (`);
    expect(out.project.captions).toEqual(before); // originals, timing and ids untouched
    expect(out.project.translations).toEqual({ en: Object.fromEntries(before.map((c, i) => [c.id, `en:cap${i + 1}`])), ja: Object.fromEntries(before.map((c, i) => [c.id, `ja:cap${i + 1}`])) });
    expect(out.project.captionLang).toBeUndefined();
    expect(sequenceCaptions(out.project, 'en')[0]).toMatchObject({ id: ids.cap('cap1'), text: 'en:cap1' });
    const refuse = (commands: unknown[], languages = ['en' as const]) => runWith('translate', p, () => ({ summary: 'x', commands }), { languages });
    await expect(refuse([{ op: 'set_translations', lang: 'fr', entries: [{ caption_id: 'cap1', text: 'Bonjour' }] }])).rejects.toThrow(/\[lang_not_requested\]/);
    await expect(refuse([{ op: 'set_translations', lang: 'en', entries: [{ caption_id: ids.cap('cap1'), text: 'real id' }] }])).rejects.toThrow(/\[unknown_id\]/);
    await expect(refuse([{ op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap99', text: 'x' }] }])).rejects.toThrow(/\[unknown_id\]/);
    for (const bad of [{ op: 'edit_caption', caption_id: 'cap1', text: 'Hello' }, { op: 'set_caption_lang', lang: 'en' }, { op: 'delete_captions', caption_ids: ['cap1'] }]) await expect(refuse([bad])).rejects.toThrow(/\[op_not_allowed\]/);
    // Long form: the vlog in English is nine calls of at most 60 captions and every caption gets its entry under its own id.
    const long = await runWith('translate', vlog(), (data) => ({ summary: '옮김', commands: [{ op: 'set_translations', lang: 'en', entries: data.captions.map((c: any) => ({ caption_id: c.caption_id, text: `EN ${c.caption_id}` })) }] }), { languages: ['en'] });
    expect(long.sent).toHaveLength(9); for (const x of long.sent) expect(x.data.captions.length).toBeLessThanOrEqual(60); expect(Object.keys(long.out.project.translations!.en!)).toHaveLength(484);
    expect(long.out.project.translations!.en![`${SECRET.caption}484`]).toBe('EN cap484');
  });
  it('motion: follows project.style (kinds, look, density), keeps each graphic inside one clip and reports clamps', { timeout: 180_000 }, async () => {
    const p = { ...vlog(2, 4, 10_000), style: { graphics: ['title', 'chapter', 'lower-third'], graphicStyle: 'box', density: 'rich', edit: ['jump-cut', 'no-such-term'] } } as EditorProject;
    expect(validateEditorProjectShape(p)).toBe(true);
    expect(motionStyle(p, 20_000)).toEqual({ allowed: ['title', 'lower-third', 'chapter'], look: 'box', density: 'rich', edit: ['jump-cut', 'no-such-term'], remaining: 32, target: 1 });
    expect(motionStyle({ ...p, style: { density: 'normal' } } as EditorProject, 600_000).target).toBe(10);
    const { out, sent } = await runWith('motion', p, () => ({ summary: '타이틀과 챕터를 넣었습니다', commands: [
      { op: 'add_graphic', kind: 'title', start_ms: 500, end_ms: 2500, text: '바다', style: null, font: null },
      { op: 'add_graphic', kind: 'chapter', start_ms: 8500, end_ms: 13_000, text: '1. 도착', style: 'clean', font: null }, // crosses the cut at 10 s: 1.5 s + 3 s
      { op: 'add_graphic', kind: 'lower-third', start_ms: 9700, end_ms: 10_300, text: '짧음', style: null, font: null }, // 300 ms on each side of the cut: too little left
    ] }), { shareText: false, sources: fakeSources(p, join(scratch, 'take.mkv')) });
    const prompt = sent[0]!.prompt;
    expect(prompt).toContain('Only these graphic kinds may be added: title, lower-third, chapter.'); expect(prompt).toContain('The project look is box');
    expect(prompt).toContain('Density is rich: aim for about 1 graphic');
    expect(prompt).toContain('\n- title: '); expect(prompt).not.toContain('\n- hook: '); expect(prompt).not.toContain('\n- cta: ');
    expect(prompt).toContain('- jump-cut (jump cut / 점프 컷) (guidance)'); expect(prompt).not.toContain('no-such-term (');
    expect(out.project.graphics!.map((g) => [g.kind, g.style, g.clipId, g.startMs, g.endMs])).toEqual([
      ['title', 'box', `${SECRET.clip}0`, 500, 2500], ['chapter', 'clean', `${SECRET.clip}1`, 10_000, 13_000],
    ]);
    expect(out.notes).toHaveLength(2);
    expect(out.notes[0]).toContain('그래픽을 한 클립 안(10.0초~13.0초)으로 줄였습니다'); expect(out.notes[1]).toContain('뺐습니다');
    // A kind the profile switched off fails the reply; no profile = every kind, no forced look.
    await expect(runWith('motion', p, () => ({ summary: 'x', commands: [{ op: 'add_graphic', kind: 'hook', start_ms: 0, end_ms: 2000, text: 'A' }] }), { shareText: false, sources: fakeSources(p, join(scratch, 'take.mkv')) })).rejects.toThrow(/\[kind_not_allowed\]/);
    const free = vlog(2, 4, 10_000);
    const open = await runWith('motion', free, () => ({ summary: '훅', commands: [{ op: 'add_graphic', kind: 'hook', start_ms: 0, end_ms: 2000, text: 'A' }] }), { shareText: false, sources: fakeSources(free, join(scratch, 'take.mkv')) });
    expect(open.out.project.graphics![0]).toMatchObject({ kind: 'hook' }); expect(open.out.project.graphics![0]!.style).toBeUndefined();
    expect(open.sent[0]!.prompt).not.toContain('Density is');
    // An empty allow-list offers no template and refuses every kind.
    const none = { ...free, style: { graphics: [] } } as EditorProject;
    const shut = await runWith('motion', none, () => ({ summary: '없음', commands: [] }), { shareText: false, sources: fakeSources(none, join(scratch, 'take.mkv')) });
    expect(shut.sent[0]!.prompt).toContain('allows NO graphic kinds');
  });
  it('glossary: checked-in JSON, unique ids, unverified rows marked as guidance, every role list resolves', () => {
    const g = glossary();
    expect(g.terms.length).toBeGreaterThan(100); expect(new Set(g.terms.map((t) => t.id)).size).toBe(g.terms.length);
    expect(g.terms.filter((t) => t.verified).map((t) => t.id).sort()).toEqual(['loudness-norm', 'lufs-types', 'shorts-format', 'shorts-length']); // primary sources only
    for (const id of ROLE_IDS) { for (const term of ROLE_GLOSSARY[id]) expect(g.terms.some((t) => t.id === term), `${id}: ${term}`).toBe(true); expect(glossaryLines(id).join('\n').length).toBeLessThan(6000); }
    const audio = glossaryLines('audio').join('\n');
    expect(audio).toContain('- loudness-norm (loudness normalisation / 라우드니스 정규화):'); expect(audio).toContain('- compressor (compressor / 컴프레서) (guidance):'); expect(audio).toContain('- limiter-true-peak (limiter / true peak / 리미터/트루 피크) (guidance):');
    expect(audio).toContain('Symptom -> tool -> starting value (guidance):');
    for (const id of ROLE_IDS) expect(glossaryLines(id).join('\n')).not.toMatch(/—/);
  });
});

describe('real-run failures reproduced with a fake provider', () => {
  const overflow = () => Object.assign(new Error('편집 엔진의 출력이 허용 크기를 넘어 중단했습니다.'), { name: 'DirectorProviderError', code: 'director_provider_output_limit' });
  const translateAll = (data: any) => ({ summary: '옮김', commands: [{ op: 'set_translations', lang: 'en', entries: data.captions.map((c: any) => ({ caption_id: c.caption_id, text: `EN ${c.caption_id}` })) }] });
  it('an oversized reply is retried once as two half windows; a half that overflows again fails only its window', async () => {
    const p = vlog();
    // Every call with more than 40 captions overflows, as the real CLI did with 240.
    const big = await runWith('translate', p, (data) => (data.captions.length > 40 ? overflow() : translateAll(data)), { languages: ['en'] });
    expect(big.out.failed).toEqual([]); expect(Object.keys(big.out.project.translations!.en!)).toHaveLength(484);
    const first = big.sent.filter((s) => s.data.captions.length > 40).length, halves = big.sent.length - (9 - first) - first;
    expect(first).toBeGreaterThanOrEqual(8); expect(halves).toBe(first * 2);
    expect(big.calls.at(-1)).toEqual({ planned: 9 + first * 2, done: 9 + first * 2 }); // the UI sees the added calls
    expect(big.out.notes.filter((n) => n.includes('반으로 나눠 다시 실행했습니다'))).toHaveLength(first);
    for (const s of big.sent) expect(s.data.captions.length).toBeLessThanOrEqual(60);
    // No third attempt: a half that still overflows is left out and the role is partial.
    let n3 = 0;
    const stuck = await runWith('translate', p, (data) => (data.window.index === 3 ? (n3++, overflow()) : translateAll(data)), { languages: ['en'] });
    expect(n3).toBe(3); // the window, then its two halves
    expect(stuck.out.failed.map((f) => [f.index, f.code])).toEqual([[3, 'director_provider_output_limit'], [3, 'director_provider_output_limit']]);
    expect(Object.keys(stuck.out.project.translations!.en!).length).toBeGreaterThan(400); expect(stuck.out.project.translations!.en![`${SECRET.caption}484`]).toBe('EN cap484');
    expect(stuck.out.calls).toEqual({ planned: 11, done: 11 });
    // halveWindow splits on an allowed edge and keeps the window number.
    const w = planRole('translate', p, { shareText: true, languages: ['en'] })[2]!;
    const [a, b] = halveWindow(p, { kinds: ['captions'], clipAtomic: false, captionIds: true, languages: 1, shareText: true, answers: 'translate' }, w)!;
    expect([a.startMs, a.endMs === b.startMs, b.endMs, a.index, b.index, a.of]).toEqual([w.startMs, true, w.endMs, 3, 3, 9]);
    expect(halveWindow(vlog(1, 0, 60_000), { kinds: ['color'], clipAtomic: true, captionIds: false, shareText: false, answers: 'color' }, { index: 1, of: 1, startMs: 0, endMs: 60_000 })).toBeNull();
  });
  it('a slow call hits its own deadline and only that window is lost; the other windows survive', async () => {
    const p = vlog(104, 0);
    const slow = await runWith('color', p, (data, _n, signal) => (data.window.index === 2
      ? new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('killed')), { once: true }))
      : { summary: '밝게', commands: [{ op: 'set_grade', clip_id: data.clips[0].clip_id, exposure: 0.3 }] }), { shareText: false, callMs: 150 });
    expect(slow.out.failed).toMatchObject([{ index: 2, of: 3, code: 'call_timeout' }]);
    expect(slow.out.calls).toEqual({ planned: 3, done: 3 }); expect(slow.sent).toHaveLength(3); // window 3 still ran
    expect(slow.out.project.clips.map((c) => c.grade?.exposure ?? 0)).toEqual([...Array(40).fill(0.3), ...Array(40).fill(0), ...Array(24).fill(0.3)]);
    expect(slow.out.notes.join()).toContain('구간 2/3: 실패해 뺐습니다 · 이 호출이 제한 시간 안에');
    // One window only: the timeout fails the role, as before.
    await expect(runWith('color', vlog(3, 0), (_d, _n, signal) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('killed')), { once: true })), { shareText: false, callMs: 60 })).rejects.toMatchObject({ code: 'call_timeout' });
  });
  it('translate asks up to three windows at once behind the shared gate; other roles ask one at a time; results are applied in order', async () => {
    const p = vlog(); let now = 0, peak = 0;
    const tracked = (make: (data: any) => unknown) => async (data: any) => { now++; peak = Math.max(peak, now); await new Promise((r) => setTimeout(r, 25 + (data.window.index % 3) * 10)); now--; return make(data); };
    const t = await runWith('translate', p, tracked(translateAll), { languages: ['en'] });
    expect(peak).toBe(3); expect(t.sent).toHaveLength(9); expect(Object.keys(t.out.project.translations!.en!)).toHaveLength(484);
    expect(Object.keys(t.out.project.translations!.en!)).toEqual(p.captions.map((c) => c.id)); // applied in timeline order whatever order they returned in
    peak = 0;
    await runWith('caption', p, tracked(() => ({ summary: '없음', commands: [] })));
    expect(peak).toBe(1);
    // A gate of two (two crew slots free) holds translate to two.
    peak = 0; let held = 0; const queue: (() => void)[] = [];
    const gate = async <T>(work: () => Promise<T>): Promise<T> => { if (held >= 2) await new Promise<void>((go) => queue.push(go)); else held++; try { return await work(); } finally { const next = queue.shift(); if (next) next(); else held--; } };
    await runWith('translate', p, tracked(translateAll), { languages: ['en'], gate });
    expect(peak).toBe(2);
    // A quota error stops the remaining windows instead of spending them.
    const quota = await runWith('translate', p, (data) => (data.window.index === 4 ? Object.assign(new Error('구독 사용 한도'), { name: 'DirectorProviderError', code: 'director_provider_quota' }) : translateAll(data)), { languages: ['en'] });
    expect(quota.sent.length).toBeLessThan(9); expect(quota.out.failed.at(-1)).toMatchObject({ index: 4, code: 'director_provider_quota' });
    expect(quota.out.project.translations!.en![`${SECRET.caption}1`]).toBe('EN cap1');
  });
  it('group expansion and long batches are pure and exact', () => {
    const groups = new Map([['G', ['a', 'b', 'c']]]);
    expect(expandGroups([{ op: 'set_grade', clip_id: 'G', exposure: 1 }, { op: 'set_grade', clip_id: 'z', exposure: 2 }, { op: 'set_video_fade', clip_id: 'G', fade_in_ms: 100, fade_out_ms: 200 }, { op: 'trim_clip', clip_id: 'G', in_ms: 0, out_ms: 5 }], groups)).toEqual({
      commands: [{ op: 'set_grade', clip_id: 'a', exposure: 1 }, { op: 'set_grade', clip_id: 'b', exposure: 1 }, { op: 'set_grade', clip_id: 'c', exposure: 1 }, { op: 'set_grade', clip_id: 'z', exposure: 2 },
        { op: 'set_video_fade', clip_id: 'a', fade_in_ms: 100 }, { op: 'set_video_fade', clip_id: 'c', fade_out_ms: 200 }, { op: 'trim_clip', clip_id: 'G', in_ms: 0, out_ms: 5 }],
      origin: [0, 0, 0, 1, 2, 2, 3],
    });
    const p = vlog(300, 0, 1000), ctx = { assets: {} };
    const many = p.clips.map((c) => ({ op: 'set_grade', clip_id: c.id, exposure: 0.1 }));
    const all = applyAll(p, many, ctx);
    expect(all.ok && all.project.clips.every((c) => c.grade?.exposure === 0.1) && all.summary.length).toBe(300);
    expect(applyAll(p, [...many.slice(0, 250), { op: 'set_grade', clip_id: 'nope', exposure: 1 }], ctx)).toMatchObject({ ok: false, error: { index: 250, code: 'unknown_clip' } });
    expect(applyAll(p, [], ctx)).toMatchObject({ ok: true, project: p });
  });
});

// ---------------------------------------------------------------------------------------------
const DEMO = fileURLToPath(new URL('../demo/', import.meta.url));
const clean: (() => Promise<void>)[] = [];
afterEach(async () => { for (const f of clean.splice(0).reverse()) await f(); });
let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'cutroom-agents-long-'));
  // A 24-minute picture-only take for the scene samples of the cut and motion roles (1 fps, tiny).
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=64x36:r=1:d=1440', '-c:v', 'mpeg4', '-q:v', '31', join(scratch, 'take.mkv')]);
}, 120_000);
afterAll(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); });

async function server(reply: (data: any, role: string) => unknown = () => ({ summary: '없음', commands: [] })) {
  const root = await mkdtemp(join(tmpdir(), 'cutroom-agents-long-root-'));
  clean.push(() => rm(root, { recursive: true, force: true }));
  const demo = JSON.parse(await readFile(join(DEMO, 'manifest.json'), 'utf8')) as { id: string }[] | { assets: { id: string }[] };
  const row = (Array.isArray(demo) ? demo : demo.assets).find((a) => a.id === 'shore-1')!;
  await mkdir(join(root, 'assets', SECRET.asset), { recursive: true });
  // The 24-minute synthetic take under the demo item's record, so the cut role can sample real frames anywhere.
  await copyFile(join(scratch, 'take.mkv'), join(root, 'assets', SECRET.asset, 'media.mp4'));
  await writeFile(join(root, 'assets', SECRET.asset, 'asset.json'), JSON.stringify({ ...row, id: SECRET.asset, name: SECRET.file, durationMs: 86_400_000 }));
  const app = Fastify(); const prompts: { role: string; prompt: string; data: any }[] = [];
  const a = analysis();
  const run = vi.fn(async (req: { prompt: string }) => {
    const data = JSON.parse(req.prompt.slice(req.prompt.lastIndexOf('USER BRIEF AND MEASUREMENTS (JSON data):\n\n') + 41));
    const roleId = /^You are the (\w+) specialist/.exec(req.prompt)![1]!;
    prompts.push({ role: roleId, prompt: req.prompt, data });
    return { plan: reply(data, roleId), engine: 'fake/engine' };
  });
  const measured = { loudness: vi.fn((_r: string, p: EditorProject, s?: AbortSignal) => a.loudness(p, s!)), silence: vi.fn((_r: string, p: EditorProject, _o?: unknown, s?: AbortSignal) => a.silence(p, s!)), spectrum: vi.fn((_r: string, p: EditorProject, s?: AbortSignal) => a.spectrum!(p, s!)), color: vi.fn((_r: string, p: EditorProject, s?: AbortSignal) => a.color!(p, s!)) };
  const providers = vi.fn(async () => ({ providers: [{ id: 'gjc-openai-codex', available: true, label: 'TEST', detail: 'mock' }, { id: 'claude-code', available: true, label: 'TEST2', detail: 'mock' }], recommended: 'gjc-openai-codex' }));
  const services: DirectorServices = { providers, run, evidence: vi.fn(async () => ({ prompt: 'NO_ROLE', images: [] })), analysis: measured };
  registerEditorDirector(app, root, services);
  clean.push(() => app.close());
  const wait = async <T extends { status: string }>(url: string) => { for (let i = 0; i < 16_000; i++) { const j = (await app.inject({ method: 'GET', url })).json<T>(); if (!['running', 'queued', 'analyzing', 'planning'].includes(j.status)) return j; await new Promise((r) => setTimeout(r, 10)); } throw Error('fake never finished'); };
  return { app, root, run, prompts, measured, providers, wait };
}
const crewBody = (roles: RoleId[], o: Record<string, unknown> = {}) => ({ project: vlog(), roles, instruction: '전체를 다듬어줘', shareFrames: false, shareText: true, consent: true, ...o });

describe('routes: plan, role job and crew on the 104-clip vlog', () => {
  it('POST /editor/crew/plan returns the calls per role without consent, provider, analysis or flight', async () => {
    const c = await server();
    const res = await c.app.inject({ method: 'POST', url: '/editor/crew/plan', payload: { project: vlog(), roles: ['motion', 'cut', 'translate', 'audio', 'color', 'caption'], shareFrames: false, shareText: true, languages: ['en'] } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<CrewPlan>()).toEqual({ total: 20, calls: [{ role: 'cut', planned: 2, done: 0 }, { role: 'audio', planned: 2, done: 0 }, { role: 'caption', planned: 2, done: 0 }, { role: 'motion', planned: 2, done: 0 }, { role: 'translate', planned: 9, done: 0 }, { role: 'color', planned: 3, done: 0 }], deadlineMinutes: 45, limits: { clips: 500, minutes: 60, windowMinutes: 12, captionsPerCall: 60, clipsPerCall: 40, maxMinutes: 45 } });
    expect(c.run).not.toHaveBeenCalled(); expect(c.providers).not.toHaveBeenCalled();
    for (const f of Object.values(c.measured)) expect(f).not.toHaveBeenCalled();
    expect((await readdir(c.root)).sort()).toEqual(['assets']);
    const plan = (payload: unknown) => c.app.inject({ method: 'POST', url: '/editor/crew/plan', payload: payload as Record<string, unknown> });
    expect((await plan({ project: vlog(), roles: ['translate'], shareFrames: false, shareText: true, languages: ['en', 'ja', 'es'] })).json<CrewPlan>().total).toBe(10);
    expect((await plan({ project: vlog(3, 6), roles: ['cut', 'audio'], shareFrames: true, shareText: false })).json<CrewPlan>()).toMatchObject({ total: 2, deadlineMinutes: 8 });
    expect((await plan({ project: vlog(), roles: ['translate'], shareFrames: false, shareText: false })).json()).toMatchObject({ code: 'translate_needs_text' });
    expect((await plan({ project: vlog(), roles: ['audio'], shareFrames: false, shareText: true, languages: ['en'] })).statusCode).toBe(400);
    expect((await plan({ project: vlog(), roles: ['translate'], shareFrames: false, shareText: true, languages: ['xx'] })).statusCode).toBe(400);
    expect((await plan({ project: vlog(), roles: [], shareFrames: false, shareText: true })).statusCode).toBe(400);
    expect((await plan({ project: vlog(500, 0, 1000), roles: ['audio'], shareFrames: false, shareText: true })).statusCode).toBe(200); // 500 clips are in scope
    expect((await plan({ project: vlog(501, 0, 1000), roles: ['audio'], shareFrames: false, shareText: true })).statusCode).toBe(400); // more is not a valid project
    expect((await plan({ project: vlog(2, 0, 1_900_000), roles: ['audio'], shareFrames: false, shareText: true })).json()).toMatchObject({ code: 'director_scope' }); // 63 minutes
    // A plan never takes the flight: a job can still start.
    expect((await c.app.inject({ method: 'POST', url: '/editor/crew/jobs', payload: crewBody(['color']) })).statusCode).toBe(202);
  });
  it('a role job on 104 clips is accepted (it was refused at 32) and reports its calls; the no-role director keeps its limit', async () => {
    const c = await server((data) => ({ summary: '옮김', commands: [{ op: 'set_translations', lang: 'en', entries: data.captions.map((x: any) => ({ caption_id: x.caption_id, text: `EN ${x.caption_id}` })) }] }));
    const body = { project: vlog(), instruction: '영어 자막', shareFrames: false, shareText: true, consent: true };
    const post = (payload: Record<string, unknown>) => c.app.inject({ method: 'POST', url: '/editor/director/jobs', payload });
    expect((await post(body)).json()).toMatchObject({ code: 'director_scope' });
    expect((await post({ ...body, role: 'translate', shareText: false })).json()).toMatchObject({ code: 'translate_needs_text' });
    expect((await post({ ...body, role: 'audio', languages: ['en'] })).statusCode).toBe(400);
    expect((await post({ ...body, role: 'translate', languages: ['en', 'en'] })).statusCode).toBe(400);
    const started = await post({ ...body, role: 'translate', languages: ['en'] });
    expect(started.statusCode, started.body).toBe(202);
    expect(started.json<DirectorJob>().calls).toEqual({ role: 'translate', planned: 9, done: 0 }); // known before anything runs
    const job = await c.wait<DirectorJob>(`/editor/director/jobs/${started.json().id}`);
    expect(job.status, JSON.stringify(job).slice(0, 400)).toBe('ready'); expect(job.calls).toEqual({ role: 'translate', planned: 9, done: 9 }); expect(job.partial).toBeUndefined();
    expect(Object.keys((job.proposal!.project as EditorProject).translations!.en!)).toHaveLength(484);
    expect(c.run).toHaveBeenCalledTimes(9);
    for (const s of c.prompts) for (const secret of [SECRET.title, SECRET.file, SECRET.asset, SECRET.clip, SECRET.caption, c.root]) expect(s.prompt).not.toContain(secret);
  });
  it('crew with five roles: cut first, the rest side by side, translate after caption; calls are counted per role', { timeout: 180_000 }, async () => {
    const order: string[] = [];
    const c = await server((data, roleId) => {
      order.push(roleId);
      if (roleId === 'cut') return { summary: '앞을 줄임', commands: data.window.index === 1 ? [{ op: 'ripple_delete', start_ms: 1000, end_ms: 4000 }] : [] };
      if (roleId === 'caption') return { summary: '오타', commands: data.captions[0].caption_id === 'cap1' ? [{ op: 'edit_caption', caption_id: 'cap2', text: '고친 둘째 줄', start_ms: null, end_ms: null }] : [] };
      if (roleId === 'translate') return { summary: '옮김', commands: [{ op: 'set_translations', lang: 'en', entries: data.captions.map((x: any) => ({ caption_id: x.caption_id, text: `EN(${x.text.slice(0, 6)})` })) }] };
      if (roleId === 'color') return { summary: '밝게', commands: data.window.index === 1 ? [{ op: 'set_grade', clip_id: 'c2', exposure: 0.4, contrast: null, saturation: null, temperature: null, tint: null, lift: null }] : [] };
      if (roleId === 'audio') return { summary: '저음 정리', commands: data.window.index === 1 ? [{ op: 'set_audio_fx', clip_id: 'c2', hpf_hz: 90 }] : [] };
      return { summary: '없음', commands: [] };
    });
    const started = await c.app.inject({ method: 'POST', url: '/editor/crew/jobs', payload: crewBody(['cut', 'audio', 'caption', 'translate', 'color'], { languages: ['en'] }) });
    expect(started.statusCode, started.body).toBe(202);
    const first = started.json<CrewJob>();
    expect(first.calls).toEqual([{ role: 'cut', planned: 2, done: 0 }, { role: 'audio', planned: 2, done: 0 }, { role: 'caption', planned: 2, done: 0 }, { role: 'translate', planned: 9, done: 0 }, { role: 'color', planned: 3, done: 0 }]);
    const job = await c.wait<CrewJob>(`/editor/crew/jobs/${first.id}`);
    expect(job.status, JSON.stringify(job).slice(0, 600)).toBe('ready');
    expect(job.agents.map((a) => [a.role, a.state, a.calls])).toEqual([['cut', 'done', { planned: 2, done: 2 }], ['audio', 'done', { planned: 2, done: 2 }], ['caption', 'done', { planned: 2, done: 2 }], ['translate', 'done', { planned: 9, done: 9 }], ['color', 'done', { planned: 3, done: 3 }]]);
    expect(job.calls.reduce((n, x) => n + x.done, 0)).toBe(18); expect(c.run).toHaveBeenCalledTimes(18);
    // Cut is first, translate starts only after the caption role has finished.
    expect(order.slice(0, 2)).toEqual(['cut', 'cut']); expect(order.slice(-9)).toEqual(Array(9).fill('translate'));
    expect(order.lastIndexOf('caption')).toBeLessThan(order.indexOf('translate'));
    const p = job.proposal!.project as EditorProject;
    expect(durationOf(p)).toBe(durationOf(vlog()) - 3000);
    // c2 for the roles after cut is the second clip of the CUT result: the tail piece of the first clip.
    expect(p.clips[1]).toMatchObject({ id: `${SECRET.clip}0_c4000`, inMs: 4000, grade: { exposure: 0.4 }, audio: { fx: { hpfHz: 90 } } });
    expect(p.captions.find((x) => x.id === `${SECRET.caption}2`)!.text).toBe('고친 둘째 줄');
    expect(p.translations!.en![`${SECRET.caption}2`]).toBe('EN(고친 둘째 )'); // translated from the corrected line
    expect(job.agents.find((a) => a.role === 'color')!.steps[0]).toMatchObject({ op: 'set_grade', target: { lane: 'video', clipId: `${SECRET.clip}0_c4000` } });
    expect(job.agents.find((a) => a.role === 'translate')!.steps[0]).toMatchObject({ op: 'set_translations', target: { lane: 'caption' } });
    for (const s of c.prompts) for (const secret of [SECRET.title, SECRET.file, SECRET.asset, SECRET.clip, SECRET.caption, c.root]) expect(s.prompt, s.role).not.toContain(secret);
    expect((await readdir(c.root)).sort()).toEqual(['agent','assets']); // only agent metadata, never a project or render
    // Guards: translate without the words, languages without translate, an unknown role.
    const post = (payload: unknown) => c.app.inject({ method: 'POST', url: '/editor/crew/jobs', payload: payload as Record<string, unknown> });
    expect((await post(crewBody(['translate'], { shareText: false }))).json()).toMatchObject({ code: 'translate_needs_text' });
    expect((await post(crewBody(['color'], { languages: ['en'] }))).statusCode).toBe(400);
    expect((await post(crewBody(['colour' as RoleId]))).statusCode).toBe(400);
  });
  it('partial: a role that loses one window is reported as partial, keeps its other windows, and the job is still ready', async () => {
    const overflow = () => { throw Object.assign(new Error('편집 엔진의 출력이 허용 크기를 넘어 중단했습니다.'), { name: 'DirectorProviderError', code: 'director_provider_output_limit' }); };
    const reply = (data: any, roleId: string) => {
      if (roleId === 'translate') { if (data.window.index === 3) overflow(); return { summary: '옮김', commands: [{ op: 'set_translations', lang: 'en', entries: data.captions.map((x: any) => ({ caption_id: x.caption_id, text: `EN ${x.caption_id}` })) }] }; }
      return { summary: '밝게', commands: [{ op: 'set_grade', clip_id: data.clips[0].clip_id, exposure: 0.2 }] };
    };
    const c = await server(reply);
    const started = await c.app.inject({ method: 'POST', url: '/editor/crew/jobs', payload: crewBody(['translate', 'color'], { languages: ['en'] }) });
    expect(started.statusCode, started.body).toBe(202);
    const job = await c.wait<CrewJob>(`/editor/crew/jobs/${started.json().id}`);
    expect(job.status, JSON.stringify(job).slice(0, 500)).toBe('ready');
    const [translate, color] = job.agents;
    expect(translate).toMatchObject({ role: 'translate', state: 'partial', failedWindows: [3], calls: { planned: 11, done: 11 } });
    expect(translate!.activity).toMatch(/^편집 8개 · 구간 3 실패$/); expect(translate!.error).toContain('구간 3/9'); expect(translate!.steps).toHaveLength(8);
    expect(color).toMatchObject({ role: 'color', state: 'done', calls: { planned: 3, done: 3 } });
    expect(job.message).toBe('크루 편집본이 준비됐습니다. 번역 담당은 일부 구간만 담았습니다.');
    const p = job.proposal!.project as EditorProject;
    expect(Object.keys(p.translations!.en!).length).toBeGreaterThan(400); expect(Object.keys(p.translations!.en!).length).toBeLessThan(484);
    expect(p.clips.every((x) => x.grade?.exposure === 0.2)).toBe(true);
    expect(job.proposal!.details.some((d) => d.startsWith('번역: 구간 3/9: 실패해 뺐습니다'))).toBe(true);
    // The same on a single role job: ready, with `partial` naming the window.
    const one = await c.app.inject({ method: 'POST', url: '/editor/director/jobs', payload: { project: vlog(), instruction: '영어 자막', shareFrames: false, shareText: true, consent: true, role: 'translate', languages: ['en'] } });
    const done = await c.wait<DirectorJob>(`/editor/director/jobs/${one.json().id}`);
    expect(done).toMatchObject({ status: 'ready', partial: { failedWindows: [3], of: 9 }, calls: { role: 'translate', planned: 11, done: 11 } });
    expect(done.message).toContain('구간 3은 실패해 빠졌습니다');
  });
  it('GET /editor/agents/settings names each connection by subscription, route and model label without changing ids', async () => {
    const c = await server();
    const v = (await c.app.inject('/editor/agents/settings')).json() as any;
    expect(v.providers.map((p: any) => [p.id, p.subscription, p.via, p.defaultModel, p.defaultModelLabel])).toEqual([['gjc-openai-codex', 'ChatGPT', 'GJC', 'gpt-6-sol', 'GPT-6 Sol'], ['claude-code', 'Claude', 'Claude Code', 'opus', 'Opus · 최신 (별칭)']]);
    expect(v.subscriptions).toEqual([{ id: 'ChatGPT', providers: ['gjc-openai-codex'] }, { id: 'Claude', providers: ['claude-code'] }]);
    expect(v.roles.map((r: any) => r.id)).toEqual(['director', 'cut', 'audio', 'caption', 'motion', 'translate', 'color', 'shorts']);
    expect(v.roles.find((r: any) => r.id === 'translate')).toEqual({ id: 'translate', title: '번역', assigned: { provider: 'gjc-openai-codex' }, assignedLabel: { subscription: 'ChatGPT', via: 'GJC', model: 'GPT-6 Sol' } });
    for (const p of v.providers) for (const m of p.models) expect(Object.keys(m).sort()).toEqual(['id', 'label', 'suggested']);
    const saved = await c.app.inject({ method: 'PUT', url: '/editor/agents/settings', payload: { roles: { color: { provider: 'claude-code', model: 'sonnet' }, translate: { provider: 'claude-code', model: 'my-own-model' } }, showAgentsAtWork: true } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((saved.json() as any).roles.find((r: any) => r.id === 'color').assignedLabel).toEqual({ subscription: 'Claude', via: 'Claude Code', model: 'Sonnet · 최신 (별칭)' });
    expect((saved.json() as any).roles.find((r: any) => r.id === 'translate').assignedLabel.model).toBe('my-own-model'); // free text is shown as typed
  });
});

describe('local analysis for the audio and colour roles (real FFmpeg)', () => {
  const api = Fastify(); let root: string;
  const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
  const made: Record<string, EditorAsset> = {};
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutroom-analysis3-'));
    registerEditorMedia(api, root);
    const upload = async (name: string, ...args: string[]) => {
      const file = join(root, `${name}.mkv`); ff(...args, file);
      const up = await api.inject({ method: 'POST', url: `/editor/assets?name=${name}.mkv`, headers: { 'content-type': 'application/octet-stream' }, payload: await readFile(file) });
      expect(up.statusCode, up.body).toBe(201); made[name] = up.json<EditorAsset>();
    };
    const video = (color: string) => ['-f', 'lavfi', '-i', `color=${color}:s=64x36:r=10:d=4`];
    const sound = (expr: string) => ['-f', 'lavfi', '-i', `aevalsrc=${expr}:c=mono:s=48000:d=4`, '-c:v', 'ffv1', '-c:a', 'pcm_s16le'];
    // Voice-band tone that pauses for a second over a quiet hiss; the same with strong 50 Hz rumble; the same with strong 7 kHz.
    await upload('voice', ...video('0x808080'), ...sound('if(between(t\\,1\\,2)\\,0\\,0.2*sin(2*PI*440*t))+0.001*random(0)'));
    await upload('rumble', ...video('0x202020'), ...sound('0.2*sin(2*PI*440*t)+0.3*sin(2*PI*50*t)'));
    await upload('hissy', ...video('0xF0F0F0'), ...sound('0.2*sin(2*PI*440*t)+0.2*sin(2*PI*7000*t)'));
    await upload('orange', ...video('0xE08020'), ...sound('0'));
    await upload('mute', ...video('0x2040C0'), '-c:v', 'ffv1');
  }, 180_000);
  afterAll(async () => { await api.close(); if (root) await rm(root, { recursive: true, force: true }); });
  const project = (...names: string[]): EditorProject => ({ version: 1, title: 'a', aspect: '16:9', muted: false, clips: names.map((n) => ({ id: n, assetId: made[n]!.id, inMs: 0, outMs: 4000 })), captions: [] });

  it('spectrum: noise floor, rumble below 100 Hz, sibilance at 5 to 9 kHz and tilt separate three recordings; no sound is null', async () => {
    clearAnalysisCache();
    const p = project('voice', 'rumble', 'hissy', 'orange', 'mute'), before = JSON.stringify(p);
    const [voice, rumble, hissy, silent, mute] = await analyzeSpectrum(root, p);
    console.log('spectrum', JSON.stringify({ voice, rumble, hissy }));
    expect(voice!.noiseFloorDb!).toBeLessThan(-55); expect(voice!.rmsDb!).toBeGreaterThan(-25); // the pause shows the hiss, not the tone
    expect(rumble!.noiseFloorDb!).toBeGreaterThan(-20); // never quiet
    expect(rumble!.rumbleRatioDb!).toBeGreaterThan(-6); expect(voice!.rumbleRatioDb!).toBeLessThan(-25); expect(hissy!.rumbleRatioDb!).toBeLessThan(-25);
    expect(hissy!.sibilanceRatioDb!).toBeGreaterThan(-10); expect(voice!.sibilanceRatioDb!).toBeLessThan(-25); expect(rumble!.sibilanceRatioDb!).toBeLessThan(-25);
    expect(hissy!.spectralTiltDb!).toBeGreaterThan(-6); expect(voice!.spectralTiltDb!).toBeLessThan(-25);
    for (const none of [silent!, mute!]) expect(none).toMatchObject({ noiseFloorDb: null, rmsDb: null, rumbleRatioDb: null, sibilanceRatioDb: null, spectralTiltDb: null });
    expect(JSON.stringify(p)).toBe(before); // read-only
    expect(await analyzeSpectrum(root, p)).toEqual([voice, rumble, hissy, silent, mute]); // cached, same numbers
    expect(parseSpectrum('no astats here')).toMatchObject({ rmsDb: null });
  }, 120_000);
  it('colour: luma, contrast, cast and saturation from flat patches; the pure statistics are exact', async () => {
    const [grey, dark, bright, orange, blue] = await analyzeColor(root, project('voice', 'rumble', 'hissy', 'orange', 'mute'));
    console.log('colour', JSON.stringify({ grey, orange, blue }));
    expect(grey!.lumaMean!).toBeGreaterThan(0.44); expect(grey!.lumaMean!).toBeLessThan(0.56); expect(grey!.lumaContrast!).toBeLessThan(0.02); expect(Math.abs(grey!.castWarm!)).toBeLessThan(0.03); expect(grey!.saturationMean!).toBeLessThan(0.05);
    expect(dark!.lumaMean!).toBeLessThan(0.2); expect(bright!.lumaMean!).toBeGreaterThan(0.85);
    expect(orange!.castWarm!).toBeGreaterThan(0.5); expect(orange!.saturationMean!).toBeGreaterThan(0.6);
    expect(blue!.castWarm!).toBeLessThan(-0.4);
    const patch = (r: number, g: number, b: number, n = 4) => Uint8Array.from({ length: n * 3 }, (_, i) => [r, g, b][i % 3]!);
    expect(colorStats(patch(255, 255, 255))).toEqual({ lumaMean: 1, lumaContrast: 0, lumaLow: 1, lumaHigh: 1, clippedBlack: 0, clippedWhite: 1, castWarm: 0, castGreen: 0, saturationMean: 0, saturationHigh: 0 });
    expect(colorStats(patch(0, 0, 0))).toMatchObject({ lumaMean: 0, clippedBlack: 1, saturationMean: 0 });
    expect(colorStats(patch(255, 0, 0))).toMatchObject({ lumaMean: 0.213, castWarm: 1, castGreen: -0.5, saturationMean: 1 });
    expect(colorStats(Uint8Array.from([0, 0, 0, 255, 255, 255]))).toMatchObject({ lumaMean: 0.5, lumaContrast: 0.5 });
    expect(colorStats(new Uint8Array(0))).toMatchObject({ lumaMean: null, castWarm: null });
  }, 120_000);
});
