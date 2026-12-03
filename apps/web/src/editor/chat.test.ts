// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { composerNeeds, crewSteps, mentionContext, mentionOptions, skillSteps, withContext } from './ChatPanel.tsx';
import { THREAD_LIMIT, autoEditOn, loadThread, saveThread, setAutoEdit, upsert, type ThreadItem } from './chatThread.ts';
import { BUILTIN_SKILLS, filterSkills, fuzzy, localSkillFor, parseRun, parseSkills, skillBySlash } from './skillsClient.ts';

const project: EditorProject = {
  version: 1, title: 't', aspect: '16:9', muted: false,
  clips: [{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 4000 }, { id: 'c2', assetId: 'a2', inMs: 1000, outMs: 3000 }],
  captions: [{ id: 'k1', clipId: 'c2', startMs: 1500, endMs: 2500, text: '안녕하세요 여러분' }],
};
const assets = [{ id: 'a1', name: 'intro.mp4' }, { id: 'a2', name: 'talk.mp4' }] as never;
const served = parseSkills({ skills: [
  { id: 'auto-edit', slash: ['/자동편집', '/auto'], title: { ko: '자동 편집', en: 'Auto edit' }, description: { ko: '설명', en: 'About' }, local: true },
  { id: 'silence', slash: ['/무음'], title: { ko: '무음 줄이기', en: 'Trim silence' }, description: { ko: '', en: '' }, local: true },
  { id: 'review', slash: '/review', title: 'Review', local: false }, { nope: 1 },
] })!;
afterEach(() => localStorage.clear());

describe('skills client', () => {
  it('reads the skill list defensively and strips the slash', () => {
    expect(served.map((s) => [s.id, s.slash, s.local])).toEqual([['auto-edit', ['자동편집', 'auto'], true], ['silence', ['무음'], true], ['review', ['review'], false]]);
    expect(served[2]!.title).toEqual({ ko: 'Review', en: 'Review' });
    expect(parseSkills({ error: 'x' })).toBeNull();
  });
  it('filters fuzzily, best match first, and finds a skill by any slash name', () => {
    expect(fuzzy('ae', 'auto-edit')).toBeGreaterThan(0);
    expect(fuzzy('zz', 'auto-edit')).toBe(-1);
    expect(filterSkills(served, '').length).toBe(3);
    expect(filterSkills(served, 'rev').map((s) => s.id)).toEqual(['review']);
    expect(filterSkills(served, 'aut')[0]!.id).toBe('auto-edit');
    expect(skillBySlash(served, '/AUTO')?.id).toBe('auto-edit');
    expect(skillBySlash(served, '/nothing')).toBeNull();
  });
  it('maps free text to a skill only when exactly one LOCAL skill covers it', () => {
    expect(localSkillFor('무음 구간을 잘라줘', served)?.id).toBe('silence');
    expect(localSkillFor('auto edit this', served)?.id).toBe('auto-edit');
    expect(localSkillFor('인트로를 더 짧게', served)).toBeNull();
    expect(localSkillFor('무음을 자르고 자동 편집도 해줘', served)).toBeNull();
    expect(localSkillFor('자동 자막 만들어줘', served)).toBeNull(); // not served
    expect(localSkillFor('자동 자막 만들어줘', BUILTIN_SKILLS)?.builtin).toBe('captions');
  });
  it('reads a run; unknown statuses stay neutral', () => {
    const run = parseRun({ run: { id: 'r1', skill: 'silence', project_id: 'p', status: 'weird', steps: [{ n: 1, tool: 'analyze_silence', title: { ko: '무음 찾기', en: 'Find silence' }, args_summary: 'min 400ms', status: 'done', summary: { ko: '3곳', en: '3 found' }, ms: 12 }, { n: 2, tool: 'apply_commands', title: { ko: '자르기', en: 'Cut' }, status: 'odd', summary: null, error: { code: 'x', hint: '다시' } }], draft_id: 'd1', result: { summary: { ko: '끝', en: 'Done' }, review: { errors: 0, warnings: 1, notes: 2 } } } })!;
    expect(run.status).toBe('running');
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'pending']);
    expect(run.draft_id).toBe('d1');
    expect(skillSteps(run)[0]).toMatchObject({ title: { en: 'Find silence' }, summary: { en: '3 found' }, tool: 'analyze_silence', args: 'min 400ms' });
    expect(parseRun(null)).toBeNull();
  });
});

