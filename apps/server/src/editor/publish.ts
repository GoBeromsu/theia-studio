import { spawn } from 'node:child_process';
import { HttpError } from '@studio/engine';
import { DEFAULT_KEYCHAIN_ITEM } from '@studio/youtube/google/auth';
import type { FastifyInstance } from 'fastify';
import { validateEditorProjectShape } from '../../../../contracts/editor.ts';
import type { AppDeps } from '../runtime.ts';
import { mediaError, safeId } from './media-tools.ts';
import { registerEditorPublicPublish } from "./public-publish.ts";

import { privateExport, type PublishIntent } from './publish-journal.ts';
import { readEditorChannel, requireChannelId } from './publish-channel.ts';
import { resolveEditorRender } from './render.ts';

type Mode = 'live' | 'simulation' | 'disabled';
type Status = { mode: Mode; message: string };
const SETUP = `업로드할 채널의 데스크톱 OAuth 권한(youtube.force-ssl, yt-analytics.readonly)을 승인하세요. Mac의 ‘키체인 접근’에서 인증 JSON을 로그인 키체인 항목의 암호로 저장하세요(서비스: ${DEFAULT_KEYCHAIN_ITEM.service}, 계정: ${DEFAULT_KEYCHAIN_ITEM.account}). 인증 정보는 편집기에 입력하지 마세요.`;

/** Presence check only: no -w, no secret read, no token refresh, no Google traffic, no stdout/stderr. */
export function hasKeychainItem(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    const proc = spawn('/usr/bin/security', ['find-generic-password', '-s', DEFAULT_KEYCHAIN_ITEM.service, '-a', DEFAULT_KEYCHAIN_ITEM.account], { stdio: 'ignore', timeout: 3000 });
    proc.once('error', () => resolve(false)); proc.once('close', (code) => resolve(code === 0));
  });
}

function backendStatus(deps: AppDeps): Status {
  if (deps.publishing.guard.ic3) return { mode: 'disabled', message: '안전 점검 모드(IC3)에서는 편집기에서 업로드할 수 없습니다.' };
  if (deps.publishing.writer.closed) return { mode: 'disabled', message: '이 서버에서는 더 이상 새 업로드를 시작할 수 없습니다.' };
  if (deps.editorPublishMode === 'simulation') return { mode: 'simulation', message: '업로드 과정을 시험합니다. 실제 YouTube 채널에는 영상을 보내지 않습니다.' };
  if (deps.editorPublishMode !== 'live') return { mode: 'disabled', message: '이 서버에는 YouTube 업로드 기능이 설정되어 있지 않습니다.' };
  return { mode: 'live', message: '확인하면 영상을 비공개로 업로드합니다. 키체인에 인증 항목이 있지만, 대상 채널과 업로드 권한은 아직 확인하지 않았습니다.' };
}
async function checkLocalSetup(status: Status, present: () => Promise<boolean>): Promise<Status> {
  if (status.mode === 'live' && !await present()) return { mode: 'disabled', message: `YouTube 인증 항목을 찾을 수 없습니다. 로그인 키체인의 잠금을 해제하고 다시 확인하세요. 항목이 없다면 다음과 같이 설정하세요. ${SETUP}` };
  return status;
}
export function editorPublishStatus(deps: AppDeps, present = hasKeychainItem): Promise<Status> {
  return checkLocalSetup(backendStatus(deps), present);
}

