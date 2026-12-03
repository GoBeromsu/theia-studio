import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import type { EditorAsset } from '../../../../contracts/editor.ts';
import { registerMediaErrors, storageError, unreadableVideo, uploadLimit, uploadType } from './media-errors.ts';
import { editorJson, invalidRecord, mediaError, ffBase, localFile, localInput, mediaTool, safeId, sendEditorFile } from './media-tools.ts';
import { forcedX264, videotoolboxAvailable } from './render-encoder.ts';
import { normalizeFolder, readFolderFile, storedFolder, writeFolderFile } from './media-folders.ts';

/** EditorAsset plus the two optional library fields (contracts/changes/030): `kind` is absent for
 * video and 'audio' for a sound-only item (width 0, height 0, posterUrl '', frames []); `folder`
 * is absent at the library root. Neither is ever written at its default. */
export type LibraryAsset = EditorAsset & { kind?: 'video' | 'audio'; folder?: string };
export const isAudioAsset = (a: EditorAsset): boolean => (a as LibraryAsset).kind === 'audio';

const DEMO = fileURLToPath(new URL('../../demo/', import.meta.url));
const MAX_BYTES = 4 * 1024 * 1024 * 1024; // phone recordings of 20-30 min are 1.5-3 GiB
/** HLG / PQ sources are tone-mapped to SDR BT.709 once, at import, so preview and export agree. */
export const HDR_TRANSFERS = ['arib-std-b67', 'smpte2084'];
export const HDR_TO_SDR = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
const MAX_MS = 60 * 60 * 1000;
const FRAMES = 6;
const PEAKS = 120;
// Uploads may also be plain audio containers. The edit masters (media.mp4 / media.m4a) are always
// MP4-family, so everything downstream keeps the narrower localInput whitelist.
const importInput = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi,mpegts,mpeg,flv,ogg,asf,mp3,wav,aac,flac'];
function demos(): LibraryAsset[] {
  if (!existsSync(join(DEMO, 'manifest.json'))) return [];
  const raw = editorJson<EditorAsset[]|{assets:EditorAsset[]}>(localFile(DEMO, 'manifest.json'));
  const rows = Array.isArray(raw) ? raw : raw?.assets;
  if (!Array.isArray(rows) || !rows.every(a => a && safeId(a.id))) throw invalidRecord();
  return rows;
}
function source(root: string, id: string) {
  if (!safeId(id)) throw mediaError(404, 'editor_asset_missing', '해당 미디어를 찾을 수 없습니다. 미디어 목록을 새로 고치거나 영상을 다시 가져오세요.');
  const demo = demos().find(a => a.id === id);
  if (demo) return { asset: demo, path: localFile(DEMO, `${id}.mp4`), demo: true };
  const asset = editorJson<LibraryAsset>(localFile(root, 'assets', id, 'asset.json'));
  if (!asset || asset.id !== id || !Number.isSafeInteger(asset.durationMs) || asset.durationMs < 1) throw invalidRecord();
  return { asset, path: localFile(root, 'assets', id, isAudioAsset(asset) ? 'media.m4a' : 'media.mp4'), demo: false };
}
/** Any library item, video or audio. Music and library code use this. */
export function resolveEditorMedia(root: string, id: string): { asset: LibraryAsset; path: string } { return source(root, id); }
/** VIDEO only. Clips, render, analysis, assist and the director all resolve sources through here,
 * so a sound-only item can never reach a filter graph that maps a picture stream. */
