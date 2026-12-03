/** Media library around the asset store (media.ts): folders, moving items, importing a local
 * folder the user points at, and copying finished work into the local Google Drive mount (drive.ts).
 * Folders are labels on asset records (media-folders.ts), so nothing here moves media bytes. */
import { randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { copyEditorOutputToDrive, driveStatus, registerDriveRoutes } from './drive.ts';
import { importEditorMedia, listEditorAssets, setAssetFolders, type LibraryAsset } from './media.ts';
import { mediaError, storageError } from './media-errors.ts';
import { FOLDER_DEPTH, FOLDER_SEGMENT, ancestors, isWithin, normalizeFolder, readFolderFile, writeFolderFile } from './media-folders.ts';
import { safeId } from './media-tools.ts';

export interface LibraryOptions {
  /** The user's home directory. Tests inject a temporary one; production uses os.homedir(). */
  home?: string;
}
export interface LibraryFolder { path: string; name: string; depth: number; /** Items directly inside. */ count: number; /** Items inside or beneath. */ total: number }

// ------------------------------------------------------------------------------------------------ folders
export function listFolders(root: string): LibraryFolder[] {
  const assets = listEditorAssets(root); const paths = new Set(readFolderFile(root).folders.flatMap(ancestors));
  for (const a of assets) if (a.folder) for (const p of ancestors(a.folder)) paths.add(p);
  return [...paths].sort((a, b) => a.localeCompare(b, 'ko')).map(path => ({
    path, name: path.slice(path.lastIndexOf('/') + 1), depth: path.split('/').length,
    count: assets.filter(a => a.folder === path).length, total: assets.filter(a => a.folder && isWithin(a.folder, path)).length,
  }));
}
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
/** A folder must not vanish just because its last item or subfolder left: record it as an explicit (empty) folder. */
function keepFolders(root: string, paths: readonly string[]): void {
  const file = readFolderFile(root); const add = [...new Set(paths)].filter(p => p && !file.folders.includes(p));
  if (add.length) writeFolderFile(root, { ...file, folders: [...file.folders, ...add] });
}
const missingFolder = () => mediaError(404, 'editor_folder_missing', '폴더를 찾을 수 없습니다. 미디어 목록을 새로 고친 뒤 다시 시도하세요.');
export function createFolder(root: string, input: unknown): { created: boolean; path: string } {
  const path = normalizeFolder(input, false);
  if (listFolders(root).some(f => f.path === path)) return { created: false, path };
  const file = readFolderFile(root); file.folders.push(path); writeFolderFile(root, file);
  return { created: true, path };
}
/** Renames or re-parents a folder with everything beneath it. Checked completely before the first write. */
export function renameFolder(root: string, fromInput: unknown, toInput: unknown): { from: string; to: string; moved: number } {
  const from = normalizeFolder(fromInput, false), to = normalizeFolder(toInput, false); const existing = listFolders(root);
  if (!existing.some(f => f.path === from)) throw missingFolder();
  if (from === to) return { from, to, moved: 0 };
  if (isWithin(to, from)) throw mediaError(400, 'editor_folder_invalid', '폴더를 자기 자신 안으로 옮길 수 없습니다.');
  if (existing.some(f => f.path === to)) throw mediaError(409, 'editor_folder_exists', '같은 이름의 폴더가 이미 있습니다. 다른 이름을 쓰세요.');
  const rebase = (p: string) => normalizeFolder(to + p.slice(from.length), false); // also re-checks the depth limit
  const file = readFolderFile(root); const folders = file.folders.map(p => (isWithin(p, from) ? rebase(p) : p));
  const groups = new Map<string, string[]>();
  for (const a of listEditorAssets(root)) if (a.folder && isWithin(a.folder, from)) {
    const next = rebase(a.folder); groups.set(next, [...(groups.get(next) ?? []), a.id]);
  }
  let moved = 0;
  for (const [folder, ids] of groups) moved += setAssetFolders(root, ids, folder).length;
  // setAssetFolders may have rewritten folders.json for demo items: re-read before saving the explicit list.
  writeFolderFile(root, { ...readFolderFile(root), folders: [...new Set([...folders, parentOf(from)].filter(Boolean))] });
  return { from, to, moved };
}
export function deleteFolder(root: string, input: unknown): { deleted: string } {
  const path = normalizeFolder(input, false); const existing = listFolders(root); const hit = existing.find(f => f.path === path);
  if (!hit) throw missingFolder();
  if (hit.total > 0 || existing.some(f => f.path !== path && isWithin(f.path, path)))
    throw mediaError(409, 'editor_folder_not_empty', '비어 있는 폴더만 지울 수 있습니다. 안의 미디어와 하위 폴더를 먼저 옮기세요.');
  const file = readFolderFile(root); writeFolderFile(root, { ...file, folders: [...new Set([...file.folders.filter(p => p !== path), parentOf(path)].filter(Boolean))] });
  return { deleted: path };
}
export function moveAssets(root: string, ids: unknown, folder: unknown): LibraryAsset[] {
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(safeId) || new Set(ids).size !== ids.length)
    throw mediaError(400, 'editor_move_invalid', '옮길 미디어를 1~500개 선택하세요.');
  const target = normalizeFolder(folder); const wanted = new Set(ids as string[]);
  const left = listEditorAssets(root).filter(a => wanted.has(a.id) && a.folder && a.folder !== target).map(a => a.folder!);
  const moved = setAssetFolders(root, ids as string[], target);
  keepFolders(root, left);
  return moved;
}

