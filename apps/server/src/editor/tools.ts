/** Cutroom tool registry: the ONE list of deterministic tools an outside agent may call.
 * The same registry is served three ways: REST (GET /editor/tools, POST /editor/tools/:name), MCP (POST /mcp,
 * see mcp.ts) and the CLI (scripts/cutroom.mjs, which talks to REST). No tool calls a model. Every edit goes
 * through contracts/editor-commands.ts applyCommands, so a tool edit and a UI edit are the same edit.
 * Results are JSON objects. Failures are ToolError: {code, path, hint}, where hint says how to fix the call. */
import { standalonePlanTools, type PlanProvenance } from './standalone-plan.ts';
import { readEditorDrafts, saveNewEditorDraft, type DraftRecord } from './draft-store.ts';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';
import { durationOf, sequenceCaptions, sequenceMarkers, type EditorProject, type ProjectFile } from '../../../../contracts/editor.ts';
import { COMMANDS, COMMAND_ERROR_CODES, MAX_COMMANDS, applyCommands, commandListSchema, commandsForDomain, type CommandContext, type CommandDomain, type JsonSchema } from '../../../../contracts/editor-commands.ts';
import { sequenceGraphics } from '../../../../contracts/editor-motion.ts';
import { analyzeLoudness, analyzeSilence } from './analysis.ts';
import { libraryTools } from './library.ts';
import { isAudioAsset, resolveEditorAsset, resolveEditorMedia } from './media.ts';
import { registerEditorMcp } from './mcp.ts';
import { editorProjectStore } from './projects.ts';
import { shortsTools } from './shorts.ts';
import { thumbnailTools } from './thumbnail.ts';
import { recommendTools } from './recommend.ts';
import { glossaryTools } from './glossary-tools.ts';
import { crewCommandTools } from './crew-command-tools.ts';
import { editLintTools } from './edit-lint.ts';
import { placementTools } from './placement-tools.ts';
import { searchTools } from './search.ts';
import { snapshotProject, versionTools } from './versions.ts';
import { audioQualityTools } from './audio-quality.ts';
import { cutTools } from './cut-tools.ts';
import { trackTools } from './track-tools.ts';
import { createSkillRunner, registerSkillRoutes, skillTools, type SkillRunner } from './skill-runs.ts';

export interface ToolFailure { code: string; path: string; hint: string; [extra: string]: unknown }
export class ToolError extends Error {
  readonly status: number;
  readonly failure: ToolFailure;
  constructor(status: number, code: string, path: string, hint: string, extra: Record<string, unknown> = {}) {
    super(code);
    this.name = 'ToolError';
    this.status = status;
    this.failure = { code, path, hint, ...extra };
  }
}
export type ToolResult = Record<string, unknown>;
export interface EditorTool {
  name: string;
  /** Korean, short. */
  title: string;
  /** English, written for an agent. */
  description: string;
  inputSchema: JsonSchema;
  readOnly: boolean;
  destructive: boolean;
  handler: (args: Record<string, unknown>, ctx?: ToolContext) => Promise<ToolResult> | ToolResult;
}
/** Optional per-call context. A tool that can stop early honours `signal` (skill runs pass it so a cancel aborts the running step). */
export interface ToolContext { signal?: AbortSignal }
/** Analysis is injected so tests (and a server without FFmpeg) can supply fakes, like director.ts services. */
export interface ToolServices {
  analyzeLoudness: typeof analyzeLoudness; analyzeSilence: typeof analyzeSilence;
  /** Home folder searched for the Google Drive for desktop mount (copy_to_drive). Tests pass a temp folder; default = the user's home. */
  driveHome?: string;
}
const defaults: ToolServices = { analyzeLoudness, analyzeSilence };
export type { DraftRecord };
export interface EditorToolset {
  tools: EditorTool[];
  /** Public listing (no handlers). */
  list: () => Omit<EditorTool, 'handler'>[];
  /** Validates the arguments against the tool's inputSchema, runs it, and throws ToolError on any failure. */
  call: (name: string, args: unknown, ctx?: ToolContext) => Promise<ToolResult>;
  /** Skills: named recipes that only call the tools above (skills.ts, skill-runs.ts). */
  skills: SkillRunner;
}

