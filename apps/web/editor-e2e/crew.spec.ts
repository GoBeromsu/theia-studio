/**
 * Crew composer E2E. Real web + real projects API; ONLY the subscription surfaces are faked in-page with page.route
 * (/api/editor/agents/settings and /api/editor/crew/**), so no provider can be reached (networkFence blocks the rest).
 */
import type { APIRequestContext, Page, Route } from '@playwright/test';
import type { EditorProject } from '../../../contracts/editor.ts';
import { openAgent } from './workbench-fixture.ts';
import { expect, persisted, sample, saved, test } from './fixtures.ts';

const ui = (p: Page, id: string) => p.getByTestId(id);
const TRIM_MS = 400;
type Mode = 'ok' | 'hang' | 'partial' | 'fail';
const TITLES: Record<string, string> = { cut: '컷', audio: '음성', caption: '자막', motion: '모션', color: '색', translate: '번역' };
const provider = { id: 'mock', label: '모의 경유', subscription: '모의 구독', via: 'Mock CLI', available: true, detail: 'e2e', color: '#0FA37F', defaultModel: 'mock-1', efforts: ['low', 'high'], models: [{ id: 'mock-1', label: 'Mock 1', suggested: true }, { id: 'mock-2', label: 'Mock 2', suggested: true }] };
const settingsView = {
  settings: { roles: {}, showAgentsAtWork: true }, providers: [provider], recommended: 'mock', efforts: ['low', 'high'], modelPattern: '^[A-Za-z0-9._:/-]{1,80}$',
  roles: ['director', 'cut', 'audio', 'caption', 'motion', 'shorts', 'translate', 'color'].map(id => ({ id, title: TITLES[id] ?? id, assigned: { provider: 'mock', model: 'mock-1' } })),
};
function trimmed(submitted: EditorProject) {
  const [first, ...rest] = submitted.clips;
  const clips = [{ ...first!, inMs: first!.inMs + TRIM_MS, outMs: first!.outMs - TRIM_MS }, ...rest];
  const captions = submitted.captions.filter(c => { const k = clips.find(x => x.id === c.clipId); return k && c.startMs >= k.inMs && c.endMs <= k.outMs; });
  return { ...submitted, clips, captions };
}
async function mockCrew(page: Page, mode: Mode) {
  const log = { submits: [] as any[], plans: [] as any[], polls: 0, cancels: 0, other: [] as string[] };
  let job: any = null;
  await page.route('**/api/editor/agents/settings', r => r.fulfill({ json: settingsView }));
  await page.route('**/api/editor/crew/**', async (route: Route) => {
    const req = route.request(), path = new URL(req.url()).pathname.replace('/api/editor/crew', '');
    if (req.method() === 'POST' && path === '/plan') {
      const body = req.postDataJSON(); log.plans.push(body);
      const calls = body.roles.map((role: string) => ({ role, planned: role === 'translate' ? 3 : 1, done: 0 }));
      return route.fulfill({ json: { total: calls.reduce((n: number, c: { planned: number }) => n + c.planned, 0), calls, limits: { clips: 500, minutes: 60, windowMinutes: 12 } } });
    }
    if (req.method() === 'POST' && path === '/jobs') {
      const body = req.postDataJSON(); log.submits.push(body);
      job = { id: 'crew-1', status: 'running', message: '', body, agents: body.roles.map((role: string) => ({ role, title: TITLES[role], provider: 'mock', model: body.overrides?.[role]?.model ?? 'mock-1', color: '#0FA37F', state: 'waiting', activity: '대기', steps: [], calls: { planned: role === 'translate' ? 3 : 1, done: 0 } })) };
      const { body: _b, ...view } = job; return route.fulfill({ status: 202, json: view });
    }
    if (job && path === '/jobs/crew-1') {
      if (req.method() === 'DELETE') { log.cancels++; job.status = 'cancelled'; }
      else if (job.status === 'running') {
        log.polls++;
        if (log.polls === 1 || mode === 'hang') for (const a of job.agents) Object.assign(a, { state: 'thinking', activity: '편집 구상', calls: { planned: a.calls.planned, done: Math.min(2, a.calls.planned - 1) } });
        else if (mode === 'fail') { for (const a of job.agents) Object.assign(a, { state: 'failed', activity: '실패', error: '모의 담당 오류' }); Object.assign(job, { status: 'failed', error: '모든 담당이 실패했습니다' }); }
        else {
          job.agents.forEach((a: any, i: number) => (mode === 'partial' && i > 0
            ? Object.assign(a, { state: 'failed', activity: '실패', error: '모의 담당 오류' })
            : Object.assign(a, { state: 'done', activity: '편집 2개', steps: [{ op: 'trim_clip', summary: '클립 앞 0.4초 정리', target: { lane: 'video', clipId: job.body.project.clips[0].id } }, { op: 'trim_clip', summary: '클립 뒤 0.4초 정리', target: { lane: 'video' } }] })));
          Object.assign(job, { status: 'ready', proposal: { project: trimmed(job.body.project), summary: `앞뒤 ${TRIM_MS}ms를 정리했습니다`, details: ['컷: 클립 앞 0.4초 정리'], engine: 'mock/e2e' } });
        }
      }
      const { body: _b, ...view } = job; return route.fulfill({ json: view });
    }
    // The panel also asks whether another tab or the CLI started a job for this project; this mock has none.
    if (req.method() === 'GET' && path === '/jobs/latest') return route.fulfill({ json: { job: null } });
    log.other.push(`${req.method()} ${path}`); return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'mock' } } });
  });
  return log;
}
async function open(page: Page, request: APIRequestContext, mode: Mode = 'ok') {
  const log = await mockCrew(page, mode);
  const original = await sample(page, request);
  await openAgent(page);
  await expect(ui(page, 'crew-panel')).toBeVisible();
  return { original, log };
}

