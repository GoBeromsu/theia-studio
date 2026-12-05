/**
 * 쇼츠 tab E2E. Real web + real server for the deterministic routes (suggest, create). The candidate list is faked for
 * the row tests (the packaged sample is shorter than a real short) and the agent ranking is faked in-page; the real
 * rank route is only asked to prove it refuses in this fixture (CUTROOM_DIRECTOR_OFF=1).
 */
import type { APIRequestContext, Page } from '@playwright/test';
import { seq } from './workbench-fixture.ts';
import { expect, sample, saved, test } from './fixtures.ts';

const ui = (p: Page, id: string) => p.getByTestId(id);
async function open(page: Page, request: APIRequestContext) {
  const original = await sample(page, request);
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
  await expect(async () => { await ui(page, 'dock-shorts').click(); await expect(ui(page, 'shorts-panel')).toBeVisible({ timeout: 1000 }); await page.waitForTimeout(400); await expect(ui(page, 'shorts-panel')).toBeVisible({ timeout: 1000 }); }).toPass({ timeout: 10_000 });
  // The recommendations are the primary view; the older tools live in the folded section below them.
  await ui(page, 'shorts-more-toggle').click();
  await expect(ui(page, 'shorts-find')).toBeVisible();
  return original;
}
const fakeList = (total: number) => {
  const third = Math.floor(total / 3 / 100) * 100;
  return { candidates: [
    { id: 's1', startMs: 0, endMs: third, score: 48, scoreMax: 60, reasons: ['질문으로 시작', '길이 적당'] },
    { id: 's2', startMs: third, endMs: 2 * third, score: 24, scoreMax: 60, reasons: ['숫자 포함'] },
  ], measured: { silence: true, loudness: true } };
};
async function fakeSuggest(page: Page, total: number) {
  const bodies: any[] = [];
  await page.route('**/api/editor/shorts/suggest', r => { bodies.push(r.request().postDataJSON()); return r.fulfill({ json: fakeList(total) }); });
  return bodies;
}

test('후보 찾기 runs the real deterministic route; the empty state is one line', async ({ page, request }) => {
  await open(page, request);
  await expect(ui(page, 'shorts-empty')).toHaveText('후보 없음');
  await expect(ui(page, 'shorts-more').locator('p')).toHaveCount(0);
  const answered = page.waitForResponse(r => new URL(r.url()).pathname === '/api/editor/shorts/suggest');
  await ui(page, 'shorts-find').click();
  const res = await answered;
  expect(res.status()).toBe(200);
  const { candidates } = await res.json() as { candidates: unknown[] };
  if (candidates.length) await expect(ui(page, 'shorts-row')).toHaveCount(candidates.length);
  else await expect(ui(page, 'shorts-none')).toBeVisible();
  await expect(ui(page, 'shorts-error')).toHaveCount(0);
});

test('rows: rank, range, length, score bar, reasons in a tooltip; 미리보기 sets In/Out and plays', async ({ page, request }) => {
  const original = await open(page, request);
  const total = seq(original.project), third = Math.floor(total / 3 / 100) * 100;
  const bodies = await fakeSuggest(page, total);
  await ui(page, 'shorts-find').click();
  await expect(ui(page, 'shorts-row')).toHaveCount(2);
  expect(bodies[0]).toMatchObject({ count: 5 });
  const first = ui(page, 'shorts-row').first();
  await expect(first).toContainText(`${Math.round(third / 1000)}초`);
  await expect(first.getByTestId('shorts-score')).toHaveAttribute('data-score', '80');
  await first.getByTestId('shorts-info').hover();
  await expect(page.locator('[data-ui="tip"]')).toContainText('질문으로 시작');
  await ui(page, 'shorts-row').nth(1).getByTestId('shorts-preview').click();
  await ui(page, 'dock-cut').click();
  await expect(ui(page, 'cut-in')).not.toContainText('--:--'); await expect(ui(page, 'cut-out')).not.toContainText('--:--');
  await expect(ui(page, 'cut-duration')).toContainText((third / 1000).toFixed(2));
});

