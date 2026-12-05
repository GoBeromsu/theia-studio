/**
 * Chat panel E2E: the centre column of the agent layout (the right-hand results tab in the classic one). Real web + real projects API on the fixture's own loopback ports and temp data root.
 * The skills routes (/api/editor/skills/**) and every subscription surface (/api/editor/agents/settings,
 * /api/editor/agents/connections, /api/editor/crew/**) are faked in-page, so no provider can be reached.
 */
import type { Page } from '@playwright/test';
import { expect, persisted, sample, saved, scrub, test } from './fixtures.ts';

const ui = (p: Page, id: string) => p.getByTestId(id);
const provider = { id: 'mock', label: '모의 경유', subscription: '모의 구독', via: 'Mock CLI', available: false, detail: 'e2e', color: '#0FA37F', defaultModel: 'mock-1', efforts: [], models: [{ id: 'mock-1', label: 'Mock 1', suggested: true }] };
const settingsView = (available: boolean) => ({
  settings: { roles: {}, showAgentsAtWork: true }, providers: [{ ...provider, available }], recommended: 'mock', efforts: [], modelPattern: '^[A-Za-z0-9._:/-]{1,80}$',
  roles: ['director', 'cut', 'audio', 'caption', 'motion', 'shorts', 'translate', 'color'].map(id => ({ id, title: id, assigned: { provider: 'mock', model: 'mock-1' } })),
});
const SKILLS = [
  { id: 'auto-edit', slash: ['/자동편집', '/auto'], title: { ko: '자동 편집', en: 'Auto edit' }, description: { ko: '무음, 자막, 음량을 한 번에 정리합니다', en: 'Silence, captions and loudness in one go' }, local: true, read_only: false, steps: [], args: {} },
  { id: 'silence', slash: ['/무음', '/silence'], title: { ko: '무음 줄이기', en: 'Trim silence' }, description: { ko: '말이 없는 구간을 줄입니다', en: 'Shortens the silent parts' }, local: true, read_only: false, steps: [], args: {} },
  { id: 'review', slash: ['/검토', '/review'], title: { ko: '편집 검토', en: 'Review' }, description: { ko: '편집본을 점검합니다', en: 'Checks the edit' }, local: false, read_only: true, steps: [], args: {} },
];
const step = (n: number, tool: string, ko: string, status: string, summary: string | null) => ({ n, tool, title: { ko, en: ko }, args_summary: n === 1 ? 'min_ms=400' : 'dry_run=false', status, summary: summary ? { ko: summary, en: summary } : null, ms: status === 'done' ? 20 : null });
/** The run as each successive poll sees it: steps appear and finish one by one, then a draft is ready. */
const POLLS = [
  { status: 'running', steps: [step(1, 'analyze_silence', '무음 구간 찾기', 'running', null), step(2, 'apply_commands', '무음 구간 자르기', 'pending', null)] },
  { status: 'running', steps: [step(1, 'analyze_silence', '무음 구간 찾기', 'done', '3곳 찾음'), step(2, 'apply_commands', '무음 구간 자르기', 'running', null)] },
  { status: 'ready', steps: [step(1, 'analyze_silence', '무음 구간 찾기', 'done', '3곳 찾음'), step(2, 'apply_commands', '무음 구간 자르기', 'done', '2.4초 줄임')], draft_id: 'draft-e2e', result: { summary: { ko: '무음 3곳을 줄인 초안입니다', en: 'A draft with 3 silences trimmed' }, review: { errors: 0, warnings: 1, notes: 2 } } },
];
async function mock(page: Page, o: { available?: boolean; skills?: boolean } = {}) {
  const log = { jobs: 0, runs: [] as unknown[], polls: 0, lists: 0 };
  await page.route('**/api/editor/agents/settings', r => r.fulfill({ json: settingsView(!!o.available) }));
  await page.route('**/api/editor/agents/connections', r => r.fulfill({ json: { providers: [{ id: 'mock', label: '모의 경유', subscription: '모의 구독', via: 'Mock CLI', installed: true, available: !!o.available, enabled: true, detail: 'e2e', login_hint: '터미널에서 mock login 을 실행하세요', checked_at: '2026-01-01T00:00:00Z', state: o.available ? 'connected' : 'login_needed' }], inbound: { enabled: false, last_seen_at: null, calls: 0, mcp_url: null } } }));
  await page.route('**/api/editor/crew/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname.replace('/api/editor/crew', '');
    if (req.method() === 'POST' && path === '/plan') { const roles = req.postDataJSON().roles as string[]; return route.fulfill({ json: { total: roles.length, calls: roles.map(role => ({ role, planned: 1, done: 0 })) } }); }
    if (req.method() === 'POST' && path === '/jobs') { log.jobs++; return route.fulfill({ status: 500, json: { error: { code: 'mock', message: 'must not be reached' } } }); }
    if (path.startsWith('/jobs/latest')) return route.fulfill({ json: { job: null } });
    return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'mock' } } });
  });
  await page.route(/\/api\/editor\/skills(\/|\?|$)/, async route => {
    const req = route.request(), path = new URL(req.url()).pathname.replace('/api/editor/skills', '');
    if (o.skills === false) return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'no such route' } } });
    if (req.method() === 'GET' && path === '') { log.lists++; return route.fulfill({ json: { skills: SKILLS } }); }
    if (req.method() === 'POST' && path === '/runs') { log.runs.push(req.postDataJSON()); return route.fulfill({ status: 202, json: { id: 'run-e2e' } }); }
    if (path === '/runs/latest') return route.fulfill({ json: { run: null } });
    if (req.method() === 'GET' && path === '/runs/run-e2e') { const v = POLLS[Math.min(log.polls++, POLLS.length - 1)]!; return route.fulfill({ json: { id: 'run-e2e', skill: 'silence', project_id: 'coastline', started_at: '2026-01-01T00:00:00Z', ended_at: null, result: null, ...v } }); }
    return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'mock' } } });
  });
  return log;
}
const playhead = (page: Page) => page.getByTestId('tl-playhead').getAttribute('data-time-ms');
const REQUEST = '인트로를 더 짧게 잘라줘', PLAIN = '무음 구간을 잘라줘';
async function open(page: Page, request: Parameters<typeof sample>[1]) {
  const original = await sample(page, request);
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  return original;
}

