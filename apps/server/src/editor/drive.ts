/** Google Drive through the LOCAL Google Drive for desktop mount only. Nothing here opens a
 * socket: a copy is an ordinary file copy into ~/Library/CloudStorage/GoogleDrive-<account>/<My Drive>/Cutroom/<title>/
 * and the desktop app syncs it. No Drive API, no sharing, no overwrite. The browser never sees the
 * account email or an absolute path: mounts are addressed by an opaque id and a masked label. */
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { validateEditorProjectShape, type ProjectFile } from '../../../../contracts/editor.ts';
import { projectOtio, type InterchangeAssets } from './interchange.ts';
import { resolveEditorAsset } from './media.ts';
import { mediaError, storageError } from './media-errors.ts';
import { resolveEditorRender } from './render.ts';

const ROOT_NAMES = ['내 드라이브', 'My Drive'];
const APP_FOLDER = 'Cutroom';
export interface DriveMount { id: string; label: string; available: boolean }
interface LocalMount extends DriveMount { /** Absolute "My Drive" directory. Server-side only. */ root: string | null }

/** g***@gmail.com. A name that is not an email keeps only its first character. */
export function maskAccount(account: string): string {
  const at = account.lastIndexOf('@'); const local = at > 0 ? account.slice(0, at) : account;
  const first = [...local][0] ?? ''; return `${first}***${at > 0 ? account.slice(at) : ''}`;
}
const mountId = (account: string) => createHash('sha256').update(`cutroom-drive:${account}`).digest('hex').slice(0, 16);

/** Mounted Google Drive accounts under <home>/Library/CloudStorage. Read-only. */
export function localDriveMounts(home: string = homedir()): LocalMount[] {
  const base = join(home, 'Library', 'CloudStorage'); let names: string[];
  try { names = readdirSync(base); } catch { return []; }
  const mounts: LocalMount[] = [];
  for (const name of names.sort()) {
    if (!name.startsWith('GoogleDrive-') || name.length <= 12) continue;
    const account = name.slice(12), dir = join(base, name); let root: string | null = null;
    try {
      // The localized root is stored decomposed on some volumes: compare in NFC.
      const hit = readdirSync(dir).find(n => ROOT_NAMES.includes(n.normalize('NFC')) && statSync(join(dir, n)).isDirectory());
      if (hit) { root = join(dir, hit); accessSync(root, constants.W_OK); }
    } catch { root = null; }
    mounts.push({ id: mountId(account), label: maskAccount(account), available: root !== null, root });
  }
  return mounts;
}
export function driveStatus(home?: string): { mounts: DriveMount[] } {
  return { mounts: localDriveMounts(home).map(({ id, label, available }) => ({ id, label, available })) };
}