test('쇼츠 만들기 creates a 9:16 draft through the real server and opens it; the source is untouched', async ({ page, request }) => {
  const original = await open(page, request);
  const total = seq(original.project), third = Math.floor(total / 3 / 100) * 100;
  await fakeSuggest(page, total);
  await ui(page, 'shorts-find').click();
  const created = page.waitForResponse(r => new URL(r.url()).pathname === '/api/editor/shorts/create');
  await ui(page, 'shorts-row').first().getByTestId('shorts-create').click();
  const res = await created;
  expect(res.status()).toBe(201);
  const file = await res.json() as { id: string };
  expect(file.id).not.toBe(original.id);
  await expect(page.getByTestId('project-menu')).toContainText('쇼츠');
  const short = (await saved(request, file.id)).project;
  expect(short.aspect).toBe('9:16'); expect(seq(short)).toBe(third); expect(short.title).toContain('쇼츠');
  expect((await saved(request, original.id)).project).toEqual(original.project);
});

test('에이전트로 고르기: refused by this fixture => disabled with the reason; faked => titles and order, numbers only', async ({ page, request }) => {
  const original = await open(page, request);
  const total = seq(original.project), third = Math.floor(total / 3 / 100) * 100;
  await fakeSuggest(page, total);
  await ui(page, 'shorts-find').click();
  await expect(ui(page, 'shorts-row')).toHaveCount(2);
  const rank = ui(page, 'shorts-rank');
  if (await rank.isEnabled()) {
    const [refusal] = await Promise.all([page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/editor/shorts/rank'), rank.click()]);
    expect([404, 409, 501]).toContain(refusal.status());
    await expect(rank).toHaveAttribute('aria-label', refusal.status() === 409 ? '모델 연결을 확인하세요' : '에이전트 미연결');
  } else {
    await expect(rank).toHaveAttribute('aria-label', '모델 연결을 확인하세요'); // native fixture has no usable model
  }
  await expect(rank).toBeDisabled();
  await expect(ui(page, 'shorts-row').first()).toHaveAttribute('data-candidate', 's1');
  // Faked agent: reload with the rank + settings routes answered in-page.
  const sent: any[] = [];
  await page.route('**/api/editor/agents/settings', r => r.fulfill({ json: { settings: { roles: {}, showAgentsAtWork: true }, providers: [{ id: 'mock', label: '모의 구독', available: true, detail: '', color: '#0FA37F', defaultModel: 'mock-1', efforts: [], models: [] }], recommended: 'mock', efforts: [], modelPattern: '', roles: [{ id: 'shorts', title: '쇼츠', assigned: { provider: 'mock' } }] } }));
  await page.route('**/api/editor/shorts/rank', r => { sent.push(r.request().postDataJSON()); return r.fulfill({ status: 202, json: { id: 'r1', status: 'analyzing', message: '' } }); });
  await page.route('**/api/editor/shorts/rank/r1', r => r.fulfill({ json: { id: 'r1', status: 'ready', message: '', result: { summary: 's', engine: 'mock', shorts: [{ candidate: 's2', startMs: third, endMs: 2 * third, title: 'Numbers first', score: 24, scoreMax: 60, reasons: ['숫자 포함'], shifted: false }] } } }));
  await page.reload();
  await open(page, request);
  await ui(page, 'shorts-find').click();
  await expect(ui(page, 'shorts-row')).toHaveCount(2);
  await ui(page, 'shorts-rank').click();
  await expect(ui(page, 'shorts-title')).toHaveText('Numbers first');
  await expect(ui(page, 'shorts-row').first()).toHaveAttribute('data-candidate', 's2');
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ consent: true, shareText: false });
  expect(sent[0].project.title).not.toBe(original.project.title);
  expect(sent[0].project.captions.map((c: { text: string }) => c.text)).toEqual(original.project.captions.map((_, i) => `[C${i + 1}]`));
});

