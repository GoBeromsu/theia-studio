/** Project history, like git: immutable content-addressed snapshots plus one index file per project.
 *   <root>/versions/<projectId>/<sha256 of canonical JSON>.json   the project, never rewritten
 *   <root>/versions/<projectId>/index.json                        { versions: ProjectVersion[] } oldest first
 * An entry (a "commit") points at a snapshot (a "tree") by hash; equal content is stored once. Restoring never
 * loses the current state: it is snapshotted first (reason 'before-restore') and the old project is then written
 * as a NEW revision through the ordinary project write path, so validation applies. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { durationOf, type EditorProject, type ProjectFile } from '../../../../contracts/editor.ts';
import { editorProjectStore, onProjectSaved } from './projects.ts';

export const VERSION_REASONS = ['manual', 'auto', 'agent', 'before-restore', 'restore', 'render'] as const;
export type VersionReason = (typeof VERSION_REASONS)[number];
export interface VersionCounts { clips: number; captions: number; graphics: number; markers: number; music: number }
export interface ChangeCount { added: number; removed: number; changed: number }
export interface ProjectDiff {
  clips: ChangeCount; captions: ChangeCount; graphics: ChangeCount; markers: ChangeCount; music: ChangeCount;
  /** b − a, in ms and in seconds (one decimal). */
  durationMs: number; seconds: number;
  titleChanged: boolean;
  /** Any other project field differs (aspect, mute, loudness, style, ...). */
  settingsChanged: boolean;
  /** Nothing differs at all. */
  same: boolean;
  /** Up to 5 short Korean lines, most important first. Empty when same. */
  lines: string[];
}
export interface ProjectVersion {
  id: string;
  /** sha256 (hex) of the canonical project JSON = snapshot file name. */
  hash: string;
  /** ISO time the snapshot was taken. */
  at: string;
  reason: VersionReason;
  label?: string;
  /** Project revision the snapshot was taken from. */
  revision: number;
  title: string;
  durationMs: number;
  counts: VersionCounts;
  /** Against the previous (older) entry; against an empty project for the first one. */
  diff: ProjectDiff;
}
export const MAX_VERSIONS = 200;
/** The newest entries are never thinned. */
export const KEEP_RECENT = 100;
export const MAX_LABEL = 60;

// --------------------------------------------------------------------------------------------- pure helpers
/** Stable JSON: object keys sorted at every depth, arrays in order, undefined dropped. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
export const hashProject = (p: unknown): string => createHash('sha256').update(canonicalJson(p)).digest('hex');
export const countsOf = (p: EditorProject): VersionCounts => ({ clips: p.clips.length, captions: p.captions.length, graphics: p.graphics?.length ?? 0, markers: p.markers?.length ?? 0, music: p.music?.length ?? 0 });

const EMPTY = { clips: [], captions: [] } as unknown as EditorProject;
const LISTS = ['clips', 'captions', 'graphics', 'markers', 'music'] as const;
function listDiff(a: readonly { id: string }[] = [], b: readonly { id: string }[] = []): ChangeCount {
  const before = new Map(a.map((x) => [x.id, canonicalJson(x)]));
  let added = 0, changed = 0, kept = 0;
  for (const x of b) {
    const old = before.get(x.id);
    if (old === undefined) added++;
    else { kept++; if (old !== canonicalJson(x)) changed++; }
  }
  return { added, removed: before.size - kept, changed };
}
const MINUS = '−';
/** "1분 12초", "3초", "0.4초". */
export function koreanDuration(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < 1000) return `${Math.round(abs / 100) / 10}초`;
  const total = Math.round(abs / 1000), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return [h ? `${h}시간` : '', m ? `${m}분` : '', s || (!h && !m) ? `${s}초` : ''].filter(Boolean).join(' ');
}
/** What changed from a to b. Pure: no I/O, no clock. a = null means "from nothing". */
export function diffProjects(a: EditorProject | null, b: EditorProject): ProjectDiff {
  const from = a ?? EMPTY;
  const d = Object.fromEntries(LISTS.map((k) => [k, listDiff(from[k] as { id: string }[] | undefined, b[k] as { id: string }[] | undefined)])) as Record<(typeof LISTS)[number], ChangeCount>;
  const durationMs = durationOf(b) - durationOf(from);
  const titleChanged = a !== null && a.title !== b.title;
  const rest = (p: EditorProject) => { const { clips: _c, captions: _p, graphics: _g, markers: _m, music: _u, title: _t, ...other } = p; return canonicalJson(other); };
  const settingsChanged = a !== null && rest(a) !== rest(b);
  const lines: string[] = [];
  const words = (name: string, c: ChangeCount) => {
    if (c.removed) lines.push(`${name} ${c.removed}개 삭제`);
    if (c.added) lines.push(`${name} ${c.added}개 추가`);
    if (c.changed) lines.push(`${name} ${c.changed}개 수정`);
  };
  const signed = (name: string, c: ChangeCount) => {
    const net = c.added - c.removed;
    if (net) lines.push(`${name} ${net > 0 ? '+' : MINUS}${Math.abs(net)}`);
    else if (c.added) lines.push(`${name} ${c.added}개 교체`);
    if (c.changed) lines.push(`${name} ${c.changed}개 수정`);
  };
  words('클립', d.clips);
  if (durationMs) lines.push(`길이 ${durationMs > 0 ? '+' : MINUS}${koreanDuration(durationMs)}`);
  words('자막', d.captions);
  signed('그래픽', d.graphics);
  signed('음악', d.music);
  signed('마커', d.markers);
  if (titleChanged) lines.push('제목 변경');
  if (settingsChanged) lines.push('설정 변경');
  const same = !lines.length;
  return { ...d, durationMs, seconds: Math.round(durationMs / 100) / 10, titleChanged, settingsChanged, same, lines: lines.slice(0, 5) };
}

