import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import type { EditorAsset, EditorProject, ProjectFile } from '../../../contracts/editor.ts';
import { expect, persisted, ready, saved, scrub, test, toolsPath } from './fixtures.ts';

const headers = { 'x-studio-client': 'web' };
/** Every track on screen, as with the header's "all tracks" toggle: for the tests that are about the tracks themselves. */
const allTracks = (page: Page) => page.addInitScript(() => localStorage.setItem('theia:timeline:all-tracks', 'on'));
const SHOTS = process.env.THEIA_SHOTS || join(tmpdir(), 'theia-multitrack-shots');
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { env: { ...process.env, PATH: toolsPath }, maxBuffer: 256_000_000 });
type RGB = [number, number, number];
const RED: RGB = [200, 30, 30], GREEN: RGB = [30, 200, 30], BLUE: RGB = [30, 30, 200];
const hex = (c: RGB) => '0x' + c.map(v => v.toString(16).padStart(2, '0')).join('');
const near = (a: RGB, b: RGB, tol = 40) => a.every((v, i) => Math.abs(v - b[i]!) <= tol);

/** Three synthetic 1080p clips with distinct colours and tones. */
function makeClips(dir: string) {
  const make = (name: string, c: RGB, hz: number, s: number) => {
    const file = join(dir, name);
    ff('-f', 'lavfi', '-i', `color=c=${hex(c)}:s=1920x1080:r=30:d=${s}`, '-f', 'lavfi', '-i', `sine=f=${hz}:r=48000:d=${s}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file);
    return file;
  };
  return [make('mt-red.mp4', RED, 300, 8), make('mt-green.mp4', GREEN, 1000, 3), make('mt-blue.mp4', BLUE, 2000, 3)];
}
/** Asset creation finishes before the browser autosaves the imported clips. Wait for both sides of
 * that edit before the test writes its own setup revision, so neither writer leaves a dirty draft. */
async function savedImports(page: Page, request: APIRequestContext, id: (name: string) => string) {
  const imported = ['red', 'green', 'blue'].map(id);
  await persisted(request, 'coastline', p => imported.every(asset => p.clips.some(c => c.assetId === asset)));
  await expect(page.getByTestId('save-indicator')).toContainText('저장됨');
  return saved(request);
}
/** The colour at the centre of the program monitor, from a real screenshot (what the user sees). */
async function monitorPixel(page: Page, dir: string): Promise<RGB> {
  const out = page.locator('.ed-mon-output'), png = join(dir, `mon-${Date.now()}.png`);
  await out.screenshot({ path: png });
  const box = (await out.boundingBox())!;
  const raw = ff('-i', png, '-vf', `crop=8:8:${Math.round(box.width / 2) - 4}:${Math.round(box.height / 2) - 4}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
  const n = raw.length / 3, sum = [0, 0, 0];
  for (let i = 0; i < raw.length; i += 3) for (let k = 0; k < 3; k++) sum[k]! += raw[i + k]!;
  return sum.map(v => Math.round(v / n)) as RGB;
}
async function settle(page: Page, ms: number) {
  await scrub(page).fill(String(ms));
  // Every visible picture has decoded the frame it is asked for.
  await expect.poll(() => page.locator('video').evaluateAll(vs => vs.filter(v => !(v as HTMLVideoElement).hidden && getComputedStyle(v).visibility !== 'hidden').every(v => (v as HTMLVideoElement).readyState >= 2 && !(v as HTMLVideoElement).seeking))).toBe(true);
  await page.waitForTimeout(150);
}
/** Drag an asset from the media panel onto a lane at sequence time `ms` (the real DragEvents the panel sends). */
async function dropOn(page: Page, lane: Locator, assetId: string, ms: number) {
  await page.evaluate((id) => {
    const dt = new DataTransfer(); dt.setData('application/x-studio-asset', id); dt.setData('text/plain', id);
    (window as unknown as { __dt: DataTransfer }).__dt = dt;
    document.body.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
  }, assetId);
  const plane = page.locator('.ed-tl-plane'), s = Number(await plane.evaluate(el => getComputedStyle(el).getPropertyValue('--tl-s')));
  const p = (await plane.boundingBox())!, box = (await lane.boundingBox())!;
  const at = { x: p.x + ms * s, y: box.y + box.height / 2 };
  const fire = (type: string) => lane.evaluate((el, a) => {
    const dt = (window as unknown as { __dt: DataTransfer }).__dt;
    el.dispatchEvent(new DragEvent(a.type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: a.x, clientY: a.y }));
  }, { ...at, type });
  await fire('dragover');
  // The ghost note is what the user reads before letting go.
  const ghost = page.getByTestId('tl-drop-note');
  await expect(ghost).toBeVisible();
  const note = { text: (await ghost.textContent()) ?? '', bad: (await ghost.getAttribute('data-bad')) === 'true' };
  await fire('drop');
  await page.evaluate(() => document.body.dispatchEvent(new DragEvent('dragend', { bubbles: true })));
  return note;
}
const lane = (page: Page, track: string) => track[0] === 'V'
  ? page.locator(`[data-testid="tl-overlay-lane"][data-lane="${track[1]}"]`) : page.locator(`[data-testid="tl-music-lane"][data-lane="${track[1]}"]`);

test('multi-track: three clips staggered on V1/V2/V3, monitor shows the upper track, eye/lock/mute with undo/redo, export composes the same', async ({ page, request, studio }) => {
  test.setTimeout(240_000);
  mkdirSync(SHOTS, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await allTracks(page);
  await ready(page);
  const files = makeClips(studio.temp);
  await page.getByTestId('media-files').setInputFiles(files);
  const assets = await expect.poll(async () => ((await (await request.get('/api/editor/assets')).json()) as { assets: EditorAsset[] }).assets.filter(a => a.name.startsWith('mt-')).length).toBe(3)
    .then(async () => ((await (await request.get('/api/editor/assets')).json()) as { assets: EditorAsset[] }).assets);
  const id = (n: string) => assets.find(a => a.name === `mt-${n}.mp4`)!.id;
  // V1 = the red clip only (the main storyline); the import appended them to V1, so start from a clean V1.
  const file = await savedImports(page, request, id);
  const base: EditorProject = { ...file.project, clips: [{ id: 'red', assetId: id('red'), inMs: 0, outMs: 8000 }], captions: [], graphics: undefined, markers: undefined, music: undefined, overlays: undefined };
  const put = await request.put(`/api/editor/projects/${file.id}`, { headers, data: { revision: file.revision, project: JSON.parse(JSON.stringify(base)) } });
  expect(put.ok(), await put.text()).toBe(true);
  await page.reload(); await expect(page.locator('[data-clip-id="red"]')).toBeVisible();
  for (const t of ['V4', 'V3', 'V2', 'V1', 'A1', 'A2', 'A3']) await expect(page.getByTestId(`tl-track-head-${t}`)).toBeVisible();
  await expect(page.locator('[data-testid="tl-overlay-lane"][data-empty]')).toHaveCount(3);
  await page.screenshot({ path: join(SHOTS, '1-empty-tracks.png') });

  // Green on V2 at 1 s, blue on V3 at 4 s: a gap on both after 4 s / before 4 s where lower tracks show.
  expect((await dropOn(page, lane(page, 'V2'), id('green'), 1000)).bad).toBe(false);
  let p = await persisted(request, file.id, x => x.overlays?.length === 1);
  expect(await dropOn(page, lane(page, 'V3'), id('blue'), 4500)).toMatchObject({ bad: false });
  p = await persisted(request, file.id, x => x.overlays?.length === 2);
  const [g, b] = [p.overlays!.find(o => o.assetId === id('green'))!, p.overlays!.find(o => o.assetId === id('blue'))!];
  expect(g).toMatchObject({ lane: 2, fit: 'contain', scale: 1 }); expect(b).toMatchObject({ lane: 3, fit: 'contain' });
  expect(Math.abs(g.startMs - 1000)).toBeLessThan(200); expect(Math.abs(b.startMs - 4500)).toBeLessThan(200);
  // The green sound goes on A2 as detached audio of a video asset.
  expect((await dropOn(page, lane(page, 'A2'), id('green'), 500)).bad).toBe(false);
  p = await persisted(request, file.id, x => x.music?.length === 1);
  await settle(page, 0);
  await page.screenshot({ path: join(SHOTS, '2-three-staggered-tracks.png') });

  // Monitor pixels at three times: V1 alone, V2 over V1, V3 (gap on V2).
  const times = [300, g.startMs + 1000, b.startMs + 1000];
  await settle(page, times[0]!); const c0 = await monitorPixel(page, studio.temp);
  await settle(page, times[1]!); const c1 = await monitorPixel(page, studio.temp);
  await settle(page, times[2]!); const c2 = await monitorPixel(page, studio.temp);
  console.log(`monitor centre at ${times.join(', ')} ms: ${JSON.stringify([c0, c1, c2])}`);
  expect([near(c0, RED), near(c1, GREEN), near(c2, BLUE)]).toEqual([true, true, true]);

  // Eye off on V3: the blue picture leaves the monitor; V1 shows in its place.
  await page.getByTestId('tl-track-hidden-V3').click();
  p = await persisted(request, file.id, x => !!x.tracks?.V3?.hidden);
  await settle(page, times[2]!); expect(near(await monitorPixel(page, studio.temp), RED)).toBe(true);
  // Lock V2: a drop on it is refused with a reason and changes nothing.
  await page.getByTestId('tl-track-locked-V2').click();
  p = await persisted(request, file.id, x => !!x.tracks?.V2?.locked);
  const refused = await dropOn(page, lane(page, 'V2'), id('blue'), 6000);
  expect(refused).toMatchObject({ bad: true }); expect(refused.text).toContain('V2');
  await page.waitForTimeout(300);
  expect((await saved(request, file.id)).project.overlays).toHaveLength(2);
  // Mute A2: saved in the project, the preview element is muted.
  await page.getByTestId('tl-track-muted-A2').click();
  p = await persisted(request, file.id, x => !!x.tracks?.A2?.muted);
  await settle(page, 1000);
  await expect.poll(() => page.getByTestId('mon-music').evaluate((m: HTMLAudioElement) => m.muted)).toBe(true);
  await page.screenshot({ path: join(SHOTS, '3-hidden-locked-muted.png') });
  await page.locator('.ed-timeline').screenshot({ path: join(SHOTS, '3b-timeline-hidden-locked-muted.png') });

  // Undo the three switches, then redo them: each is one step.
  const tracksNow = async () => (await saved(request, file.id)).project.tracks ?? {};
  for (const want of [{ V3: { hidden: true }, V2: { locked: true } }, { V3: { hidden: true } }, {}]) {
    await page.getByRole('button', { name: '실행 취소' }).click();
    await expect.poll(tracksNow).toEqual(want);
  }
  for (const want of [{ V3: { hidden: true } }, { V3: { hidden: true }, V2: { locked: true } }, { V3: { hidden: true }, V2: { locked: true }, A2: { muted: true } }]) {
    await page.getByRole('button', { name: '다시 실행' }).click();
    await expect.poll(tracksNow).toEqual(want);
  }

  // Export what is saved and probe the file: V3 hidden (red where blue was), A2 muted (no 1 kHz from A2; green's own sound on V2 still plays at 1-4 s).
  const final = await saved(request, file.id);
  const job = await (await request.post('/api/editor/renders', { headers, data: final.project })).json() as { id: string };
  await expect.poll(async () => ((await (await request.get(`/api/editor/renders/${job.id}`)).json()) as { status: string }).status, { timeout: 120_000 }).toBe('ready');
  const mp4 = join(studio.temp, 'export.mp4');
  const video = await request.get(`/api/editor/renders/${job.id}/video`); expect(video.ok()).toBe(true);
  writeFileSync(mp4, await video.body());
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', mp4], { env: { ...process.env, PATH: toolsPath } }).toString()) as { streams: { codec_type: string; width?: number; height?: number }[]; format: { duration: string } };
  expect(probe.streams.map(s => s.codec_type).sort()).toEqual(['audio', 'video']);
  expect(probe.streams.find(s => s.codec_type === 'video')).toMatchObject({ width: 1920, height: 1080 });
  expect(Math.abs(Number(probe.format.duration) - 8)).toBeLessThan(0.1);
  const frame = (ms: number) => { const raw = ff('-ss', String(ms / 1000), '-i', mp4, '-frames:v', '1', '-vf', 'crop=8:8:956:536', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'); const s = [0, 0, 0]; for (let i = 0; i < raw.length; i += 3) for (let k = 0; k < 3; k++) s[k]! += raw[i + k]!; return s.map(v => Math.round(v / (raw.length / 3))) as RGB; };
  const e = times.map(frame);
  console.log(`export centre at ${times.join(', ')} ms: ${JSON.stringify(e)} (V3 hidden)`);
  expect([near(e[0]!, RED), near(e[1]!, GREEN), near(e[2]!, RED)]).toEqual([true, true, true]);
});

test('playback with three stacked 1080p tracks: dropped frames per picture', async ({ page, request, studio }) => {
  test.setTimeout(180_000);
  await ready(page);
  const files = makeClips(studio.temp);
  await page.getByTestId('media-files').setInputFiles(files);
  await expect.poll(async () => ((await (await request.get('/api/editor/assets')).json()) as { assets: EditorAsset[] }).assets.filter(a => a.name.startsWith('mt-')).length).toBe(3);
  const assets = ((await (await request.get('/api/editor/assets')).json()) as { assets: EditorAsset[] }).assets, id = (n: string) => assets.find(a => a.name === `mt-${n}.mp4`)!.id;
  const file = await savedImports(page, request, id);
  const project: EditorProject = { ...file.project, clips: [{ id: 'red', assetId: id('red'), inMs: 0, outMs: 8000 }], captions: [], graphics: undefined, markers: undefined, music: undefined,
    overlays: [{ id: 'g', assetId: id('green'), lane: 2, startMs: 0, inMs: 0, outMs: 3000, x: .5, y: .5, scale: 1, fit: 'contain' }, { id: 'b', assetId: id('blue'), lane: 3, startMs: 0, inMs: 0, outMs: 3000, x: .5, y: .5, scale: .5 }, { id: 'g4', assetId: id('green'), lane: 4, startMs: 0, inMs: 0, outMs: 3000, x: .8, y: .8, scale: .3 }] };
  const put = await request.put(`/api/editor/projects/${file.id}`, { headers, data: { revision: file.revision, project: JSON.parse(JSON.stringify(project)) as ProjectFile['project'] } });
  expect(put.ok(), await put.text()).toBe(true);
  await page.reload(); await expect(page.locator('[data-clip-id="red"]')).toBeVisible();
  await settle(page, 0);
  await expect(page.getByTestId('mon-overlay')).toHaveCount(3);
  const quality = () => page.locator('video').evaluateAll(vs => vs.map((v, i) => { const q = (v as HTMLVideoElement).getVideoPlaybackQuality(); return { id: i ? `${(v as HTMLElement).dataset.lane ? `V${(v as HTMLElement).dataset.lane}` : `slot${i}`}` : 'V1', total: q.totalVideoFrames, dropped: q.droppedVideoFrames, t: (v as HTMLVideoElement).currentTime }; }));
  const before = await quality();
  await page.getByRole('button', { name: '재생', exact: true }).click();
  await page.waitForTimeout(2000); // all three upper clips run 0..3 s: measure while they are all on screen
  const during = await quality();
  await page.getByRole('button', { name: '일시 정지', exact: true }).click();
  // Paired by track, not by position: the monitor may mount another <video> (its preload slot) once playback starts.
  const rows = ['V1', 'V2', 'V3', 'V4'].map(id => { const d = during.find(x => x.id === id), b = before.find(x => x.id === id); expect(d, `${id} is playing`).toBeTruthy(); expect(b, `${id} was mounted before play`).toBeTruthy(); return { id, frames: d!.total - b!.total, dropped: d!.dropped - b!.dropped, t: Number(d!.t.toFixed(3)) }; });
  console.log(`three stacked 1080p tracks (+V1), 2 s of playback: ${JSON.stringify(rows)}`);
  // Sync: every picture is within 0.25 s (the drift tolerance) of the main picture's source time (all start at 0).
  const main = rows.find(r => r.id === 'V1')!;
  for (const r of rows) expect(Math.abs(r.t - main.t)).toBeLessThan(0.3);
  for (const r of rows) expect(r.frames).toBeGreaterThan(30);
});

test('media bin, default tracks: ⌘-click two library items and drag them onto V2, which opens with the drag: laid end to end, one undo step', async ({ page, request, studio }) => {
  test.setTimeout(180_000);
  await ready(page);
  await page.getByTestId('media-files').setInputFiles(makeClips(studio.temp));
  await expect.poll(async () => ((await (await request.get('/api/editor/assets')).json()) as { assets: EditorAsset[] }).assets.filter(a => a.name.startsWith('mt-')).length).toBe(3);
  const assets = ((await (await request.get('/api/editor/assets')).json()) as { assets: EditorAsset[] }).assets, id = (n: string) => assets.find(a => a.name === `mt-${n}.mp4`)!.id;
  const file = await savedImports(page, request, id);
  const put = await request.put(`/api/editor/projects/${file.id}`, { headers, data: { revision: file.revision, project: JSON.parse(JSON.stringify({ ...file.project, clips: [{ id: 'red', assetId: id('red'), inMs: 0, outMs: 8000 }], captions: [], graphics: undefined, markers: undefined })) } });
  expect(put.ok(), await put.text()).toBe(true);
  await page.reload(); await expect(page.locator('[data-clip-id="red"]')).toBeVisible();
  const item = (n: string) => page.locator(`[data-testid="media-item"][data-asset-id="${id(n)}"]`);
  // The media panel opens on this session's media (red only): the other two are in the library.
  await expect(item('green')).toHaveCount(0);
  await page.getByTestId('media-scope').getByText('전체', { exact: true }).click();
  await expect(item('green')).toBeVisible(); await expect(item('blue')).toBeVisible();
  await item('green').locator('.ed-asset-copy').click({ modifiers: ['ControlOrMeta'] });
  await item('blue').locator('.ed-asset-copy').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.locator('[data-testid="media-item"][data-picked]')).toHaveCount(2);
  // Default view: only the tracks in use. V2 is not on screen until the drag starts.
  const v2 = lane(page, 'V2'), work = page.locator('.ed-tl-work');
  await expect(work).toHaveAttribute('data-tracks', 'V1 A1');
  await expect(v2).toHaveCount(0);
  // A real pointer drag (Chromium turns it into dragstart / dragover / drop): the tracks open, the timeline grows, and the drag survives that.
  const from = (await item('green').boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 3); await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 3 + 12, { steps: 4 });
  await expect(work).toHaveAttribute('data-tracks', 'V1 V4 V3 V2 A1 A2 A3');
  await expect(v2).toBeVisible();
  const box = (await v2.boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + box.height / 2, { steps: 8 });
  // Entering the track is a dragenter; the note follows dragover. A browser repeats dragover while the pointer rests, the driver sends one per move.
  await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 2 });
  await expect(page.getByTestId('tl-drop-note')).toContainText('V2');
  await expect(page.getByTestId('tl-drop-note')).not.toHaveAttribute('data-bad', 'true');
  await page.mouse.up();
  const p = await persisted(request, file.id, x => x.overlays?.length === 2);
  const [a, b] = [...p.overlays!].sort((x, y) => x.startMs - y.startMs);
  const order = (await page.locator('[data-testid="media-item"][data-picked]').evaluateAll(els => els.map(e => (e as HTMLElement).dataset.assetId)));
  expect([a!.assetId, b!.assetId]).toEqual(order);
  expect(a).toMatchObject({ lane: 2, fit: 'contain' }); expect(b).toMatchObject({ lane: 2, fit: 'contain' });
  expect(b!.startMs).toBe(a!.startMs + 3000); // end to end, bin order
  // V2 is in use now, so it stays; the tracks that only opened for the drag are gone again.
  await expect(work).toHaveAttribute('data-tracks', 'V1 V2 A1');
  await expect(page.locator('[data-testid="tl-overlay"][data-lane="2"]')).toHaveCount(2);
  await page.getByRole('button', { name: '실행 취소' }).click();
  await persisted(request, file.id, x => !x.overlays?.length);
  await expect(work).toHaveAttribute('data-tracks', 'V1 A1'); // emptied: folds away
});