test('N개 만들기: count 1·3·5, template cards, length range -> one batch request; drafts open one at a time', async ({ page, request }) => {
  const templates = { templates: [
    { id: 'clean', title: '깔끔', hint: '자막만', preview: { captionPreset: 'clean-bottom', captionPosition: 'lower', captionSizePct: 4, hook: false, zoom: 1, fade: false } },
    { id: 'creator-bold', title: '크리에이터', hint: '가운데 큰 자막', preview: { captionPreset: 'creator-bold', captionPosition: 'middle', captionSizePct: 6, hook: false, zoom: 1, fade: false } },
    { id: 'quote', title: '인용', hint: '첫 2초 훅 카드', preview: { captionPreset: 'karaoke-pill', captionPosition: 'lower', captionSizePct: 5, hook: true, hookKind: 'hook', zoom: 1, fade: true } },
  ] };
  await page.route('**/api/editor/shorts/templates', r => r.fulfill({ json: templates }));
  const sent: any[] = [];
  const ids: string[] = [];
  // The batch itself is faked (the packaged sample is shorter than a short); the drafts it names are real projects.
  await page.route('**/api/editor/shorts/batch', async r => {
    const body = r.request().postDataJSON(); sent.push(body);
    return r.fulfill({ status: 201, json: { batchId: null, template: body.template, shorts: ids.map((projectId, i) => ({ projectId, n: i + 1, title: `쇼츠 ${i + 1}`, startMs: i * 20000, endMs: i * 20000 + 30000, score: 40, scoreMax: 60, reasons: [], notes: [] })), note: '2개만 만들었습니다' } });
  });
  const original = await open(page, request);
  const total = seq(original.project), third = Math.floor(total / 3 / 100) * 100;
  for (const [a, b] of [[0, third], [third, 2 * third]]) {
    const res = await request.post('/api/editor/shorts/create', { headers: { 'x-studio-client': 'web' }, data: { projectId: original.id, project: original.project, startMs: a, endMs: b } });
    expect(res.status()).toBe(201);
    ids.push((await res.json() as { id: string }).id);
  }
  await expect(ui(page, 'shorts-batch')).toHaveText('3개 만들기');
  await expect(ui(page, 'shorts-template-clean')).toHaveAttribute('aria-checked', 'true');
  await expect(ui(page, 'shorts-template-quote').locator('[data-part="hook"]')).toHaveCount(1);
  await expect(ui(page, 'shorts-template-clean').locator('[data-part="hook"]')).toHaveCount(0);
  await ui(page, 'shorts-template-quote').hover();
  await expect(page.locator('[data-ui="tip"] > span').first()).toHaveText('첫 2초 훅 카드');
  await ui(page, 'shorts-template-quote').click();
  await page.getByRole('radiogroup', { name: '만들 개수' }).getByRole('radio', { name: '5' }).click();
  await expect(ui(page, 'shorts-batch')).toHaveText('5개 만들기');
  await expect(ui(page, 'shorts-length-text')).toHaveText('15–60초');
  await page.getByRole('slider', { name: '최소 길이(초)' }).focus(); await page.keyboard.press('ArrowRight');
  await page.getByRole('slider', { name: '최대 길이(초)' }).focus(); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft');
  await expect(ui(page, 'shorts-length-text')).toHaveText('20–50초');
  await expect(ui(page, 'shorts-more').locator('p')).toHaveCount(0);
  expect(sent).toHaveLength(0);
  await ui(page, 'shorts-batch').click();
  await expect(ui(page, 'shorts-made-row')).toHaveCount(2);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ projectId: original.id, count: 5, template: 'quote', minMs: 20000, maxMs: 50000 });
  await expect(page.getByTestId('project-menu'), 'nothing opens by itself').not.toContainText('쇼츠');
  await ui(page, 'shorts-made-row').nth(1).getByTestId('shorts-open').click();
  await expect(page.getByTestId('project-menu')).toContainText('쇼츠');
  await expect.poll(() => new URL(page.url()).href).toContain(ids[1]!);
  expect((await saved(request, original.id)).project).toEqual(original.project);
});
