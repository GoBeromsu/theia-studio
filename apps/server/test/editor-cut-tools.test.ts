// plan_silence_cut, plan_captions and plan_cuts_external. Synthetic media only; the speech recogniser is a local stand-in script.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EditorProject } from '../../../contracts/editor.ts';
import { autoEditorKeeps, clearOfWords, cutPlan, removalsFromKeeps } from '../src/editor/cut-tools.ts';
import { ToolError } from '../src/editor/tools.ts';
import { skillStudio, voice, type Studio } from './editor-skill-fixture.ts';

const fixture = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8'));
let s: Studio; let assetId: string; let tmp: string; const env = { ...process.env };
// Tone 0-2 s, near silence 2-4 s, tone 4-6 s.
beforeAll(async () => {
  process.env.EDITOR_ASR = 'none';
  s = await skillStudio(); tmp = mkdtempSync(join(tmpdir(), 'theia-cut-'));
  assetId = (await s.media('talk.mkv', 6, `sine=f=220:r=48000:d=6,volume='2*(1-between(t,2,4))':eval=frame,pan=stereo|c0=c0|c1=c0[a]`)).id;
});
afterAll(async () => { process.env = env; await s.close(); rmSync(tmp, { recursive: true, force: true }); });
const one = (extra: Partial<EditorProject> = {}) => s.project({ clips: [{ id: 'c1', assetId, inMs: 0, outMs: 6000 }], ...extra });

describe('plan_silence_cut', () => {
  it('plans cuts from measured silence with padding, and the commands apply to a draft', async () => {
    const id = await one();
    const r = await s.call('plan_silence_cut', { project_id: id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ engine: 'ffmpeg/silencedetect', threshold_db: -48, min_silence_ms: 850, padding_ms: 120, cuts: 1, protected_words: [], more_batches: [] });
    const [range] = r.body.ranges;
    expect(range.start_ms).toBeGreaterThan(2080); expect(range.start_ms).toBeLessThan(2200); // 2000 + 120 ms padding (+ measurement slack)
    expect(range.end_ms).toBeGreaterThan(3800); expect(range.end_ms).toBeLessThan(3920);
    expect(range.reason).toMatch(/measured silence of .* s below -48 dB; 120 ms kept on each side/);
    expect(r.body.commands).toEqual([{ op: 'ripple_delete', start_ms: range.start_ms, end_ms: range.end_ms }]);
    expect(r.body.duration_ms_after).toBe(6000 - (range.end_ms - range.start_ms));
    expect(r.body.summary.ko).toMatch(/^무음 1곳/);
    // Read-only: the project is unchanged, and an original refuses the commands until a draft exists.
    expect((await s.call('get_project', { project_id: id })).body.revision).toBe(1);
    const draft = (await s.call('create_draft', { project_id: id })).body;
    const applied = await s.call('apply_commands', { project_id: draft.project_id, expected_revision: 1, commands: r.body.commands });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200); expect(applied.body.duration_ms_after).toBe(r.body.duration_ms_after);
    // More padding keeps more of the pause; a higher minimum finds nothing.
    const wide = (await s.call('plan_silence_cut', { project_id: id, padding_ms: 400 })).body;
    expect(wide.ranges[0].start_ms - range.start_ms).toBe(280); expect(range.end_ms - wide.ranges[0].end_ms).toBe(280);
    const none = (await s.call('plan_silence_cut', { project_id: id, min_silence_ms: 5000 })).body;
    expect(none).toMatchObject({ cuts: 0, commands: [], summary: { ko: '줄일 긴 무음이 없습니다.' } });
    expect((await s.call('plan_silence_cut', { project_id: id, padding_ms: -1 })).status).toBe(400);
    expect((await s.call('plan_silence_cut', { project_id: 'missing' })).body.error.code).toBe('unknown_project');
  });
  it('never cuts into a measured word: the cut is shortened or dropped and reported', async () => {
    // The recogniser heard "네" from 3.6 s to 3.95 s: quiet enough to measure as silence, but a word.
    const id = await one({ captions: [{ id: 'k1', clipId: 'c1', startMs: 3500, endMs: 5500, text: '네 시작합니다', words: [{ word: '네', startMs: 3600, endMs: 3950 }, { word: '시작합니다', startMs: 4050, endMs: 5400 }] }] });
    const r = (await s.call('plan_silence_cut', { project_id: id })).body;
    expect(r.cuts).toBe(1);
    expect(r.ranges[0].end_ms).toBe(3540); // 60 ms clear of the word start
    expect(r.ranges[0].reason).toContain('clear of a measured word');
    expect(r.protected_words).toEqual([{ word: '네', word_start_ms: 3600, word_end_ms: 3950, cut_start_ms: r.ranges[0].start_ms, cut_end_ms: expect.any(Number), action: 'shrunk' }]);
    expect(r.protected_words[0].cut_end_ms).toBeGreaterThan(3800);
    expect(r.summary.en).toContain('1 words protected');
    // A pause that is words from end to end is not cut at all.
    const full = await one({ captions: [{ id: 'k1', clipId: 'c1', startMs: 1900, endMs: 4100, text: '음 그러니까', words: [{ word: '음', startMs: 2000, endMs: 3000 }, { word: '그러니까', startMs: 3050, endMs: 4000 }] }] });
    const d = (await s.call('plan_silence_cut', { project_id: full })).body;
    expect(d).toMatchObject({ cuts: 0, commands: [] }); expect(d.protected_words.map((w: { action: string }) => w.action)).toEqual(['dropped', 'dropped']);
  });
  it('clearOfWords and cutPlan: split around a word, end-first commands, timeline positions', () => {
    expect(clearOfWords([1000, 3000], [{ startMs: 1900, endMs: 2100 }], 60, 150)).toEqual({ pieces: [[1000, 1840], [2160, 3000]], hit: [0] });
    expect(clearOfWords([1000, 3000], [{ startMs: 0, endMs: 900 }, { startMs: 3000, endMs: 3300 }], 60, 150)).toEqual({ pieces: [[1000, 3000]], hit: [] });
    expect(clearOfWords([1000, 1300], [{ startMs: 1100, endMs: 1200 }], 60, 150).pieces).toEqual([]);
    const a = { id: 'a', assetId: 'x', inMs: 1000, outMs: 5000 }, b = { id: 'b', assetId: 'x', inMs: 0, outMs: 3000 };
    const p: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [a, b], captions: [] };
    const plan = cutPlan(p, [{ clip: a, startMs: 2000, endMs: 3000, reason: 'r1' }, { clip: b, startMs: 500, endMs: 1500, reason: 'r2' }], { x: { durationMs: 9000 } });
    expect(plan.ranges.map((r) => [r.start_ms, r.end_ms, r.clip_id])).toEqual([[1000, 2000, 'a'], [4500, 5500, 'b']]); // sequence ms
    expect(plan.commands).toEqual([{ op: 'ripple_delete', start_ms: 4500, end_ms: 5500 }, { op: 'ripple_delete', start_ms: 1000, end_ms: 2000 }]); // end first
    expect(plan).toMatchObject({ cuts: 2, removed_ms: 2000, duration_ms_before: 7000, duration_ms_after: 5000, rejected: [] });
  });
});

