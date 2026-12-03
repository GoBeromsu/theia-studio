import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, type Db } from '@studio/engine';
import type { Publishing } from '@studio/publishing';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { readEditorChannel, requireChannelId } from './publish-channel.ts';
import { mediaError } from './media-tools.ts';

type Mode = 'live' | 'simulation';
export interface PublishIntent { renderId: string; title: string; description: string }
type Render = { path: string; project: EditorProject };

/** Separate from the write journal: publish_actions must commit BEFORE each external effect. A SQLite
 * lock works across tabs, processes and restarts, without a stale timestamp/lease expiry during a long upload. */
export function uploadLock(dir: string) {
  const lock = new DatabaseSync(join(dir, 'upload-lock.sqlite'));
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); return lock; }
  catch (err) {
    lock.close();
    if ((err as {errcode?: number}).errcode === 5) throw mediaError(409, 'upload_in_progress', '이미 업로드가 진행 중입니다. 끝난 뒤 같은 영상으로 다시 시도해 주세요.');
    throw err;
  }
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
/** A finished export is hashed once: a multi-gigabyte file is not read again for every review while it is the same
 * file (device, inode, size, modification and change time). Any rewrite changes the key and is hashed afresh. */
const hashed = new Map<string, string>();
export async function exportSha(file: string) {
  const s = await stat(file, { bigint: true });
  const key = [file, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  const known = hashed.get(key);
  if (known) return known;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const digest = hash.digest('hex');
  const after = await stat(file, { bigint: true });
  if (after.size === s.size && after.mtimeNs === s.mtimeNs && after.ctimeNs === s.ctimeNs) {
    if (hashed.size >= 32) hashed.delete(hashed.keys().next().value!);
    hashed.set(key, digest);
  }
  return digest;
}

export const editorSnapshotDigest = (project: EditorProject, bytes: string) => sha(JSON.stringify([project, bytes]));

/** An editor-only approval, not permission for any legacy card, public visibility, replacement or deletion. */
async function confirm(db: Db, mode: Mode, intent: PublishIntent, render: Render, bytes: string, channelId: string | null, publishing: Publishing) {
  db.exec(`CREATE TABLE IF NOT EXISTS editor_upload_approvals (
    render_id TEXT PRIMARY KEY, video_id TEXT NOT NULL UNIQUE REFERENCES videos(id), mode TEXT NOT NULL,
    title TEXT NOT NULL, description TEXT NOT NULL, snapshot_sha TEXT NOT NULL, confirmed_at TEXT NOT NULL, channel_id TEXT
  ) STRICT`);
  // The upload lock serializes migration. Existing live rows remain deliberately unbound, never backfilled.
  if (!db.prepare('PRAGMA table_info(editor_upload_approvals)').all().some(col => col.name === 'channel_id'))
    db.exec('ALTER TABLE editor_upload_approvals ADD COLUMN channel_id TEXT');
  const snapshot = editorSnapshotDigest(render.project, bytes);
  const row = db.prepare('SELECT a.*, v.source_path FROM editor_upload_approvals a JOIN videos v ON v.id=a.video_id WHERE a.render_id=?').get(intent.renderId);
  if (row) {
    if (row.mode !== mode || row.source_path !== render.path || row.snapshot_sha !== snapshot || row.title !== intent.title || row.description !== intent.description)
      throw mediaError(409, 'approval_changed', '처음 확인한 영상, 제목·설명 또는 업로드 모드와 다릅니다. 변경한 내용으로 업로드하려면 영상을 새로 내보낸 뒤 다시 확인해 주세요.');
    if (mode === 'live' && row.channel_id !== channelId)
      throw mediaError(409, 'approval_channel_changed', '이 내보내기에 저장된 대상 채널이 없거나 다릅니다. 영상을 새로 내보내고 채널을 다시 확인해 주세요.');
  }
  // After hashing and locking, immediately before binding the first approval, resuming or returning a receipt.
  if (mode === 'live' && (await readEditorChannel(publishing)).channelId !== channelId)
    throw mediaError(409, 'channel_changed', '현재 연결된 채널이 확인한 채널과 달라 업로드하지 않았습니다. 대상 채널을 다시 조회해 주세요.');
  if (row) return String(row.video_id);
  const id = `vid_${sha(intent.renderId).slice(0, 26).toUpperCase()}`;
  const at = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    // The existing publish_actions FK needs an owner. This terminal identity exists ONLY in this journal,
    // never in the engine's video collection; it has no orders, cards, source edits or scheduling hooks.
    db.prepare("INSERT INTO videos(id,title,status,source_path,source_sha256,created_at,updated_at) VALUES(?,?,'done',?,?,?,?)").run(id, intent.title, render.path, bytes, at, at);
    db.prepare('INSERT INTO editor_upload_approvals(render_id,video_id,mode,title,description,snapshot_sha,confirmed_at,channel_id) VALUES(?,?,?,?,?,?,?,?)').run(intent.renderId,id,mode,intent.title,intent.description,snapshot,at,channelId);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return id;
}

export async function privateExport(root: string, publishing: Publishing, mode: Mode, intent: PublishIntent, render: Render, target: string | null = null): Promise<string> {
  const channelId = mode === 'live' ? requireChannelId(target) : null;
  const dir = join(root, 'publishing');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = uploadLock(dir);
  let db: Db | undefined;
  try {
    const bytes = await exportSha(render.path);
    db = openDb(join(dir, 'ledger.sqlite'));
    const id = await confirm(db, mode, intent, render, bytes, channelId, publishing);
    const prior = db.prepare("SELECT status,target_youtube_id,resumable_uri FROM publish_actions WHERE video_id=? AND kind='insert_video' ORDER BY rowid DESC LIMIT 1").get(id);
    // Replay the completed private readback, not a new upload if the user later removed it outside the app.
    if (prior?.status === 'done' && typeof prior.target_youtube_id === 'string') return prior.target_youtube_id;
    if (prior?.status === 'failed' && (prior.target_youtube_id || prior.resumable_uri))
      throw mediaError(409, 'verify_upload', mode === 'simulation' ? '이전 시뮬레이션 결과가 불확실해 다시 보내지 않았습니다. 실제 채널에는 영상을 보내지 않습니다.' : '이미 채널에 영상이 올라갔을 수 있어 다시 보내지 않았습니다. YouTube Studio의 콘텐츠 목록에서 확인해 주세요.');
    // Pending rows are resumed/adopted by the guarded writer. No direct Google client or engine run here.
    return await publishing.privateExportUploader(db)(id, render.path, {
      title: intent.title, description: intent.description, tags: [], defaultLanguage: 'en', categoryId: '28', madeForKids: false,
    });
  } finally { try { db?.close(); } finally { lock.close(); } }
}