test('the chat is the default tab of the centre column; ⌘K and / focus it; nothing is requested while typing; an unavailable provider gives the reason and the Settings link; a reload restores the thread', async ({ page, request }, info) => {
  const log = await mock(page, { available: false });
  const original = await open(page, request);

  // Agent layout (default): sessions | chat | monitor. The old centre composer is gone; the chat is the first, selected tab.
  await expect(ui(page, 'composer-slot')).toHaveCount(0);
  await expect(page.locator('.wb-dock-tabs button').first()).toHaveText('채팅');
  await expect(ui(page, 'dock-chat')).toHaveAttribute('aria-pressed', 'true');
  for (const id of ['dock-cut', 'dock-shorts', 'dock-thumbs']) await expect(ui(page, id)).toBeVisible();
  await expect(ui(page, 'cutroom')).toHaveAttribute('data-layout', 'agent');
  const dockBox = (await page.locator('.wb-dock').boundingBox())!, screen = (await page.locator('.ed-screen').boundingBox())!;
  expect(dockBox.x + dockBox.width).toBeLessThanOrEqual(screen.x + 1);
  const side = await ui(page, 'session-sidebar').boundingBox();
  if (side) expect(side.x + side.width).toBeLessThanOrEqual(dockBox.x + 1);
  // Empty state: three plain-language examples, nothing else. No command is advertised. Details are closed.
  await expect(ui(page, 'chat-example')).toHaveText(['말이 없는 구간을 줄여줘', '자막 만들어줘', '인트로를 더 짧게 잘라줘']);
  await expect(ui(page, 'chat-empty').locator('button')).toHaveCount(3);
  expect(await ui(page, 'chat-empty').innerText()).not.toContain('/');
  await expect(ui(page, 'chat-input')).toHaveAttribute('placeholder', '무엇을 바꿀까요?');
  await expect(ui(page, 'chat-details')).toBeHidden();
  await expect(ui(page, 'crew-panel')).toBeHidden();
  await page.screenshot({ path: info.outputPath('chat-empty.png') });

  // A result (편집 결과) opens in the right-hand column; the chat stays where it is, with its unsent draft.
  const field = ui(page, 'chat-input'), before = await playhead(page);
  await field.fill('임시 초안');
  await ui(page, 'dock-cut').click();
  await expect(ui(page, 'chat')).toBeVisible();
  await expect(page.locator('.ed-source #wb-cut-pane')).toBeVisible();
  await expect(ui(page, 'result-back')).toBeVisible();
  await expect(field).toHaveValue('임시 초안');
  await page.locator('.ed-mon-stage').click();
  await expect(field).not.toBeFocused();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(ui(page, 'dock-chat')).toHaveAttribute('aria-pressed', 'true');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('임시 초안');
  await field.fill('');

  // Typing asks the server for nothing: no write, no skills call, no crew plan.
  const asked: string[] = [];
  const watch = (r: { method(): string; url(): string }) => { if (r.method() !== 'GET' || /skills|crew\/plan/.test(r.url())) asked.push(r.method() + ' ' + new URL(r.url()).pathname); };
  page.on('request', watch);
  await page.keyboard.type(REQUEST, { delay: 15 });
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('/auto @', { delay: 15 });
  await page.waitForTimeout(700);
  page.off('request', watch);
  expect(asked, 'nothing is requested while typing').toEqual([]);
  await expect(field).toHaveValue(REQUEST + '\n/auto @');
  await expect(ui(page, 'chat-mention-menu')).toBeVisible();
  await page.keyboard.press('Escape'); // first Esc closes the menu…
  await expect(ui(page, 'chat-mention-menu')).toHaveCount(0);
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape'); // …the second blurs, and the playhead has not moved
  await expect(field).not.toBeFocused();
  expect(await playhead(page)).toBe(before);
  await page.keyboard.press('/');
  await expect(field).toBeFocused();
  await field.fill(REQUEST);

  // Send: the provider is not connected. The thread says why and offers the one next action.
  await page.keyboard.press('Enter');
  await expect(ui(page, 'chat-user')).toHaveText(REQUEST);
  await expect(ui(page, 'chat-error-text')).toHaveText('모의 구독 연결이 없습니다.');
  await expect(field).toHaveValue('');
  await page.screenshot({ path: info.outputPath('chat-not-connected.png') });
  await ui(page, 'chat-error-settings').click();
  await expect(ui(page, 'settings-tab-agents')).toHaveAttribute('data-state', 'active');
  await page.keyboard.press('Escape');
  await expect(ui(page, 'settings-tab-agents')).toBeHidden();
  // The model chip under the input opens the same place.
  await ui(page, 'chat-model').click();
  await expect(ui(page, 'settings-tab-agents')).toHaveAttribute('data-state', 'active');
  await page.keyboard.press('Escape');

  // ArrowUp in the empty input recalls the last message.
  await field.focus();
  await page.keyboard.press('ArrowUp');
  await expect(field).toHaveValue(REQUEST);
  await field.fill('');

  // ⋯ reveals the crew controls (roles, presets, call count) and closes again.
  await ui(page, 'chat-details-toggle').click();
  await expect(ui(page, 'crew-panel')).toBeVisible();
  await expect(ui(page, 'agent-role-cut')).toBeVisible();
  await expect(ui(page, 'crew-cost')).toBeVisible();
  await page.screenshot({ path: info.outputPath('chat-details.png') });
  await ui(page, 'chat-details-close').click();
  await expect(ui(page, 'crew-panel')).toBeHidden();

  // Reload: the thread is restored, the details start closed.
  await page.reload();
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(ui(page, 'chat-user')).toHaveText(REQUEST);
  await expect(ui(page, 'chat-error-text')).toHaveText('모의 구독 연결이 없습니다.');
  await expect(ui(page, 'chat-empty')).toHaveCount(0);
  await expect(ui(page, 'chat-details')).toBeHidden();

  expect(log.jobs, 'no crew run was started').toBe(0);
  expect(log.runs, 'no skill run was started').toEqual([]);
  expect((await saved(request)).project, 'nothing was edited').toEqual(original.project);
});