describe('plan_captions', () => {
  it('says what to install when there is no local speech model', async () => {
    const r = await s.call('plan_captions', { project_id: await one() });
    expect(r.status).toBe(503);
    expect(r.body.error).toMatchObject({ code: 'asr_unavailable', path: 'language' });
    expect(r.body.error.hint).toMatch(/MLX Whisper.*whisper-cli.*never downloads/);
    expect((await s.call('plan_captions', { project_id: await one(), language: 'fr' })).status).toBe(400);
  });
  it('turns the local recogniser result into add_caption commands in sequence time, keeping existing captions', async () => {
    // Stand-in whisper-cli: writes the JSON the real one writes (-oj -of STEM). No model runs.
    const cli = join(tmp, 'whisper-cli'), model = join(tmp, 'ggml-fake.bin');
    writeFileSync(cli, `#!/bin/bash\nwhile [ $# -gt 0 ]; do if [ "$1" = "-of" ]; then stem="$2"; fi; shift; done\nprintf '%s' '{"transcription":[{"offsets":{"from":300,"to":1500},"text":" 안녕하세요"},{"offsets":{"from":4200,"to":5600},"text":" 시작합니다"}]}' > "$stem.json"\n`);
    chmodSync(cli, 0o755); writeFileSync(model, Buffer.alloc(10_000_001));
    process.env.EDITOR_ASR = 'whisper-cli'; process.env.EDITOR_WHISPER_MODEL = model; process.env.PATH = `${tmp}:${process.env.PATH}`;
    try {
      // The clip starts 200 ms into the source; the recogniser hears the clip window, so its times are already sequence time.
      const id = await s.project({ clips: [{ id: 'c1', assetId, inMs: 200, outMs: 6000 }], captions: [{ id: 'mine', clipId: 'c1', startMs: 4300, endMs: 5000, text: '직접 쓴 자막' }] });
      const r = await s.call('plan_captions', { project_id: id });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toMatchObject({ language: 'ko', captions: 1, engine: 'whisper-cli/ggml-fake.bin', more_batches: [] });
      expect(r.body.commands).toEqual([{ op: 'add_caption', start_ms: 300, end_ms: 1500, text: '안녕하세요' }]); // cue times are clip time = sequence time here; the second cue is under "mine"
      const draft = (await s.call('create_draft', { project_id: id })).body;
      const applied = await s.call('apply_commands', { project_id: draft.project_id, expected_revision: 1, commands: r.body.commands });
      expect(applied.status, JSON.stringify(applied.body)).toBe(200); expect(applied.body.counts_after.captions).toBe(2);
      expect((await s.call('get_captions', { project_id: id })).body.captions).toHaveLength(1); // planning saved nothing
    } finally { process.env.EDITOR_ASR = 'none'; delete process.env.EDITOR_WHISPER_MODEL; }
  });
});

