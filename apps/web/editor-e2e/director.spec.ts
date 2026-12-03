/**
 * Auto-edit ("director") E2E. Real web + real projects API + real FFmpeg render + isolated fixture server.
 * ONLY the director provider/job transport (/api/editor/director/{status,jobs,jobs/:id}) is mocked in-page with
 * page.route, so no subscription/provider is ever reachable (networkFence also blocks every non-loopback origin).
 * Selectors agreed with the Director UX owner (DirectorPanel.tsx); overlay testid `graphic-overlay` / `[data-graphic-id]`
 * belongs to the monitor owner and is the one unconfirmed selector.
 */
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import type { EditorProject, ProjectFile, ProjectRow } from '../../../contracts/editor.ts';
import { openAgent } from './workbench-fixture.ts';
import { expect, nativeVideo, sample, saved, scrub, test, toolsPath } from './fixtures.ts';

const ui = (p: Page, id: string) => p.getByTestId(id);
const GRAPHIC_TEXT = 'E2E 모션 그래픽';
const TRIM_MS = 400;
type Graphic = { id: string; clipId: string; kind: 'title' | 'lower-third' | 'callout'; text: string; startMs: number; endMs: number };
type WithGraphics = EditorProject & { graphics?: Graphic[] };
type Job = { id: string; status: 'queued' | 'analyzing' | 'planning' | 'ready' | 'failed' | 'cancelled'; proposal?: unknown; error?: string };
type Mode = 'ok' | 'fail' | 'hang';
const run = promisify(execFile);
const providerStatus = (available: boolean) => ({
  providers: [{ id: 'mock', label: '모의 구독', available, detail: available ? 'e2e' : '연결 안 됨' }],
  recommended: available ? 'mock' : null,
});

/** Trim the first clip by TRIM_MS each side and add one title graphic inside it. Ids/assets stay real. */
function propose(base: EditorProject) {
  const [first, ...rest] = base.clips;
  const clips = [{ ...first!, inMs: first!.inMs + TRIM_MS, outMs: first!.outMs - TRIM_MS }, ...rest];
  const captions = base.captions.filter(c => { const k = clips.find(x => x.id === c.clipId); return k && c.startMs >= k.inMs && c.endMs <= k.outMs; });
  const graphics: Graphic[] = [{ id: 'g-e2e', clipId: first!.id, kind: 'title', text: GRAPHIC_TEXT, startMs: clips[0]!.inMs + 200, endMs: clips[0]!.inMs + 1800 }];
  return { project: { ...base, clips, captions, graphics }, summary: `앞뒤 ${TRIM_MS}ms 정리 + 모션 그래픽 1개`, details: ['모의 제공자'], engine: 'mock/e2e' };
}

