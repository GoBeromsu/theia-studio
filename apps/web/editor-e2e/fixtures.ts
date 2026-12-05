import { expect, test as base } from '@playwright/test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { APIRequestContext, Page } from '@playwright/test';
import type { EditorAsset, EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import { sampleProject } from '../src/editor/model.ts';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const web = join(repo, 'apps/web');
const node = process.env.STUDIO_E2E_NODE || (existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath);
export const toolsPath = [dirname(node), process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(delimiter);
export const demoImport = join(repo, 'apps/server/demo/shore-2.mp4');
type Studio = { webUrl: string; apiUrl: string; temp: string; data: string };

/** Start a child on an OS-assigned loopback port, capturing errors even if it dies before listen(). */
function service(entry: string, cwd: string, env: NodeJS.ProcessEnv, banner: string, nodeArgs: string[] = []) {
  const child = spawn(node, [...nodeArgs, entry], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${banner} timed out:\n${log}`)), 25_000);
    const collect = (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-16_384);
      const match = new RegExp(`${banner}: (http://127\\.0\\.0\\.1:\\d+)`).exec(log);
      if (match) { clearTimeout(timer); resolve(match[1]!); }
    };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.once('close', (code, signal) => { clearTimeout(timer); reject(new Error(`${banner} exited (${code ?? signal}):\n${log}`)); });
  });
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const done = new Promise<void>(ok => child.once('close', () => ok()));
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 4000);
    try { await done; } finally { clearTimeout(force); }
  }
  return { ready, stop, logs: () => log };
}

export const test = base.extend<{ studio: Studio; networkFence: void; starter: boolean; nativeInventory: boolean }>({
  nativeInventory: [false, { option: true }],
  /** The app's first run opens an EMPTY project. Specs work on the packaged 예제 unless they opt out with test.use({ starter: false }). */
  starter: [true, { option: true }],
  // Per test, not just per worker: a failed edit, storage key, or export receipt cannot contaminate another test.
  studio: async ({ starter, nativeInventory }, use, info) => {
    const temp = await mkdtemp(join(tmpdir(), 'cutroom-e2e-'));
    const children: ReturnType<typeof service>[] = [];
    try {
      const data = await mkdtemp(join(temp, 'data-')), db = await mkdtemp(join(temp, 'db-'));
      const home = join(temp, 'home'); await mkdir(home);
      // Deliberately do NOT inherit real channel, credential, proxy, database or worker configuration.
      const env = { PATH: toolsPath, HOME: home, LANG: 'en_US.UTF-8', TMPDIR: temp,
        STUDIO_DATA_ROOT: data, STUDIO_DB: join(db, 'studio.sqlite'), STUDIO_YOUTUBE: 'fake',
        STUDIO_YOUTUBE_LOG: join(temp, 'fake-youtube.jsonl'), CUTROOM_DIRECTOR_OFF: nativeInventory ? '0' : '1', STUDIO_PORT: '0' };
      const nodeArgs = nativeInventory ? ['--experimental-test-module-mocks', '--import', new URL('./native-inventory.mjs', import.meta.url).href] : [];
      const api = service('apps/server/src/editor-main.ts', repo, env, 'Cutroom API', nodeArgs); children.push(api);
      const apiUrl = await api.ready;
      const mode = await fetch(`${apiUrl}/editor/publish/status`);
      expect(mode.ok).toBe(true); expect(await mode.json()).toMatchObject({ mode: 'simulation' });
      if (starter) {
        const { assets } = await (await fetch(`${apiUrl}/editor/assets`)).json() as { assets: EditorAsset[] };
        const made = await fetch(`${apiUrl}/editor/projects`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-studio-client': 'web' }, body: JSON.stringify({ starter: true, project: sampleProject(assets) }) });
        expect(made.ok, `seed starter project: ${made.status}`).toBe(true);
      }
      const vite = service('editor-e2e/serve-web.ts', web, { ...env, STUDIO_API_URL: apiUrl, STUDIO_E2E_TMP: temp }, 'Editor test web'); children.push(vite);
      await use({ webUrl: await vite.ready, apiUrl, temp, data });
    } finally {
      if (info.status !== info.expectedStatus) {
        await info.attach('loopback-services.txt', { body: children.map(c => c.logs()).join('\n'), contentType: 'text/plain' });
      }
      await Promise.all(children.reverse().map(c => c.stop()));
      // A thumbnail encoder may still be releasing file handles after its API parent has exited.
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    }
  },
  baseURL: async ({ studio }, use) => { await use(studio.webUrl); },
  networkFence: [async ({ context, studio }, use) => {
    const blocked: string[] = [];
    await context.route(url => ['http:', 'https:'].includes(url.protocol) && url.origin !== studio.webUrl, async route => {
      blocked.push(new URL(route.request().url()).origin); await route.abort('blockedbyclient');
    });
    await use();
    expect(blocked, 'The offline editor must not contact any other origin').toEqual([]);
  }, { auto: true }],
});
export { expect };

export async function saved(request: APIRequestContext, id = 'coastline'): Promise<ProjectFile> {
  const res = await request.get(`/api/editor/projects/${id}`);
  expect(res.ok(), `read saved project ${id}: ${res.status()}`).toBe(true);
  return res.json();
}
export async function sample(page: Page, request: APIRequestContext) {
  await page.goto('/');
  // First paint compiles the whole editor through Vite: slow when the machine is busy.
  await expect(page.getByTestId('project-menu')).toContainText('해안선의 기록', { timeout: 30_000 });
  const result = await saved(request);
  const res = await request.get('/api/editor/assets'); expect(res.ok()).toBe(true);
  const { assets } = await res.json() as { assets: EditorAsset[] };
  const demos = assets.filter(a => /^shore-\d+$/.test(a.id)).sort((a, b) => a.id.localeCompare(b.id));
  expect(demos.map(a => a.id), 'complete packaged starter catalogue').toEqual(['shore-1', 'shore-2', 'shore-3']);
  expect(result.project.clips.map(c => [c.assetId, c.inMs, c.outMs])).toEqual(demos.map(a => [a.id, 0, a.durationMs]));
  return result;
}
/** Opens the seeded 예제 and waits until it is saved and laid out. The first paint compiles the editor through Vite: 30 s. */
export async function ready(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('project-menu')).toContainText('해안선의 기록', { timeout: 30_000 });
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  await expect(page.locator('[data-clip-id]').first()).toBeVisible();
}
export async function persisted(request: APIRequestContext, id: string, match: (p: EditorProject) => boolean) {
  await expect.poll(async () => match((await saved(request, id)).project), { message: 'Expected edit in the real persisted project' }).toBe(true);
  return (await saved(request, id)).project;
}
export const scrub = (p: Page) => p.getByRole('slider', { name: '미리보기 재생 위치' });
export const nativeVideo = (p: Page) => p.locator('video[aria-label="편집 영상 미리보기"]');
export const nativeTime = (p: Page) => nativeVideo(p).evaluate((v: HTMLVideoElement) => v.currentTime);
