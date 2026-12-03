import { spawn } from 'node:child_process';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { mediaError, mediaFailure, missingFile, storageError, toolExitError } from './media-errors.ts';
export { mediaError } from './media-errors.ts';

export const safeId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id);
export function localFile(base: string, ...parts: string[]): string {
  try {
    const file = realpathSync(resolve(base, ...parts));
    const rel = relative(realpathSync(base), file);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel) && statSync(file).isFile()) return file;
  } catch (e) { throw storageError(e, missingFile()); }
  throw missingFile();
}

export const invalidRecord = () => mediaError(500, 'editor_record_damaged', '편집 데이터 기록을 읽을 수 없습니다. 백업에서 복원하거나 소스를 다시 가져와 새로 내보내세요.');
export function editorJson<T>(file: string): T {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch (e) { throw storageError(e, invalidRecord()); }
}

// Deliberately exclude playlist, image-sequence, concat and network demuxers for uploaded files.
export const localInput = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi,mpegts,mpeg,flv,ogg,asf'];
export const ffBase = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-filter_threads', '2', '-filter_complex_threads', '2'];
export async function mediaTool(binary: 'ffmpeg' | 'ffprobe', args: string[], opts: {
  cwd?: string; timeoutMs?: number; stdout?: (chunk: Buffer) => void; signal?: AbortSignal; render?: boolean;
} = {}): Promise<Buffer> {
  return new Promise((ok, fail) => {
    // FFmpeg needs the executable search path and local fonts, not provider credentials or FFREPORT.
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LC_ALL: 'C', SYSTEMROOT: process.env.SYSTEMROOT };
    const proc = spawn(binary, args, { cwd: opts.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], signal: opts.signal });
    const output: Buffer[] = []; let count = 0; let stderr = ''; let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, opts.timeoutMs ?? 120_000);
    timer.unref();
    proc.stdout.on('data', (chunk: Buffer) => {
      if (opts.stdout) opts.stdout(chunk);
      else if ((count += chunk.length) <= 2_000_000) output.push(chunk);
      else proc.kill('SIGKILL');
    });
    proc.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-3000); });
    proc.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (opts.signal?.aborted) fail(mediaFailure('editor_render_interrupted'));
      else if (e.code === 'ENOENT') fail(mediaFailure('editor_tool_missing'));
      else if (e.code === 'EACCES' || e.code === 'EPERM') fail(mediaFailure('editor_tool_permission'));
      else fail(storageError(e, mediaFailure('editor_tool_start_failed')));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && count <= 2_000_000) ok(Buffer.concat(output));
      else if (timedOut) fail(mediaFailure('editor_tool_timeout'));
      else fail(toolExitError(binary, stderr, opts.render ?? false));
    });
  });
}

/** Single ranges (normal, open-ended, suffix); HEAD has identical headers without opening the stream. */
export function sendEditorFile(req: FastifyRequest, reply: FastifyReply, file: string, type: string) {
  const size = statSync(file).size;
  reply.type(type).header('Accept-Ranges', 'bytes').header('X-Content-Type-Options', 'nosniff');
  const range = req.headers.range;
  if (!range) {
    reply.header('Content-Length', size);
    return reply.send(req.method === 'HEAD' ? Readable.from([]) : createReadStream(file));
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  const start = m?.[1] ? Number(m[1]) : m?.[2] ? Math.max(0, size - Number(m[2])) : NaN;
  const end = m?.[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
    reply.header('Content-Range', `bytes */${size}`);
    throw mediaError(416, 'invalid_range', '요청한 구간이 파일 범위를 벗어났습니다. 영상을 다시 열어 이동하세요.');
  }
  reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`).header('Content-Length', end - start + 1);
  return reply.send(req.method === 'HEAD' ? Readable.from([]) : createReadStream(file, { start, end }));
}
