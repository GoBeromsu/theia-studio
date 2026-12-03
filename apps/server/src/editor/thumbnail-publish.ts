/** POST /editor/publish/thumbnail: set a stored Cutroom thumbnail on a video THIS editor uploaded. Same safety
 * contract as POST /editor/publish: displayed mode header, verified channel header on live, explicit consent,
 * the editor's own journal (publishing/ledger.sqlite) and upload lock, guarded writer with readback. A video id
 * that is not a completed upload in that journal is refused: there is no way to target any other video. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, openDb, type Db } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../runtime.ts';
import { mediaError, safeId } from './media-tools.ts';
import { readEditorChannel, requireChannelId } from './publish-channel.ts';
import { uploadLock } from './publish-journal.ts';
import { hasKeychainItem, requireMode, requireSetup } from './publish.ts';
import { resolveThumbnail } from './thumbnail.ts';

type Mode = 'live' | 'simulation';
function intentOf(body: unknown): { videoId: string; thumbnailId: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw mediaError(400, 'invalid_request', '올린 영상과 썸네일을 확인한 뒤 다시 시도해 주세요.');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !['videoId', 'thumbnailId', 'confirmed'].includes(k)) || !safeId(b.thumbnailId) || typeof b.videoId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(b.videoId))
    throw mediaError(400, 'invalid_request', '영상 ID, 썸네일 ID, 확인 여부만 보낼 수 있습니다. 파일 경로나 채널은 지정할 수 없습니다.');
  if (b.confirmed !== true) throw mediaError(409, 'approval_required', '썸네일을 확인한 뒤 업로드에 동의해 주세요.');
  return { videoId: b.videoId, thumbnailId: b.thumbnailId };
}

/** Never reflect API error bodies, local paths or OAuth details to clients. */
function thumbnailError(err: unknown, mode: Mode): Error {
  if (err instanceof HttpError) return err;
  const e = err as { name?: string; status?: number; reason?: string } | null;
  const sim = mode === 'simulation';
  if (e?.name === 'CredentialError' || e?.status === 401 || e?.reason === 'insufficientPermissions')
    return mediaError(503, 'youtube_auth', sim ? '시뮬레이션에서 인증 오류가 발생했습니다. 실제 채널에는 영향을 주지 않습니다.' : 'YouTube 인증이 만료되었거나 썸네일을 바꿀 권한이 없습니다. 채널 인증을 다시 확인해 주세요.');
  if (e?.status === 429 || /quota|limitExceeded/i.test(e?.reason ?? ''))
    return mediaError(429, 'youtube_quota', sim ? '시뮬레이션에서 요청 한도에 도달했습니다. 실제 채널의 할당량은 사용하지 않았습니다.' : 'YouTube 요청 한도에 도달했습니다. 한도가 풀린 뒤 같은 썸네일로 다시 시도해 주세요.');
  if (e?.name === 'WritesClosedError' || e?.name === 'PublishGuardError') return mediaError(409, 'upload_disabled', '이 서버에서는 더 이상 새 업로드를 시작할 수 없습니다.');
  if (e?.status === 403) return mediaError(403, 'youtube_denied', sim ? '시뮬레이션에서 썸네일 요청을 거부했습니다. 실제 채널에는 영향을 주지 않습니다.' : 'YouTube에서 썸네일 변경을 허용하지 않았습니다. 채널의 맞춤 썸네일 권한을 확인해 주세요.');
  return mediaError(502, 'thumbnail_unconfirmed', sim ? '시뮬레이션 결과를 확인할 수 없습니다. 같은 썸네일로 다시 시도해 주세요. 실제 채널에는 보내지 않았습니다.' : '썸네일이 적용됐는지 확인할 수 없습니다. 같은 썸네일로 다시 시도해 주세요.');
}

const notOurs = () => mediaError(404, 'video_not_uploaded', '이 편집기에서 올린 영상이 아닙니다. 내보내기 창에서 올린 영상에만 썸네일을 올릴 수 있습니다.');