describe('thread', () => {
  it('is bounded, restored, and marks a run that was still going as interrupted', () => {
    let items: ThreadItem[] = [];
    for (let i = 0; i < THREAD_LIMIT + 20; i++) items = upsert(items, { id: 'u' + i, kind: 'user', text: String(i), mentions: [] });
    items = upsert(items, { id: 'r', kind: 'run', source: 'skill', title: { ko: 'a', en: 'a' }, status: 'running', steps: [{ key: '1', title: { ko: 'a', en: 'a' }, status: 'running', summary: { ko: '', en: '' }, tool: 't', args: '' }] });
    expect(items.length).toBe(THREAD_LIMIT);
    saveThread('p1', items);
    const back = loadThread('p1');
    expect(back.length).toBe(THREAD_LIMIT);
    expect(back.at(-1)).toMatchObject({ kind: 'run', status: 'interrupted', steps: [{ status: 'pending' }] });
    expect(loadThread('other')).toEqual([]);
    localStorage.setItem('theia:chat:v1:bad', '{');
    expect(loadThread('bad')).toEqual([]);
  });
  it('auto edit after import is on by default and remembered', () => {
    expect(autoEditOn()).toBe(true);
    setAutoEdit(false);
    expect(autoEditOn()).toBe(false);
  });
});

describe('mentions and run lines', () => {
  it('offers now, the range, clips by name and time, and captions that contain the typed words', () => {
    const all = mentionOptions(project, assets, { timeMs: 1200, range: { startMs: 500, endMs: 2500 }, selectedId: 'c1' }, '', 'ko');
    expect(all.map((m) => m.kind)).toEqual(['time', 'range', 'clip', 'clip']);
    expect(all[3]).toMatchObject({ label: 'talk.mp4 00:04–00:06', clipId: 'c2', startMs: 4000, endMs: 6000 });
    const hit = mentionOptions(project, assets, { timeMs: 0, range: null, selectedId: null }, '안녕', 'ko');
    expect(hit).toEqual([{ kind: 'caption', label: '“안녕하세요 여러분” 00:04', clipId: 'c2', startMs: 4500, endMs: 5500 }]);
    expect(mentionContext([all[3]!])).toEqual([{ type: 'clip', label: 'talk.mp4 00:04–00:06', clip_id: 'c2', start_ms: 4000, end_ms: 6000 }]);
    expect(withContext('줄여줘', [all[3]!])).toBe('줄여줘\n[context] clip clip_id=c2 seq_ms=4000-6000');
    expect(withContext('줄여줘', [])).toBe('줄여줘');
  });
  it('shows a crew job as agent headings with their edits; tool names only in the expandable part', () => {
    const steps = crewSteps({ agents: [{ role: 'cut', title: '컷', provider: 'claude', model: 'sonnet', color: '', state: 'acting', activity: '앞부분 정리', steps: [{ op: 'ripple_delete', summary: '0:00–0:02 삭제', target: { lane: 'video', clipId: 'c1', seqStartMs: 0, seqEndMs: 2000 } }] }] });
    expect(steps).toEqual([
      { key: 'cut', head: true, title: { ko: '컷', en: '컷' }, status: 'running', summary: { ko: '앞부분 정리', en: '앞부분 정리' }, tool: 'claude · sonnet', args: '' },
      { key: 'cut:0', title: { ko: '0:00–0:02 삭제', en: '0:00–0:02 삭제' }, status: 'done', summary: { ko: '', en: '' }, tool: 'ripple_delete', args: 'video c1 0–2000ms' },
    ]);
  });
  it('a role is connected only when its provider can take a request', () => {
    const data = { providers: [{ id: 'claude', label: 'Claude Code', subscription: 'Claude', available: true, models: [], efforts: [], defaultModel: 'm' }], recommended: 'claude', roles: [], settings: { roles: {} } } as never;
    expect(composerNeeds({ data, overrides: {} }, ['cut'], null)[0]).toMatchObject({ providerId: 'claude', connected: true });
    expect(composerNeeds({ data, overrides: {} }, ['cut'], [{ id: 'claude', label: 'Claude Code', subscription: 'Claude', connected: false, installed: true, enabled: false, detail: '', loginHint: 'claude login' }])[0]).toMatchObject({ connected: false, hint: 'claude login' });
    expect(composerNeeds({ data: null, overrides: {} }, ['cut'], null)[0]!.connected).toBe(true);
  });
});