function intentOf(body: unknown): PublishIntent {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw mediaError(400, 'invalid_request', '내보낸 영상과 YouTube 제목·설명을 확인한 뒤 업로드해 주세요.');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some(k => !['renderId','title','description','confirmed'].includes(k)) || !safeId(b.renderId))
    throw mediaError(400, 'invalid_request', '완료된 내보내기 ID, 제목, 설명, 확인 여부만 보낼 수 있습니다. 파일 경로나 공개 범위는 지정할 수 없습니다.');
  if (b.confirmed !== true) throw mediaError(409, 'approval_required', '내보낸 영상과 제목·설명을 확인한 뒤 비공개 업로드에 동의해 주세요.');
  if (typeof b.title !== 'string' || !b.title.trim() || [...b.title].length > 100 || /[<>\u0000-\u001F]/u.test(b.title))
    throw mediaError(400, 'invalid_title', '제목을 1~100자로 입력해 주세요. 꺾쇠(<, >), 줄바꿈, 제어 문자는 사용할 수 없습니다.');
  if (typeof b.description !== 'string' || Buffer.byteLength(b.description) > 5000 || /[<>\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(b.description))
    throw mediaError(400, 'invalid_description', '설명은 UTF-8 기준 5,000바이트까지 입력할 수 있습니다. 꺾쇠(<, >)와 제어 문자는 빼 주세요.');
  return { renderId: b.renderId, title: b.title, description: b.description };
}

function completedExport(root: string, id: string) {
  // The resolver owns the localized missing, not-ready and storage errors; keep their specific codes.
  const render = resolveEditorRender(root, id);
  if (!validateEditorProjectShape(render.project) || !render.project.clips.length)
    throw mediaError(409, 'invalid_snapshot', '내보낸 영상의 편집 내용을 확인할 수 없습니다. 프로젝트를 다시 내보내 주세요.');
  return render;
}

/** Never reflect API error bodies, local paths, upload session URLs, or OAuth details to clients. */
function uploadError(err: unknown, mode: Exclude<Mode, 'disabled'>): Error {
  if (err instanceof HttpError) return err;
  const e = err as {name?: string; status?: number; reason?: string} | null;
  const simulated = mode === 'simulation';
  if (e?.name === 'CredentialError' || e?.status === 401 || e?.reason === 'insufficientPermissions')
    return mediaError(503, 'youtube_auth', simulated ? '시뮬레이션에서 인증 오류가 발생했습니다. 실제 채널이나 키체인 설정을 변경할 필요는 없습니다.' : `YouTube 인증이 만료되었거나 업로드 권한이 없습니다. ${SETUP}`);
  if (e?.name === 'UploadUncertainError') return mediaError(409, 'verify_upload', simulated ? '이전 시뮬레이션 결과를 확인할 수 없어 다시 전송하지 않았습니다. 실제 채널에 올라간 영상은 없습니다.' : '이전 업로드 연결이 만료되어 영상이 올라갔는지 확인할 수 없습니다. 중복 업로드를 막기 위해 다시 보내지 않았습니다. YouTube Studio의 콘텐츠 목록을 확인해 주세요.');
  if (e?.status === 429 || /quota|limitExceeded/i.test(e?.reason ?? ''))
    return mediaError(429, 'youtube_quota', simulated ? '시뮬레이션에서 요청 한도에 도달했습니다. 실제 채널의 할당량은 사용하지 않았습니다.' : 'YouTube 요청 한도에 도달했습니다. 한도가 풀린 뒤 같은 영상과 제목·설명으로 다시 시도해 주세요.');
  if (e?.name === 'WritesClosedError' || e?.name === 'PublishGuardError') return mediaError(409, 'upload_disabled', '이 서버에서는 더 이상 새 업로드를 시작할 수 없습니다.');
  if (e?.status === 403) return mediaError(403, 'youtube_denied', simulated ? '시뮬레이션에서 업로드 요청을 거부했습니다. 실제 채널에는 영향을 주지 않습니다.' : 'YouTube에서 업로드를 허용하지 않았습니다. 채널의 업로드 권한과 제한 사항을 확인해 주세요.');
  return mediaError(502, 'upload_unconfirmed', simulated ? '시뮬레이션 결과를 확인할 수 없습니다. 같은 영상과 제목·설명으로 다시 시도해 주세요. 실제 채널에는 영상을 보내지 않았습니다.' : '비공개 업로드가 끝났는지 확인할 수 없습니다. 새로 내보내지 말고 같은 영상과 제목·설명으로 다시 시도해 주세요.');
}