// ------------------------------------------------------------------------------------------------ local folder import
export const IMPORT_EXTENSIONS = ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'mp3', 'm4a', 'wav', 'aac', 'flac'] as const;
const IMPORT_DEPTH = 3, IMPORT_FILES = 200, IMPORT_BYTES = 4 * 1024 * 1024 * 1024, REPORT_ROWS = 300, WALK_ENTRIES = 5000;
const refused = () => mediaError(403, 'editor_import_path_refused', '이 폴더는 가져올 수 없습니다. 홈 폴더 안의 일반 폴더(예: 동영상, 문서, 바탕화면, Google Drive)를 선택하세요.');
const inside = (parent: string, child: string) => { const rel = relative(parent, child); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };

/** The real directory to import from, or a public error. Only folders strictly inside the home
 * directory; never the editor data, a hidden folder, or ~/Library other than CloudStorage mounts. */
export function resolveImportFolder(input: unknown, root: string, home: string = homedir()): string {
  if (typeof input !== 'string' || !input || input.length > 1024 || input.includes('\0') || !isAbsolute(input))
    throw mediaError(400, 'editor_import_path_invalid', '가져올 폴더의 전체 경로를 입력하세요. 예: /Users/이름/Movies/촬영본');
  let real: string, homeReal: string;
  try { real = realpathSync(input); if (!statSync(real).isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOENT' }); }
  catch { throw mediaError(404, 'editor_import_path_missing', '폴더를 찾을 수 없습니다. 경로가 폴더인지, 접근 권한이 있는지 확인하세요.'); }
  try { homeReal = realpathSync(home); } catch { throw refused(); }
  const rel = relative(homeReal, real);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw refused();
  const parts = rel.split(sep);
  if (parts.some(p => p.startsWith('.'))) throw refused();
  if (parts[0] === 'Library' && !(parts[1] === 'CloudStorage' && parts.length >= 3)) throw refused();
  for (const data of protectedRoots(root)) if (inside(data, real)) throw refused();
  return real;
}
/** The editor data folder and, in the app layout (<dataRoot>/editor), the whole data root. */
function protectedRoots(root: string): string[] {
  const out: string[] = [];
  for (const dir of basename(root) === 'editor' ? [root, dirname(root)] : [root]) { try { out.push(realpathSync(dir)); } catch { /* not created yet */ } }
  return out;
}
const segment = (name: string) => {
  const text = [...name.normalize('NFC').replace(/[\x00-\x1f\x7f\\/]/g, ' ').trim()].slice(0, FOLDER_SEGMENT).join('').trim();
  return !text || text === '.' || text === '..' ? '_' : text;
};
export interface ImportSkip { name: string; reason: string }
interface Candidate { file: string; name: string; rel: string; folder: string }
/** Deterministic walk (sorted, breadth first). Links are never followed; hidden entries are ignored. */
export function planFolderImport(real: string, root: string, baseFolder: string): { files: Candidate[]; skipped: ImportSkip[] } {
  const files: Candidate[] = [], skipped: ImportSkip[] = []; const guarded = protectedRoots(root); let seen = 0;
  const base = baseFolder ? baseFolder.split('/') : [];
  const queue: { dir: string; rel: string[] }[] = [{ dir: real, rel: [] }];
  while (queue.length) {
    const { dir, rel } = queue.shift()!; let entries: import('node:fs').Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { skipped.push({ name: rel.join('/') || '.', reason: '폴더를 읽을 수 없습니다.' }); continue; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'ko'))) {
      if (entry.name.startsWith('.') || ++seen > WALK_ENTRIES) continue;
      const path = join(dir, entry.name), shown = [...rel, entry.name].join('/');
      if (entry.isSymbolicLink()) { skipped.push({ name: shown, reason: '바로가기(링크)는 가져오지 않습니다.' }); continue; }
      if (entry.isDirectory()) {
        if (guarded.some(g => inside(g, path))) continue;
        if (rel.length >= IMPORT_DEPTH) skipped.push({ name: shown, reason: `하위 폴더는 ${IMPORT_DEPTH}단계까지만 가져옵니다.` });
        else queue.push({ dir: path, rel: [...rel, entry.name] });
        continue;
      }
      if (!entry.isFile()) continue;
      if (!(IMPORT_EXTENSIONS as readonly string[]).includes(extname(entry.name).slice(1).toLowerCase())) { skipped.push({ name: shown, reason: '지원하지 않는 형식입니다.' }); continue; }
      if (files.length >= IMPORT_FILES) { skipped.push({ name: shown, reason: `한 번에 ${IMPORT_FILES}개까지 가져옵니다.` }); continue; }
      files.push({ file: path, name: entry.name.normalize('NFC'), rel: shown, folder: [...base, ...rel.map(segment)].slice(0, FOLDER_DEPTH).join('/') });
    }
  }
  return { files, skipped };
}
export interface ImportReport { imported: { id: string; name: string; kind: 'video' | 'audio'; folder: string; durationMs: number }[]; skipped: ImportSkip[]; /** Skipped rows beyond the listed ones. */ more?: number }
export interface ImportJob { id: string; status: 'running' | 'done' | 'failed'; total: number; done: number; current?: string; report: ImportReport; error?: string }

