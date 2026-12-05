import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { validateEditorProjectShape, type EditorProject, type ProjectFile } from '../../../../contracts/editor.ts';
import { resolveEditorAsset } from './media.ts';

/** File-backed project store: the ONE read/write path shared by the REST routes and the tool layer (tools.ts). */
export function editorProjectStore(root: string) {
  const dir = join(root, 'projects');
  const file = (id: string) => {
    if (!/^(coastline|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/.test(id))
      throw new HttpError(404, 'not_found', '프로젝트가 없습니다.');
    return join(dir, `${id}.json`);
  };
  const read = (id: string): ProjectFile => {
    const f = file(id);
    if (!existsSync(f)) throw new HttpError(404, 'not_found', '프로젝트가 없습니다.');
    return JSON.parse(readFileSync(f, 'utf8')) as ProjectFile;
  };
  const write = (id: string, revision: number, p: unknown) => {
    if (!validateEditorProjectShape(p))
      throw new HttpError(400, 'invalid_project', '클립과 자막의 시간 범위 또는 프로젝트 형식을 확인하세요.');
    const lengths = new Map<string, number>();
    for (const c of p.clips) {
      if (!lengths.has(c.assetId)) lengths.set(c.assetId, resolveEditorAsset(root, c.assetId).asset.durationMs);
      if (c.outMs > lengths.get(c.assetId)!)
        throw new HttpError(400, 'invalid_range', '클립이 원본 영상의 길이를 벗어납니다.');
    }
    const out: ProjectFile = { id, revision, updatedAt: new Date().toISOString(), project: p };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = file(id),
      tmp = `${f}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    renameSync(tmp, f);
    return out;
  };
  const list = () =>
    (existsSync(dir) ? readdirSync(dir) : [])
      .filter((n) => n.endsWith('.json'))
      .map((n) => read(n.slice(0, -5)))
      .map(({ id, revision, updatedAt, project }) => ({ id, revision, updatedAt, title: project.title, ...(project.collection ? { collection: project.collection } : {}) }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { file, read, write, list };
}
/** Listeners told after a PUT saved a changed project (versions.ts takes automatic snapshots here). A listener
 * failure never fails the save. Returns the unsubscribe function. */
type SavedListener = (before: ProjectFile, after: ProjectFile) => void;
const savedListeners = new Map<string, Set<SavedListener>>();
export function onProjectSaved(root: string, fn: SavedListener): () => void {
  const set = savedListeners.get(root) ?? new Set<SavedListener>();
  savedListeners.set(root, set.add(fn));
  return () => {
    set.delete(fn);
    if (!set.size && savedListeners.get(root) === set) savedListeners.delete(root);
  };
}
export function registerEditorProjects(app: FastifyInstance, root: string) {
  const { file, read, write, list } = editorProjectStore(root);
  app.get('/editor/projects', async () => ({ projects: list() }));
  app.get<{ Params: { id: string } }>('/editor/projects/:id', async (req) => read(req.params.id));
  app.post<{ Body: { project?: EditorProject; starter?: boolean } }>('/editor/projects', async (req, reply) => {
    const id = req.body?.starter === true ? 'coastline' : randomUUID();
    if (existsSync(file(id))) return read(id);
    const out = write(id, 1, req.body?.project);
    return reply.code(201).send(out);
  });
  app.put<{ Params: { id: string }; Body: { revision?: number; project?: EditorProject } }>(
    '/editor/projects/:id',
    async (req) => {
      const before = read(req.params.id);
      if (before.revision !== req.body?.revision)
        throw new HttpError(
          409,
          'project_conflict',
          '다른 탭에서 이 프로젝트를 변경했습니다. 현재 편집본을 복사본으로 보관하거나 저장된 버전을 여세요.',
        );
      const after = write(before.id, before.revision + 1, req.body?.project);
      for (const fn of savedListeners.get(root) ?? []) {
        try {
          fn(before, after);
        } catch {
          /* history is best effort; the save already succeeded */
        }
      }
      return after;
    },
  );
}
