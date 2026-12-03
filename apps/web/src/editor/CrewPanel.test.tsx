// @vitest-environment jsdom
import './ui/test-dom.ts';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { ACTIVITY_REVERT_MS, CrewPanel, activityText, callProgress, crewGroups, crewRequest, defaultLanguage, fallbackPlan, parsePlan, pillLabel, planTip, startCrew, type CrewJob } from './CrewPanel.tsx';
import { NEUTRAL_TITLE, sanitizeForDirector } from './DirectorPanel.tsx';
import { UIProvider } from './ui/index.ts';

const base: EditorProject = {
  version: 1, title: '비밀 제목', aspect: '16:9', muted: false,
  clips: [{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 4000 }],
  captions: [{ id: 'k1', clipId: 'c1', startMs: 500, endMs: 1500, text: '안녕하세요' }],
};
const agent = (role: string, title: string, over: Partial<CrewJob['agents'][number]> = {}) => ({ role, title, provider: 'mock', model: 'm-1', color: '#0FA37F', state: 'thinking' as const, activity: '편집 구상', steps: [], ...over });

describe('crewRequest', () => {
  it('fixed role order, sanitised project, consent, and sharing only where a selected role can use it', () => {
    const r = crewRequest(base, ['motion', 'cut'], ' 다듬어 주세요 ', { text: true, frames: true });
    expect(r.roles).toEqual(['cut', 'motion']);
    expect(r).toMatchObject({ instruction: '다듬어 주세요', consent: true, shareText: false, shareFrames: true });
    expect(r.project).toEqual(sanitizeForDirector(base, false));
    expect(r.project.title).toBe(NEUTRAL_TITLE);
    expect(JSON.stringify(r)).not.toContain('안녕하세요');
    expect(r).not.toHaveProperty('overrides');
    const c = crewRequest(base, ['caption'], 'x', { text: true, frames: true });
    expect(c).toMatchObject({ shareText: true, shareFrames: false });
    expect(c.project.captions[0]!.text).toBe('안녕하세요');
  });
  it('overrides: only selected roles, empty and malformed values dropped', () => {
    const r = crewRequest(base, ['cut', 'audio'], 'x', { text: false, frames: false }, { cut: { model: 'opus', effort: 'high' }, audio: { model: 'bad model!' }, motion: { provider: 'p' } });
    expect(r.overrides).toEqual({ cut: { model: 'opus', effort: 'high' } });
  });
  it('groups changes per agent and keeps a failed agent with its hint', () => {
    const g = crewGroups({ agents: [agent('cut', '컷', { state: 'done', steps: [{ op: 'ripple_delete', summary: '구간 삭제' }] }), agent('audio', '음성', { state: 'failed', error: '시간 초과' })] });
    expect(g).toEqual([{ title: '컷', color: '#0FA37F', lines: ['구간 삭제'] }, { title: '음성', color: '#0FA37F', lines: [], error: '시간 초과' }]);
  });
  it('activity text: the fresh edit wins, else the state phrase', () => {
    expect(activityText({ activity: '편집 구상', state: 'thinking' }, null)).toBe('편집 구상');
    expect(activityText({ activity: '편집 구상', state: 'thinking' }, '클립 분할')).toBe('클립 분할');
    expect(activityText({ activity: '', state: 'waiting' }, null)).toBe('대기');
  });
});

