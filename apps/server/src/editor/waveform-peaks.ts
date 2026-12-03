import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { resolveEditorMedia } from './media.ts';
import { mediaError, mediaFailure, storageError } from './media-errors.ts';
import { mediaTool } from './media-tools.ts';

// Stored in the editor cache, never beside a demo master or in a project document.
const VERSION = 1, RATE = 48_000, MAX_MS = 3_600_000, FAN = 8, MAX_BINS = 2048, HEAD = 64;
const MEMORY = 40 * 1024 * 1024;
const localMaster = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov'];
const bad = () => mediaError(400, 'waveform_query', '파형 구간과 칸 수를 확인하세요.');
const stale = () => mediaError(409, 'waveform_stale', '미디어가 변경됐습니다. 파형을 다시 불러오세요.');
const noAudio = () => mediaError(422, 'waveform_no_audio', '측정할 오디오 트랙이 없습니다.');
const hash = (b: string | Buffer) => createHash('sha256').update(b).digest();

type Level = { step: number; count: number; offset: number };
function layout(duration: number) {
  const levels: Level[] = [];
  let size = HEAD;
  for (let step = 1; ; step *= FAN) {
    const count = Math.ceil(duration / step);
    levels.push({ step, count, offset: size }); size += count * 4;
    if (count === 1) return { levels, size };
  }
}
type Index = ReturnType<typeof layout> & { data: Buffer };
async function fingerprint(file: string, ms: number) {
  const s = await stat(file, { bigint: true });
  return hash([VERSION, RATE, FAN, ms, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')).toString('hex');
}

/** Read original channels, not their average (opposite-phase stereo must not disappear).
 * first_pts=0 aligns late audio to the master clock. Pad actual gaps/end of audio with digital silence.
 * Only extrema survive a pipe chunk; never retain the PCM recording. */
async function measure(file: string, duration: number, fp: string): Promise<Index> {
  const channels = Number((await mediaTool('ffprobe', ['-v', 'error', ...localMaster, '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', file], { timeoutMs: 10_000 })).toString().trim());
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) throw noAudio();
  const { levels, size } = layout(duration), data = Buffer.alloc(size), perMs = RATE / 1000 * channels;
  let leftover = -1, inBin = 0, bin = 0, low = 32767, high = -32768;
  function sample(v: number) {
    if (bin >= duration) return;
    low = Math.min(low, v); high = Math.max(high, v);
    if (++inBin === perMs) {
      data.writeInt16LE(low, HEAD + bin * 4); data.writeInt16LE(high, HEAD + bin * 4 + 2);
      bin++; inBin = 0; low = 32767; high = -32768;
    }
  }
  await mediaTool('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-filter_threads', '1', ...localMaster,
    '-threads', '1', '-i', file, '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', `aresample=${RATE}:async=1:first_pts=0,apad`,
    '-t', String(duration / 1000), '-threads', '1', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'], {
    timeoutMs: 240_000, stdout(chunk) {
      let i = 0;
      if (leftover >= 0 && chunk.length) { sample((leftover | (chunk[0]! << 8)) << 16 >> 16); i++; leftover = -1; }
      for (; i + 1 < chunk.length; i += 2) sample(chunk.readInt16LE(i));
      if (i < chunk.length) leftover = chunk[i]!;
    },
  });
  if (bin !== duration || inBin || leftover >= 0) throw mediaError(422, 'waveform_incomplete', '오디오 끝까지 측정하지 못했습니다.');
  for (let k = 1; k < levels.length; k++) {
    const prev = levels[k - 1]!, next = levels[k]!;
    for (let i = 0; i < next.count; i++) {
      let lo = 32767, hi = -32768;
      for (let j = i * FAN; j < Math.min((i + 1) * FAN, prev.count); j++) {
        const p = prev.offset + j * 4; lo = Math.min(lo, data.readInt16LE(p)); hi = Math.max(hi, data.readInt16LE(p + 2));
      }
      data.writeInt16LE(lo, next.offset + i * 4); data.writeInt16LE(hi, next.offset + i * 4 + 2);
    }
  }
  data.write(fp, 0, 32, 'hex'); hash(data.subarray(HEAD)).copy(data, 32);
  return { levels, size, data };
}

/** Aggregate aligned blocks at the largest possible level, but only wholly inside each bin.
 * No transient just outside a trim point can leak into a response. */
