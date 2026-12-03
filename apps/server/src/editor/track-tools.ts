/** Multi-track tools: list_tracks (read) and place_clips (a read-only planner). place_clips turns an ordered list of media
 * items with target tracks into edit commands (add_clip for the magnetic V1, add_overlay for V2..V4, add_music for A2/A3)
 * and proves them with a dry run of applyCommands on the current project, so the returned `commands` apply as they are
 * to apply_commands with expected_revision = `revision`. Nothing is saved. */
import { durationOf, sequenceMusic, sequenceOverlays, trackState, TRACK_IDS, type EditorAsset, type EditorProject, type ProjectFile, type TrackId } from '../../../../contracts/editor.ts';
import { applyCommands, type CommandContext, type EditorCommand, type JsonSchema } from '../../../../contracts/editor-commands.ts';
import { isAudioAsset, resolveEditorMedia } from './media.ts';

type Fail = (status: number, code: string, path: string, hint: string) => Error;
export interface TrackToolDeps { root: string; open: (id: unknown) => ProjectFile; fail: Fail }
export const PLACE_TRACKS = ['V1', 'V2', 'V3', 'V4', 'A2', 'A3'] as const;
export type PlaceTrack = (typeof PLACE_TRACKS)[number];
export interface PlaceItem { asset_id: string; track: PlaceTrack; start_ms?: number; in_ms?: number; out_ms?: number; after?: 'previous' }
const FRAME = { '16:9': { w: 1920, h: 1080 }, '9:16': { w: 1080, h: 1920 }, '1:1': { w: 1080, h: 1080 } } as const;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
/** The picture-in-picture preset (the timeline's overlayDefault): 30 % wide, bottom-right, a 16 px margin at 1080p. */
export function pipBox(asset: { width: number; height: number }, aspect: EditorProject['aspect']) {
  const f = FRAME[aspect], scale = 0.3, w = scale * f.w, h = asset.width > 0 && asset.height > 0 ? w * asset.height / asset.width : w * f.h / f.w, m = 16 * f.h / 1080;
  return { scale, x: r4(Math.min(1, Math.max(0, 1 - (w / 2 + m) / f.w))), y: r4(Math.min(1, Math.max(0, 1 - (h / 2 + m) / f.h))) };
}