const dayOf = (iso: string) => iso.slice(0, 10); // UTC day: deterministic on every machine
/** Thinning policy. Returns the ids to DROP so at most `max` entries remain where possible.
 * Kept always: labelled entries and the newest `recent`. Kept next: the last entry of each (UTC) day.
 * Dropped first: the oldest ordinary entries; then, only if still over, the oldest unlabelled daily ones.
 * Labelled entries are never dropped, so a project with more than `max` labels simply keeps them all. */
export function thinVersions(entries: readonly Pick<ProjectVersion, 'id' | 'at' | 'label'>[], max = MAX_VERSIONS, recent = KEEP_RECENT): string[] {
  if (entries.length <= max) return [];
  const sorted = [...entries].sort((a, b) => a.at.localeCompare(b.at));
  const newest = new Set(sorted.slice(-Math.min(recent, max)).map((e) => e.id));
  const lastOfDay = new Map<string, string>();
  for (const e of sorted) lastOfDay.set(dayOf(e.at), e.id);
  const daily = new Set(lastOfDay.values());
  const drop: string[] = [];
  let over = sorted.length - max;
  for (const pass of [(e: (typeof sorted)[number]) => !daily.has(e.id), () => true])
    for (const e of sorted) {
      if (over <= 0) break;
      if (e.label || newest.has(e.id) || drop.includes(e.id) || !pass(e)) continue;
      drop.push(e.id); over--;
    }
  return drop;
}

export const AUTO_SAVES = 20, AUTO_MIN_GAP_MS = 2 * 60_000, AUTO_MAX_GAP_MS = 10 * 60_000;
/** Automatic snapshot rule for ordinary saves: every AUTO_SAVES saves but not more often than every
 * AUTO_MIN_GAP_MS, and in any case once AUTO_MAX_GAP_MS has passed since the last snapshot. */
export const shouldAutoSnapshot = (savesSince: number, msSinceLast: number): boolean =>
  msSinceLast >= AUTO_MAX_GAP_MS || (savesSince >= AUTO_SAVES && msSinceLast >= AUTO_MIN_GAP_MS);