/** Copies every planned file into the library through the upload path (probe, edit master, waveform). */
export async function runFolderImport(root: string, real: string, files: readonly Candidate[], job: ImportJob, signal?: AbortSignal): Promise<void> {
  const skip = (name: string, reason: string) => { if (job.report.skipped.length < REPORT_ROWS) job.report.skipped.push({ name, reason }); else job.report.more = (job.report.more ?? 0) + 1; };
  for (const item of files) {
    if (signal?.aborted) { skip(item.rel, '가져오기가 중단됐습니다.'); job.done++; continue; }
    job.current = item.rel;
    try {
      // Re-check at copy time: the entry must still be a plain file inside the chosen folder.
      const actual = realpathSync(item.file); const info = lstatSync(item.file);
      if (!info.isFile() || !inside(real, actual)) throw mediaError(403, 'editor_import_path_refused', '선택한 폴더 밖을 가리키는 파일은 가져오지 않습니다.');
      if (!info.size) throw mediaError(422, 'editor_asset_unreadable', '빈 파일입니다.');
      if (info.size > IMPORT_BYTES) throw mediaError(413, 'editor_asset_too_large', '파일이 4 GiB를 넘습니다.');
      const asset = await importEditorMedia(root, item.name.slice(0, 200), createReadStream(actual), item.folder);
      job.report.imported.push({ id: asset.id, name: asset.name, kind: asset.kind ?? 'video', folder: asset.folder ?? '', durationMs: asset.durationMs });
    } catch (e) { skip(item.rel, (e instanceof HttpError ? e : storageError(e)).message); }
    job.done++;
  }
  delete job.current; job.status = 'done';
}

// ------------------------------------------------------------------------------------------------ routes
export function registerEditorLibrary(app: FastifyInstance, root: string, opts: LibraryOptions = {}) {
  const jobs = new Map<string, ImportJob>(); const stop = new AbortController(); let running: Promise<void> | null = null;
  app.addHook('onClose', async () => { stop.abort(); await running; });

  app.get('/editor/folders', async () => ({ folders: listFolders(root) }));
  app.post<{ Body: { path?: unknown } }>('/editor/folders', async (req, reply) => {
    const made = createFolder(root, req.body?.path);
    return reply.code(made.created ? 201 : 200).send({ ...made, folders: listFolders(root) });
  });
  app.patch<{ Body: { from?: unknown; to?: unknown } }>('/editor/folders', async (req) => ({ ...renameFolder(root, req.body?.from, req.body?.to), folders: listFolders(root) }));
  app.delete<{ Querystring: { path?: string }; Body?: { path?: unknown } }>('/editor/folders', async (req) => ({ ...deleteFolder(root, req.query.path ?? req.body?.path), folders: listFolders(root) }));
  app.post<{ Body: { assetIds?: unknown; folder?: unknown } }>('/editor/assets/move', async (req) => ({ assets: moveAssets(root, req.body?.assetIds, req.body?.folder), folders: listFolders(root) }));

  app.post<{ Body: { path?: unknown; folder?: unknown } }>('/editor/library/imports', async (req, reply) => {
    if (running) throw mediaError(429, 'editor_import_busy', '다른 폴더를 가져오는 중입니다. 끝난 뒤 다시 시도하세요.');
    const real = resolveImportFolder(req.body?.path, root, opts.home);
    const base = req.body?.folder === undefined || req.body.folder === null ? segment(basename(real)) : normalizeFolder(req.body.folder);
    const plan = planFolderImport(real, root, base);
    const job: ImportJob = { id: randomUUID(), status: 'running', total: plan.files.length, done: 0,
      report: { imported: [], skipped: plan.skipped.slice(0, REPORT_ROWS), ...(plan.skipped.length > REPORT_ROWS ? { more: plan.skipped.length - REPORT_ROWS } : {}) } };
    if (jobs.size >= 8) jobs.delete(jobs.keys().next().value!);
    jobs.set(job.id, job);
    running = runFolderImport(root, real, plan.files, job, stop.signal)
      .catch((e) => { job.status = 'failed'; job.error = storageError(e).message; delete job.current; app.log.error({ code: storageError(e).code }, '폴더 가져오기 실패'); })
      .finally(() => { running = null; });
    return reply.code(202).send(job);
  });
  app.get<{ Params: { id: string } }>('/editor/library/imports/:id', async (req, reply) => {
    const job = jobs.get(req.params.id);
    if (!job) throw mediaError(404, 'editor_import_missing', '가져오기 작업을 찾을 수 없습니다. 폴더를 다시 가져오세요.');
    return reply.header('Cache-Control', 'no-store').send(job);
  });
  registerDriveRoutes(app, root, opts.home);
}