export function requireMode(deps: AppDeps, expected: unknown): 'live' | 'simulation' {
  const backend = backendStatus(deps);
  if (backend.mode === 'disabled') throw mediaError(409, 'upload_disabled', backend.message);
  // Never infer live consent, even on receipt replay. Match before touching the journal or Keychain.
  if (expected !== 'live' && expected !== 'simulation')
    throw mediaError(409, 'upload_mode_required', '어떤 모드에서 확인했는지 알 수 없습니다. 내보내기 창을 다시 열고 실제 업로드인지 시뮬레이션인지 확인해 주세요.');
  if (expected !== backend.mode)
    throw mediaError(409, 'upload_mode_changed', '확인할 때와 지금의 업로드 모드가 달라 요청을 중단했습니다. 내보내기 창을 다시 열어 모드를 확인해 주세요.');
  return expected;
}
export async function requireSetup(deps: AppDeps, present: () => Promise<boolean>) {
  const status = await editorPublishStatus(deps, present);
  if (status.mode === 'disabled') throw mediaError(409, 'upload_disabled', status.message);
}

export function registerEditorPublish(app: FastifyInstance, root: string, deps: AppDeps, present = hasKeychainItem) {
  registerEditorPublicPublish(app,root,deps,present);

  app.get('/editor/publish/status', async (_req, reply) => reply.header('Cache-Control', 'no-store').send(await editorPublishStatus(deps, present)));
  app.post('/editor/publish/channel', {
    bodyLimit: 1024,
    errorHandler(error) {
      if (error instanceof HttpError) throw error;
      const code = (error as {statusCode?: number} | null)?.statusCode;
      if (code === 400 || code === 413 || code === 415) throw mediaError(code, 'invalid_request', '채널 조회에는 요청 본문이 필요하지 않습니다.');
      throw mediaError(503, 'channel_lookup_failed', '채널을 확인할 수 없습니다. 잠시 후 다시 조회해 주세요.');
    },
  }, async (req, reply) => {
    const mode = requireMode(deps, req.headers['x-editor-publish-mode']);
    if (req.body != null && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length))
      throw mediaError(400, 'invalid_request', '대상 채널은 로그인한 계정에서 확인합니다. 채널이나 인증 정보는 요청 본문에 넣지 마세요.');
    await requireSetup(deps, present);
    const channel = await readEditorChannel(deps.publishing);
    return reply.header('Cache-Control','no-store').send({mode,...channel});
  });
  app.post('/editor/publish', {
    bodyLimit: 24 * 1024,
    errorHandler(error, _req, _reply) {
      if (error instanceof HttpError) throw error;
      // Request parser failures occur before intentOf. Do not echo invalid JSON or arbitrary native messages.
      const status = (error as {statusCode?: number} | null)?.statusCode;
      if (status === 413) throw mediaError(413, 'listing_too_large', '업로드 요청이 너무 큽니다. 영상 파일 대신 내보내기 ID와 제목·설명만 보내 주세요.');
      if (status === 400 || status === 415) throw mediaError(status, 'invalid_request', '업로드 요청을 읽을 수 없습니다. 내보내기 창을 다시 열고 시도해 주세요. API 요청은 JSON 형식으로 보내야 합니다.');
      throw mediaError(500, 'upload_unconfirmed', '업로드 요청을 처리하지 못했습니다. 같은 영상과 제목·설명으로 다시 시도해 주세요.');
    },
  }, async (req, reply) => {
    const intent = intentOf(req.body);
    const mode = requireMode(deps, req.headers['x-editor-publish-mode']);
    const target = mode === 'live' ? requireChannelId(req.headers['x-editor-channel-id']) : null;
    await requireSetup(deps, present);
    const render = completedExport(root, intent.renderId);
    try {
      const videoId = await privateExport(root, deps.publishing, mode, intent, render, target);
      const simulated = mode === 'simulation';
      return reply.header('Cache-Control', 'no-store').send({ videoId, url: simulated ? null : `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, privacy: 'private', simulated });
    } catch (err) { throw uploadError(err, mode); }
  });
}
