// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { EXAMPLES, composerNeeds, crewSteps, mentionContext, mentionOptions, skillSteps, withContext } from './ChatPanel.tsx';
import { THREAD_LIMIT, autoEditOn, loadThread, saveThread, setAutoEdit, upsert, upsertRun, type ThreadItem } from './chatThread.ts';
import { BUILTIN_SKILLS, filterSkills, fuzzy, parseRun, parseSkills, skillBySlash, skillForText, slashNames, type Skill } from './skillsClient.ts';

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
  it('reads the skill list defensively, strips the slash and puts the English name first', () => {
    expect(served.map((s) => [s.id, s.slash, s.local])).toEqual([['auto-edit', ['auto-edit', 'auto', '자동편집'], true], ['silence', ['silence', '무음'], true], ['review', ['review'], false]]);
    expect(slashNames('captions', ['자막', 'captions'])).toEqual(['captions', '자막']);
    expect(slashNames('audio-check', ['소리점검', 'audio'])).toEqual(['audio-check', 'audio', '소리점검']);
    expect(slashNames('용어', ['용어'])).toEqual(['용어']);
    for (const s of BUILTIN_SKILLS) expect(s.slash[0]).toMatch(/^[a-z-]+$/);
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
    for (const name of ['/auto-edit', '/자동편집', 'auto']) expect(skillBySlash(served, name)?.id).toBe('auto-edit');
    for (const name of ['/silence', '/무음']) expect(skillBySlash(served, name)?.id).toBe('silence');
    expect(skillBySlash(served, '/nothing')).toBeNull();
  });
  const sk = (id: string, local = true): Skill => ({ id, slash: [id], title: { ko: id, en: id }, description: { ko: '', en: '' }, local });
  const all = ['auto-edit', 'silence', 'captions', 'shorts', 'loudness'].map((id) => sk(id));
  const pick = (text: string, skills: readonly Skill[] = all) => skillForText(text, skills)?.id ?? null;
  it('plain text that clearly asks for one built-in skill maps to it, in Korean and English', () => {
    for (const text of ['무음 구간을 잘라줘', '말이 없는 구간을 줄여줘', '무음 줄이기', '이 영상 무음 좀 삭제해주세요', '침묵 제거', 'Cut the silent parts', 'please remove silence', 'trim the pauses', 'Can you cut the dead air?']) expect([text, pick(text)]).toEqual([text, 'silence']);
    for (const text of ['자동 자막', '자동 자막 만들어줘', '자막 만들어줘', '자막 달아줘', '받아쓰기 해줘', 'auto captions', 'Add captions', 'generate subtitles please', 'transcribe this video']) expect([text, pick(text)]).toEqual([text, 'captions']);
    for (const text of ['쇼츠 만들어줘', '쇼츠 추천해줘', '숏폼 뽑아줘', 'make shorts', 'Find shorts in this video']) expect([text, pick(text)]).toEqual([text, 'shorts']);
    for (const text of ['자동 편집', '자동편집 해줘', '알아서 편집해줘', 'auto edit this', 'Auto-edit please']) expect([text, pick(text)]).toEqual([text, 'auto-edit']);
    for (const text of ['음량 맞춰줘', 'normalize the volume']) expect([text, pick(text)]).toEqual([text, 'loudness']);
  });
  it('the examples on the empty chat do what they say: the first two run a built-in skill in both languages, the last is free text', () => {
    expect(EXAMPLES.length).toBe(3);
    expect(EXAMPLES.map((x) => [pick(x.ko), pick(x.en)])).toEqual([['silence', 'silence'], ['captions', 'captions'], [null, null]]);
    expect(EXAMPLES.slice(0, 2).map((x) => [skillForText(x.ko, BUILTIN_SKILLS)?.builtin, skillForText(x.en, BUILTIN_SKILLS)?.builtin])).toEqual([['silence', 'silence'], ['captions', 'captions']]);
  });
  it('ambiguous text never triggers a skill', () => {
    for (const text of [
      '', '인트로를 더 짧게 잘라줘', '자막 오타를 고쳐줘', 'Make the intro shorter', 'Fix the caption typos', // no skill named, or no action of that skill
      '무음', '자막', '쇼츠', 'shorts', 'silence', // a topic, not a request
      '무음을 자르고 자동 편집도 해줘', '쇼츠에 자막 달아줘', 'cut silence and add captions', // two skills
      '무음 구간은 그대로 둬', '무음 잘라내지 마', '무음 삭제하지 말고 줄여줘', "don't cut the silence", 'cut silence but not the intro', // negation
      '무음을 자르고 인트로도 줄여줘', '자막 크게 만들어줘', '쇼츠 가로로 만들어줘', '쇼츠 3개 만들어줘', 'make shorts with big captions', 'remove captions', '자막 지워줘', 'volume up', // more than the skill does
      '무음이 뭐야?', '무음 삭제할까?', '자동 편집 끄기', 'how do I cut silence', 'what is auto edit', // questions and settings
      '/silence', '/무음 잘라줘', // a slash command is not plain text
      '무음 잘라줘 '.repeat(10), // too long to be one clear request
    ]) expect([text, pick(text)]).toEqual([text, null]);
  });
  it('only a skill the server lists and marks local can be picked', () => {
    expect(pick('무음 구간을 잘라줘', served)).toBe('silence');
    expect(pick('자동 자막 만들어줘', served)).toBeNull(); // not served
    expect(pick('무음 잘라줘', [sk('silence', false)])).toBeNull(); // would use a subscription: stays free text
    expect(skillForText('자동 자막 만들어줘', BUILTIN_SKILLS)?.builtin).toBe('captions');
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
  it('a run keeps the request that started it across progress updates, and only then', () => {
    const run = (status: 'running' | 'ready', request?: string) => ({ id: 'r', kind: 'run' as const, source: 'skill' as const, title: { ko: 'a', en: 'a' }, status, steps: [], ...(request ? { request } : {}) });
    let items = upsertRun([], run('running', '무음 구간을 잘라줘'));
    items = upsertRun(items, run('ready'));
    expect(items).toEqual([run('ready', '무음 구간을 잘라줘')]);
    saveThread('p1', items);
    expect(loadThread('p1')).toEqual(items);
    expect(loadThread('p2')).toEqual([]); // another session never sees it
    expect(upsertRun([], run('ready'))[0]).not.toHaveProperty('request'); // a button-started run has none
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