export function resolveEditorAsset(root: string, id: string): { asset: EditorAsset; path: string } {
  const found = source(root, id);
  if (isAudioAsset(found.asset)) throw mediaError(422, 'editor_asset_audio_only', '오디오 파일은 영상 클립으로 쓸 수 없습니다. 음악 트랙에 추가하세요.');
  return found;
}
/** Every library item with its folder. Demo items are read-only records, so their folder lives in folders.json. */
export function listEditorAssets(root: string): LibraryAsset[] {
  const placed = readFolderFile(root).demo;
  const assets: LibraryAsset[] = demos().map(a => { const { folder: _f, ...rest } = a; return placed[a.id] ? { ...rest, folder: placed[a.id] } : rest; });
  const dir = resolve(root, 'assets');
  if (existsSync(dir)) for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !safeId(entry.name)) continue;
    const { folder: raw, ...asset } = source(root, entry.name).asset; const folder = storedFolder(raw);
    assets.push(folder ? { ...asset, folder } : asset);
  }
  return assets;
}
/** Moves items between folders by rewriting their records. All ids are checked before anything is written. */
export function setAssetFolders(root: string, ids: readonly string[], folder: string): LibraryAsset[] {
  const target = normalizeFolder(folder); const found = ids.map(id => ({ id, ...source(root, id) }));
  const file = readFolderFile(root); let demoChanged = false;
  const out: LibraryAsset[] = [];
  for (const { id, asset, demo } of found) {
    const { folder: _old, ...rest } = asset; const next: LibraryAsset = target ? { ...rest, folder: target } : rest;
    if (demo) { if (target) file.demo[id] = target; else delete file.demo[id]; demoChanged = true; }
    else {
      const record = localFile(root, 'assets', id, 'asset.json'), tmp = `${record}.${randomUUID()}.tmp`;
      try { writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 }); renameSync(tmp, record); } catch (e) { throw storageError(e); }
    }
    out.push(next);
  }
  if (demoChanged) writeFolderFile(root, file);
  return out;
}

type Track = { index: number; codec_type: string; codec_name: string; pix_fmt?: string; color_transfer?: string; avg_frame_rate?: string; width?: number; height?: number;
  duration?: string; disposition?: { attached_pic?: number }; side_data_list?: { rotation?: number }[] };
async function probe(file: string, input = localInput) {
  const json = await mediaTool('ffprobe', ['-v', 'error', ...input, '-show_entries',
    'format=duration:stream=index,codec_type,codec_name,pix_fmt,color_transfer,avg_frame_rate,width,height,duration:stream_disposition=attached_pic:stream_side_data=rotation', '-of', 'json', file], { timeoutMs: 15_000 });
  const { streams, format } = JSON.parse(json.toString()) as { streams: Track[]; format: {duration?: string} };
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.find(s => s.codec_type === 'audio');
  if (!video?.width || !video.height) {
    // Sound-only file: no picture stream at all (an embedded cover image does not count).
    if (!audio || streams.some(s => s.codec_type === 'video' && !s.disposition?.attached_pic)) throw unreadableVideo();
    const ms = Math.round(Number(audio.duration ?? format.duration) * 1000);
    if (!Number.isSafeInteger(ms) || ms < 1) throw unreadableVideo();
    if (ms > MAX_MS) throw mediaError(422, 'editor_asset_limit', '가져올 수 있는 오디오는 최대 1시간입니다. 길이를 줄인 뒤 다시 가져오세요.');
    return { video: null, audio, durationMs: ms, width: 0, height: 0 };
  }
  const durationMs = Math.round(Number(video.duration ?? format.duration) * 1000);
  if (!Number.isSafeInteger(durationMs) || durationMs < 1) throw unreadableVideo();
  if (durationMs > MAX_MS || video.width * video.height > 4096 * 2304 || Math.max(video.width, video.height) > 4096)
    throw mediaError(422, 'editor_asset_limit', '가져올 수 있는 영상은 최대 1시간, 4K(4096×2304 화소)입니다. 길이나 해상도를 줄인 뒤 다시 가져오세요.');
  const rotate = video.side_data_list?.some(s => Math.abs((s.rotation ?? 0) % 180) === 90);
  return { video, audio, durationMs, width: rotate ? video.height : video.width, height: rotate ? video.width : video.height };
}
async function waveform(file: string, durationMs: number) {
  const peaks = Array<number>(PEAKS).fill(0); let position = 0; let tail: Buffer = Buffer.alloc(0);
  await mediaTool('ffmpeg', [...ffBase, ...localInput, '-i', file, '-vn', '-t', String(durationMs / 1000), '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], {
    stdout(chunk) {
      const b = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      const bytes = b.length - b.length % 2;
      for (let i = 0; i < bytes; i += 2, ++position) {
        const bin = Math.min(PEAKS - 1, Math.floor(position * PEAKS / (durationMs * 8)));
        peaks[bin] = Math.max(peaks[bin]!, Math.abs(b.readInt16LE(i)) / 32768);
      }
      tail = b.subarray(bytes);
    },
  });
  return peaks.map(v => Math.round(v * 1000) / 1000);
}