describe('plan_cuts_external (auto-editor)', () => {
  it('reads the recorded v1 and v3 timelines of auto-editor 31.11.0 and converts keep ranges to end-first ripple_delete', () => {
    // Recorded from the real CLI on a 6 s clip (tone, 2 s silence, tone) at 30 fps: keeps frames 0-66 and 114-180.
    const want = [[0, 2200], [3800, 6000]];
    expect(autoEditorKeeps(fixture('auto-editor-31.11.0.v1.json'))).toEqual(want);
    expect(autoEditorKeeps(fixture('auto-editor-31.11.0.v3.json'))).toEqual(want);
    const clip = { id: 'c1', assetId: 'x', inMs: 1000, outMs: 6000 };
    const removals = removalsFromKeeps(clip, want as [number, number][], 'auto-editor');
    expect(removals.map((r) => [r.startMs, r.endMs])).toEqual([[2200, 3800]]);
    const p: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c0', assetId: 'x', inMs: 0, outMs: 500 }, clip], captions: [] };
    expect(cutPlan(p, removals, { x: { durationMs: 6000 } }).commands).toEqual([{ op: 'ripple_delete', start_ms: 1700, end_ms: 3300 }]); // 500 + (2200 - 1000)
    expect(removalsFromKeeps(clip, [], 'auto-editor')).toEqual([]); // "cut everything" is never a plan
    expect(autoEditorKeeps({ version: '1', timebase: '30000/1001', chunks: [[0, 30, 1], [30, 60, 99999], [60, 90, 2]] })).toEqual([[0, 1001], [2002, 3003]]);
    for (const bad of [null, { version: '1', chunks: [] }, { version: '9', timebase: '30/1' }, { version: '1', timebase: '30/1', chunks: [[5, 1, 1]] }])
      expect(() => autoEditorKeeps(bad)).toThrow(ToolError);
  });
  it('fails with the install command when the CLI is not installed', async () => {
    process.env.THEIA_AUTO_EDITOR = join(tmp, 'not-installed');
    try {
      const r = await s.call('plan_cuts_external', { project_id: await one(), engine: 'auto-editor' });
      expect(r.status).toBe(503); expect(r.body.error).toMatchObject({ code: 'engine_missing', path: 'engine' }); expect(r.body.error.hint).toContain('brew install auto-editor');
      expect((await s.call('plan_cuts_external', { project_id: await one(), engine: 'other' })).status).toBe(400);
    } finally { delete process.env.THEIA_AUTO_EDITOR; }
  });
  const real = ['/opt/homebrew/bin/auto-editor', '/usr/local/bin/auto-editor'].find((f) => existsSync(f));
  it.runIf(real)('runs the real auto-editor CLI when it is installed and plans the same pause', async () => {
    const r = await s.call('plan_cuts_external', { project_id: await one(), engine: 'auto-editor' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ engine: 'auto-editor', cuts: 1 });
    expect(r.body.ranges[0].start_ms).toBeGreaterThan(2000); expect(r.body.ranges[0].start_ms).toBeLessThan(2500);
    expect(r.body.ranges[0].end_ms).toBeGreaterThan(3500); expect(r.body.ranges[0].end_ms).toBeLessThan(4000);
    expect(r.body.commands).toHaveLength(1);
  });
});