function extract({ levels, data }: Index, from: number, to: number, bins: number) {
  const min: number[] = [], max: number[] = [];
  let at = from;
  for (let i = 1; i <= bins; i++) {
    const end = from + Math.floor((to - from) * i / bins); let lo = 32767, hi = -32768;
    while (at < end) {
      let k = 0;
      while (k + 1 < levels.length) {
        const step = levels[k + 1]!.step;
        if (at % step || at + step > end) break;
        k++;
      }
      const l = levels[k]!, p = l.offset + (at / l.step) * 4;
      lo = Math.min(lo, data.readInt16LE(p)); hi = Math.max(hi, data.readInt16LE(p + 2)); at += l.step;
    }
    min.push(lo); max.push(hi);
  }
  return { min, max };
}

async function cached(root: string, id: string, file: string, duration: number, fp: string) {
  const base = await realpath(root), dir = join(base, 'waveform-cache');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await realpath(dir)) !== dir) throw mediaFailure('editor_storage_config');
  const name = join(dir, `${id}.bin`), { levels, size } = layout(duration);
  // A corrupt/old cache is disposable. Check length before allocation; never follow links.
  try {
    const fd = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await fd.stat();
      if (info.isFile() && info.size === size) {
        const data = Buffer.alloc(size); let read = 0;
        while (read < size) { const { bytesRead } = await fd.read(data, read, size - read, read); if (!bytesRead) break; read += bytesRead; }
        if (read === size && data.toString('hex', 0, 32) === fp && hash(data.subarray(HEAD)).equals(data.subarray(32, HEAD))) return { levels, size, data };
      }
    } finally { await fd.close(); }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const index = await measure(file, duration, fp);
  if (await fingerprint(file, duration) !== fp) throw stale();
  const tmp = join(dir, `${id}.${randomUUID()}.tmp`);
  try { await writeFile(tmp, index.data, { flag: 'wx', mode: 0o600 }); await rename(tmp, name); }
  finally { await rm(tmp, { force: true }); }
  return index;
}

function integer(v: unknown): number {
  if (typeof v !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(v)) throw bad();
  return Number(v);
}

/** Register behind the app's loopback guard. One serialized indexing lane per editor server,
 * coalesced by source stat/version across all callers and ranges. */
export function registerEditorWaveformPeaks(app: FastifyInstance, root: string) {
  const memory = new Map<string, Index>(), pending = new Map<string, Promise<Index>>();
  let bytes = 0, lane: Promise<unknown> = Promise.resolve();
  function index(id: string, fp: string, file: string, ms: number) {
    const hit = memory.get(fp);
    if (hit) { memory.delete(fp); memory.set(fp, hit); return Promise.resolve(hit); }
    const building = pending.get(fp); if (building) return building;
    if (pending.size >= 16) throw mediaFailure('editor_resource_busy');
    const job = lane.then(() => cached(root, id, file, ms, fp)).then(value => {
      memory.set(fp, value); bytes += value.size;
      while (bytes > MEMORY) { const key = memory.keys().next().value!; bytes -= memory.get(key)!.size; memory.delete(key); }
      return value;
    }).finally(() => pending.delete(fp));
    lane = job.then(() => undefined, () => undefined); pending.set(fp, job); return job;
  }
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/editor/media/:id/waveform', async (req, reply) => {
    try {
      const { id } = req.params, q = req.query, from = integer(q.from), to = integer(q.to), bins = integer(q.bins);
      if (Object.keys(q).some(k => !['from', 'to', 'bins', 'fingerprint'].includes(k)) || from >= to || bins < 1 || bins > MAX_BINS || bins > to - from ||
        (q.fingerprint !== undefined && (typeof q.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(q.fingerprint)))) throw bad();
      const { asset, path } = resolveEditorMedia(root, id), durationMs = asset.durationMs;
      if (!asset.hasAudio) throw noAudio();
      if (durationMs > MAX_MS || to > durationMs) throw mediaError(416, 'waveform_range', '요청한 파형 구간이 소스 범위를 벗어났습니다.');
      const fp = await fingerprint(path, durationMs);
      if (q.fingerprint !== undefined && q.fingerprint !== fp) throw stale();
      const found = await index(id, fp, path, durationMs);
      const now = resolveEditorMedia(root, id);
      if (!now.asset.hasAudio || now.asset.durationMs !== durationMs || await fingerprint(now.path, durationMs) !== fp) throw stale();
      reply.header('Cache-Control', 'private, no-store');
      return { version: VERSION, assetId: id, durationMs, fingerprint: fp, encoding: 's16', from, to, bins, ...extract(found, from, to, bins) };
    } catch (e) { throw storageError(e); }
  });
}
