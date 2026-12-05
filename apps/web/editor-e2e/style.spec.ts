import type { Page } from '@playwright/test';
import { expect, persisted, sample, test } from './fixtures.ts';

const t = (page: Page, id: string) => page.getByTestId(id);

test('스타일: chips, look and density are saved as project.style; glossary tips teach; a preset is saved and listed in settings', async ({ page, request }) => {
  await sample(page, request);
  await t(page, 'tool-style').click();
  await expect(t(page, 'style-panel')).toBeVisible();
  await expect(t(page, 'style-panel').locator('p')).toHaveCount(0);
  // Graphic kinds: every kind is on by default; turning one off stores the remaining list.
  await expect(t(page, 'style-kind-title')).toHaveAttribute('aria-pressed', 'true');
  await t(page, 'style-kind-cta').hover();
  await expect(t(page, 'style-preview')).toHaveAttribute('data-kind', 'cta');
  await t(page, 'style-kind-cta').click();
  await t(page, 'style-look').getByRole('radio', { name: '굵게' }).click();
  await t(page, 'style-density').getByRole('radio', { name: '많이' }).click();
  // Edit-style glossary: grouped chips, the definition is a tooltip.
  await t(page, 'style-term-jump-cut').hover();
  await expect(page.getByRole('tooltip')).toContainText('같은 장면의 쉼을 잘라');
  await t(page, 'style-term-jump-cut').click();
  await t(page, 'style-groups').getByRole('radio', { name: '페이싱' }).click();
  await t(page, 'style-term-hook').click();
  await expect(t(page, 'style-edit-count')).toHaveText('2 / 12');
  const p = await persisted(request, 'coastline', x => x.style?.edit?.length === 2);
  expect(p.style).toEqual({ graphics: ['title', 'lower-third', 'callout', 'hook', 'quote', 'chapter'], graphicStyle: 'bold', edit: ['jump-cut', 'hook'], density: 'rich' });
  // One undo step per change.
  await page.keyboard.press('ControlOrMeta+z');
  await persisted(request, 'coastline', x => x.style?.edit?.length === 1);
  // 프리셋으로 저장 -> listed under 설정 > 프리셋, renamed and deleted there.
  await t(page, 'style-save-preset').click();
  await t(page, 'style-preset-name').fill('토크 영상');
  await page.keyboard.press('Enter');
  await expect.poll(async () => ((await (await request.get('/api/editor/presets?kind=style-profile')).json()) as { presets: { name: string; builtin: boolean }[] }).presets.filter(x => !x.builtin).map(x => x.name)).toEqual(['토크 영상']);
  await expect(t(page, 'style-preset-name')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+,');
  await t(page, 'settings-tab-presets').click();
  await t(page, 'preset-kinds').getByRole('radio', { name: '스타일' }).click();
  const row = t(page, 'preset-row').filter({ hasText: '토크 영상' });
  await row.getByTestId('preset-rename').click();
  await t(page, 'preset-name').fill('토크');
  await page.keyboard.press('Enter');
  await expect(t(page, 'preset-row').filter({ hasText: /^토크$/ })).toHaveCount(1);
  await t(page, 'preset-row').filter({ hasText: /^토크$/ }).getByTestId('preset-delete').click();
  await expect.poll(async () => ((await (await request.get('/api/editor/presets?kind=style-profile')).json()) as { presets: { builtin: boolean }[] }).presets.filter(x => !x.builtin).length).toBe(0);
});

test('스타일: Auto starts ONE motion run on the crew composer, carrying the saved style profile', async ({ page, request }) => {
  const posts: { roles?: string[]; project?: { style?: unknown } }[] = [];
  page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/editor/crew/jobs') posts.push(r.postDataJSON()); });
  // A run needs a role with a usable model, and the fixture server has no model connection. Only the settings VIEW is
  // replaced (the same deterministic mock connection crew.spec uses); the project, the style save and the crew POST stay real.
  const provider = { id: 'mock', label: '모의 경유', subscription: '모의 구독', via: 'Mock CLI', available: true, detail: 'e2e', color: '#0FA37F', defaultModel: 'mock-1', efforts: ['low', 'high'], models: [{ id: 'mock-1', label: 'Mock 1', suggested: true }] };
  await page.route('**/api/editor/agents/settings', r => r.fulfill({ json: {
    settings: { roles: {}, showAgentsAtWork: true }, providers: [provider], recommended: 'mock', efforts: ['low', 'high'], modelPattern: '^[A-Za-z0-9._:/-]{1,80}$',
    roles: ['director', 'cut', 'audio', 'caption', 'motion', 'shorts', 'translate', 'color'].map(id => ({ id, title: id, assigned: { provider: 'mock', model: 'mock-1' } })),
  } }));
  await sample(page, request);
  await t(page, 'tool-style').click();
  await t(page, 'style-density').getByRole('radio', { name: '적게' }).click();
  await persisted(request, 'coastline', x => x.style?.density === 'sparse');
  await t(page, 'style-auto').click();
  await expect(page.getByTestId('chat-details-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]!.roles).toEqual(['motion']);
  expect(posts[0]!.project?.style).toEqual({ density: 'sparse' });
  await page.waitForTimeout(400);
  expect(posts).toHaveLength(1);
});