export async function publishThumbnail(root: string, deps: AppDeps, mode: Mode, videoId: string, file: string, target: string | null): Promise<void> {
  const channelId = mode === 'live' ? requireChannelId(target) : null;
  const dir = join(root, 'publishing');
  // Ledger-only: never create a journal for a video this editor did not upload.
  if (!existsSync(join(dir, 'ledger.sqlite'))) throw notOurs();
  const lock = uploadLock(dir);
  let db: Db | undefined;
  try {
    db = openDb(join(dir, 'ledger.sqlite'));
    let row: Record<string, unknown> | undefined;
    try {
      row = db.prepare(`SELECT a.video_id, a.mode, a.channel_id FROM editor_upload_approvals a JOIN publish_actions p ON p.video_id=a.video_id
        WHERE p.kind='insert_video' AND p.status='done' AND p.target_youtube_id=? ORDER BY p.rowid DESC LIMIT 1`).get(videoId) as Record<string, unknown> | undefined;
    } catch { row = undefined; }
    if (!row) throw notOurs();
    // A simulated upload is never a live target, and a live upload is never replayed as a simulation.
    if (row.mode !== mode) throw mediaError(409, 'approval_changed', '이 영상을 올릴 때와 지금의 업로드 모드가 다릅니다. 같은 모드에서 올린 영상에만 썸네일을 올릴 수 있습니다.');
    if (mode === 'live') {
      if (row.channel_id !== channelId) throw mediaError(409, 'approval_channel_changed', '이 영상을 올린 채널과 확인한 채널이 다릅니다. 대상 채널을 다시 조회해 주세요.');
      if ((await readEditorChannel(deps.publishing)).channelId !== channelId)
        throw mediaError(409, 'channel_changed', '현재 연결된 채널이 확인한 채널과 달라 썸네일을 올리지 않았습니다. 대상 채널을 다시 조회해 주세요.');
    }
    const internal = String(row.video_id);
    const done = db.prepare("SELECT request_json FROM publish_actions WHERE video_id=? AND kind='set_thumbnail' AND status='done' AND target_youtube_id=? ORDER BY rowid DESC LIMIT 1").get(internal, videoId);
    // Replay the receipt of the latest completed thumbnail when it is this same file.
    if (done && (JSON.parse(String(done.request_json)) as { file?: string }).file === file) return;
    await deps.publishing.editorThumbnailSetter(db)(internal, videoId, file);
  } finally { try { db?.close(); } finally { lock.close(); } }
}

export function registerThumbnailPublish(app: FastifyInstance, root: string, deps: AppDeps, present: () => Promise<boolean> = hasKeychainItem) {
  app.post('/editor/publish/thumbnail', {
    bodyLimit: 4 * 1024,
    errorHandler(error) {
      if (error instanceof HttpError) throw error;
      const status = (error as { statusCode?: number } | null)?.statusCode;
      if (status === 400 || status === 413 || status === 415) throw mediaError(status, 'invalid_request', '썸네일 업로드 요청을 읽을 수 없습니다. 영상 ID와 썸네일 ID를 JSON 형식으로 보내 주세요.');
      throw mediaError(500, 'thumbnail_unconfirmed', '썸네일 업로드 요청을 처리하지 못했습니다. 같은 썸네일로 다시 시도해 주세요.');
    },
  }, async (req, reply) => {
    const intent = intentOf(req.body);
    const mode = requireMode(deps, req.headers['x-editor-publish-mode']);
    const target = mode === 'live' ? requireChannelId(req.headers['x-editor-channel-id']) : null;
    await requireSetup(deps, present);
    const thumb = resolveThumbnail(root, intent.thumbnailId);
    try { await publishThumbnail(root, deps, mode, intent.videoId, thumb.path, target); }
    catch (err) { throw thumbnailError(err, mode); }
    return reply.header('Cache-Control', 'no-store').send({ videoId: intent.videoId, thumbnailId: intent.thumbnailId, simulated: mode === 'simulation' });
  });
}
