import type { FastifyInstance } from 'fastify';
import { HttpError } from '@studio/engine';

// Only deliberately authored public errors may cross the HTTP boundary. Native errors can contain
// absolute paths, a command line, source metadata or part of an invalid request body.
export function mediaError(status: number, code: string, message: string) {
  return Object.assign(new HttpError(status, code, message), { statusCode: status });
}
export const uploadLimit = () => mediaError(413, 'editor_asset_too_large', '파일이 4 GiB를 넘습니다. 용량을 줄이거나 영상을 나눈 뒤 다시 가져오세요.');
export const uploadType = () => mediaError(415, 'editor_upload_type', '가져오기에서 영상 파일을 직접 선택하세요. API로 보낼 때는 application/octet-stream 형식을 사용하세요.');
export const unreadableVideo = () => mediaError(422, 'editor_asset_unreadable', '파일에서 재생 가능한 영상 트랙과 길이를 확인하지 못했습니다. 원본이 재생되는지 확인한 뒤 MP4, MOV 또는 WebM 영상 파일을 선택하세요.');
export const missingFile = () => mediaError(404, 'editor_file_missing', '로컬 파일을 찾을 수 없습니다. 소스 영상은 다시 가져오고, 내보낸 파일은 다시 내보내세요.');
const failures = {
  editor_media_internal: [500, '미디어 작업을 마치지 못했습니다. 로컬 서버를 재시작한 뒤 다시 시도하세요. 문제가 계속되면 오류 코드를 함께 알려 주세요.'],
  editor_disk_full: [507, '편집 데이터를 저장할 공간이 부족합니다. 로컬 디스크의 여유 공간을 확보한 뒤 다시 시도하세요.'],
  editor_storage_access: [503, '편집 데이터 폴더에 접근할 수 없습니다. 서버 계정이 이 폴더를 읽고 쓸 수 있는지 확인하세요.'],
  editor_storage_config: [503, '편집 데이터를 저장할 폴더를 열 수 없습니다. 로컬 서버의 데이터 저장 위치를 쓰기 가능한 폴더로 설정하세요.'],
  editor_disk_io: [503, '편집 디스크를 읽거나 쓸 수 없습니다. 디스크 연결 상태를 확인하고 다시 시도하세요.'],
  editor_resource_busy: [503, '지금은 미디어 작업에 사용할 자원이 부족합니다. 다른 작업이 끝난 뒤 다시 시도하세요.'],
  editor_transfer_incomplete: [400, '파일 전송이 중간에 끊겼습니다. 같은 파일을 다시 선택해 주세요.'],
  editor_render_interrupted: [503, '내보내기가 끝나기 전에 로컬 서버가 중단됐습니다. 편집본을 열어 다시 내보내세요.'],
  editor_tool_missing: [503, '로컬 서버에서 미디어 도구를 찾을 수 없습니다. FFmpeg와 ffprobe를 설치하고 서버의 PATH에 추가한 뒤 재시작하세요.'],
  editor_tool_permission: [503, '로컬 미디어 도구를 실행할 권한이 없습니다. 서버 계정으로 FFmpeg와 ffprobe를 실행할 수 있는지 확인하세요.'],
  editor_tool_start_failed: [503, '로컬 미디어 도구를 실행할 수 없습니다. FFmpeg와 ffprobe의 설치 상태와 실행 권한을 확인한 뒤 서버를 재시작하세요.'],
  editor_tool_timeout: [422, '미디어 처리 시간이 초과됐습니다. 영상 길이 또는 해상도를 줄여 다시 시도하세요.'],
  editor_ffmpeg_features: [503, '설치된 FFmpeg에 필요한 기능이 없습니다. libx264·AAC 인코더와 drawtext 필터가 있는 최신 FFmpeg로 업데이트하고 서버를 재시작하세요.'],
  editor_codec_unsupported: [422, '이 서버에서 영상 또는 오디오 코덱을 읽을 수 없습니다. H.264 영상과 AAC 오디오를 사용한 MP4로 변환해 다시 가져오세요.'],
  editor_render_encode_failed: [422, '내보내기를 마치지 못했습니다. 타임라인에서 소스 영상을 재생해 보고, 재생되지 않는 영상은 다시 가져온 뒤 내보내세요.'],
  editor_proxy_failed: [422, '편집용 영상을 만들지 못했습니다. 원본이 끝까지 재생되는지 확인하거나 H.264/AAC MP4로 변환해 다시 가져오세요.'],
} as const;
export const interruptedRender = failures.editor_render_interrupted[1];
export function mediaFailure(code: keyof typeof failures) {
  const [status,message] = failures[code]; return mediaError(status,code,message);
}
// Never echo historical error text out of a job file. New records carry a stable failure code.
export function savedFailureMessage(code: unknown) {
  if (typeof code === 'string' && Object.hasOwn(failures,code)) return failures[code as keyof typeof failures][1];
  if (code === 'editor_file_missing' || code === 'editor_asset_missing') return missingFile().message;
  return '내보내기가 실패했습니다. 소스 영상과 FFmpeg 설치 상태를 확인하고 다시 내보내세요.';
}
export function storageError(error: unknown, otherwise = mediaFailure('editor_media_internal')): HttpError {
  if (error instanceof HttpError) return error;
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case 'ENOSPC': case 'EDQUOT': return mediaFailure('editor_disk_full');
    case 'EACCES': case 'EPERM': case 'EROFS': return mediaFailure('editor_storage_access');
    case 'ENOTDIR': case 'EISDIR': case 'EEXIST': return mediaFailure('editor_storage_config');
    case 'EIO': return mediaFailure('editor_disk_io');
    case 'EMFILE': case 'ENFILE': case 'EBUSY': case 'EAGAIN': return mediaFailure('editor_resource_busy');
    case 'ECONNRESET': case 'ERR_STREAM_PREMATURE_CLOSE': return mediaFailure('editor_transfer_incomplete');
    default: return otherwise;
  }
}
export function toolExitError(binary: 'ffmpeg'|'ffprobe', stderr: string, render: boolean) {
  // Use stderr only to classify, never as an error response, log entry or persisted job field.
  if (/no space left on device|disk quota exceeded/i.test(stderr)) return mediaFailure('editor_disk_full');
  if (/permission denied|read-only file system/i.test(stderr)) return mediaFailure('editor_storage_access');
  if (/no such filter|filter not found|unknown encoder|encoder .+ not found|unrecognized option|option .+ not found|option not found/i.test(stderr)) return mediaFailure('editor_ffmpeg_features');
  if (/unknown decoder|decoder .+ not found|decoding requested, but no decoder/i.test(stderr)) return mediaFailure('editor_codec_unsupported');
  if (render) return mediaFailure('editor_render_encode_failed');
  if (binary === 'ffprobe') return unreadableVideo();
  return mediaFailure('editor_proxy_failed');
}
/** Called only inside the asset or render plugin, including parser errors raised before its handlers. */
export function registerMediaErrors(app: FastifyInstance, scope: 'assets'|'renders') {
  app.setErrorHandler((err, _req, reply) => {
    let problem: HttpError;
    const status = (err as {statusCode?: number} | null)?.statusCode;
    if (err instanceof HttpError) problem = err;
    else if (status === 415) problem = scope === 'assets' ? uploadType() : mediaError(415, 'editor_project_type', '편집본을 JSON 형식으로 보내야 합니다. 편집기를 새로 고친 뒤 다시 내보내세요.');
    else if (status === 413) problem = scope === 'assets' ? uploadLimit() : mediaError(413, 'editor_project_too_large', '편집본 데이터가 1 MiB를 넘습니다. 클립이나 자막을 나누어 내보내세요.');
    else if (status === 400) problem = mediaError(400, 'editor_invalid_request', '요청 형식을 읽을 수 없습니다. 편집기를 새로 고친 뒤 다시 시도하세요.');
    else problem = storageError(err);
    if (problem.status >= 500) app.log.error({ code: problem.code }, '편집 미디어 작업 실패');
    return reply.code(problem.status).type('application/json').send({error:{code:problem.code, message:problem.message}});
  });
}
