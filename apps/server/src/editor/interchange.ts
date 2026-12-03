/** Cutroom -> NLE interchange: OpenTimelineIO JSON and CMX3600 EDL. Pure builders plus two GET
 * routes. Everything is in whole frames on the shared 30 fps edit clock (contracts/editor-clock.ts),
 * the same arithmetic the export uses, so cut points land on the frames the render shows.
 * Media is referenced by FILE NAME only: no local path ever leaves the machine in these files.
 * Captions are not included (they are exported as SRT); project markers are. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { sequenceMarkers, validateEditorProjectShape, type EditorProject, type ProjectFile } from '../../../../contracts/editor.ts';
import { EDIT_FPS, clipFirstSourceMs, frameAt, frameShownAt } from '../../../../contracts/editor-clock.ts';
import { activeAudio } from '../../../../contracts/editor-audio.ts';
import { resolveEditorAsset } from './media.ts';

export type InterchangeAsset = { name: string; durationMs: number; hasAudio: boolean };
export type InterchangeAssets = Record<string, InterchangeAsset>;

type Event = {
  clipId: string; assetId: string; file: string; hasAudio: boolean; gainDb: number;
  /** Source frames [srcIn, srcIn + frames), record frames [recIn, recIn + frames). */
  srcIn: number; recIn: number; frames: number; available: number;
  markers: { name: string; srcFrame: number; recFrame: number }[];
};
/** File name only, whatever the stored name looks like (never a directory part). */
const fileName = (name: string, assetId: string) => name.replaceAll('\\', '/').split('/').pop()!.replace(/[\u0000-\u001f\u007f]/g, '').trim() || assetId;

/** One event per clip that owns at least one output frame, exactly as the export frames them. */
export function interchangeEvents(p: EditorProject, assets: InterchangeAssets): Event[] {
  const events: Event[] = [];
  const markers = sequenceMarkers(p);
  let offset = 0;
  for (const c of p.clips) {
    const duration = c.outMs - c.inMs, asset = assets[c.assetId];
    if (!asset) throw new Error(`unknown asset ${c.assetId}`);
    const recIn = frameAt(offset), frames = frameAt(offset + duration) - recIn;
    if (frames > 0) {
      const srcIn = frameShownAt(clipFirstSourceMs(c.inMs, offset));
      const audio = activeAudio(c);
      events.push({
        clipId: c.id, assetId: c.assetId, file: fileName(asset.name, c.assetId),
        hasAudio: asset.hasAudio && !p.muted && !audio?.muted, gainDb: audio?.gainDb ?? 0,
        srcIn, recIn, frames, available: frameAt(asset.durationMs),
        markers: markers.filter((m) => m.clipId === c.id).map((m) => {
          const rec = Math.min(recIn + frames - 1, Math.max(recIn, frameShownAt(m.seqMs)));
          return { name: m.label, srcFrame: srcIn + rec - recIn, recFrame: rec };
        }),
      });
    }
    offset += duration;
  }
  // A reference's available range must contain every range cut from it.
  for (const e of events) e.available = Math.max(e.available, ...events.filter((o) => o.assetId === e.assetId).map((o) => o.srcIn + o.frames));
  return events;
}

const time = (value: number) => ({ OTIO_SCHEMA: 'RationalTime.1', rate: EDIT_FPS, value });
const range = (start: number, duration: number) => ({ OTIO_SCHEMA: 'TimeRange.1', duration: time(duration), start_time: time(start) });
/** OpenTimelineIO timeline: one video track and one audio track, 30 fps, markers on video clips. */
export function projectOtio(p: EditorProject, assets: InterchangeAssets) {
  const events = interchangeEvents(p, assets);
  const clip = (e: Event, kind: 'Video' | 'Audio') => ({
    OTIO_SCHEMA: 'Clip.2',
    metadata: { cutroom: { clipId: e.clipId, assetId: e.assetId, ...(kind === 'Audio' && e.gainDb ? { gainDb: e.gainDb } : {}) } },
    name: e.file,
    source_range: range(e.srcIn, e.frames),
    effects: [],
    markers: kind === 'Video' ? e.markers.map((m) => ({ OTIO_SCHEMA: 'Marker.2', metadata: {}, name: m.name, color: 'RED', marked_range: range(m.srcFrame, 0), comment: '' })) : [],
    enabled: true,
    media_references: {
      DEFAULT_MEDIA: { OTIO_SCHEMA: 'ExternalReference.1', metadata: {}, name: e.file, available_range: range(0, e.available), available_image_bounds: null, target_url: encodeURIComponent(e.file) },
    },
    active_media_reference_key: 'DEFAULT_MEDIA',
  });
  const gap = (e: Event) => ({ OTIO_SCHEMA: 'Gap.1', metadata: {}, name: '', source_range: range(0, e.frames), effects: [], markers: [], enabled: true });
  const track = (name: string, kind: 'Video' | 'Audio', children: unknown[]) =>
    ({ OTIO_SCHEMA: 'Track.1', metadata: {}, name, source_range: null, effects: [], markers: [], enabled: true, children, kind });
  return {
    OTIO_SCHEMA: 'Timeline.1',
    metadata: { cutroom: { aspect: p.aspect, ...(p.loudness ? { loudnessLufs: p.loudness.targetLufs } : {}) } },
    name: p.title,
    global_start_time: time(0),
    tracks: {
      OTIO_SCHEMA: 'Stack.1', metadata: {}, name: 'tracks', source_range: null, effects: [], markers: [], enabled: true,
      children: [
        track('V1', 'Video', events.map((e) => clip(e, 'Video'))),
        track('A1', 'Audio', events.map((e) => (e.hasAudio ? clip(e, 'Audio') : gap(e)))),
      ],
    },
  };
}