async function mockDirector(page: Page, base: EditorProject, mode: Mode = 'ok', available = true) {
  const log = { status: 0, submits: [] as any[], polls: 0, cancels: 0, other: [] as string[] };
  const jobs = new Map<string, Job>();
  await page.route('**/api/editor/director/**', async (route: Route) => {
    const req = route.request(), path = new URL(req.url()).pathname.replace('/api/editor/director', '');
    if (req.method() === 'GET' && path === '/status') { log.status++; return route.fulfill({ json: providerStatus(available) }); }
    if (req.method() === 'POST' && path === '/jobs') {
      log.submits.push(req.postDataJSON());
      const job: Job & { submitted?: any } = { id: `job-${log.submits.length}`, status: 'queued', submitted: req.postDataJSON() }; jobs.set(job.id, job);
      return route.fulfill({ status: 202, json: job });
    }
    const m = /^\/jobs\/([\w-]+)$/.exec(path);
    if (m && jobs.has(m[1]!)) {
      const job = jobs.get(m[1]!)! as Job & { submitted?: any };
      if (req.method() === 'DELETE') { log.cancels++; job.status = 'cancelled'; return route.fulfill({ json: job }); }
      log.polls++;
      if (job.status !== 'cancelled') {
        if (mode === 'hang') job.status = 'analyzing';
        else if (mode === 'fail') Object.assign(job, { status: 'failed', error: '모의 제공자 오류' });
        else Object.assign(job, { status: 'ready', proposal: propose(base) });
      }
      const { submitted: _s, ...view } = job;
      return route.fulfill({ json: view });
    }
    log.other.push(`${req.method()} ${path}`); return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'mock' } } });
  });
  return log;
}
async function open(page: Page, request: APIRequestContext, mode: Mode = 'ok', available = true) {
  const original = await sample(page, request);
  const log = await mockDirector(page, original.project, mode, available);
  await page.reload(); // status is read once on mount; make sure it hits the mock
  await openAgent(page);
  await ui(page, 'agent-role-all').click(); // 전체 = the single whole-edit run, one chip away from the crew default
  await expect(ui(page, 'director-panel')).toBeVisible();
  return { original, log };
}
const projects = async (request: APIRequestContext) => ((await (await request.get('/api/editor/projects')).json()) as { projects: ProjectRow[] }).projects;
const projectCreated = (page: Page) => page.waitForResponse(r => new URL(r.url()).pathname === '/api/editor/projects' && r.request().method() === 'POST');
const pressed = (page: Page, id: string) => expect(ui(page, id));

test('panel open runs NO inference; safe flags default OFF and are sent only when enabled per run', async ({ page, request }) => {
  const { original, log } = await open(page, request, 'hang');
  await expect(ui(page, 'director-submit')).toBeEnabled();
  await pressed(page, 'director-safe-frame').toHaveAttribute('aria-pressed', 'false');
  await pressed(page, 'director-safe-text').toHaveAttribute('aria-pressed', 'false');
  await page.waitForTimeout(800);
  expect(log.status, 'status check is read-only').toBeGreaterThan(0);
  expect(log.submits, 'no job on open').toHaveLength(0); expect(log.polls).toBe(0);
  await ui(page, 'director-submit').click();
  await expect.poll(() => log.submits.length).toBe(1);
  expect(log.submits[0]).toMatchObject({ provider: 'mock', consent: true, shareText: false, shareFrames: false });
  expect(log.submits[0].project.title, 'real title never sent').not.toBe(original.project.title);
  expect(log.submits[0].project.captions.map((c: { text: string }) => c.text), 'caption words withheld, markers only').toEqual(log.submits[0].project.captions.map((_: unknown, i: number) => '[C' + (i + 1) + ']'));
  await ui(page, 'director-cancel').click(); await expect.poll(() => log.cancels).toBeGreaterThan(0);
  // Explicit per-run opt-in is what flips the flags.
  await ui(page, 'director-safe-text').click(); await ui(page, 'director-safe-frame').click();
  await pressed(page, 'director-safe-text').toHaveAttribute('aria-pressed', 'true');
  await ui(page, 'director-submit').click();
  await expect.poll(() => log.submits.length).toBe(2);
  expect(log.submits[1]).toMatchObject({ shareText: true, shareFrames: true });
  expect((await saved(request, original.id)).project, 'original untouched').toEqual(original.project);
});