test('composer: chips with model pills, one prompt, icon share toggles, cost in the tooltip; nothing is sent on open', async ({ page, request }) => {
  const { log } = await open(page, request, 'hang');
  await expect(ui(page, 'agent-role-cut')).toHaveAttribute('aria-pressed', 'true');
  for (const id of ['cut', 'audio', 'caption', 'motion', 'color', 'translate']) await expect(ui(page, `crew-model-${id}`)).toHaveText('모의 구독 · Mock 1');
  await expect(ui(page, 'director-safe-text')).toHaveCount(0); await expect(ui(page, 'director-safe-frame')).toHaveCount(0);
  await ui(page, 'agent-role-caption').click(); await ui(page, 'agent-role-motion').click();
  await expect(ui(page, 'director-safe-text')).toHaveAttribute('aria-pressed', 'false');
  await expect(ui(page, 'director-safe-frame')).toHaveAttribute('aria-pressed', 'false');
  await ui(page, 'director-safe-text').hover();
  await expect(page.locator('[data-ui="tip"] > span').first()).toHaveText('자막 글자 보내기');
  await ui(page, 'director-submit').hover();
  await expect(page.locator('[data-ui="tip"] > span').first()).toHaveText('구독 호출 3회');
  await expect(ui(page, 'crew-cost')).toHaveText('호출 3회');
  await ui(page, 'crew-cost').hover();
  await expect(page.locator('[data-ui="tip"] > span').first()).toHaveText('컷 1 · 자막 1 · 모션 1');
  // Idea presets only fill the prompt.
  await ui(page, 'director-presets').click();
  await ui(page, 'director-preset-cut-retake').click();
  await expect(ui(page, 'crew-brief')).toHaveValue(/같은 말/);
  await expect(ui(page, 'crew-panel').locator('p')).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(log.submits).toHaveLength(0); expect(log.polls).toBe(0); expect(log.other).toEqual([]);
  for (const p of log.plans) { expect(p).not.toHaveProperty('consent'); expect(p.project.title).toBe('편집 프로젝트'); }
});

test('맡기기 → per-agent rows → ONE proposal grouped by agent; override applies to this run; 적용 is one undo step', async ({ page, request }) => {
  const { original, log } = await open(page, request);
  await ui(page, 'agent-role-audio').click();
  await ui(page, 'crew-model-audio').click();
  await ui(page, 'crew-override-model').fill('mock-2');
  await page.keyboard.press('Escape');
  await expect(ui(page, 'crew-model-audio')).toHaveText('모의 구독 · Mock 2');
  await ui(page, 'crew-brief').fill('앞뒤를 조금 정리해 주세요');
  await ui(page, 'director-submit').click();
  await expect(ui(page, 'crew-agent-cut')).toBeVisible(); await expect(ui(page, 'crew-agent-audio')).toContainText('Mock 2');
  await expect(ui(page, 'proposal-role')).toHaveText('컷·음성 담당의 편집안');
  expect(log.submits).toHaveLength(1);
  expect(log.submits[0]).toMatchObject({ roles: ['cut', 'audio'], consent: true, shareText: false, shareFrames: false, instruction: '앞뒤를 조금 정리해 주세요', overrides: { audio: { model: 'mock-2' } } });
  expect(log.submits[0].project.title, 'real title never sent').not.toBe(original.project.title);
  expect(log.submits[0].project.captions.map((c: { text: string }) => c.text)).toEqual(original.project.captions.map((_, i) => `[C${i + 1}]`));
  const changes = ui(page, 'proposal-changes');
  await expect(changes.locator('summary')).toHaveText('변경 4건');
  await expect(changes.locator('li').first(), 'collapsed by default').toBeHidden();
  await changes.locator('summary').click();
  await expect(ui(page, 'proposal-group')).toHaveCount(2);
  await expect(ui(page, 'proposal-group').first()).toContainText('컷');
  expect((await saved(request, original.id)).project, 'reviewing saves nothing').toEqual(original.project);
  await ui(page, 'proposal-apply').click();
  const after = await persisted(request, original.id, p => p.clips[0]!.inMs === original.project.clips[0]!.inMs + TRIM_MS);
  expect(after.title).toBe(original.project.title);
  const kept = new Map(original.project.captions.map(c => [c.id, c.text]));
  for (const c of after.captions) expect(c.text, 'caption words restored locally').toBe(kept.get(c.id));
  await page.getByRole('button', { name: '실행 취소', exact: true }).click();
  await expect.poll(async () => (await saved(request, original.id)).project).toEqual(original.project);
  expect(log.submits).toHaveLength(1);
});