/** Pure planner (tested without a server): `media` resolves an asset id or returns null. */
export function planPlacement(project: EditorProject, items: readonly PlaceItem[], media: (id: string) => EditorAsset | null, fit: 'contain' | 'cover' | 'pip' = 'contain', fail: Fail) {
  const at = (i: number, k?: string) => `items[${i}]${k ? `.${k}` : ''}`;
  const assets: CommandContext['assets'] = {};
  const resolved = items.map((it, i) => {
    const a = media(it.asset_id);
    if (!a) throw fail(404, 'unknown_asset', at(i, 'asset_id'), `asset_id ${it.asset_id} is not in the library; call list_media for asset ids`);
    const audioOnly = isAudioAsset(a);
    if (it.track[0] === 'V' && audioOnly) throw fail(422, 'unknown_asset', at(i, 'track'), `${a.name} is audio only and cannot go on ${it.track}; use A2 or A3`);
    if (it.track[0] === 'A' && !a.hasAudio) throw fail(422, 'no_audio', at(i, 'track'), `${a.name} has no sound and cannot go on ${it.track}; use V2, V3 or V4`);
    if (it.track === 'V1' && (it.start_ms !== undefined || it.after !== undefined)) throw fail(400, 'invalid_arguments', at(i, it.start_ms !== undefined ? 'start_ms' : 'after'), 'V1 is the magnetic main track: its clips are appended end to end in the given order, so leave out start_ms and after');
    if (it.start_ms !== undefined && it.after !== undefined) throw fail(400, 'invalid_arguments', at(i, 'after'), 'give start_ms or after, not both');
    assets[a.id] = { durationMs: a.durationMs };
    return { it, a, inMs: it.in_ms ?? 0, outMs: it.out_ms ?? a.durationMs };
  });
  // V1 first (in order): the upper tracks and A2/A3 need the timeline they sit on.
  let v1End = durationOf(project);
  const span = new Map<number, [number, number]>();
  const commands: EditorCommand[] = [];
  resolved.forEach((r, i) => {
    if (r.it.track !== 'V1') return;
    commands.push({ op: 'add_clip', asset_id: r.a.id, ...(r.it.in_ms !== undefined ? { in_ms: r.inMs } : {}), ...(r.it.out_ms !== undefined ? { out_ms: r.outMs } : {}) });
    span.set(i, [v1End, v1End + r.outMs - r.inMs]); v1End += r.outMs - r.inMs;
  });
  resolved.forEach((r, i) => {
    if (r.it.track === 'V1') return;
    // Default: right after the previous item of the list (whatever its track); the first item starts at 0.
    const start = r.it.start_ms ?? (i > 0 ? span.get(i - 1)![1] : 0);
    span.set(i, [start, start + r.outMs - r.inMs]);
    const range = { start_ms: start, ...(r.it.in_ms !== undefined ? { in_ms: r.inMs } : {}), ...(r.it.out_ms !== undefined ? { out_ms: r.outMs } : {}) };
    if (r.it.track[0] === 'A') commands.push({ op: 'add_music', asset_id: r.a.id, ...range, ...(r.it.track === 'A3' ? { lane: 3 as const } : {}) });
    else commands.push({ op: 'add_overlay', asset_id: r.a.id, lane: Number(r.it.track[1]) as 2 | 3 | 4, ...range, ...(fit === 'pip' ? pipBox(r.a, project.aspect) : { fit }) });
  });
  const order = [...resolved.keys()].sort((x, y) => (resolved[x]!.it.track === 'V1' ? 0 : 1) - (resolved[y]!.it.track === 'V1' ? 0 : 1) || x - y);
  const done = applyCommands(project, commands, { assets });
  if (!done.ok) {
    const item = order[done.error.index] ?? 0;
    throw fail(422, done.error.code, at(item), `item ${item} (${resolved[item]!.a.name} on ${resolved[item]!.it.track}): ${done.error.hint}`);
  }
  const placements = resolved.map((r, i) => ({ index: i, asset_id: r.a.id, name: r.a.name, track: r.it.track, start_ms: span.get(i)![0], end_ms: span.get(i)![1], clipped: r.it.track !== 'V1' && span.get(i)![1] > durationOf(done.project) }));
  const ko = placements.map((x) => `${x.name} → ${x.track} ${(x.start_ms / 1000).toFixed(1)}–${(x.end_ms / 1000).toFixed(1)}초`).join(', ');
  const en = placements.map((x) => `${x.name} -> ${x.track} ${(x.start_ms / 1000).toFixed(1)}-${(x.end_ms / 1000).toFixed(1)} s`).join(', ');
  return { commands, placements, project: done.project, summary: { ko: `${items.length}개 배치: ${ko}`, en: `${items.length} placed: ${en}` } };
}

/** Every track top to bottom with its switches and clips (sequence ms). */
export function describeTracks(p: EditorProject) {
  let at = 0;
  const v1 = p.clips.map((c) => { const s = at; at += c.outMs - c.inMs; return { id: c.id, asset_id: c.assetId, start_ms: s, end_ms: at }; });
  const ov = sequenceOverlays(p), mu = sequenceMusic(p);
  const clipsOf = (t: TrackId) => t === 'V1' ? v1 : t === 'A1' ? v1.map((c) => ({ ...c, linked: true })) :
    t[0] === 'V' ? ov.filter((o) => `V${o.lane}` === t).map((o) => ({ id: o.id, asset_id: o.assetId, start_ms: o.seqStartMs, end_ms: o.seqEndMs, full_frame: !!o.fit, muted: !!o.muted })) :
      mu.filter((m) => (m.lane === 3 ? 'A3' : 'A2') === t).map((m) => ({ id: m.id, asset_id: m.assetId, start_ms: m.seqStartMs, end_ms: m.seqEndMs }));
  return TRACK_IDS.map((id) => {
    const s = trackState(p, id), clips = clipsOf(id);
    return { track: id, kind: id[0] === 'V' ? 'video' : 'audio', role: id === 'V1' ? 'main (magnetic, ripples)' : id === 'A1' ? 'sound of V1' : 'free placement (no ripple)',
      hidden: !!s.hidden, locked: !!s.locked, muted: !!s.muted, solo: !!s.solo, clips };
  });
}