test('create mode saves a NEW copy; original untouched; overlay visible in native monitor and survives refresh', async ({ page, request }) => {
  const { original, log } = await open(page, request);
  const createdCopy = projectCreated(page);
  await ui(page, 'director-submit').click();
  const created = await createdCopy;
  expect(created.status()).toBe(201);
  const copy: ProjectFile = await created.json();
  await openAgent(page); // opening the created copy is a true project switch: the dock returns to 컷 편집 by design
  await expect(ui(page, 'director-proposal')).toBeVisible();
  expect(copy.id).not.toBe(original.id);
  const after = await saved(request, original.id);
  expect(after.project, 'original unmodified').toEqual(original.project); expect(after.revision).toBe(original.revision);
  const persisted = (await saved(request, copy.id)).project as WithGraphics;
  const [a, b] = [persisted.clips[0]!, original.project.clips[0]!];
  expect(a.outMs - a.inMs).toBe(b.outMs - b.inMs - 2 * TRIM_MS);
  expect(persisted.graphics?.[0]).toMatchObject({ text: GRAPHIC_TEXT, kind: 'title', clipId: a.id });
  expect(persisted.title).toBe(`${original.project.title} · 자동 편집본`);
  expect((await projects(request)).map(p => p.id)).toEqual(expect.arrayContaining([original.id, copy.id]));
  expect(log.submits).toHaveLength(1);

  const overlay = async () => {
    const video = nativeVideo(page);
    await expect(video).toBeVisible();
    await scrub(page).fill('1000'); // sequence time 1s, inside the graphic
    const g = page.locator('.ed-motion[data-graphic-id="g-e2e"]').filter({ hasText: GRAPHIC_TEXT });
    await expect(g).toBeVisible();
    const [gb, vb] = [await g.boundingBox(), await video.boundingBox()];
    expect(gb && vb).toBeTruthy();
    expect(gb!.width).toBeGreaterThan(20); expect(gb!.height).toBeGreaterThan(8);
    expect(gb!.x).toBeGreaterThanOrEqual(vb!.x - 1); expect(gb!.y).toBeGreaterThanOrEqual(vb!.y - 1);
    expect(gb!.x + gb!.width).toBeLessThanOrEqual(vb!.x + vb!.width + 1); expect(gb!.y + gb!.height).toBeLessThanOrEqual(vb!.y + vb!.height + 1);
  };
  await overlay();
  await page.reload();
  await expect(page.getByTestId('project-menu')).toContainText(persisted.title);
  await overlay();
  expect((await saved(request, copy.id)).project).toEqual(persisted);
});