test('"/" lists the skills of the server with a fuzzy filter; picking one starts a run whose steps update, tool names stay hidden until a step is expanded, and a draft gives a proposal card', async ({ page, request }, info) => {
  const log = await mock(page, { available: false });
  await open(page, request);
  const field = ui(page, 'chat-input');
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type('/');
  const menu = ui(page, 'chat-slash-menu');
  await expect(menu.getByRole('listbox')).toBeVisible();
  await expect(menu.getByRole('option')).toHaveCount(3);
  // The English name is the one shown; the Korean alias and where it runs are on hover.
  await expect(menu.locator('.ch-opt-name')).toHaveText(['/auto-edit', '/silence', '/review']);
  await expect(ui(page, 'chat-skill-auto-edit')).toHaveAttribute('title', /이 Mac · 구독 사용 없음[\s\S]*\/자동편집/);
  await expect(ui(page, 'chat-skill-review')).not.toHaveAttribute('title', /이 Mac/);
  await expect(ui(page, 'chat-skills-fallback')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('chat-slash-menu.png') });
  await page.keyboard.type('slnc'); // fuzzy
  await expect(menu.getByRole('option')).toHaveCount(1);
  await expect(ui(page, 'chat-skill-silence')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Tab'); // completes the name, starts nothing
  await expect(field).toHaveValue('/silence ');
  expect(log.runs).toEqual([]);
  await field.fill('/');
  await page.keyboard.press('ArrowDown');
  await expect(ui(page, 'chat-skill-silence')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');

  await expect(ui(page, 'chat-user')).toHaveText('/silence');
  const card = ui(page, 'chat-run-card');
  await expect(card).toContainText('무음 줄이기');
  await expect(ui(page, 'chat-stop')).toBeVisible();
  await expect(card.getByTestId('chat-step')).toHaveCount(2);
  await expect(card).toContainText('3곳 찾음'); // steps update as the polls come in
  await expect(card).toContainText('2.4초 줄임');
  await expect(ui(page, 'chat-run-status')).toHaveText('완료');
  expect(log.runs).toEqual([{ skill: 'silence', project_id: 'coastline' }]);
  expect(await card.innerText()).not.toMatch(/analyze_silence|apply_commands|min_ms/);
  await card.getByTestId('chat-step').first().getByRole('button').click();
  await expect(ui(page, 'chat-step-more')).toHaveText(/analyze_silence\s*min_ms=400/);

  await expect(ui(page, 'chat-proposal-summary')).toHaveText('무음 3곳을 줄인 초안입니다');
  await expect(ui(page, 'chat-proposal-counts')).toHaveText(/오류 0\s*주의 1\s*참고 2/);
  for (const [id, text] of [['chat-open-draft', '초안 열기'], ['chat-compare', '비교'], ['chat-discard', '버리기']] as const) await expect(ui(page, id)).toHaveText(text);
  await expect(ui(page, 'chat-send')).toBeVisible(); // stop turned back into send
  await page.screenshot({ path: info.outputPath('chat-run-proposal.png') });
});

test('plain text is the way in: a request that clearly names one skill runs it like its slash command and the run card says which; the Korean slash alias still works; ambiguous text never starts a skill', async ({ page, request }, info) => {
  const log = await mock(page, { available: false });
  await open(page, request);
  const field = ui(page, 'chat-input');
  await page.keyboard.press('ControlOrMeta+k');
  // While typing: nothing is requested, the quiet line names what would run.
  await page.keyboard.type('무음 구간을 잘라줘');
  await expect(ui(page, 'chat-quiet')).toHaveText('무음 줄이기 · 이 컴퓨터에서 실행');
  await expect(ui(page, 'chat-slash-menu')).toHaveCount(0);
  expect(log.runs).toEqual([]);
  await page.keyboard.press('Enter');
  await expect(ui(page, 'chat-user')).toHaveText('무음 구간을 잘라줘');
  const card = ui(page, 'chat-run-card');
  await expect(card).toContainText('무음 줄이기');
  await expect(card.getByTestId('chat-step')).toHaveCount(2);
  await page.screenshot({ path: info.outputPath('chat-plain-text-run.png') });
  await expect(ui(page, 'chat-run-status')).toHaveText('완료');
  expect(log.runs, 'the same request the slash command sends').toEqual([{ skill: 'silence', project_id: 'coastline' }]);
  await expect(ui(page, 'chat-assistant')).toHaveCount(0); // no sentence about commands: the card is the answer
  await card.getByTestId('chat-step').first().getByRole('button').click();
  await expect(ui(page, 'chat-step-more')).toHaveText(/analyze_silence\s*min_ms=400/);
  await expect(ui(page, 'chat-proposal-summary')).toHaveText('무음 3곳을 줄인 초안입니다');

  // Reuse: the finished card puts the request back in the input, editable, and asks the server for nothing.
  const reuse = card.getByTestId('chat-run-reuse');
  await field.hover(); // the pointer was on the card (the step was just clicked)
  await expect(reuse).toHaveCSS('opacity', '0'); // quiet until hovered
  await card.hover();
  await expect(reuse).toHaveCSS('opacity', '1');
  await page.screenshot({ path: info.outputPath('chat-run-reuse.png') });
  const sent: string[] = [];
  const spy = (r: { method(): string; url(): string }) => {
    const path = new URL(r.url()).pathname;
    // This periodic read reconciles the crew independently of any input or reuse action.
    if (r.method() === 'GET' && path === '/api/editor/crew/jobs/latest') return;
    if (r.method() !== 'GET' || /skills|crew/.test(path)) sent.push(r.method() + ' ' + path);
  };
  page.on('request', spy);
  await reuse.click();
  await expect(field).toHaveValue('무음 구간을 잘라줘');
  await expect(field).toBeFocused();
  await expect(ui(page, 'chat-input-mention')).toHaveCount(0);
  await page.keyboard.type(' 부탁해'); // still just text in the input
  await expect(field).toHaveValue('무음 구간을 잘라줘 부탁해');
  await expect(reuse, 'never replace an unsent draft').toHaveCount(0);
  await page.waitForTimeout(500);
  page.off('request', spy);
  expect(sent, 'reuse sends nothing').toEqual([]);
  expect(log.runs.length).toBe(1);
  await expect(ui(page, 'chat-run-card')).toHaveCount(1);
  // It survives a reload of the same session (the thread is restored with it).
  await page.reload();
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(ui(page, 'chat-run-card').getByTestId('chat-run-reuse')).toHaveCount(1);
  await field.fill('');

  // The Korean alias is still a command.
  await field.fill('/무음');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await expect(ui(page, 'chat-run-card')).toHaveCount(2);
  await expect.poll(() => log.runs.length).toBe(2);
  await expect(ui(page, 'chat-send')).toBeVisible();

  // Ambiguous: it mentions silence but asks to keep it. No skill; it takes the ordinary free-text path.
  await field.fill('무음 구간은 그대로 둬');
  await expect(ui(page, 'chat-quiet')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(ui(page, 'chat-error-text').last()).toHaveText('모의 구독 연결이 없습니다.');
  await expect(ui(page, 'chat-run-card')).toHaveCount(2);
  expect(log.runs.length).toBe(2);
  expect(log.jobs).toBe(0);
});

test('without the skills route the menu falls back to the built-in commands and says the server needs a restart', async ({ page, request }) => {
  await mock(page, { skills: false });
  await open(page, request);
  await page.keyboard.press('/');
  await page.keyboard.type('/');
  await expect(ui(page, 'chat-slash-menu').getByRole('option')).toHaveCount(2);
  await expect(ui(page, 'chat-skills-fallback')).toContainText('편집 서버를 다시 시작');
});

test('"@" inserts a clip mention as a chip; it is sent with the message and clicking it in the thread goes to the clip', async ({ page, request }, info) => {
  await mock(page, { available: false });
  const original = await open(page, request);
  const start = original.project.clips[0]!.outMs - original.project.clips[0]!.inMs;
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type('여기 @');
  const menu = ui(page, 'chat-mention-menu');
  await expect(menu.getByRole('option').first()).toContainText('지금 위치');
  await expect(ui(page, 'chat-mention-clip')).toHaveCount(original.project.clips.length);
  await page.screenshot({ path: info.outputPath('chat-mention-menu.png') });
  await ui(page, 'chat-mention-clip').nth(1).click();
  await expect(ui(page, 'chat-input-mention')).toHaveCount(1);
  await expect(ui(page, 'chat-input')).toHaveValue('여기 ');
  await expect(ui(page, 'chat-input')).toBeFocused();
  await page.keyboard.type('를 줄여줘');
  await page.keyboard.press('Enter');
  const chip = ui(page, 'chat-user').getByTestId('chat-mention');
  await expect(chip).toHaveCount(1);
  expect(await playhead(page)).not.toBe(String(start));
  await chip.click();
  await expect.poll(() => playhead(page)).toBe(String(start));
});

test('classic layout: the chat is the first results tab on the right of the monitor, with the same thread', async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem('theia.studio.layout.v1', 'classic'));
  await mock(page, { available: false });
  await open(page, request);
  await expect(ui(page, 'cutroom')).toHaveAttribute('data-layout', 'classic');
  await expect(ui(page, 'session-sidebar')).toHaveCount(0);
  await expect(ui(page, 'dock-chat')).toHaveAttribute('aria-pressed', 'true');
  const dockBox = (await page.locator('.wb-dock').boundingBox())!, screen = (await page.locator('.ed-screen').boundingBox())!;
  expect(dockBox.x).toBeGreaterThanOrEqual(screen.x + screen.width - 1);
  await page.keyboard.press('ControlOrMeta+k');
  await expect(ui(page, 'chat-input')).toBeFocused();
  await page.keyboard.type(REQUEST);
  await page.keyboard.press('Enter');
  await expect(ui(page, 'chat-user')).toHaveText(REQUEST);
  await expect(ui(page, 'chat-error-text')).toHaveText('모의 구독 연결이 없습니다.');
  // Switching back to the agent layout keeps the panel mounted: the same thread, now in the centre column.
  await page.evaluate(() => localStorage.removeItem('theia.studio.layout.v1'));
  await ui(page, 'settings-open').click();
  await ui(page, 'settings-tab-look').click();
  await ui(page, 'settings-layout').getByRole('radio', { name: '에이전트' }).click();
  await page.keyboard.press('Escape');
  await expect(ui(page, 'cutroom')).toHaveAttribute('data-layout', 'agent');
  await expect(ui(page, 'chat-user')).toHaveText(REQUEST);
  const agentDock = (await page.locator('.wb-dock').boundingBox())!, agentScreen = (await page.locator('.ed-screen').boundingBox())!;
  expect(agentDock.x + agentDock.width).toBeLessThanOrEqual(agentScreen.x + 1);
});