const projectId: JsonSchema = { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects.' };
export const placeItemsSchema: JsonSchema = {
  type: 'array', minItems: 1, maxItems: 64, description: 'Media to lay out, in order.',
  items: {
    type: 'object', additionalProperties: false, required: ['asset_id', 'track'], properties: {
      asset_id: { type: 'string', minLength: 1, maxLength: 96, description: 'Asset id from list_media.' },
      track: { enum: [...PLACE_TRACKS], description: 'V1 = main magnetic track (appended end to end); V2..V4 = upper video tracks (a higher one covers the lower); A2/A3 = free audio tracks (music, voice-over, effects, or the sound of a video asset).' },
      start_ms: { type: 'integer', minimum: 0, maximum: 86_400_000, description: 'Sequence ms where the item starts (not for V1). Default: right after the previous item of the list, 0 for the first.' },
      in_ms: { type: 'integer', minimum: 0, maximum: 86_400_000, description: 'Source start inside the asset. Default 0.' },
      out_ms: { type: 'integer', minimum: 1, maximum: 86_400_000, description: 'Source end (exclusive). Default the asset length.' },
      after: { enum: ['previous'], description: 'Start right after the previous item of the list (the default when start_ms is left out).' },
    },
  },
};
export function trackTools(d: TrackToolDeps) {
  const media = (id: string): EditorAsset | null => { try { return resolveEditorMedia(d.root, id).asset; } catch { return null; } };
  return [
    {
      name: 'list_tracks', title: '트랙 목록', readOnly: true, destructive: false,
      description: 'List the tracks top to bottom (V4, V3, V2, V1, A1, A2, A3) with their switches (hidden, locked, muted, solo) and the clips on each in sequence ms. V1 is the magnetic main track (cuts ripple), A1 is its sound; V2..V4 and A2/A3 hold freely placed clips that never ripple; a higher video track covers the lower one. Change switches with apply_commands set_track.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: { project_id: projectId } } as JsonSchema,
      handler: (a: Record<string, unknown>) => {
        const f = d.open(a.project_id);
        return { project_id: f.id, revision: f.revision, duration_ms: durationOf(f.project), tracks: describeTracks(f.project) };
      },
    },
    {
      name: 'place_clips', title: '트랙에 배치 계획', readOnly: true, destructive: false,
      description: 'Plan where media goes on the tracks, in the given order: V1 items are appended to the magnetic main track; V2..V4 items become full-frame clips on an upper track (fit contain by default, or pip = 30 % bottom-right) and A2/A3 items free audio clips, each starting at start_ms or right after the previous item. ' +
        'Returns `commands` (proved by a dry run) for apply_commands with expected_revision = `revision`, one placement per item and a summary. Nothing is saved. A clip may not overlap another on the same track, and a locked track refuses it.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'items'], properties: {
        project_id: projectId, items: placeItemsSchema,
        fit: { enum: ['contain', 'cover', 'pip'], description: 'Upper video tracks: contain (default, whole picture, full frame), cover (fills the frame, cropped) or pip (30 % box, bottom-right).' },
      } } as JsonSchema,
      handler: (a: Record<string, unknown>) => {
        const f = d.open(a.project_id);
        const plan = planPlacement(f.project, a.items as PlaceItem[], media, (a.fit as 'contain' | 'cover' | 'pip' | undefined) ?? 'contain', d.fail);
        return { project_id: f.id, revision: f.revision, commands: plan.commands, placements: plan.placements, summary: plan.summary, duration_ms_after: durationOf(plan.project),
          apply: { tool: 'apply_commands', arguments: { project_id: f.id, expected_revision: f.revision, commands: plan.commands }, note: 'apply to a draft (create_draft first); originals are protected' } };
      },
    },
  ];
}