/** One path segment that is safe on macOS and in Drive: no separators, control or reserved characters. */
export function safeDriveName(input: unknown, fallback = APP_FOLDER): string {
  const text = (typeof input === 'string' ? input : '').normalize('NFC').replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
  return [...text].slice(0, 80).join('').replace(/[. ]+$/, '') || fallback;
}
const numbered = (name: string, n: number) => {
  if (n < 2) return name;
  const dot = name.indexOf('.', 1); return dot < 0 ? `${name} (${n})` : `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
};
export type DriveSource = { name: string; path: string } | { name: string; data: string };
export interface DriveCopy { mount: { id: string; label: string }; folder: string; files: { name: string; path: string; bytes: number }[] }

function pickMount(home: string | undefined, id: unknown): LocalMount & { root: string } {
  const mounts = localDriveMounts(home), usable = mounts.filter((m): m is LocalMount & { root: string } => m.root !== null);
  if (id !== undefined && id !== null && id !== '') {
    const chosen = usable.find(m => m.id === id);
    if (!chosen) throw mediaError(404, 'editor_drive_mount_unknown', '선택한 Google Drive 계정을 찾을 수 없습니다. Drive 목록을 새로 고친 뒤 다시 선택하세요.');
    return chosen;
  }
  if (!usable.length) throw mediaError(404, 'editor_drive_missing', mounts.length
    ? 'Google Drive 폴더에 쓸 수 없습니다. Google Drive 데스크톱 앱이 실행 중이고 로그인되어 있는지 확인하세요.'
    : 'Google Drive 데스크톱 앱의 폴더를 찾지 못했습니다. 앱을 설치하고 로그인한 뒤 다시 시도하세요.');
  if (usable.length > 1) throw Object.assign(mediaError(409, 'editor_drive_choose', 'Google Drive 계정이 여러 개 연결되어 있습니다. 복사할 계정을 선택하세요.'), { mounts: usable.map(({ id: i, label }) => ({ id: i, label })) });
  return usable[0]!;
}

/** Copies into <Drive>/Cutroom/<folder>/. Existing files are never replaced: a taken name gets " (2)", " (3)"…
 * Every file's size is read back after the copy. Returned paths are relative to the Drive root. */
export async function copyToDrive(opts: { home?: string; mountId?: unknown; folder: string; sources: DriveSource[] }): Promise<DriveCopy> {
  const mount = pickMount(opts.home, opts.mountId); const folder = safeDriveName(opts.folder);
  const dir = join(mount.root, APP_FOLDER, folder); const files: DriveCopy['files'] = [];
  try {
    await mkdir(dir, { recursive: true });
    // A link planted at Cutroom/ or below must not redirect the copy out of the Drive folder.
    const inside = relative(realpathSync(mount.root), realpathSync(dir));
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw mediaError(409, 'editor_drive_folder', 'Google Drive의 Cutroom 폴더가 다른 위치를 가리킵니다. Drive에서 Cutroom 폴더를 확인한 뒤 다시 시도하세요.');
    for (const source of opts.sources) {
      const base = safeDriveName(source.name, 'file'); const data = 'data' in source ? Buffer.from(source.data, 'utf8') : null;
      const expected = data ? data.length : (await stat((source as { path: string }).path)).size;
      let done = '';
      for (let n = 1; n <= 200 && !done; ++n) {
        const name = numbered(base, n), target = join(dir, name);
        if (existsSync(target)) continue;
        try {
          if (data) await writeFile(target, data, { flag: 'wx' });
          else await copyFile((source as { path: string }).path, target, constants.COPYFILE_EXCL);
        } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue; throw e; }
        if ((await stat(target)).size !== expected) {
          await rm(target, { force: true });
          throw mediaError(503, 'editor_drive_copy_incomplete', 'Google Drive로 복사한 파일의 크기가 원본과 다릅니다. Drive의 여유 공간과 동기화 상태를 확인한 뒤 다시 시도하세요.');
        }
        done = name;
      }
      if (!done) throw mediaError(409, 'editor_drive_names', '같은 이름의 파일이 너무 많습니다. Drive의 Cutroom 폴더를 정리한 뒤 다시 시도하세요.');
      files.push({ name: done, path: [APP_FOLDER, folder, done].join('/'), bytes: expected });
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw storageError(e, mediaError(503, 'editor_drive_copy_failed', 'Google Drive 폴더에 복사하지 못했습니다. Google Drive 데스크톱 앱이 실행 중인지 확인한 뒤 다시 시도하세요.'));
  }
  return { mount: { id: mount.id, label: mount.label }, folder: `${APP_FOLDER}/${folder}`, files };
}

/** What a render or a project puts in Drive: MP4 + SRT, or the project JSON + its OpenTimelineIO file. */
export function driveSources(root: string, body: { renderId?: unknown; projectId?: unknown }): { title: string; sources: DriveSource[] } {
  const wantsRender = typeof body.renderId === 'string' && body.renderId !== '', wantsProject = typeof body.projectId === 'string' && body.projectId !== '';
  if (wantsRender === wantsProject) throw mediaError(400, 'editor_drive_request', '복사할 대상을 하나만 지정하세요. 내보낸 영상(renderId) 또는 편집본(projectId) 중 하나입니다.');
  if (wantsRender) {
    const render = resolveEditorRender(root, body.renderId as string); const title = safeDriveName(render.project.title);
    return { title, sources: [{ name: `${title}.mp4`, path: render.path }, { name: `${title}.srt`, path: render.srtPath }] };
  }
  const id = body.projectId as string, file = join(root, 'projects', `${id}.json`);
  if (!/^(coastline|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/.test(id) || !existsSync(file)) throw mediaError(404, 'editor_project_missing', '편집본을 찾을 수 없습니다. 프로젝트 목록을 새로 고친 뒤 다시 시도하세요.');
  let saved: ProjectFile | null = null;
  try { saved = JSON.parse(readFileSync(file, 'utf8')) as ProjectFile; } catch { saved = null; }
  if (!saved || !validateEditorProjectShape(saved.project)) throw mediaError(500, 'editor_record_damaged', '프로젝트 기록을 읽을 수 없습니다. 편집본을 다시 저장한 뒤 시도하세요.');
  const project = saved.project, title = safeDriveName(project.title); const assets: InterchangeAssets = {};
  for (const c of project.clips) {
    if (assets[c.assetId]) continue;
    try { const { asset } = resolveEditorAsset(root, c.assetId); assets[c.assetId] = { name: asset.name, durationMs: asset.durationMs, hasAudio: asset.hasAudio }; }
    catch { throw mediaError(409, 'editor_asset_missing', '편집본에 쓰인 소스 영상을 찾을 수 없습니다. 영상을 다시 가져온 뒤 시도하세요.'); }
  }
  return { title, sources: [
    { name: `${title}.cutroom.json`, data: JSON.stringify(saved, null, 2) + '\n' },
    { name: `${title}.otio`, data: JSON.stringify(projectOtio(project, assets), null, 2) + '\n' },
  ] };
}

export async function copyEditorOutputToDrive(root: string, body: { renderId?: unknown; projectId?: unknown; mountId?: unknown; folder?: unknown }, home?: string): Promise<DriveCopy> {
  const { title, sources } = driveSources(root, body);
  if (body.folder !== undefined && body.folder !== null && (typeof body.folder !== 'string' || !safeDriveName(body.folder, '')))
    throw mediaError(400, 'editor_drive_folder_name', '폴더 이름을 확인하세요. 한 단계 이름만 쓸 수 있습니다.');
  return copyToDrive({ home, mountId: body.mountId, folder: typeof body.folder === 'string' ? body.folder : title, sources });
}

export function registerDriveRoutes(app: FastifyInstance, root: string, home?: string) {
  app.get('/editor/drive/status', async (_req, reply) => { reply.header('Cache-Control', 'no-store'); return driveStatus(home); });
  app.post<{ Body: { renderId?: unknown; projectId?: unknown; mountId?: unknown; folder?: unknown } }>('/editor/drive/copy', async (req, reply) => {
    try { return await copyEditorOutputToDrive(root, req.body ?? {}, home); }
    catch (e) {
      // Several accounts: the caller must choose. The choices travel with the error (ids and masked labels only).
      const mounts = (e as { mounts?: unknown }).mounts;
      if (e instanceof HttpError && e.code === 'editor_drive_choose' && Array.isArray(mounts))
        return reply.code(409).send({ error: { code: e.code, message: e.message }, mounts });
      throw e;
    }
  });
}