// --------------------------------------------------------------------------------------------- store
const damaged = () => new HttpError(500, 'versions_unreadable', '버전 기록을 읽을 수 없습니다. 프로젝트는 그대로이며, 새 버전을 저장하면 기록이 다시 시작됩니다.');
const missing = () => new HttpError(404, 'version_not_found', '해당 버전을 찾을 수 없습니다. 기록을 새로 고치세요.');
const isReason = (v: unknown): v is VersionReason => (VERSION_REASONS as readonly unknown[]).includes(v);
export function cleanLabel(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const text = typeof v === 'string' ? v.normalize('NFC').trim() : null;
  if (text === null || [...text].length > MAX_LABEL || /[\u0000-\u001f\u007f]/.test(text))
    throw new HttpError(400, 'invalid_label', `버전 이름은 한 줄, ${MAX_LABEL}자 이내로 적으세요.`);
  return text || undefined;
}
function atomic(file: string, text: string) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}
export interface VersionOptions { /** Clock in ms. Tests inject a fake. */ now?: () => number }
export interface SnapshotOptions { label?: string; /** Snapshot this state instead of the saved file (the automatic baseline). */ file?: ProjectFile }
export interface SnapshotResult { version: ProjectVersion; /** false = the newest version already holds exactly this content. */ created: boolean }

export function projectVersions(root: string, opts: VersionOptions = {}) {
  const now = opts.now ?? Date.now;
  const store = editorProjectStore(root);
  const dirOf = (id: string) => { store.file(id); return join(root, 'versions', id); }; // store.file refuses unsafe ids
  const indexOf = (id: string) => join(dirOf(id), 'index.json');
  const list = (id: string): ProjectVersion[] => {
    const f = indexOf(id);
    if (!existsSync(f)) return [];
    let rows: unknown;
    try { rows = (JSON.parse(readFileSync(f, 'utf8')) as { versions?: unknown }).versions; } catch { throw damaged(); }
    if (!Array.isArray(rows) || !rows.every((r) => r && typeof r === 'object' && /^[\w-]{1,64}$/.test(String((r as ProjectVersion).id)) && /^[a-f\d]{64}$/.test(String((r as ProjectVersion).hash)))) throw damaged();
    return rows as ProjectVersion[];
  };
  const save = (id: string, rows: ProjectVersion[]) => atomic(indexOf(id), JSON.stringify({ versions: rows }));
  const load = (id: string, hash: string): EditorProject => {
    const f = join(dirOf(id), `${hash}.json`);
    let text: string;
    try { text = readFileSync(f, 'utf8'); } catch { throw damaged(); }
    if (createHash('sha256').update(text).digest('hex') !== hash) throw damaged();
    return JSON.parse(text) as EditorProject;
  };
  const find = (id: string, versionId: string) => {
    const rows = list(id), index = rows.findIndex((r) => r.id === versionId);
    if (index < 0) throw missing();
    return { rows, index, version: rows[index]! };
  };
  /** Removes entries, repairs the diff of each entry that lost its predecessor, deletes unreferenced snapshot files. */
  const removeEntries = (id: string, rows: ProjectVersion[], ids: ReadonlySet<string>): ProjectVersion[] => {
    const kept: ProjectVersion[] = [];
    let stale = false;
    for (const r of rows) {
      if (ids.has(r.id)) { stale = true; continue; }
      if (stale) { const prev = kept.at(-1); kept.push({ ...r, diff: diffProjects(prev ? load(id, prev.hash) : null, load(id, r.hash)) }); stale = false; }
      else kept.push(r);
    }
    save(id, kept);
    const used = new Set(kept.map((r) => r.hash));
    for (const r of rows) if (ids.has(r.id) && !used.has(r.hash)) rmSync(join(dirOf(id), `${r.hash}.json`), { force: true });
    return kept;
  };
  const snapshot = (id: string, reason: VersionReason, o: SnapshotOptions = {}): SnapshotResult => {
    const label = cleanLabel(o.label);
    const file = o.file ?? store.read(id);
    const rows = list(id), last = rows.at(-1);
    const text = canonicalJson(file.project), hash = createHash('sha256').update(text).digest('hex');
    if (last?.hash === hash) {
      if (!label || last.label === label) return { version: last, created: false };
      const named = { ...last, label };
      save(id, [...rows.slice(0, -1), named]);
      return { version: named, created: false };
    }
    mkdirSync(dirOf(id), { recursive: true, mode: 0o700 });
    const snap = join(dirOf(id), `${hash}.json`);
    if (!existsSync(snap)) atomic(snap, text); // immutable: an existing file with this name already has this content
    const version: ProjectVersion = {
      id: randomUUID(), hash, at: new Date(now()).toISOString(), reason, ...(label ? { label } : {}), revision: file.revision,
      title: file.project.title, durationMs: durationOf(file.project), counts: countsOf(file.project),
      diff: diffProjects(last ? load(id, last.hash) : null, file.project),
    };
    const next = [...rows, version];
    const drop = thinVersions(next);
    if (drop.length) removeEntries(id, next, new Set(drop)); else save(id, next);
    return { version, created: true };
  };
  const get = (id: string, versionId: string) => { const { version } = find(id, versionId); return { version, project: load(id, version.hash) }; };
  const remove = (id: string, versionId: string) => { const { rows, version } = find(id, versionId); removeEntries(id, rows, new Set([version.id])); return { deleted: version.id }; };
  /** No await anywhere: snapshot + write are one step on this single-threaded server. */
  const restore = (id: string, versionId: string, expectedRevision?: number) => {
    const { version, project } = get(id, versionId);
    const current = store.read(id);
    if (expectedRevision !== undefined && expectedRevision !== current.revision)
      throw new HttpError(409, 'project_conflict', '다른 탭에서 이 프로젝트를 변경했습니다. 프로젝트를 다시 연 뒤 되돌리세요.');
    const saved = snapshot(id, 'before-restore', { file: current }).version;
    const file = store.write(id, current.revision + 1, project); // validation and asset checks apply
    return { file, saved, restored: version };
  };
  // Automatic snapshots on ordinary saves. The save counter is per process; the time gap reads the index, so it survives restarts.
  const saves = new Map<string, number>();
  const saved = (before: ProjectFile, after: ProjectFile): SnapshotResult | null => {
    const rows = list(after.id), last = rows.at(-1);
    if (!last) { saves.set(after.id, 0); return snapshot(after.id, 'auto', { file: before }); } // baseline: the state before the first tracked edit
    const n = (saves.get(after.id) ?? 0) + 1;
    if (!shouldAutoSnapshot(n, now() - Date.parse(last.at))) { saves.set(after.id, n); return null; }
    saves.set(after.id, 0);
    return snapshot(after.id, 'auto', { file: after });
  };
  return { list, get, snapshot, remove, restore, saved };
}