const two = (n: number) => String(n).padStart(2, '0');
/** Non-drop-frame timecode at 30 fps. */
export const timecode = (frame: number) =>
  `${two(Math.floor(frame / 108_000))}:${two(Math.floor(frame / 1800) % 60)}:${two(Math.floor(frame / 30) % 60)}:${two(frame % 30)}`;
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
/** Reel names: 8 characters [A-Z0-9] from the asset id, unique per asset within one list. A clash
 * after truncation becomes the first 5 characters plus a 3-digit counter. */
export function reelNames(assetIds: readonly string[]): Map<string, string> {
  const reels = new Map<string, string>(), used = new Set<string>();
  for (const id of assetIds) {
    if (reels.has(id)) continue;
    const clean = id.toUpperCase().replace(/[^A-Z0-9]/g, '') || 'AX';
    let reel = clean.slice(0, 8);
    for (let n = 1; used.has(reel); n++) reel = clean.slice(0, 5).padEnd(5, '0') + String(n).padStart(3, '0');
    used.add(reel); reels.set(id, reel);
  }
  return reels;
}
/** CMX3600 EDL: one cut event per clip, record time from 00:00:00:00, drop-frame off. */
export function projectEdl(p: EditorProject, assets: InterchangeAssets): string {
  const events = interchangeEvents(p, assets);
  const reels = reelNames(events.map((e) => e.assetId));
  const lines = [`TITLE: ${oneLine(p.title).slice(0, 70)}`, 'FCM: NON-DROP FRAME', ''];
  for (const [i, e] of events.entries()) {
    lines.push(`${String(i + 1).padStart(3, '0')}  ` + [
      reels.get(e.assetId)!.padEnd(8), (e.hasAudio ? 'AA/V' : 'V').padEnd(5), 'C'.padEnd(8),
      timecode(e.srcIn), timecode(e.srcIn + e.frames), timecode(e.recIn), timecode(e.recIn + e.frames),
    ].join(' '));
    lines.push(`* FROM CLIP NAME: ${oneLine(e.file)}`);
    for (const m of e.markers) lines.push(`* LOC: ${timecode(m.recFrame)} RED     ${oneLine(m.name)}`);
    lines.push('');
  }
  return lines.join('\n');
}

export function registerEditorInterchange(app: FastifyInstance, root: string) {
  const load = (id: string) => {
    const file = join(root, 'projects', `${id}.json`);
    if (!/^(coastline|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/.test(id) || !existsSync(file)) throw new HttpError(404, 'not_found', '프로젝트가 없습니다.');
    let project: unknown;
    try { project = (JSON.parse(readFileSync(file, 'utf8')) as ProjectFile).project; } catch { project = null; }
    if (!validateEditorProjectShape(project)) throw new HttpError(500, 'editor_record_damaged', '프로젝트 기록을 읽을 수 없습니다. 편집본을 다시 저장한 뒤 내려받으세요.');
    const assets: InterchangeAssets = {};
    for (const c of project.clips) {
      if (assets[c.assetId]) continue;
      try {
        const { asset } = resolveEditorAsset(root, c.assetId);
        assets[c.assetId] = { name: asset.name, durationMs: asset.durationMs, hasAudio: asset.hasAudio };
      } catch { throw new HttpError(409, 'editor_asset_missing', '편집본에 쓰인 소스 영상을 찾을 수 없습니다. 영상을 다시 가져온 뒤 내려받으세요.'); }
    }
    return { project, assets };
  };
  app.get<{ Params: { id: string } }>('/editor/projects/:id/export.otio', async (req, reply) => {
    const { project, assets } = load(req.params.id);
    return reply.header('Cache-Control', 'no-store').header('Content-Disposition', `attachment; filename="cutroom-${req.params.id}.otio"`)
      .type('application/json; charset=utf-8').send(JSON.stringify(projectOtio(project, assets), null, 2) + '\n');
  });
  app.get<{ Params: { id: string } }>('/editor/projects/:id/export.edl', async (req, reply) => {
    const { project, assets } = load(req.params.id);
    return reply.header('Cache-Control', 'no-store').header('Content-Disposition', `attachment; filename="cutroom-${req.params.id}.edl"`)
      .type('text/plain; charset=utf-8').send(projectEdl(project, assets));
  });
}