// ---------------------------------------------------------------------------------------------
// Minimal JSON Schema check for the tool argument shapes used below (object/string/integer/number/boolean/array/enum).
const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const invalid = (path: string, hint: string) => new ToolError(400, 'invalid_arguments', path, hint);
function check(schema: JsonSchema, value: unknown, path: string): void {
  const at = path || 'arguments';
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value)) throw invalid(path, `${at} must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
    return;
  }
  switch (schema.type) {
    case 'object': {
      if (!plain(value)) throw invalid(path, `${at} must be a JSON object`);
      const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
      const names = Object.keys(props);
      // An object schema with no `properties` at all is a free-form object (its handler validates it); only declared shapes reject unknown keys.
      for (const key of schema.properties === undefined ? [] : Object.keys(value))
        if (!Object.hasOwn(props, key)) throw invalid(path ? `${path}.${key}` : key, `unknown key "${key.slice(0, 40)}"; allowed keys: ${names.join(', ') || '(none)'}`);
      for (const key of (schema.required ?? []) as string[])
        if (value[key] === undefined) throw invalid(path ? `${path}.${key}` : key, `${key} is required`);
      for (const key of names) if (value[key] !== undefined) check(props[key]!, value[key], path ? `${path}.${key}` : key);
      return;
    }
    case 'string': {
      if (typeof value !== 'string') throw invalid(path, `${at} must be a string`);
      const min = (schema.minLength as number | undefined) ?? 0, max = (schema.maxLength as number | undefined) ?? Infinity;
      if (value.length < min || value.length > max) throw invalid(path, `${at} must be ${min}..${max} characters long`);
      return;
    }
    case 'integer':
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isSafeInteger(value)))
        throw invalid(path, `${at} must be ${schema.type === 'integer' ? 'an integer' : 'a number'}`);
      const min = (schema.minimum as number | undefined) ?? -Infinity, max = (schema.maximum as number | undefined) ?? Infinity;
      if (value < min || value > max) throw invalid(path, `${at} must be between ${min} and ${max}`);
      return;
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw invalid(path, `${at} must be true or false`);
      return;
    case 'array':
      if (!Array.isArray(value)) throw invalid(path, `${at} must be an array`);
      return; // command items are validated by applyCommands, which reports the exact index and key
  }
}
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: 'object', properties, required, additionalProperties: false });
const projectId: JsonSchema = { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects or create_draft.' };

/** Turns route errors of the reused modules into tool failures; anything unexpected stays opaque (no paths, no stderr). */
function asToolError(e: unknown, path = ''): ToolError {
  if (e instanceof ToolError) return e;
  if (e instanceof HttpError) return new ToolError(e.status >= 400 && e.status < 600 ? e.status : 500, e.code, path, e.message);
  return new ToolError(500, 'internal', '', 'the tool failed unexpectedly; check the Cutroom server log and try again');
}

export function createEditorTools(app: FastifyInstance, root: string, services: ToolServices = defaults): EditorToolset {
  const store = editorProjectStore(root);
  const drafts = () => readEditorDrafts(root);
  const draftOf = (id: string) => drafts().find((d) => d.draftId === id);
  const open = (id: unknown): ProjectFile => {
    try { return store.read(String(id)); }
    catch (e) {
      if (e instanceof HttpError && e.status === 404)
        throw new ToolError(404, 'unknown_project', 'project_id', `project_id must be one of: ${store.list().slice(0, 20).map((p) => p.id).join(', ') || '(no projects yet)'}`);
      throw asToolError(e, 'project_id');
    }
  };
  const lengths = (project: EditorProject, commands: readonly unknown[] = []): CommandContext['assets'] => {
    // Clips need a video asset (resolveEditorAsset refuses audio-only items); music may be any library item with sound.
    const ids = new Set(project.clips.map((c) => c.assetId));
    // Upper-track clips (overlays) are video; their length comes from the media library like music.
    const music = new Set([...(project.music ?? []), ...(project.overlays ?? [])].map((m) => m.assetId));
    for (const c of commands) if (plain(c) && typeof c.asset_id === 'string') {
      if (c.op === 'add_clip') ids.add(c.asset_id);
      else if (c.op === 'add_music' || c.op === 'add_overlay') music.add(c.asset_id);
    }
    const out: CommandContext['assets'] = {};
    for (const id of ids) {
      try { out[id] = { durationMs: resolveEditorAsset(root, id).asset.durationMs }; } catch { /* unknown asset: applyCommands reports unknown_asset */ }
    }
    for (const id of music) if (!Object.hasOwn(out, id)) {
      try { out[id] = { durationMs: resolveEditorMedia(root, id).asset.durationMs }; } catch { /* unknown asset: applyCommands reports unknown_asset */ }
    }
    return out;
  };
  /** Calls a route of THIS server (render queue, media list) so the tool and the UI share one implementation. */
  const self = async (method: 'GET' | 'POST', url: string, body?: unknown): Promise<{ status: number; json: unknown }> => {
    const address = app.server.address();
    if (address && typeof address === 'object') {
      const host = address.address.includes(':') ? `[${address.address}]` : address.address;
      const res = await fetch(`http://${host}:${address.port}${url}`, {
        method, headers: { 'x-studio-client': 'web', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    }
    const res = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body as object }) }); // not listening: tests
    let json: unknown = null;
    try { json = res.json(); } catch { /* empty body */ }
    return { status: res.statusCode, json };
  };
  const routeFailure = (r: { status: number; json: unknown }, path: string) => {
    const e = plain(r.json) && plain(r.json.error) ? r.json.error : {};
    return new ToolError(r.status >= 400 ? r.status : 502, typeof e.code === 'string' ? e.code : 'route_failed', path, typeof e.message === 'string' ? e.message : 'the Cutroom server could not complete the request');
  };
  const counts = (p: EditorProject) => ({ clips: p.clips.length, captions: p.captions.length, graphics: p.graphics?.length ?? 0, markers: p.markers?.length ?? 0, music: p.music?.length ?? 0 });

  const writeNewDraft = (source: ProjectFile, project: EditorProject, provenance?: PlanProvenance): ToolResult => {
    const made = saveNewEditorDraft(root,source,project,provenance);
    return {project_id:made.id,draft_id:made.id,source_id:source.id,source_revision:source.revision,revision:made.revision,title:made.project.title,created_at:made.updatedAt};
  };
  const tools: EditorTool[] = [
    {
      name: 'list_projects', title: '프로젝트 목록', readOnly: true, destructive: false,
      description: 'List saved projects, newest first, with revision and whether each one is a draft (a safe copy made by create_draft).',
      inputSchema: object({}),
      handler: () => {
        const rows = drafts();
        return { projects: store.list().map((p) => {
          const d = rows.find((r) => r.draftId === p.id);
          return { project_id: p.id, title: p.title, revision: p.revision, updated_at: p.updatedAt, is_draft: Boolean(d), ...(d?.sourceId ? { source_id: d.sourceId } : {}) };
        }) };
      },
    },
    {
      name: 'get_project', title: '프로젝트 읽기', readOnly: true, destructive: false,
      description: 'Read one project: the stored project JSON (clips and captions use ORIGINAL media ms), plus the position of every clip, caption, graphic and marker on the edited timeline (sequence ms, half-open ranges) and the revision to pass to apply_commands.',
      inputSchema: object({ project_id: projectId }, ['project_id']),
      handler: (a) => {
        const f = open(a.project_id); const p = f.project; const d = draftOf(f.id);
        let at = 0;
        const clips = p.clips.map((c, index) => { const start = at; at += c.outMs - c.inMs; return { clip_id: c.id, index, asset_id: c.assetId, start_ms: start, end_ms: at, in_ms: c.inMs, out_ms: c.outMs }; });
        return {
          project_id: f.id, revision: f.revision, updated_at: f.updatedAt, is_draft: Boolean(d), ...(d?.sourceId ? { source_id: d.sourceId } : {}), ...(d?.provenance ? {plan_provenance:d.provenance} : {}), duration_ms: durationOf(p),
          sequence: {
            clips,
            captions: sequenceCaptions(p).map((c) => ({ caption_id: c.id, clip_id: c.clipId, start_ms: c.seqStartMs, end_ms: c.seqEndMs })),
            graphics: sequenceGraphics(p).map((g) => ({ graphic_id: g.id, clip_id: g.clipId, kind: g.kind, start_ms: g.seqStartMs, end_ms: g.seqEndMs })),
            markers: sequenceMarkers(p).map((m) => ({ marker_id: m.id, clip_id: m.clipId, at_ms: m.seqMs, label: m.label })),
          },
          project: p,
        };
      },
    },
    {
      name: 'list_media', title: '미디어 목록', readOnly: true, destructive: false,
      description: 'List the media already imported into Cutroom (asset id, name, kind video|audio, library folder, length, size, whether it has audio). Use video asset ids with add_clip and any asset that has audio with add_music; an audio item can never be a clip. Importing new media is not available through tools.',
      inputSchema: object({}),
      handler: async () => {
        const r = await self('GET', '/editor/assets');
        const rows = plain(r.json) && Array.isArray(r.json.assets) ? (r.json.assets as Record<string, unknown>[]) : null;
        if (r.status !== 200 || !rows) throw routeFailure(r, '');
        return { media: rows.map((m) => ({ asset_id: m.id, name: m.name, kind: m.kind ?? 'video', folder: m.folder ?? '', duration_ms: m.durationMs, width: m.width, height: m.height, has_audio: m.hasAudio })) };
      },
    },
    {
      name: 'get_captions', title: '자막 읽기', readOnly: true, destructive: false,
      description: 'Read the caption text of a project in timeline order, with sequence ms ranges and caption ids for edit_caption / delete_captions.',
      inputSchema: object({ project_id: projectId }, ['project_id']),
      handler: (a) => {
        const f = open(a.project_id);
        return { project_id: f.id, revision: f.revision, captions: sequenceCaptions(f.project).map((c) => ({ caption_id: c.id, clip_id: c.clipId, start_ms: c.seqStartMs, end_ms: c.seqEndMs, text: c.text })) };
      },
    },
    {
      name: 'analyze_silence', title: '무음 구간 분석', readOnly: true, destructive: false,
      description: 'Measure silent ranges per clip with local FFmpeg (no model). Ranges are sequence ms, sorted, inside their clip, ready for ripple_delete. Delete later ranges first, or recompute positions, because ripple_delete shifts everything after it.',
      inputSchema: object({
        project_id: projectId,
        min_ms: { type: 'integer', minimum: 100, maximum: 60_000, description: 'Shortest silence to report, in ms. Server default when omitted.' },
        threshold_db: { type: 'number', minimum: -90, maximum: -10, description: 'Level below which audio counts as silence, in dBFS. Server default when omitted.' },
      }, ['project_id']),
      handler: async (a) => {
        const f = open(a.project_id);
        const opts = { ...(a.min_ms !== undefined ? { minMs: a.min_ms as number } : {}), ...(a.threshold_db !== undefined ? { thresholdDb: a.threshold_db as number } : {}) };
        const rows = await services.analyzeSilence(root, f.project, opts);
        const clips = rows.map((r) => ({ clip_id: r.clipId, ranges: r.ranges.map((x) => ({ start_ms: x.startMs, end_ms: x.endMs })) }));
        return { project_id: f.id, revision: f.revision, duration_ms: durationOf(f.project), clips, total_silence_ms: clips.reduce((t, c) => t + c.ranges.reduce((s, x) => s + x.end_ms - x.start_ms, 0), 0) };
      },
    },
    {
      name: 'analyze_loudness', title: '음량 분석', readOnly: true, destructive: false,
      description: 'Measure integrated loudness (LUFS) and true peak (dBTP) per clip with local FFmpeg (no model). null means the clip is silent or has no audio. Use with set_audio gain_db or set_sequence loudness_lufs.',
      inputSchema: object({ project_id: projectId }, ['project_id']),
      handler: async (a) => {
        const f = open(a.project_id);
        const rows = await services.analyzeLoudness(root, f.project);
        return { project_id: f.id, revision: f.revision, clips: rows.map((r) => ({ clip_id: r.clipId, integrated_lufs: r.integratedLufs, true_peak_db: r.truePeakDb })) };
      },
    },
    {
      name: 'list_commands', title: '편집 명령 목록', readOnly: true, destructive: false,
      description: 'List the edit commands apply_commands accepts: op, domain, strict JSON schema, an example, and every error code. Optionally limited to one domain.',
      inputSchema: object({ domain: { enum: ['all', 'cut', 'audio', 'caption', 'motion', 'color', 'project'], description: 'Limit the list to one domain. Default all.' } }),
      handler: (a) => ({
        max_commands_per_batch: MAX_COMMANDS,
        time: 'Integer milliseconds. *_ms fields are sequence time (the edited timeline) unless the field description says ORIGINAL media. Ranges are half-open [start, end).',
        commands: commandsForDomain((a.domain as CommandDomain | 'all' | undefined) ?? 'all').map((op) => {
          const c = COMMANDS[op];
          return { op, domain: c.domain, title: c.title, description: c.description, destructive: c.destructive, schema: c.schema, example: c.example };
        }),
        error_codes: [...COMMAND_ERROR_CODES, 'stale_revision', 'original_protected', 'unknown_project', 'invalid_arguments'],
      }),
    },
    {
      name: 'create_draft', title: '초안 만들기', readOnly: false, destructive: false,
      description: 'Copy a project into a new draft project and return its id. Edit the draft with apply_commands; the original is never touched. The draft appears in Cutroom as "<title> · 초안".',
      inputSchema: object({ project_id: projectId, title: { type: 'string', minLength: 1, maxLength: 160, description: 'Title of the draft. Default: the source title followed by " · 초안".' } }, ['project_id']),
      handler: (a) => {
        const source = open(a.project_id);
        const suffix = ' · 초안';
        const title = typeof a.title === 'string' ? a.title.trim() : `${source.project.title.slice(0, 160 - suffix.length)}${suffix}`;
        if (!title || /[\u0000-\u001f\u007f]/.test(title)) throw invalid('title', 'title must be 1..160 visible characters on one line');
        return writeNewDraft(source, { ...source.project, title });
      },
    },
    {
      name: 'apply_commands', title: '편집 명령 적용', readOnly: false, destructive: true,
      description: 'Apply a batch of edit commands (see list_commands) to a draft, all or nothing, and save it as revision + 1. Pass the revision you last read as expected_revision. dry_run true validates and returns the same result without saving. Only drafts made by create_draft are accepted unless allow_original is true.',
      inputSchema: object({
        project_id: projectId,
        expected_revision: { type: 'integer', minimum: 1, maximum: 1_000_000, description: 'Revision from get_project / create_draft / the previous apply_commands. A stale value fails with stale_revision.' },
        commands: { ...commandListSchema(commandsForDomain('all')), description: `1..${MAX_COMMANDS} commands, applied in order. Each later command sees the result of the earlier ones.` },
        dry_run: { type: 'boolean', description: 'true = validate and report, save nothing. Default false.' },
        allow_original: { type: 'boolean', description: 'true = allow editing a project that is not a draft. Default false; prefer create_draft.' },
      }, ['project_id', 'expected_revision', 'commands']),
      handler: (a) => {
        // No await between read and write: one batch is one atomic read-check-write on this single-threaded server.
        const before = open(a.project_id);
        const dryRun = a.dry_run === true;
        if (!draftOf(before.id) && a.allow_original !== true)
          throw new ToolError(403, 'original_protected', 'project_id', `project ${before.id} is an original, not a draft; call create_draft {"project_id":"${before.id}"} and apply the commands to the draft it returns, or pass allow_original: true to edit the original on purpose`);
        if (before.revision !== a.expected_revision)
          throw new ToolError(409, 'stale_revision', 'expected_revision', `the project is at revision ${before.revision}, not ${String(a.expected_revision)}; read it again with get_project, recompute your commands, and pass expected_revision: ${before.revision}`, { current_revision: before.revision });
        const commands = a.commands as unknown[];
        if (!commands.length) throw invalid('commands', 'commands must contain at least one command; see list_commands');
        // The command context holds lengths only, so an audio-only item asked for as a clip is refused here.
        commands.forEach((c, index) => {
          if (!plain(c) || c.op !== 'add_clip' || typeof c.asset_id !== 'string') return;
          let audio = false;
          try { audio = isAudioAsset(resolveEditorMedia(root, c.asset_id).asset); } catch { /* unknown asset: applyCommands reports it */ }
          if (audio) throw new ToolError(422, 'unknown_asset', `commands[${index}].asset_id`, 'this asset is audio only and cannot be a clip; place it with add_music instead (list_media shows kind)', { index, op: 'add_clip' });
        });
        const done = applyCommands(before.project, commands, { assets: lengths(before.project, commands) });
        if (!done.ok) {
          const { index, op, code, path, hint } = done.error;
          throw new ToolError(422, code, index < 0 ? 'commands' : `commands[${index}]${path ? `.${path}` : ''}`, hint, { index, op });
        }
        let revision = before.revision;
        if (!dryRun) {
          snapshotProject(root, before.id, 'agent'); // restore point before an agent edit; never throws
          try { revision = store.write(before.id, before.revision + 1, done.project).revision; } catch (e) { throw asToolError(e, 'commands'); }
        }
        return {
          project_id: before.id, revision, dry_run: dryRun, saved: !dryRun, summary: done.summary, created: done.created,
          duration_ms_before: durationOf(before.project), duration_ms_after: durationOf(done.project),
          counts_before: counts(before.project), counts_after: counts(done.project),
        };
      },
    },
    {
      name: 'render', title: '내보내기 시작', readOnly: false, destructive: false,
      description: 'Queue an MP4 export of the saved project (drafts and originals alike) and return a render id at once. Poll render_status until status is ready or failed. Rendering never changes the project.',
      inputSchema: object({ project_id: projectId }, ['project_id']),
      handler: async (a) => {
        const f = open(a.project_id);
        const r = await self('POST', '/editor/renders', f.project);
        if (r.status !== 202 || !plain(r.json) || typeof r.json.id !== 'string') throw routeFailure(r, 'project_id');
        return { render_id: r.json.id, status: r.json.status, progress: r.json.progress, project_id: f.id, revision: f.revision };
      },
    },
    {
      name: 'render_status', title: '내보내기 상태', readOnly: true, destructive: false,
      description: 'Read the state of an export: queued, rendering (progress 0..100), ready (with video_url and srt_url paths under the web /api base) or failed (with error).',
      inputSchema: object({ render_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Render id returned by render.' } }, ['render_id']),
      handler: async (a) => {
        const r = await self('GET', `/editor/renders/${encodeURIComponent(String(a.render_id))}`);
        if (r.status !== 200 || !plain(r.json)) throw routeFailure(r, 'render_id');
        const j = r.json;
        return { render_id: j.id, status: j.status, progress: j.progress, ...(j.videoUrl ? { video_url: j.videoUrl } : {}), ...(j.srtUrl ? { srt_url: j.srtUrl } : {}), ...(j.error ? { error: j.error } : {}) };
      },
    },
    ...libraryTools(root, services.driveHome ? { home: services.driveHome } : {}).map((t): EditorTool => ({ ...t, inputSchema: t.inputSchema as JsonSchema, handler: t.handler as EditorTool['handler'] })),
    ...shortsTools(root, services).map((t): EditorTool => ({ ...t, handler: async (a, ctx) => { try { return await t.handler(a, ctx); } catch (e) { throw asToolError(e, e instanceof HttpError && e.code === 'not_found' ? 'project_id' : ''); } } })),
    ...[...thumbnailTools(root), ...recommendTools(root, services)].map((t): EditorTool => ({ ...t, handler: async (a) => { try { return await t.handler(a); } catch (e) { throw asToolError(e, e instanceof HttpError && e.code === 'not_found' ? 'project_id' : ''); } } })),
    ...versionTools(root).map((t): EditorTool => {
      const fail = (e: unknown) => asToolError(e, e instanceof HttpError && e.code === 'not_found' ? 'project_id' : e instanceof HttpError && e.code === 'version_not_found' ? 'version_id' : e instanceof HttpError && e.code === 'project_conflict' ? 'expected_revision' : '');
      if (t.name !== 'restore_version')
        return { ...t, inputSchema: t.inputSchema as JsonSchema, handler: (a) => { try { return t.handler(a); } catch (e) { throw fail(e); } } };
      // Restoring rewrites the project like apply_commands does, so it follows the same draft rule.
      const schema = t.inputSchema as JsonSchema & { properties: Record<string, JsonSchema> };
      return {
        ...t,
        description: `${t.description} Only drafts made by create_draft are accepted unless allow_original is true.`,
        inputSchema: { ...schema, properties: { ...schema.properties, allow_original: { type: 'boolean', description: 'true = allow restoring a project that is not a draft. Default false; prefer create_draft.' } } },
        handler: (a) => {
          const before = open(a.project_id);
          if (!draftOf(before.id) && a.allow_original !== true)
            throw new ToolError(403, 'original_protected', 'project_id', `project ${before.id} is an original, not a draft; restore inside a draft (create_draft {"project_id":"${before.id}"}) or pass allow_original: true to restore the original on purpose`);
          const { allow_original: _allow, ...rest } = a;
          try { return t.handler(rest); } catch (e) { throw fail(e); }
        },
      };
    }),
    ...searchTools(root).map((t): EditorTool => ({ ...t, inputSchema: t.inputSchema as JsonSchema, handler: (a) => { try { return t.handler(a); } catch (e) { throw asToolError(e, e instanceof HttpError && e.code === 'not_found' ? 'project_id' : 'query'); } } })),
    ...glossaryTools(root).map((t): EditorTool => ({ ...t, inputSchema: t.inputSchema as JsonSchema, handler: async (a) => { try { return await t.handler(a); } catch (e) { throw asToolError(e, e instanceof HttpError && e.code === 'not_found' ? 'project_id' : ''); } } })),
    ...crewCommandTools(root).map((t): EditorTool => ({ ...t, inputSchema: t.inputSchema as JsonSchema, handler: async (x) => { try { return await t.handler(x); } catch (e) { throw asToolError(e, e instanceof HttpError && e.status === 404 ? 'id' : ''); } } })),
    ...placementTools(root).map((t): EditorTool => ({ ...t, inputSchema: t.inputSchema as JsonSchema, handler: async (a) => { try { return await t.handler(a); } catch (e) { throw asToolError(e, e instanceof HttpError && e.code === 'not_found' ? 'project_id' : e instanceof HttpError && e.code === 'unknown_graphic' ? 'ids' : ''); } } })),
    ...editLintTools(open, root).map((t): EditorTool => ({ ...t, inputSchema: t.inputSchema as JsonSchema })),
    ...standalonePlanTools({open,writeNewDraft,crew:async id=>{
      const r=await self('GET', '/editor/crew/jobs/'+encodeURIComponent(id));
      if(r.status!==200)throw new ToolError(404,'unknown_crew_job','crew_job_id','Use a ready crew job on this server before it expires.'); return r.json;
    }}),
    ...audioQualityTools({ root, open }),
    ...cutTools({ root, open, assist: (body) => self('POST', '/editor/assist', body), analyzeSilence: services.analyzeSilence, lengths }),
    ...trackTools({ root, open, fail: (status, code, path, hint) => new ToolError(status, code, path, hint) }),
    ...skillTools(() => skills),
  ];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const toolset: EditorToolset = {
    tools,
    list: () => tools.map(({ handler: _handler, ...rest }) => rest),
    call: async (name, args, ctx) => {
      const tool = byName.get(name);
      if (!tool) throw new ToolError(404, 'unknown_tool', 'name', `tool must be one of: ${tools.map((t) => t.name).join(', ')}`);
      try {
        check(tool.inputSchema, args ?? {}, '');
        return await tool.handler((args ?? {}) as Record<string, unknown>, ctx);
      } catch (e) {
        const failure = asToolError(e);
        if (failure.status >= 500) app.log.error({ tool: name, code: failure.failure.code }, 'Cutroom 도구 실행 실패');
        throw failure;
      }
    },
    get skills() { return skills; },
  };
  const skills = createSkillRunner({ call: toolset.call, check: (schema, value) => check(schema, value, 'args'), projectExists: (id) => { open(id); } });
  return toolset;
}

/** REST + MCP surfaces over one toolset. Loopback only: the server's local guard applies to both. */
export function registerEditorTools(app: FastifyInstance, root: string, services: ToolServices = defaults): EditorToolset {
  const toolset = createEditorTools(app, root, services);
  app.get('/editor/tools', async (_q, r) => r.header('Cache-Control', 'no-store').send({ tools: toolset.list() }));
  app.post<{ Params: { name: string } }>('/editor/tools/:name', { bodyLimit: 1_048_576 }, async (q, r) => {
    r.header('Cache-Control', 'no-store');
    try { return await toolset.call(q.params.name, q.body ?? {}); }
    catch (e) {
      const failure = e as ToolError;
      return r.code(failure.status).send({ error: failure.failure });
    }
  });
  registerSkillRoutes(app, toolset.skills);
  registerEditorMcp(app, toolset);
  return toolset;
}