test('a real local edit from the chat: plain text "무음 구간을 잘라줘" runs the offline silence check, the thread shows the run and what the proposal changes, compare previews it, apply saves it', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page, { skills: false }); // built-in commands only: the edit itself is the real offline /api/editor/assist
  const original = await open(page, request);
  await expect(scrub(page)).toHaveAttribute('max', '21000');
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type(PLAIN); // no slash: the same local edit /silence starts (the alias is covered above)
  await expect(ui(page, 'chat-slash-menu')).toHaveCount(0);
  const [r] = await Promise.all([
    page.waitForResponse((x) => x.request().method() === 'POST' && new URL(x.url()).pathname === '/api/editor/assist'),
    page.keyboard.press('Enter'),
  ]);
  expect(r.ok()).toBe(true);
  const suggestion = await r.json() as { engine: string; summary: string; project: { clips: unknown[]; captions: unknown[] } };
  expect(suggestion).toMatchObject({ engine: 'ffmpeg/silencedetect', summary: expect.stringContaining('무음 1곳') });
  await expect(ui(page, 'chat-user')).toHaveText(PLAIN);
  const card = ui(page, 'chat-run-card');
  await expect(card).toHaveAttribute('data-status', 'ready');
  await expect(ui(page, 'chat-assistant')).toHaveCount(0);
  await expect(card).toContainText('무음 줄이기');
  await expect(ui(page, 'chat-proposal-summary')).toContainText('무음 1곳');
  await expect(ui(page, 'chat-proposal-counts')).toContainText(/0?0:21 → 0?0:19/);
  await expect(ui(page, 'chat-proposal-counts')).toContainText(`클립 ${suggestion.project.clips.length}자막 ${suggestion.project.captions.length}`);
  // Compare toggles the proposal preview; whatever state it opened in, end up previewing it.
  if ((await ui(page, 'chat-compare').getAttribute('aria-pressed')) !== 'true') await ui(page, 'chat-compare').click();
  await expect(ui(page, 'chat-compare')).toHaveAttribute('aria-pressed', 'true');
  const after = Number(await scrub(page).getAttribute('max'));
  expect(after).toBeGreaterThan(19500); expect(after).toBeLessThan(20000);
  expect((await saved(request)).project, 'previewing saves nothing').toEqual(original.project);
  await page.screenshot({ path: info.outputPath('chat-real-proposal.png') });
  await ui(page, 'chat-open-draft').click();
  await page.getByTestId('proposal-apply').click();
  await expect(page.getByTestId('proposal-apply')).toHaveCount(0);
  await persisted(request, 'coastline', (p) => JSON.stringify(p.clips) !== JSON.stringify(original.project.clips));
  await expect(scrub(page)).toHaveAttribute('max', String(after));
});