test('running: the button keeps its size, hover swaps to 중지, and stop cancels on the server', async ({ page, request }) => {
  const { original, log } = await open(page, request, 'hang');
  const idle = await ui(page, 'director-submit').boundingBox();
  await page.mouse.move(5, 5);
  await ui(page, 'director-submit').click();
  const stop = ui(page, 'director-cancel');
  await expect(stop).toBeVisible();
  await expect(ui(page, 'crew-agent-cut')).toHaveAttribute('data-state', 'thinking');
  await expect(ui(page, 'crew-agent-cut').getByTestId('crew-activity')).toHaveText('편집 구상');
  await page.mouse.move(5, 5);
  const away = await stop.boundingBox();
  await expect(stop.getByText('중지')).toBeHidden();
  await stop.hover();
  await expect(stop.getByText('중지')).toBeVisible();
  const over = await stop.boundingBox();
  expect(over).toEqual(away);
  expect(Math.abs(over!.width - idle!.width)).toBeLessThanOrEqual(1); expect(over!.height).toBe(idle!.height);
  await stop.click();
  await expect.poll(() => log.cancels).toBe(1);
  await expect(ui(page, 'director-submit')).toBeVisible();
  await expect(ui(page, 'crew-agents')).toHaveCount(0);
  expect((await saved(request, original.id)).project).toEqual(original.project);
});

test('one failed agent fails alone (others still merge); all failed shows each error on its own row', async ({ page, request }) => {
  const { log } = await open(page, request, 'partial');
  await ui(page, 'agent-role-audio').click();
  await ui(page, 'director-submit').click();
  await expect(ui(page, 'proposal-role')).toBeVisible();
  await ui(page, 'proposal-changes').locator('summary').click();
  await expect(ui(page, 'proposal-group').nth(1)).toContainText('음성'); await expect(ui(page, 'proposal-group').nth(1)).toContainText('실패');
  await ui(page, 'director-reject').click();
  expect(log.submits).toHaveLength(1);
});

test('all agents failed: inline error per row, retry is explicit, nothing changes', async ({ page, request }) => {
  const { original, log } = await open(page, request, 'fail');
  await ui(page, 'director-submit').click();
  await expect(ui(page, 'director-error')).toBeVisible();
  await expect(ui(page, 'crew-agent-cut')).toHaveAttribute('data-state', 'failed');
  await expect(ui(page, 'crew-agent-cut')).toContainText('모의 담당 오류');
  await expect(ui(page, 'director-retry')).toBeVisible();
  expect(log.submits).toHaveLength(1);
  expect((await saved(request, original.id)).project).toEqual(original.project);
});

test('번역: text opt-in switches on with the reason, languages picker, cost counts windows, rows show 2/3', async ({ page, request }) => {
  const { original, log } = await open(page, request, 'hang');
  await ui(page, 'agent-role-translate').click();
  const text = ui(page, 'director-safe-text');
  await expect(text).toHaveAttribute('aria-pressed', 'true');
  await text.hover();
  await expect(page.locator('[data-ui="tip"] > span').first()).toHaveText('자막 글자 보내기 · 번역에 필요');
  await expect(ui(page, 'crew-cost')).toHaveText('호출 4회');
  await ui(page, 'crew-languages').click();
  for (const id of ['en', 'ko', 'ja', 'zh', 'es', 'de', 'fr', 'vi', 'id', 'pt']) await expect(ui(page, `crew-language-${id}`)).toBeVisible();
  await expect(ui(page, 'crew-language-list')).toContainText('日本語');
  const first = (await ui(page, 'crew-languages').textContent())!.trim();
  await ui(page, first === 'en' ? 'crew-language-ja' : 'crew-language-en').click();
  await page.keyboard.press('Escape');
  // Without the words there is no translation: the button says why and sends nothing.
  await text.click();
  await expect(ui(page, 'director-submit')).toBeDisabled();
  await text.click();
  await ui(page, 'director-submit').click();
  await expect(ui(page, 'crew-agent-translate').getByTestId('crew-progress')).toHaveText('2/3');
  await expect(ui(page, 'crew-agent-cut').getByTestId('crew-progress')).toHaveCount(0);
  await expect(ui(page, 'crew-agent-cut')).toHaveAttribute('data-state', 'thinking'); await expect(ui(page, 'crew-agent-translate')).toHaveAttribute('data-state', 'thinking');
  expect(log.submits).toHaveLength(1);
  expect(log.submits[0]).toMatchObject({ roles: ['cut', 'translate'], shareText: true, consent: true });
  expect(log.submits[0].languages).toHaveLength(2); expect(log.submits[0].languages).toContain(first);
  expect(log.submits[0].project.captions.map((c: { text: string }) => c.text)).toEqual(original.project.captions.map(c => c.text));
  expect(log.submits[0].project.title).not.toBe(original.project.title);
  await ui(page, 'director-cancel').click();
  await expect.poll(() => log.cancels).toBe(1);
});