describe('CrewPanel', () => {
  let calls: { method: string; path: string; body?: any }[];
  let polls: CrewJob[];
  beforeEach(() => {
    calls = [];
    polls = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = String(url).replace('/api', ''), method = init.method ?? 'GET';
      calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (path === '/editor/director/status') return json({ providers: [], recommended: null });
      if (method === 'POST' && path === '/editor/crew/plan') {
        const b = JSON.parse(String(init.body));
        const rows = b.roles.map((role: string) => ({ role, planned: role === 'translate' ? 3 : 1, done: 0 }));
        return json({ total: rows.reduce((n: number, r: { planned: number }) => n + r.planned, 0), calls: rows, limits: { clips: 500, minutes: 60, windowMinutes: 12 } });
      }
      if (method === 'POST' && path === '/editor/crew/jobs') return json({ id: 'j1', status: 'running', message: '', agents: [agent('cut', '컷', { state: 'waiting', activity: '대기' })] }, 202);
      if (method === 'GET' && path === '/editor/crew/jobs/j1') {
        // Repeated real polls see the same running snapshot until a newer event arrives.
        // Do not replace the final simulated agents with a different cut-only job on the next tick.
        const next = polls.length === 1 && polls[0]?.status === 'running' ? polls[0] : polls.shift();
        return json(next ?? { id: 'j1', status: 'running', message: '', agents: [agent('cut', '컷')] });
      }
      if (method === 'DELETE') return json({ id: 'j1', status: 'cancelled', message: '', agents: [] });
      return json({ error: { code: 'not_found', message: 'x' } }, 404);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());
  const mount = (over: Partial<Parameters<typeof CrewPanel>[0]> = {}) => {
    const spies = { onCrewChange: vi.fn(), onPreview: vi.fn((_p: unknown, _b: EditorProject) => true) };
    const props = { project: base, projectId: 'p1', blocked: false, latest: () => base, onBusy: vi.fn(), onCreate: vi.fn(async () => {}), pollMs: 5, planMs: 5, ...spies, ...over };
    render(<UIProvider><CrewPanel {...props} /></UIProvider>);
    return spies;
  };
  const submits = () => calls.filter((c) => c.method === 'POST' && c.path === '/editor/crew/jobs');

  it('chips toggle (multi-select), 전체 is exclusive, nothing is sent before 맡기기', () => {
    mount();
    const chip = (id: string) => screen.getByTestId('agent-role-' + id);
    expect(chip('cut').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(chip('audio'));
    expect(chip('audio').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(chip('cut'));
    fireEvent.click(chip('audio'));
    expect(chip('audio').getAttribute('aria-pressed'), 'the last role cannot be switched off').toBe('true');
    fireEvent.click(chip('all'));
    expect(chip('all').getAttribute('aria-pressed')).toBe('true');
    expect(chip('audio').getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('crew-brief')).toBeNull();
    fireEvent.click(chip('caption'));
    expect(chip('all').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('director-safe-text')).toBeTruthy();
    expect(screen.queryByTestId('director-safe-frame'), 'frames only with 모션').toBeNull();
    expect(submits()).toHaveLength(0);
  });

  it('runs one crew job: rows per agent, onCrewChange on every poll, one proposal with groups', async () => {
    const p = mount();
    fireEvent.click(screen.getByTestId('agent-role-audio'));
    polls.push(
      { id: 'j1', status: 'running', message: '', agents: [agent('cut', '컷', { state: 'acting', activity: '편집 적용', steps: [{ op: 'ripple_delete', summary: '구간 삭제 0:01' }] })] },
      { id: 'j1', status: 'ready', message: '', agents: [agent('cut', '컷', { state: 'done', activity: '편집 1개', steps: [{ op: 'ripple_delete', summary: '구간 삭제 0:01' }] })], proposal: { project: sanitizeForDirector(base, false), summary: '정리했습니다', details: ['컷: 구간 삭제 0:01'], engine: 'mock' } },
    );
    fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(() => expect(screen.getByTestId('crew-agent-cut')).toBeTruthy());
    expect(screen.getByTestId('director-cancel').textContent).toContain('중지');
    await waitFor(() => expect(p.onPreview).toHaveBeenCalledTimes(1));
    expect(submits()).toHaveLength(1);
    expect(submits()[0]!.body).toMatchObject({ roles: ['cut', 'audio'], consent: true, shareText: false, shareFrames: false });
    expect(submits()[0]!.body.project.title).toBe(NEUTRAL_TITLE);
    const [proposal, from] = p.onPreview.mock.calls[0]! as unknown as [any, EditorProject];
    expect(from).toBe(base);
    expect(proposal.project.title, 'title restored locally').toBe(base.title);
    expect(proposal.project.captions[0].text).toBe('안녕하세요');
    expect(proposal.role).toBe('컷·음성');
    expect(proposal.groups).toEqual([{ title: '컷', color: '#0FA37F', lines: ['구간 삭제 0:01'] }]);
    expect(p.onCrewChange.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(p.onCrewChange.mock.calls.at(-1)![0]).toMatchObject({ status: 'ready' });
    expect(screen.getByTestId('director-submit')).toBeTruthy();
  });

  it('shows the latest edit beside the agent and reverts to the state phrase after 1.5 s', async () => {
    mount();
    polls.push({ id: 'j1', status: 'running', message: '', agents: [agent('cut', '컷', { state: 'acting', activity: '편집 적용', steps: [{ op: 'split_clip', summary: '클립 분할 0:02' }] })] });
    for (let i = 0; i < 400; i++) polls.push({ id: 'j1', status: 'running', message: '', agents: [agent('cut', '컷', { state: 'acting', activity: '편집 적용', steps: [{ op: 'split_clip', summary: '클립 분할 0:02' }] })] });
    fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(() => expect(screen.getByTestId('crew-activity').textContent).toBe('클립 분할 0:02'));
    await waitFor(() => expect(screen.getByTestId('crew-activity').textContent).toBe('편집 적용'), { timeout: ACTIVITY_REVERT_MS + 1000 });
  });

  it('a partial agent is a warning with its hint, and a state this build does not know is neutral, never a failure', async () => {
    mount();
    polls.push({ id: 'j1', status: 'running', message: '', agents: [
      agent('translate', '번역', { state: 'partial', activity: '편집 8개 · 구간 3 실패', error: '구간 3/9을 마치지 못해 그 부분은 빠졌습니다.', failedWindows: [3] }),
      agent('color', '색', { state: 'paused' as never, activity: '' }),
    ] });
    fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(() => expect(screen.getByTestId('crew-agent-translate').getAttribute('data-state')).toBe('partial'));
    const partial = screen.getByTestId('crew-agent-translate');
    expect(partial.textContent).toContain('편집 8개 · 구간 3 실패');
    expect(partial.querySelector('[aria-label="일부 완료"]')).toBeTruthy(); expect(partial.querySelector('[aria-label="실패"]')).toBeNull();
    expect(partial.querySelector('[data-testid="crew-activity"]')!.getAttribute('title')).toContain('구간 3/9');
    const odd = screen.getByTestId('crew-agent-color');
    expect(odd.querySelector('[aria-label="상태 알 수 없음"]')).toBeTruthy(); expect(odd.querySelector('[aria-label="실패"]')).toBeNull();
    expect(crewGroups({ agents: [agent('translate', '번역', { state: 'partial', error: '구간 3 빠짐', steps: [{ op: 'set_translations', summary: '번역' }] })] })[0]).toMatchObject({ lines: ['번역'], error: '구간 3 빠짐' });
  });

  it('중지 cancels on the server and clears the presence; a failed agent shows its hint on its own row', async () => {
    const p = mount();
    polls.push({ id: 'j1', status: 'failed', message: '', error: '모든 담당이 실패했습니다', agents: [agent('cut', '컷', { state: 'failed', activity: '실패', error: '모델 응답이 형식에 맞지 않습니다' })] });
    fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(() => expect(screen.getByTestId('director-error')).toBeTruthy());
    const row = screen.getByTestId('crew-agent-cut');
    expect(row.getAttribute('data-state')).toBe('failed');
    expect(row.textContent).toContain('모델 응답이 형식에 맞지 않습니다');
    expect(p.onPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('director-retry'));
    await waitFor(() => expect(screen.getByTestId('director-cancel')).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByTestId('director-cancel')); });
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/editor/crew/jobs/j1')).toBe(true));
    expect(p.onCrewChange.mock.calls.at(-1)![0]).toBeNull();
    expect(screen.getByTestId('director-submit')).toBeTruthy();
  });

  const plans = () => calls.filter((c) => c.path === '/editor/crew/plan');
  it('cost: the plan route is asked on selection change (never with consent) and the calls show beside the button', async () => {
    mount();
    await waitFor(() => expect(plans()).toHaveLength(1));
    expect(plans()[0]!.body).toMatchObject({ roles: ['cut'], shareText: false, shareFrames: false });
    for (const k of ['consent', 'overrides', 'instruction', 'languages']) expect(plans()[0]!.body).not.toHaveProperty(k);
    expect(plans()[0]!.body.project.title).toBe(NEUTRAL_TITLE);
    expect(screen.getByTestId('crew-cost').textContent).toBe('호출 1회');
    fireEvent.click(screen.getByTestId('agent-role-translate'));
    await waitFor(() => expect(screen.getByTestId('crew-cost').textContent).toBe('호출 4회'));
    expect(screen.getByTestId('crew-cost').getAttribute('aria-label')).toBe('구독 호출 4회: 컷 1 · 번역 3');
    expect(plans().at(-1)!.body).toMatchObject({ roles: ['cut', 'translate'], shareText: true, languages: ['en'] });
    expect(submits()).toHaveLength(0);
  });
  it('번역: switches the text opt-in on with the reason, defaults to English for Korean captions, and refuses without the opt-in', async () => {
    mount();
    fireEvent.click(screen.getByTestId('agent-role-translate'));
    const text = screen.getByTestId('director-safe-text');
    expect(text.getAttribute('aria-pressed')).toBe('true');
    expect(text.getAttribute('aria-label')).toBe('자막 글자 보내기 · 번역에 필요');
    expect(screen.getByTestId('crew-languages').textContent).toBe('en');
    fireEvent.click(text);
    expect(screen.getByTestId('director-submit').hasAttribute('disabled'), 'no words, no translation').toBe(true);
    fireEvent.click(screen.getByTestId('director-submit'));
    expect(submits()).toHaveLength(0);
    fireEvent.click(text);
    fireEvent.click(screen.getByTestId('agent-role-cut'));
    fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(() => expect(submits()).toHaveLength(1));
    expect(submits()[0]!.body).toMatchObject({ roles: ['translate'], shareText: true, languages: ['en'], consent: true });
    expect(submits()[0]!.body.project.captions[0].text).toBe('안녕하세요');
  });
  it('rows show window progress; startCrew() runs the same path and cannot opt in to sharing', async () => {
    mount();
    expect(startCrew({ roles: ['translate'], message: 'x' }), 'text toggle is off').toBe(false);
    expect(startCrew({ roles: ['nope'] })).toBe(false);
    polls.push({ id: 'j1', status: 'running', message: '', agents: [agent('motion', '모션', { calls: { planned: 3, done: 2 } }), agent('color', '색', { calls: { planned: 1, done: 0 } })] });
    for (let i = 0; i < 400; i++) polls.push({ id: 'j1', status: 'running', message: '', agents: [agent('motion', '모션', { calls: { planned: 3, done: 2 } }), agent('color', '색', { calls: { planned: 1, done: 0 } })] });
    let ok = false;
    act(() => { ok = startCrew({ roles: ['color', 'motion'], message: '스타일대로 넣어 주세요' }); });
    expect(ok).toBe(true);
    await waitFor(() => expect(screen.getByTestId('crew-agent-motion').querySelector('[data-testid="crew-progress"]')!.textContent).toBe('2/3'));
    expect(screen.getByTestId('crew-agent-color').querySelector('[data-testid="crew-progress"]')).toBeNull();
    expect(submits()[0]!.body).toMatchObject({ roles: ['motion', 'color'], instruction: '스타일대로 넣어 주세요', shareText: false, shareFrames: false, consent: true });
    expect(startCrew({ roles: ['cut'] }), 'one run at a time').toBe(false);
    expect(submits()).toHaveLength(1);
  });

  it('a result for an edited document is dropped as stale', async () => {
    const p = mount({ latest: () => ({ ...base }) });
    polls.push({ id: 'j1', status: 'ready', message: '', agents: [], proposal: { project: sanitizeForDirector(base, false), summary: 's', details: [], engine: 'e' } });
    fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(() => expect(screen.getByTestId('director-stale')).toBeTruthy());
    expect(p.onPreview).not.toHaveBeenCalled();
  });
});

describe('crew helpers (stage 4)', () => {
  it('translate leaves only with the text opt-in and a language; languages go in contract order', () => {
    expect(crewRequest(base, ['translate', 'cut'], 'x', { text: false, frames: false }, {}, ['en'])).toMatchObject({ roles: ['cut'], shareText: false });
    expect(crewRequest(base, ['translate'], 'x', { text: true, frames: false }, {}, []).roles).toEqual([]);
    const r = crewRequest(base, ['translate', 'color'], 'x', { text: true, frames: false }, {}, ['ja', 'en', 'xx']);
    expect(r).toMatchObject({ roles: ['color', 'translate'], shareText: true, languages: ['en', 'ja'] });
    expect(crewRequest(base, ['cut'], 'x', { text: true, frames: false }, {}, ['en'])).not.toHaveProperty('languages');
  });
  it('default language: English for Korean captions, Korean otherwise', () => {
    expect(defaultLanguage(base)).toBe('en');
    expect(defaultLanguage({ captions: [{ ...base.captions[0]!, text: 'Hello there, 2 things.' }] })).toBe('ko');
    expect(defaultLanguage({ captions: [] })).toBe('ko');
  });
  it('plan: per-role calls, defensive, with a one-call fallback', () => {
    const plan = parsePlan({ total: 4, calls: [{ role: 'translate', planned: 3, done: 0 }, { role: 'cut', planned: 1, done: 0 }] }, ['cut', 'translate'])!;
    expect(plan).toEqual({ total: 4, rows: [{ role: 'cut', planned: 1 }, { role: 'translate', planned: 3 }] });
    expect(planTip(plan)).toBe('컷 1 · 번역 3');
    expect(parsePlan({ calls: [{ role: 'cut', planned: 2 }] }, ['cut'])!.total).toBe(2);
    for (const junk of [null, {}, { calls: 'x' }, { calls: [{ role: 'cut', planned: -1 }] }, { calls: [{ role: 'audio', planned: 1 }] }]) expect(parsePlan(junk, ['cut'])).toBeNull();
    expect(fallbackPlan(['cut', 'audio'])).toMatchObject({ total: 2, estimated: true });
  });
  it('pill = subscription · model label, never the transport; progress only for windowed work', () => {
    const p = { id: 'gjc', label: 'GJC', subscription: 'ChatGPT', via: 'GJC', available: true, detail: '', color: '', defaultModel: 'm', efforts: [], models: [{ id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' }] };
    expect(pillLabel(p, 'gpt-5.6-sol')).toBe('ChatGPT · GPT-5.6 Sol');
    expect(pillLabel(p, 'custom-id')).toBe('ChatGPT · custom-id');
    expect(pillLabel(null, '')).toBe('기본');
    expect(callProgress({ calls: { planned: 3, done: 5 } })).toBe('3/3');
    expect(callProgress({ calls: { planned: 1, done: 1 } })).toBe('');
    expect(callProgress({})).toBe('');
  });
});

describe('single prompt routing and presets', () => {
  let calls: { method: string; path: string; body?: any }[];
  let store: any[];
  beforeEach(() => {
    calls = []; store = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = String(url).replace('/api', ''), method = init.method ?? 'GET', body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (path === '/editor/director/status') return json({ providers: [], recommended: null });
      if (path === '/editor/crew/plan') return json({ total: body.roles.length, calls: body.roles.map((role: string) => ({ role, planned: 1, done: 0 })) });
      if (path === '/editor/tools/list_crew_presets') return json({ presets: store });
      if (path === '/editor/tools/save_crew_preset') { const p = { id: 'p' + store.length, ...body, roles: body.roles ?? null }; store.push(p); return json({ preset: p }); }
      if (path === '/editor/tools/delete_crew_preset') { store = store.filter((x) => x.id !== body.id); return json({ deleted: true }); }
      return json({ error: { code: 'not_found', message: 'x' } }, 404);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());
  const mount = () => render(<UIProvider><CrewPanel project={base} projectId="p1" blocked={false} latest={() => base} onBusy={vi.fn()} onCreate={vi.fn(async () => {})} onPreview={vi.fn(() => true)} pollMs={5} planMs={5} /></UIProvider>);
  const chip = (id: string) => screen.getByTestId('agent-role-' + id);

  it('typing routes roles with reasons; a chip is a manual override; sharing is never switched on', () => {
    mount();
    fireEvent.change(screen.getByTestId('crew-brief'), { target: { value: '자막 오탈자 고치고 색감 맞춰 주세요' } });
    expect(chip('caption').getAttribute('aria-pressed')).toBe('true');
    expect(chip('color').getAttribute('aria-pressed')).toBe('true');
    expect(chip('cut').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('crew-route-why').textContent).toContain('자막: 자막, 오탈자');
    expect(screen.getByTestId('director-safe-text').getAttribute('aria-pressed')).not.toBe('true');
    fireEvent.click(chip('audio'));
    expect(screen.getByTestId('crew-route').getAttribute('data-source')).toBe('manual');
    expect(screen.getByTestId('crew-route-override').textContent).toContain('+음성');
    fireEvent.change(screen.getByTestId('crew-brief'), { target: { value: 'Trim silences' } });
    expect(chip('audio').getAttribute('aria-pressed'), 'manual stays').toBe('true');
    fireEvent.click(screen.getByTestId('crew-auto'));
    expect(chip('cut').getAttribute('aria-pressed')).toBe('true');
    expect(chip('audio').getAttribute('aria-pressed')).toBe('false');
  });
  it('no match keeps the roles and says so instead of guessing', () => {
    mount();
    fireEvent.change(screen.getByTestId('crew-brief'), { target: { value: '안녕' } });
    expect(chip('cut').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('crew-route-why').textContent).toContain('담당을 직접 고르세요');
  });
  it('save / apply / delete a preset; nothing about consent or sharing is sent', async () => {
    mount();
    fireEvent.change(screen.getByTestId('crew-brief'), { target: { value: '무음 잘라 주세요' } });
    fireEvent.click(chip('audio'));
    fireEvent.click(await screen.findByTestId('crew-presets'));
    fireEvent.change(screen.getByTestId('crew-preset-name'), { target: { value: '정리' } });
    fireEvent.click(screen.getByTestId('crew-preset-save'));
    await waitFor(() => expect(screen.getByTestId('crew-preset-apply-p0')).toBeTruthy());
    const saved = calls.find((c) => c.path === '/editor/tools/save_crew_preset')!.body;
    expect(saved).toEqual({ name: '정리', prompt: '무음 잘라 주세요', roles: ['cut', 'audio'] });
    fireEvent.change(screen.getByTestId('crew-brief'), { target: { value: 'x' } });
    fireEvent.click(chip('color'));
    fireEvent.click(screen.getByTestId('crew-preset-apply-p0'));
    expect((screen.getByTestId('crew-brief') as HTMLTextAreaElement).value).toBe('무음 잘라 주세요');
    expect(chip('audio').getAttribute('aria-pressed')).toBe('true');
    expect(chip('color').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByTestId('crew-preset-delete-p0'));
    await waitFor(() => expect(screen.queryByTestId('crew-preset-apply-p0')).toBeNull());
    expect(calls.filter((c) => c.path === '/editor/crew/jobs')).toHaveLength(0);
  });
});