/** Filter threads for the HDR tone-map chain (zscale and tonemap are slice-threaded; the chain is the bottleneck). */
const HDR_FILTER_THREADS = 8;
/** Import bitrate of the hardware encoder for a tone-mapped master: 16 Mbit/s at 1920x1080 30 fps, scaled by pixels and frame rate. */
export const hdrMasterKbps = (width: number, height: number, fps: number) =>
  Math.max(2000, Math.round(16000 * (width * height) / (1920 * 1080) * Math.min(2, Math.max(1, fps / 30))));
type Probed = Awaited<ReturnType<typeof probe>>;
/** The import transcode command. H.264 4:2:0 SDR is remuxed. Other SDR video: libx264 CRF 17. HDR (HLG / PQ) is tone-mapped
 * with HDR_TO_SDR on HDR_FILTER_THREADS threads; with `hardware` it is decoded and encoded by VideoToolbox (bitrate
 * hdrMasterKbps), otherwise libx264 CRF 19. The picture maths (the tone-map chain) is the same on both paths. */
export function importVideoArgs(input: Probed, incoming: string, media: string, hardware: boolean): string[] {
  const video = input.video!, hdr = HDR_TRANSFERS.includes(video.color_transfer ?? '');
  const copyVideo = !hdr && video.codec_name === 'h264' && video.pix_fmt === 'yuv420p';
  const base = hdr ? ffBase.map((a, i) => ffBase[i - 1] === '-filter_threads' ? String(HDR_FILTER_THREADS) : a) : ffBase;
  const tags = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'];
  const [num, den] = (video.avg_frame_rate ?? '30/1').split('/').map(Number);
  const fps = num && den ? num / den : 30;
  const encode = copyVideo ? ['-c:v', 'copy']
    : hdr && hardware ? ['-vf', HDR_TO_SDR + ',scale=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-allow_sw', '1', '-b:v', `${hdrMasterKbps(video.width ?? 1920, video.height ?? 1080, fps)}k`, '-g', '60', '-pix_fmt', 'yuv420p', '-color_range', 'tv', ...tags]
    : ['-vf', (hdr ? HDR_TO_SDR + ',' : '') + 'scale=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-threads', hdr ? '6' : '3', '-preset', 'veryfast', '-crf', hdr ? '19' : '17', '-pix_fmt', 'yuv420p', ...(hdr ? tags : [])];
  return [...base, ...localInput, ...(hdr && hardware ? ['-hwaccel', 'videotoolbox'] : []), '-threads', hdr && !hardware ? '4' : '2', '-i', incoming, '-map', `0:${video.index}`,
    ...(input.audio ? ['-map', `0:${input.audio.index}`] : []), '-map_metadata', '-1', '-map_chapters', '-1', ...encode,
    ...(input.audio ? (input.audio.codec_name === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', '192k']) : []),
    '-t', String(input.durationMs / 1000), '-movflags', '+faststart', '-fs', String(MAX_BYTES * 2), media];
}
// The browser, render worker and assist tools all use the SAME local master and clock. H.264/4:2:0
// video is remuxed without quality loss. Other video is converted to H.264 at source resolution;
// non-AAC audio becomes AAC. No remote inputs, external MOV references or user-provided paths.
// A sound-only file (mp3, m4a, wav, aac, flac…) becomes an audio item: AAC in an MP4 container
// (media.m4a), a waveform, and no picture, poster or frames.
export async function importEditorMedia(root: string, name: string, stream: Readable, folder = ''): Promise<LibraryAsset> {
  const place = normalizeFolder(folder);
  const id = randomUUID(); const library = resolve(root, 'assets'); const tmp = join(library, `.import-${id}`);
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  // Private archival copy. No route serves it and neither preview nor render reads it.
  const incoming = join(tmp, 'source.original'); const media = join(tmp, 'media.mp4');
  try {
    let bytes = 0;
    await pipeline(stream, new Transform({ transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length; done(bytes > MAX_BYTES ? uploadLimit() : null, chunk);
    } }), createWriteStream(incoming, { flags: 'wx', mode: 0o600 }));
    if (!bytes) throw unreadableVideo();
    const input = await probe(incoming, importInput);
    const prefix = `/api/editor/assets/${id}`;
    if (!input.video) {
      const sound = join(tmp, 'media.m4a');
      await mediaTool('ffmpeg', [...ffBase, ...importInput, '-threads', '2', '-i', incoming, '-map', `0:${input.audio.index}`, '-vn', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
        ...(input.audio.codec_name === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '192k']),
        '-t', String(input.durationMs / 1000), '-movflags', '+faststart', '-fs', String(MAX_BYTES * 2), sound], { timeoutMs: 30 * 60_000 });
      // Raw AAC/MP3 lengths are estimates until remuxed: the master's own clock is the asset length.
      const made = await probe(sound);
      if (made.video || (await stat(sound)).size >= MAX_BYTES * 2 || made.durationMs < Math.min(input.durationMs, 1000) / 2)
        throw mediaError(422, 'editor_proxy_limit', '편집용 오디오를 끝까지 변환하지 못했습니다. 더 짧은 파일이나 용량을 줄인 파일로 다시 시도하세요.');
      const asset: LibraryAsset = { id, name, kind: 'audio', durationMs: made.durationMs, width: 0, height: 0, hasAudio: true,
        mediaUrl: `${prefix}/media`, posterUrl: '', frames: [], peaks: await waveform(sound, made.durationMs), ...(place ? { folder: place } : {}) };
      await writeFile(join(tmp, 'asset.json'), JSON.stringify(asset));
      await rename(tmp, join(library, id));
      return asset;
    }
    const hdr = HDR_TRANSFERS.includes(input.video.color_transfer ?? '');
    const transcode = (hardware: boolean) => mediaTool('ffmpeg', importVideoArgs(input, incoming, media, hardware), { timeoutMs: 90 * 60_000 });
    // HDR goes through the hardware decoder and encoder when they work; any failure repeats the import on the software path.
    if (hdr && !forcedX264() && await videotoolboxAvailable()) await transcode(true).catch(async e => { if ((e as { code?: string }).code === 'editor_tool_missing') throw e; await rm(media, { force: true }); await transcode(false); });
    else await transcode(false);
    const info = await probe(media);
    if (!info.video) throw unreadableVideo();
    if ((await stat(media)).size >= MAX_BYTES * 2 || info.durationMs < input.durationMs - 120)
      throw mediaError(422, 'editor_proxy_limit', '편집용 MP4를 끝까지 변환하지 못했습니다. 더 짧은 영상이나 용량을 줄인 영상으로 다시 시도하세요.');
    // Seek into the canonical master rather than decoding the entire timeline to make thumbnails.
    const frames: string[] = [];
    for (let i = 0; i < FRAMES; ++i) {
      const target = join(tmp, `frame-${i}.jpg`);
      await mediaTool('ffmpeg', [...ffBase, ...localInput, '-ss', String(Math.max(0, (info.durationMs - 250) * i / FRAMES / 1000)), '-threads', '2', '-i', media,
        '-map', '0:v:0', '-an', '-frames:v', '1', '-vf', 'scale=480:320:force_original_aspect_ratio=decrease', '-q:v', '3', target]);
      if (existsSync(target)) frames.push(`${prefix}/frames/${i}`);
    }
    if (!frames.length || !existsSync(join(tmp, 'frame-0.jpg'))) throw unreadableVideo();
    const asset: LibraryAsset = { id, name, durationMs: info.durationMs, width: info.width, height: info.height, hasAudio: Boolean(info.audio),
      mediaUrl: `${prefix}/media`, posterUrl: `${prefix}/poster`, frames, peaks: info.audio ? await waveform(media, info.durationMs) : [], ...(place ? { folder: place } : {}) };
    await writeFile(join(tmp, 'asset.json'), JSON.stringify(asset));
    await rename(tmp, join(library, id));
    return asset;
  } catch (error) {
    throw storageError(error);
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
export function registerEditorMedia(app: FastifyInstance, root: string) {
  app.register(async api => {
    registerMediaErrors(api, 'assets');
    let importing = 0;
    api.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
    api.get('/editor/assets', async () => ({ assets: listEditorAssets(root) }));
    api.post<{Querystring:{name?:string;folder?:string}}>('/editor/assets', { bodyLimit: MAX_BYTES }, async (req, reply) => {
      if (!(req.body instanceof Readable)) throw uploadType();
      if (Number(req.headers['content-length']) > MAX_BYTES) throw uploadLimit();
      if (importing >= 2) throw mediaError(429, 'editor_import_busy', '영상 두 개를 가져오는 중입니다. 하나가 끝난 뒤 다시 시도하세요.');
      const name = typeof req.query.name === 'string' ? basename(req.query.name.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 200) : '';
      if (!name) throw mediaError(400, 'editor_asset_name', '파일 이름이 없습니다. 가져올 영상 파일을 다시 선택하세요.');
      const folder = normalizeFolder(req.query.folder);
      importing++;
      try { return reply.code(201).send(await importEditorMedia(root, name, req.body, folder)); }
      finally { importing--; }
    });
    api.get<{Params:{id:string}}>('/editor/assets/:id/media', async (req, res) => {
      const { asset, path } = source(root, req.params.id);
      return sendEditorFile(req, res, path, isAudioAsset(asset) ? 'audio/mp4' : 'video/mp4');
    });
    api.get<{Params:{id:string}}>('/editor/assets/:id/poster', async (req, res) => {
      const { demo, asset } = source(root, req.params.id);
      if (isAudioAsset(asset)) throw mediaError(404, 'editor_frame_missing', '오디오 파일에는 미리보기 이미지가 없습니다.');
      return sendEditorFile(req, res, demo ? localFile(DEMO, `${req.params.id}.jpg`) : localFile(root, 'assets', req.params.id, 'frame-0.jpg'), 'image/jpeg');
    });
    api.get<{Params:{id:string;n:string}}>('/editor/assets/:id/frames/:n', async (req, res) => {
      const { demo, asset } = source(root, req.params.id);
      if (isAudioAsset(asset)) throw mediaError(404, 'editor_frame_missing', '오디오 파일에는 미리보기 이미지가 없습니다.');
      if (!/^\d{1,2}$/.test(req.params.n)) throw mediaError(404, 'editor_frame_missing', '미리보기 이미지를 찾을 수 없습니다. 미디어 목록을 새로 고치거나 영상을 다시 가져오세요.');
      const file = demo ? localFile(DEMO, `${req.params.id}-frame-${req.params.n}.jpg`) : localFile(root, 'assets', req.params.id, `frame-${req.params.n}.jpg`);
      return sendEditorFile(req, res, file, 'image/jpeg');
    });
  });
}