// ------------------------------------------------------------------------------------------------ tools (wired by tools.ts)
type Schema = Record<string, unknown>;
export interface LibraryTool {
  name: string; title: string; description: string; inputSchema: Schema; readOnly: boolean; destructive: boolean;
  handler: (args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
}
const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({ type: 'object', properties, required, additionalProperties: false });
const folderSchema: Schema = { type: 'string', maxLength: 400, description: `Library folder path, '/'-separated, at most ${FOLDER_DEPTH} levels, each 1-${FOLDER_SEGMENT} characters. "" is the library root.` };
/** list_folders, move_media, copy_to_drive. Handlers throw HttpError (code + Korean message), like the routes. */
export function libraryTools(root: string, opts: LibraryOptions = {}): LibraryTool[] {
  return [
    {
      name: 'list_folders', title: '미디어 폴더', readOnly: true, destructive: false,
      description: 'List the media library folders (path, item counts) and which folder each media item is in. Folders are labels: moving an item never moves its file.',
      inputSchema: object({}),
      handler: () => ({
        folders: listFolders(root).map(f => ({ path: f.path, items: f.count, items_with_subfolders: f.total })),
        media: listEditorAssets(root).map(a => ({ asset_id: a.id, name: a.name, kind: a.kind ?? 'video', folder: a.folder ?? '' })),
      }),
    },
    {
      name: 'move_media', title: '미디어 옮기기', readOnly: false, destructive: false,
      description: 'Move media items into a library folder (created implicitly when new). Projects keep working: clips refer to asset ids, not folders. Returns the moved items (asset_id, name, folder).',
      inputSchema: object({ asset_ids: { type: 'array', items: { type: 'string', maxLength: 96 }, minItems: 1, maxItems: 500, description: 'Media ids from list_media to move.' }, folder: folderSchema }, ['asset_ids', 'folder']),
      handler: (a) => ({ moved: moveAssets(root, a.asset_ids, a.folder).map(m => ({ asset_id: m.id, name: m.name, folder: m.folder ?? '' })) }),
    },
    {
      name: 'copy_to_drive', title: 'Drive로 복사', readOnly: false, destructive: false,
      description: 'Copy a finished render (MP4 + SRT) or a project (project JSON + OpenTimelineIO) into the local Google Drive for desktop folder, under Cutroom/<title>/. Returns the mount label (account masked), the target folder and each copied file (name, relative path, bytes). Local file copy only: nothing is uploaded through an API, shared, or overwritten (a taken name gets " (2)"). Give exactly one of render_id or project_id. If several Drive accounts are mounted, pass mount_id from the error or from drive status.',
      inputSchema: object({
        render_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Id of a ready render (from the render tool).' },
        project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects; copies its project JSON and OpenTimelineIO.' },
        mount_id: { type: 'string', minLength: 1, maxLength: 128, description: 'Opaque Drive mount id. Needed only when more than one account is mounted.' },
        folder: { type: 'string', maxLength: 80, description: 'Folder name under Cutroom/. Defaults to the project title.' },
      }),
      handler: async (a) => {
        try { return { ...(await copyEditorOutputToDrive(root, { renderId: a.render_id, projectId: a.project_id, mountId: a.mount_id, folder: a.folder }, opts.home)) }; }
        catch (e) {
          if (e instanceof HttpError && e.code === 'editor_drive_choose')
            throw mediaError(409, e.code, `${e.message} mount_id: ${driveStatus(opts.home).mounts.filter(m => m.available).map(m => `${m.id} (${m.label})`).join(', ')}`);
          throw e;
        }
      },
    },
  ];
}