test('render of the saved copy is a real MP4 and the graphic is burned into its frames', async ({ page, request, studio }) => {
  const { original } = await open(page, request);
  const createdCopy = projectCreated(page);
  await ui(page, 'director-submit').click();
  const copy: ProjectFile = await (await createdCopy).json();
  const withGraphic = (await saved(request, copy.id)).project as WithGraphics;
  const g = withGraphic.graphics![0]!;
  const env = { PATH: toolsPath, HOME: studio.temp };
  const render = async (project: unknown) => {
    const res = await request.post('/api/editor/renders', { data: project, headers: { 'x-studio-client': 'web' } });
    expect(res.status()).toBe(202); const { id } = await res.json();
    await expect.poll(async () => { const s = await (await request.get(`/api/editor/renders/${id}`)).json(); if (s.status === 'failed') throw new Error(s.error); return s.status; }, { timeout: 80_000, intervals: [200, 500, 1000] }).toBe('ready');
    const out = join(studio.temp, `${id}.mp4`); await writeFile(out, await (await request.get(`/api/editor/renders/${id}/video`)).body()); return out;
  };
  const withFile = await render(withGraphic);
  const { graphics: _g, ...plain } = withGraphic; const withoutFile = await render(plain);
  const probe = JSON.parse((await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', withFile], { env })).stdout);
  expect(probe.streams).toEqual(expect.arrayContaining([expect.objectContaining({ codec_type: 'video', codec_name: 'h264' })]));
  const expectedMs = withGraphic.clips.reduce((n, c) => n + c.outMs - c.inMs, 0);
  expect(Math.abs(Number(probe.format.duration) * 1000 - expectedMs)).toBeLessThan(120);
  const frame = async (file: string, ms: number) => (await run('ffmpeg', ['-v', 'error', '-ss', String(ms / 1000), '-i', file, '-frames:v', '1', '-vf', 'scale=640:360,format=gray', '-f', 'rawvideo', '-'], { env, encoding: 'buffer', maxBuffer: 1 << 22 })).stdout as unknown as Buffer;
  // Share of pixels (percent) that changed noticeably; robust to a small graphic and codec noise.
  const mean = (x: Buffer, y: Buffer) => { let d = 0; for (let i = 0; i < x.length; i++) if (Math.abs(x[i]! - y[i]!) > 24) d++; return (100 * d) / x.length; };
  // Sequence time of the graphic's middle: first clip starts at its inMs, so offset = ms - inMs.
  const mid = (g.startMs + g.endMs) / 2 - withGraphic.clips[0]!.inMs;
  const during = mean(await frame(withFile, mid), await frame(withoutFile, mid));
  const after = mean(await frame(withFile, mid + 1500), await frame(withoutFile, mid + 1500));
  expect(during, 'pixels differ while the graphic is on screen (% pixels changed)').toBeGreaterThan(0.3);
  expect(after, 'same frame once it is gone').toBeLessThan(during / 2);
  expect((await saved(request, original.id)).project).toEqual(original.project);
});

test('preview-only then reject saves nothing; preview then save-as-copy creates exactly one new project', async ({ page, request }) => {
  const { original } = await open(page, request);
  const before = await projects(request);
  await ui(page, 'director-settings').click();
  await page.getByRole('radio', { name: '미리보기' }).click();
  await page.keyboard.press('Escape');
  await ui(page, 'director-submit').click();
  await expect(ui(page, 'director-reject')).toBeVisible();
  expect(await projects(request), 'previewing saves nothing').toEqual(before);
  await ui(page, 'director-reject').click();
  await expect(ui(page, 'director-reject')).toHaveCount(0);
  expect(await projects(request)).toEqual(before);
  expect((await saved(request, original.id)).project).toEqual(original.project);
  await ui(page, 'director-submit').click();
  const createdCopy = projectCreated(page);
  await ui(page, 'director-apply-copy').click();
  expect((await createdCopy).status()).toBe(201);
  expect(await projects(request)).toHaveLength(before.length + 1);
  expect((await saved(request, original.id)).project).toEqual(original.project);
});

test('cancel stops a hanging job (DELETE) and saves nothing', async ({ page, request }) => {
  const { log } = await open(page, request, 'hang');
  const before = await projects(request);
  await ui(page, 'director-submit').click();
  await expect(ui(page, 'director-status')).toBeVisible();
  await ui(page, 'director-cancel').click();
  await expect.poll(() => log.cancels).toBeGreaterThan(0);
  await expect(ui(page, 'director-proposal')).toHaveCount(0);
  expect(await projects(request)).toEqual(before);
});

test('stale: switching project mid-run discards the result and creates no copy', async ({ page, request }) => {
  const { log } = await open(page, request, 'hang');
  await ui(page, 'director-submit').click();
  await expect.poll(() => log.submits.length).toBe(1);
  await page.getByTestId('project-menu').click();
  await page.getByTestId('new-project').click();
  await expect(page.getByTestId('project-menu')).not.toContainText('해안선의 기록');
  await page.getByTestId('chat-details-toggle').click(); // a true project switch returns the dock to 컷 편집
  await expect(ui(page, 'director-stale')).toBeVisible();
  await expect(ui(page, 'director-proposal')).toHaveCount(0);
  expect((await projects(request)).filter(p => p.title.endsWith('자동 편집본'))).toHaveLength(0);
});

test('failed provider shows an error with retry and creates no copy', async ({ page, request }) => {
  const { log } = await open(page, request, 'fail');
  const before = await projects(request);
  await ui(page, 'director-submit').click();
  await expect(ui(page, 'director-error')).toBeVisible();
  await expect(ui(page, 'director-retry')).toBeVisible();
  await expect(ui(page, 'director-proposal')).toHaveCount(0);
  expect(log.submits).toHaveLength(1);
  expect(await projects(request)).toEqual(before);
});

test('disabled provider: clear notice and submit cannot start a job', async ({ page, request }) => {
  const { log } = await open(page, request, 'ok', false);
  await expect(ui(page, 'director-provider-disabled')).toBeVisible();
  await expect(ui(page, 'director-submit')).toBeDisabled();
  expect(log.submits).toHaveLength(0); expect(log.other).toEqual([]);
});