/** For other server code (render queue, server-side agent apply): snapshot the SAVED project now. Never throws for a
 * missing project or a damaged index: history must not break the action it records. Returns null in that case. */
export function snapshotProject(root: string, id: string, reason: VersionReason, label?: string): SnapshotResult | null {
  try { return projectVersions(root).snapshot(id, reason, label ? { label } : {}); } catch { return null; }
}

// --------------------------------------------------------------------------------------------- tools (see tmp/build/wiring3/store.md)
type Schema = Record<string, unknown>;
export interface VersionTool { name: string; title: string; description: string; inputSchema: Schema; readOnly: boolean; destructive: boolean; handler: (a: Record<string, unknown>) => Record<string, unknown> }
const brief = (v: ProjectVersion) => ({ version_id: v.id, at: v.at, reason: v.reason, ...(v.label ? { label: v.label } : {}), revision: v.revision, title: v.title, duration_ms: v.durationMs, counts: v.counts, changes: v.diff.lines });
/** list_versions, save_version, restore_version. Handlers throw HttpError (code + Korean message), like the routes. */
export function versionTools(root: string, opts: VersionOptions = {}): VersionTool[] {
  const versions = projectVersions(root, opts), store = editorProjectStore(root);
  const pid = { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects or create_draft.' };
  const object = (properties: Record<string, Schema>, required: string[]): Schema => ({ type: 'object', properties, required, additionalProperties: false });
  return [
    {
      name: 'list_versions', title: '버전 기록', readOnly: true, destructive: false,
      description: 'List the saved versions (history) of a project, newest first: id, time, reason (manual, auto, agent, before-restore, render), label, length, counts and a short Korean summary of what changed against the version before it.',
      inputSchema: object({ project_id: pid, limit: { type: 'integer', minimum: 1, maximum: MAX_VERSIONS, description: 'Newest N versions. Default 50.' } }, ['project_id']),
      handler: (a) => { const f = store.read(String(a.project_id)); const rows = versions.list(f.id); return { project_id: f.id, revision: f.revision, total: rows.length, versions: rows.slice(-((a.limit as number | undefined) ?? 50)).reverse().map(brief) }; },
    },
    {
      name: 'save_version', title: '버전 저장', readOnly: false, destructive: false,
      description: 'Save the current state of a project as a version (a restore point). Call it before a risky batch of edits. Saving identical content twice returns the existing version (created false).',
      inputSchema: object({ project_id: pid, label: { type: 'string', minLength: 1, maxLength: MAX_LABEL, description: 'Short name shown in the history list, e.g. "before tightening the intro".' } }, ['project_id']),
      handler: (a) => { const r = versions.snapshot(String(a.project_id), 'agent', typeof a.label === 'string' ? { label: a.label } : {}); return { project_id: String(a.project_id), created: r.created, version: brief(r.version) }; },
    },
    {
      name: 'restore_version', title: '버전 되돌리기', readOnly: false, destructive: true,
      description: 'Make an earlier version the current project again. The current state is saved as a version first (reason before-restore), so nothing is lost; the project gets a new revision. Pass the revision you last read as expected_revision.',
      inputSchema: object({ project_id: pid, version_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Version id from list_versions.' }, expected_revision: { type: 'integer', minimum: 1, maximum: 1_000_000, description: 'Revision from get_project. A stale value fails with project_conflict.' } }, ['project_id', 'version_id', 'expected_revision']),
      handler: (a) => { const r = versions.restore(String(a.project_id), String(a.version_id), a.expected_revision as number); return { project_id: r.file.id, revision: r.file.revision, restored: brief(r.restored), saved_before: brief(r.saved) }; },
    },
  ];
}

// --------------------------------------------------------------------------------------------- routes
export interface VersionListResponse { versions: ProjectVersion[] }
export interface VersionGetResponse { version: ProjectVersion; project: EditorProject }
export interface VersionSaveResponse { version: ProjectVersion; created: boolean }
export interface VersionRestoreResponse { file: ProjectFile; saved: ProjectVersion; restored: ProjectVersion }

export function registerEditorVersions(app: FastifyInstance, root: string, opts: VersionOptions = {}) {
  const versions = projectVersions(root, opts), store = editorProjectStore(root);
  const off = onProjectSaved(root, (before, after) => { versions.saved(before, after); });
  app.addHook('onClose', async () => off());
  type P = { id: string }; type PV = { id: string; versionId: string };
  app.get<{ Params: P }>('/editor/projects/:id/versions', async (req): Promise<VersionListResponse> => {
    store.read(req.params.id);
    return { versions: versions.list(req.params.id).reverse() };
  });
  app.post<{ Params: P; Body?: { label?: unknown; reason?: unknown } }>('/editor/projects/:id/versions', async (req, reply) => {
    const reason = req.body?.reason ?? 'manual';
    if (!isReason(reason) || reason === 'auto' || reason === 'before-restore')
      throw new HttpError(400, 'invalid_reason', '버전 사유는 manual, agent, render, restore 중 하나여야 합니다.');
    const out: VersionSaveResponse = versions.snapshot(req.params.id, reason, { label: cleanLabel(req.body?.label) });
    return reply.code(out.created ? 201 : 200).send(out);
  });
  app.get<{ Params: PV }>('/editor/projects/:id/versions/:versionId', async (req): Promise<VersionGetResponse> => {
    store.read(req.params.id);
    return versions.get(req.params.id, req.params.versionId);
  });
  app.post<{ Params: PV; Body?: { revision?: unknown } }>('/editor/projects/:id/versions/:versionId/restore', async (req): Promise<VersionRestoreResponse> => {
    const revision = req.body?.revision;
    if (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision)))
      throw new HttpError(400, 'invalid_request', 'revision은 정수여야 합니다.');
    return versions.restore(req.params.id, req.params.versionId, revision);
  });
  app.delete<{ Params: PV }>('/editor/projects/:id/versions/:versionId', async (req) => {
    store.read(req.params.id);
    return versions.remove(req.params.id, req.params.versionId);
  });
  return versions;
}
