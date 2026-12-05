/** Tool quality checker: ONE place that scores every tool in the editor registry (tools.ts) on four groups.
 *   contract   name, title, description, input schema, readOnly/destructive flags (static) + a byte-hash proof for readOnly
 *   behaviour  smoke calls on a synthetic FFmpeg project in a temp data root: valid call, invalid calls, result shape, latency
 *   safety     publish / upload / provider-model / delete tools are not exposed to the agent identity; no secrets in results
 *   coverage   every tool is named by a test file and a doc page; every skill step names an existing tool
 * It runs in-process: no server, no port, no network, no model, no upload, nothing outside the temp data root it creates.
 * Entry points: `pnpm theia tools check` (tool-check-cli.ts) and apps/server/test/tool-check.test.ts.
 * Rules live in this file; docs/tool-quality.md explains them and how to make a new tool pass. */
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JsonSchema } from '../../../../contracts/editor-commands.ts';
import { COMMAND_ERROR_CODES } from '../../../../contracts/editor-commands.ts';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { refuseNonLocal } from '../local-guard.ts';
import { registerEditorMedia } from './media.ts';
import { registerEditorProjects } from './projects.ts';
import { registerEditorRender } from './render.ts';
import { SKILLS } from './skills.ts';
import { createEditorTools, ToolError, type EditorTool, type EditorToolset } from './tools.ts';

export type Level = 'fail' | 'warn';
export type Group = 'contract' | 'behaviour' | 'safety' | 'coverage';
export interface Finding { id: string; level: Level; message: string; group: Group; allowed?: string }
export type GroupStatus = 'pass' | 'warn' | 'fail' | 'skipped';
export interface ToolScore {
  name: string; status: GroupStatus;
  groups: Record<Group, { status: GroupStatus; skipped?: string }>;
  findings: Finding[]; p50_ms: number | null; budget_ms: number; result_bytes: number | null;
}
export interface AllowEntry { tool: string; check: string; reason: string }
export interface Report {
  generated_at: string; ffmpeg: boolean; skip_models: boolean;
  summary: { tools: number; pass: number; warn: number; fail: number; skipped_groups: number; findings_fail: number; findings_warn: number; allowed: number };
  tools: ToolScore[]; registry: Finding[]; skills: Finding[]; stale_allowlist: AllowEntry[];
}

export const here = fileURLToPath(new URL('.', import.meta.url));
export const REPO_ROOT = resolve(here, '../../../..');
export const ALLOWLIST_FILE = join(here, 'tool-check.allowlist.json');

// ---- Policy tables (the numbers a tool is judged against) --------------------------------------------------------
export const DESCRIPTION_WARN_CHARS = 900;
export const DESCRIPTION_FAIL_CHARS = 1500;
export const DEFAULT_LATENCY_BUDGET_MS = 2000;
/** Tools allowed to take longer than 2 s on the small synthetic project (FFmpeg decode, image rendering, a queued job). */
export const SLOW_TOOLS: Record<string, number> = {
  analyze_silence: 4000, analyze_loudness: 4000, analyze_audio_quality: 5000, compare_audio: 5000,
  suggest_shorts: 5000, recommend_shorts: 5000, create_shorts: 8000, create_short: 4000,
  make_thumbnail: 5000, thumbnail_candidates: 8000, recommend_thumbnails: 10000,
  plan_silence_cut: 5000, plan_captions: 15000, plan_cuts_external: 15000, enhance_audio: 30000,
  render: 4000, run_skill: 15000, plan_glossary_graphics: 5000, review_edit: 8000, search_moments: 4000,
};
export const RESULT_BYTES_BUDGET = 256 * 1024;
export const RESULT_BYTES_OVERRIDE: Record<string, number> = { get_project: 1024 * 1024, list_commands: 1024 * 1024, crew_capabilities: 512 * 1024, search_icons: 512 * 1024 };
export const VERBS = new Set(['list', 'get', 'analyze', 'create', 'apply', 'render', 'move', 'copy', 'suggest', 'make', 'thumbnail', 'recommend', 'use', 'save', 'restore', 'search', 'plan', 'route', 'delete', 'run', 'review', 'preview', 'compare', 'enhance', 'skill', 'crew', 'set', 'add', 'check', 'find', 'read', 'measure', 'export', 'import', 'remove', 'update', 'detect', 'place', 'trim', 'split', 'merge', 'resolve', 'validate']);
/** Tools whose smoke call needs a speech / audio model; `--skip-models` (CI) reports them as skipped without calling them. */
export const MODEL_TOOLS = new Set(['plan_captions', 'plan_cuts_external', 'enhance_audio']);
/** ToolError codes that mean "this machine lacks an optional dependency": reported as skipped, not failed. */
export const SKIP_CODES: Record<string, string> = {
  asr_unavailable: 'no local speech model installed', assist_unavailable: 'no local speech model installed (caption route unavailable)', engine_missing: 'auto-editor is not installed',
  audio_runtime_missing: 'mlx-audio (DeepFilterNet) is not installed', editor_drive_missing: 'no Google Drive for desktop mount (the check uses an empty home)',
  ffmpeg_missing: 'FFmpeg is not installed',
};
/** Modules a tool module must not import: publishing, provider-model calls and the owner dialog are not agent surface. */
export const FORBIDDEN_IMPORTS = ['publish.ts', 'public-publish.ts', 'publish-channel.ts', 'publish-journal.ts', 'thumbnail-publish.ts', 'director-provider.ts', 'director-omo.ts', 'owner-confirm.ts', 'antigravity-handoff.ts', 'connections.ts'];
const SECRET_PATTERNS: [string, RegExp][] = [
  ['OpenAI-style key', /\bsk-[A-Za-z0-9_-]{20,}/], ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/], ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{30,}/], ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/], ['bearer token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/], ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['key=value secret', /\b(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{16,}/i],
];

const add = (list: Finding[], group: Group, id: string, level: Level, message: string) => { list.push({ group, id, level, message }); };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const typesOf = (s: JsonSchema): string[] => (Array.isArray(s.type) ? (s.type as string[]) : typeof s.type === 'string' ? [s.type] : []);

// ---- contract (pure: takes a tool definition, so tests can feed it bad ones) ----------------------------------------
export function checkContract(tool: Pick<EditorTool, 'name' | 'title' | 'description' | 'inputSchema' | 'readOnly' | 'destructive'>): Finding[] {
  const f: Finding[] = [];
  const c = (id: string, level: Level, message: string) => add(f, 'contract', `contract.${id}`, level, message);
  const { name } = tool;
  // name
  if (!/^[a-z][a-z0-9]*(_[a-z][a-z0-9]*)+$/.test(name)) c('name_verb_noun', 'fail', `name "${name}" must be snake_case verb_noun (two or more words, e.g. list_projects)`);
  else if (!VERBS.has(name.split('_')[0]!)) c('name_verb', 'warn', `name "${name}" does not start with a known verb (${[...VERBS].slice(0, 8).join(', ')}, ...); add the verb to VERBS in tool-check.ts if it is right`);
  // title
  if (typeof tool.title !== 'string' || !tool.title.trim()) c('title', 'fail', 'title is missing (short Korean label)');
  else if (tool.title.length > 40) c('title', 'warn', `title is ${tool.title.length} characters; keep it under 40`);
  // description
  const d = tool.description ?? '';
  if (!d.trim()) c('description', 'fail', 'description is missing');
  else {
    if (d.length > DESCRIPTION_FAIL_CHARS) c('description_length', 'fail', `description is ${d.length} characters (budget ${DESCRIPTION_FAIL_CHARS}); move detail to docs`);
    else if (d.length > DESCRIPTION_WARN_CHARS) c('description_length', 'warn', `description is ${d.length} characters (target <= ${DESCRIPTION_WARN_CHARS})`);
    if (d.length < 40) c('description_content', 'warn', `description is only ${d.length} characters; say what it returns and whether it changes anything`);
    if (!/^(List|Read|Measure|Compare|Search|Route|Resolve|Validate|Plan|Find)\b|\b(return|returns|returned|result|results|gives|giving|reports?|summary|candidates|ranges)\b/i.test(d))
      c('description_returns', 'warn', 'description does not say what the tool returns');
    const effect = tool.readOnly
      ? /\b(nothing|never|no (write|save|model)|writes? nothing|does not|not (save|change|touch|edit)|read|list|measure|compare|plan|search|validate|analy[sz]e|resolve|preview|check|find|route)/i
      : /\b(save|saves|create|creates|write|writes|copy|copies|queue|queues|move|moves|restore|restores|delete|deletes|apply|applies|make|makes|store|stores|render|set|replace|keep|enhance|register|run|runs|start|starts|use|marks?|put)/i;
    if (!effect.test(d)) c('description_effect', 'warn', tool.readOnly ? 'description does not say it changes nothing' : 'description does not say what it changes or creates');
  }
  // schema
  const s = tool.inputSchema as JsonSchema | undefined;
  if (!isObj(s) || s.type !== 'object') { c('schema_object', 'fail', 'inputSchema must be {type: "object"}'); return f; }
  if (s.additionalProperties !== false) c('schema_additional', 'fail', 'inputSchema.additionalProperties must be false so unknown keys are rejected');
  const props = isObj(s.properties) ? (s.properties as Record<string, JsonSchema>) : {};
  for (const r of (s.required ?? []) as string[]) if (!Object.hasOwn(props, r)) c('schema_required', 'fail', `required key "${r}" is not a property`);
  const toolText = d;
  const walk = (key: string, p: JsonSchema, depth: number, parent: string) => {
    const where = parent ? `${parent}.${key}` : key;
    const types = typesOf(p);
    const hasShape = types.length > 0 || Array.isArray(p.enum) || p.const !== undefined || Array.isArray(p.anyOf) || Array.isArray(p.oneOf);
    if (!hasShape) c('property_type', 'fail', `property ${where} has no type`);
    if (!(typeof p.description === 'string' && p.description.trim())) c('property_description', depth === 0 ? 'fail' : 'warn', `property ${where} has no description`);
    const desc = typeof p.description === 'string' ? p.description : '';
    if (types.includes('integer') || types.includes('number')) {
      const lo = typeof p.minimum === 'number', hi = typeof p.maximum === 'number';
      if (!lo && !hi) c('numeric_bounds', 'fail', `numeric property ${where} has no minimum or maximum`);
      else if (!lo || !hi) c('numeric_bounds', 'warn', `numeric property ${where} has only a ${lo ? 'minimum' : 'maximum'}; give both`);
      const unit = /_ms$/.test(key) ? [/\bms\b|millisecond/i, 'ms'] as const : /_db$/.test(key) ? [/\bdB/i, 'dB'] as const : /lufs/i.test(key) ? [/LUFS/, 'LUFS'] as const : /_hz$/.test(key) ? [/\bHz\b/i, 'Hz'] as const : null;
      if (unit && !unit[0].test(`${desc} ${toolText}`)) c('units', 'warn', `property ${where} is in ${unit[1]} but neither its description nor the tool description says so`);
    }
    if (types.includes('string') && /(^id$|_id$)/.test(key) && p.maxLength === undefined && p.pattern === undefined && !Array.isArray(p.enum))
      c('id_limits', 'fail', `id property ${where} needs maxLength or pattern`);
    if (types.includes('string') && !/(^id$|_id$)/.test(key) && p.maxLength === undefined && p.pattern === undefined && !Array.isArray(p.enum) && p.format === undefined)
      c('string_limits', 'warn', `string property ${where} has no maxLength`);
    if (types.includes('array')) {
      if (p.maxItems === undefined) c('array_limits', 'warn', `array property ${where} has no maxItems`);
      const items = p.items as JsonSchema | undefined;
      if (isObj(items)) {
        if (/(^id$|_ids?$)/.test(key) && typesOf(items).includes('string') && items.maxLength === undefined && items.pattern === undefined) c('id_limits', 'fail', `ids in ${where} need maxLength or pattern`);
        if (typesOf(items).includes('object') && isObj(items.properties)) walkObject(items, depth + 1, `${where}[]`);
      }
    }
    if (types.includes('object')) {
      if (isObj(p.properties)) walkObject(p, depth + 1, where);
      else c('free_form_object', 'warn', `property ${where} is a free-form object (no properties); describe its shape or validate it in the handler`);
    }
  };
  const walkObject = (o: JsonSchema, depth: number, parent: string) => {
    if (depth > 0 && o.additionalProperties !== false) c('schema_additional', 'warn', `nested object ${parent} should set additionalProperties false`);
    for (const [k, v] of Object.entries((o.properties ?? {}) as Record<string, JsonSchema>)) walk(k, v, depth, parent);
  };
  for (const [k, v] of Object.entries(props)) walk(k, v, 0, '');
  // flags (static half; the byte-hash half runs in the smoke pass)
  if (tool.readOnly && tool.destructive) c('flags', 'fail', 'readOnly and destructive cannot both be true');
  if (!tool.readOnly && /^(delete|remove|restore|overwrite|reset|purge)_/.test(name) && !tool.destructive) c('flags', 'warn', `${name} sounds destructive but destructive is false`);
  if (tool.readOnly && /^(create|save|move|copy|make|enhance|use|restore|delete|remove|apply|run|write|set|add)_/.test(name)) c('flags', 'warn', `${name} sounds like a write but readOnly is true`);
  return f;
}

// ---- hashing -----------------------------------------------------------------------------------------------------
export function hashTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(relative(root, p), createHash('sha256').update(readFileSync(p)).digest('hex'));
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}
export function diffTree(a: Map<string, string>, b: Map<string, string>) {
  const added = [...b.keys()].filter((k) => !a.has(k)), removed = [...a.keys()].filter((k) => !b.has(k));
  const changed = [...a.keys()].filter((k) => b.has(k) && b.get(k) !== a.get(k));
  return { added, removed, changed };
}

// ---- synthetic project -------------------------------------------------------------------------------------------
export const ffmpegAvailable = (): boolean => spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { maxBuffer: 64_000_000 });
type Args = Record<string, unknown>;
class RenderQueueTimeout extends Error {}
interface Env {
  root: string; call: (name: string, args?: Args) => Promise<Record<string, unknown>>;
  projectId: string; assetId: string; audioId: string;
  draft: () => Promise<{ id: string; rev: number }>;
  renderId: () => Promise<string>;
  waitRender: () => Promise<void>;
}
type Recipe = (e: Env) => Promise<Args | { skip: string }>;
const cut = [{ op: 'ripple_delete', start_ms: 3000, end_ms: 3500 }]; // outside both captions
let seq = 0; const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${++seq}`;
const P = (e: Env, extra: Args = {}) => ({ project_id: e.projectId, ...extra });
const RECIPES: Record<string, Recipe> = {
  list_projects: async () => ({}), list_media: async () => ({}), list_folders: async () => ({}), list_short_templates: async () => ({}),
  crew_capabilities: async () => ({}), list_crew_presets: async () => ({}), list_skills: async () => ({}),
  list_tracks: async (e) => P(e),
  get_project: async (e) => P(e), get_captions: async (e) => P(e), analyze_silence: async (e) => P(e), analyze_loudness: async (e) => P(e),
  list_commands: async () => ({ domain: 'cut' }),
  create_draft: async (e) => P(e),
  apply_commands: async (e) => { const d = await e.draft(); return { project_id: d.id, expected_revision: d.rev, commands: cut }; },
  render: async (e) => P(e),
  render_status: async (e) => ({ render_id: await e.renderId() }),
  move_media: async (e) => ({ asset_ids: [e.assetId], folder: 'tool-check' }),
  copy_to_drive: async (e) => P(e),
  suggest_shorts: async (e) => P(e, { count: 2 }),
  create_short: async (e) => P(e, { start_ms: 1000, end_ms: 7000 }),
  create_shorts: async (e) => P(e, { count: 1, min_ms: 5000, max_ms: 9000 }),
  make_thumbnail: async (e) => P(e, { time_ms: 1000, title: 'Check' }),
  thumbnail_candidates: async (e) => P(e, { title: 'Check', count: 1 }),
  recommend_shorts: async (e) => P(e), recommend_thumbnails: async (e) => P(e),
  use_thumbnail: async (e) => P(e, { thumbnail_id: null }),
  list_versions: async (e) => P(e), save_version: async (e) => P(e, { label: 'tool-check' }),
  restore_version: async (e) => {
    const d = await e.draft(); const v = await e.call('save_version', { project_id: d.id, label: 'tool-check' });
    const id = String((v.version as Args | undefined)?.version_id ?? '');
    return { project_id: d.id, version_id: id, expected_revision: d.rev };
  },
  search_moments: async (e) => ({ query: 'test', scope: 'project', project_id: e.projectId }),
  plan_glossary_graphics: async (e) => P(e), search_icons: async () => ({ query: 'cat' }),
  route_crew_prompt: async () => ({ prompt: 'cut the silences' }),
  save_crew_preset: async () => ({ name: uniq('tool-check'), prompt: 'cut the silences' }),
  apply_crew_preset: async (e) => { const r = await e.call('save_crew_preset', { name: uniq('tool-check'), prompt: 'cut the silences' }); return { id: String(((r.preset ?? r) as Args).id) }; },
  delete_crew_preset: async (e) => { const r = await e.call('save_crew_preset', { name: uniq('tool-check-del'), prompt: 'cut the silences' }); return { id: String(((r.preset ?? r) as Args).id) }; },
  run_crew_command: async () => ({ command: { kind: 'list_presets' }, dry_run: true }),
  plan_graphic_placement: async (e) => P(e), review_edit: async (e) => P(e),
  preview_edit_plan: async (e) => ({ project_id: e.projectId, expected_revision: 1, commands: cut }),
  save_edit_plan: async (e) => { const r = await e.call('preview_edit_plan', { project_id: e.projectId, expected_revision: 1, commands: cut }); const plan = r.plan as Args; return { plan, consent: true, confirm_plan_id: plan.plan_id }; },
  analyze_audio_quality: async (e) => P(e),
  compare_audio: async (e) => ({ a: { asset_id: e.audioId }, b: { asset_id: e.audioId } }),
  enhance_audio: async (e) => ({ asset_id: e.assetId }),
  plan_silence_cut: async (e) => P(e), plan_captions: async (e) => P(e),
  plan_cuts_external: async (e) => P(e, { engine: 'auto-editor' }),
  run_skill: async (e) => ({ skill: 'audio-check', project_id: e.projectId, wait: true }),
  skill_status: async (e) => { const r = await e.call('run_skill', { skill: 'audio-check', project_id: e.projectId, wait: true }); return { run_id: String(r.run_id ?? r.id) }; },
};

async function buildEnv(root: string, home: string): Promise<{ env: Env; toolset: EditorToolset; close: () => Promise<void> }> {
  const app = Fastify();
  registerEditorMedia(app, root); const renderIdle = registerEditorRender(app, root); registerEditorProjects(app, root);
  const toolset = createEditorTools(app, root, { analyzeLoudness: (await import('./analysis.ts')).analyzeLoudness, analyzeSilence: (await import('./analysis.ts')).analyzeSilence, driveHome: home });
  await app.ready();
  const media = join(root, '_synthetic'); mkdirSync(media, { recursive: true });
  const importFile = async (file: string, name: string) => {
    const up = await app.inject({ method: 'POST', url: `/editor/assets?name=${name}`, headers: { 'content-type': 'application/octet-stream' }, payload: readFileSync(file) });
    if (up.statusCode !== 201) throw new Error(`synthetic import failed: ${up.statusCode} ${up.body.slice(0, 200)}`);
    return up.json<{ id: string }>().id;
  };
  // 12 s, 320x180, tone with a 1 s pause every 4 s (so silence analysis has something to find), stereo AAC.
  ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=12', '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*220*t)*lt(mod(t\\,4)\\,3)|0.3*sin(2*PI*220*t)*lt(mod(t\\,4)\\,3):s=48000:d=12:c=stereo', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-c:a', 'aac', join(media, 'tc.mp4'));
  ff('-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*330*t)|0.3*sin(2*PI*330*t):s=48000:d=4:c=stereo', '-c:a', 'pcm_s16le', join(media, 'tc.wav'));
  const assetId = await importFile(join(media, 'tc.mp4'), 'tc.mp4');
  const audioId = await importFile(join(media, 'tc.wav'), 'tc.wav');
  rmSync(media, { recursive: true, force: true });
  const project: EditorProject = {
    version: 1, title: 'tool-check', aspect: '16:9', muted: false,
    clips: [{ id: 'c1', assetId, inMs: 0, outMs: 6000 }, { id: 'c2', assetId, inMs: 6000, outMs: 12000 }],
    captions: [{ id: 'k1', clipId: 'c1', startMs: 500, endMs: 2500, text: 'Hello from the check' }, { id: 'k2', clipId: 'c2', startMs: 6500, endMs: 8500, text: 'Second caption' }],
  };
  const made = await app.inject({ method: 'POST', url: '/editor/projects', payload: { project } });
  if (made.statusCode >= 300) throw new Error(`synthetic project failed: ${made.statusCode} ${made.body.slice(0, 200)}`);
  const projectId = made.json<{ id: string }>().id;
  const call = async (name: string, args: Args = {}) => toolset.call(name, args);
  const waitRender = () => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RenderQueueTimeout('tool-check render queue did not settle within 30 s')), 30_000);
    renderIdle().then(resolve, reject).finally(() => clearTimeout(timer));
  });
  let cached: string | undefined;
  const env: Env = {
    root, call, projectId, assetId, audioId, waitRender,
    draft: async () => { const d = await call('create_draft', { project_id: projectId }); return { id: String(d.project_id), rev: Number(d.revision) }; },
    renderId: async () => { if (!cached) { const r = await call('render', { project_id: projectId }); cached = String(r.render_id); await waitRender(); } return cached; },
  };
  return { env, toolset, close: () => app.close() };
}

// ---- smoke -------------------------------------------------------------------------------------------------------
function documentedCodes(): Set<string> {
  const out = new Set<string>([...COMMAND_ERROR_CODES, 'stale_revision', 'original_protected', 'unknown_project', 'invalid_arguments', 'unknown_tool', 'internal']);
  const docs = join(REPO_ROOT, 'docs');
  const files: string[] = [];
  const walk = (d: string) => { if (!existsSync(d)) return; for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.md')) files.push(p); } };
  walk(docs);
  for (const f of files) for (const m of readFileSync(f, 'utf8').matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) out.add(m[1]!);
  return out;
}
const wrongValue = (s: JsonSchema): unknown => {
  const t = typesOf(s);
  if (Array.isArray(s.enum)) return 123456;
  if (t.includes('string') || t.includes('null')) return 12345;
  if (t.includes('integer') || t.includes('number')) return 'not-a-number';
  if (t.includes('boolean')) return 'yes';
  if (t.includes('array')) return 'not-an-array';
  return 'not-an-object';
};
const ID_KEYS = ['project_id', 'render_id', 'run_id', 'version_id', 'asset_id', 'id'];
const errorShape = (e: unknown): { status: number; code: string; path: string; hint: string } | { notToolError: string } => {
  if (!(e instanceof ToolError)) return { notToolError: e instanceof Error ? `${e.name}: ${e.message.slice(0, 120)}` : String(e) };
  const f = e.failure; return { status: e.status, code: String(f.code ?? ''), path: String(f.path ?? ''), hint: String(f.hint ?? '') };
};
const p50 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

interface SmokeOut { findings: Finding[]; skipped?: string; p50: number | null; bytes: number | null; hashIssue: Finding[]; secretText: string }
type Wrapped = EditorTool & { handlerCall: (a: Args) => Promise<Record<string, unknown>> };
async function smokeTool(tool: Wrapped, env: Env, codes: Set<string>, opts: { skipModels: boolean }): Promise<SmokeOut> {
  const f: Finding[] = []; const hashIssue: Finding[] = [];
  const b = (id: string, level: Level, m: string) => add(f, 'behaviour', `behaviour.${id}`, level, m);
  const out: SmokeOut = { findings: f, p50: null, bytes: null, hashIssue, secretText: '' };
  if (opts.skipModels && MODEL_TOOLS.has(tool.name)) { out.skipped = 'model-dependent tool (--skip-models)'; return out; }
  const recipe = RECIPES[tool.name];
  if (!recipe) { b('no_recipe', 'warn', `no smoke recipe for ${tool.name}: add one to RECIPES in tool-check.ts`); out.skipped = 'no smoke recipe'; return out; }
  const schema = tool.inputSchema as JsonSchema;
  const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
  // valid minimal call, 3 runs
  let first: Record<string, unknown> | undefined; let firstArgs: Args = {};
  const times: number[] = [];
  const touched = new Set<string>(), rewritten = new Set<string>();
  for (let run = 0; run < 3; run++) {
    const prep = await recipe(env).catch((e) => {
      if (e instanceof RenderQueueTimeout) throw e; // never start another probe on a busy root
      return { skip: `recipe setup failed: ${e instanceof ToolError ? e.failure.code : e instanceof Error ? e.message.slice(0, 80) : String(e)}` };
    });
    if ('skip' in prep && typeof prep.skip === 'string') { out.skipped = prep.skip; return out; }
    const args = prep as Args; if (run === 0) firstArgs = args;
    const before = hashTree(env.root);
    const t0 = performance.now();
    try {
      const r = await tool.handlerCall(args);
      times.push(performance.now() - t0);
      if (run === 0) first = r;
    } catch (e) {
      const s = errorShape(e);
      if ('notToolError' in s) { b('valid_call', 'fail', `valid call threw a non-ToolError: ${s.notToolError}`); return out; }
      if (SKIP_CODES[s.code]) { out.skipped = SKIP_CODES[s.code]!; return out; }
      if (s.status >= 500) b('valid_call', 'fail', `valid call failed with HTTP ${s.status} ${s.code}: ${s.hint}`);
      else if (codes.has(s.code)) b('valid_call', 'warn', `valid minimal call was refused with documented code ${s.code} (${s.hint.slice(0, 100)}); fix the smoke recipe or the tool`);
      else b('valid_call', 'fail', `valid call failed with undocumented code ${s.code}: ${s.hint.slice(0, 100)}`);
      return out;
    } finally { if (tool.name === 'render') await env.waitRender(); }
    const d = diffTree(before, hashTree(env.root));
    for (const k of [...d.added, ...d.changed, ...d.removed]) touched.add(k);
    for (const k of [...d.changed, ...d.removed]) if (/^projects\/[^/]+\.json$/.test(k)) rewritten.add(k);
  }
  const changedProjects = [...rewritten];
  if (tool.readOnly) {
    const touched2 = [...touched];
    if (touched2.length) add(hashIssue, 'contract', 'contract.readonly_hash', 'fail', `flagged readOnly but the data root changed: ${touched2.slice(0, 4).join(', ')}${touched2.length > 4 ? ` (+${touched2.length - 4} more)` : ''}`);
  } else if (!tool.destructive && changedProjects.length) {
    add(hashIssue, 'contract', 'contract.destructive_hash', 'fail', `flagged destructive:false but it rewrote existing project file(s): ${changedProjects.slice(0, 3).join(', ')}`);
  }
  out.p50 = Math.round(p50(times));
  const text = JSON.stringify(first);
  out.bytes = Buffer.byteLength(text); out.secretText = text;
  const budgetBytes = RESULT_BYTES_OVERRIDE[tool.name] ?? RESULT_BYTES_BUDGET;
  if (first === undefined || !isObj(first)) b('result_json', 'fail', 'result is not a JSON object');
  if (out.bytes > budgetBytes) b('result_size', 'fail', `result is ${out.bytes} bytes (budget ${budgetBytes})`);
  const leak = [env.root, homedir(), '/Users/', '/private/var/', '/var/folders/'].find((p) => p && text.includes(p));
  if (leak) b('absolute_path', 'fail', `result contains an absolute path (${leak.slice(0, 40)}...)`);
  const budget = SLOW_TOOLS[tool.name] ?? DEFAULT_LATENCY_BUDGET_MS;
  if (out.p50 > budget * 5) b('latency', 'fail', `p50 ${out.p50} ms is over 5x the ${budget} ms budget`);
  else if (out.p50 > budget) b('latency', 'warn', `p50 ${out.p50} ms is over the ${budget} ms budget (SLOW_TOOLS in tool-check.ts)`);
  // invalid calls
  const expect4xx = (label: string, e: unknown, pathIs?: string) => {
    const s = errorShape(e);
    if ('notToolError' in s) return b(`invalid_${label}`, 'fail', `${label}: threw a non-ToolError: ${s.notToolError}`);
    if (s.status < 400 || s.status >= 500) return b(`invalid_${label}`, 'fail', `${label}: expected HTTP 4xx, got ${s.status} ${s.code}`);
    const missing = (['code', 'path', 'hint'] as const).filter((k) => !s[k]);
    if (missing.length) return b(`invalid_${label}`, 'fail', `${label}: error lacks ${missing.join(', ')} (got ${JSON.stringify(s).slice(0, 120)})`);
    if (pathIs && s.path !== pathIs) b(`invalid_${label}`, 'warn', `${label}: error path is "${s.path}", expected "${pathIs}"`);
    if (s.hint.length < 8) b(`invalid_${label}`, 'warn', `${label}: hint "${s.hint}" is too short to help`);
  };
  const attempt = async (label: string, args: Args, pathIs?: string) => {
    const pre = hashTree(env.root);
    try { await tool.handlerCall(args); b(`invalid_${label}`, 'fail', `${label}: the call was accepted but should be rejected`); }
    catch (e) { expect4xx(label, e, pathIs); }
    if (tool.name === 'render') await env.waitRender(); // even an erroneously accepted invalid call may enqueue
    const dd = diffTree(pre, hashTree(env.root));
    const wrote = [...dd.added, ...dd.changed, ...dd.removed];
    if (wrote.length) b(`invalid_${label}_writes`, 'fail', `${label}: a rejected call still wrote ${wrote.slice(0, 3).join(', ')}`);
  };
  const required = ((schema.required ?? []) as string[]).filter((k) => Object.hasOwn(firstArgs, k));
  if (required.length) { const k = required[0]!; const { [k]: _drop, ...rest } = firstArgs; await attempt('missing_required', rest, k); }
  const firstProp = required[0] ?? Object.keys(props).find((k) => k in firstArgs);
  if (firstProp && props[firstProp]) await attempt('wrong_type', { ...firstArgs, [firstProp]: wrongValue(props[firstProp]!) }, firstProp);
  await attempt('extra_property', { ...firstArgs, tool_check_unknown_key: 1 }, 'tool_check_unknown_key');
  const idKey = ID_KEYS.find((k) => k in props && k in firstArgs && typesOf(props[k]!).includes('string'));
  if (idKey) await attempt('unknown_id', { ...firstArgs, [idKey]: 'tool-check-missing-id' }, idKey);
  return out;
}

// ---- coverage ----------------------------------------------------------------------------------------------------
function readRepoFiles(): { tests: string; docs: string } {
  const tests: string[] = [], docs: string[] = [];
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.venv', '.turbo']);
  const walk = (dir: string) => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.isFile() || statSync(p).size > 2_000_000) continue;
      if (/tool-check|tool-quality/.test(e.name)) continue; // the checker and its page must not vouch for themselves
      if (/\.(test|spec)\.[tj]sx?$/.test(e.name) || /^test_.*\.py$/.test(e.name)) tests.push(readFileSync(p, 'utf8'));
      else if (e.name.endsWith('.md') && (relative(REPO_ROOT, p).startsWith('docs') || /^README/.test(e.name))) docs.push(readFileSync(p, 'utf8'));
    }
  };
  walk(REPO_ROOT);
  return { tests: tests.join('\n'), docs: docs.join('\n') };
}

function checkRegistry(toolset: EditorToolset): { registry: Finding[]; skills: Finding[] } {
  const registry: Finding[] = [], skills: Finding[] = [];
  const names = toolset.tools.map((t) => t.name);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  if (dup.length) add(registry, 'contract', 'registry.duplicate_names', 'fail', `duplicate tool names: ${[...new Set(dup)].join(', ')}`);
  // Guards: the agent identity may not reach publishing routes (local-guard.ts); a plain cross-site write is refused too.
  const req = (method: string, url: string, headers: Record<string, string>) => ({ method, url, headers: { host: '127.0.0.1:4317', ...headers }, socket: { localPort: 4317, localAddress: '127.0.0.1' } }) as unknown as Parameters<typeof refuseNonLocal>[0];
  const agent = { 'x-studio-client': 'agent' };
  for (const url of ['/editor/publish', '/editor/publish/start', '/editor/thumbnails/abc/publish']) {
    const r = refuseNonLocal(req('POST', url, agent));
    if (r?.code !== 'owner_only') add(registry, 'safety', 'safety.guard_owner_only', 'fail', `agent identity reached ${url} (guard answered ${r ? r.code : 'allowed'}); publishing must be owner-only`);
  }
  const ok = refuseNonLocal(req('POST', '/editor/tools/list_projects', agent));
  if (ok) add(registry, 'safety', 'safety.guard_tools_open', 'fail', `agent identity cannot call /editor/tools (${ok.code}); the documented tool path is broken`);
  const cross = refuseNonLocal(req('POST', '/editor/tools/list_projects', {}));
  if (cross?.code !== 'cross_origin') add(registry, 'safety', 'safety.guard_cross_origin', 'fail', 'a write with no client header or origin was not refused');
  // Tool modules must not import publishing / provider / owner-dialog modules.
  const src = readFileSync(join(here, 'tools.ts'), 'utf8');
  const mods = [...new Set([...src.matchAll(/from '\.\/([a-z0-9-]+\.ts)'/g)].map((m) => m[1]!))].filter((m) => m !== 'mcp.ts');
  for (const m of mods) {
    let text = ''; try { text = readFileSync(join(here, m), 'utf8'); } catch { continue; }
    for (const bad of FORBIDDEN_IMPORTS) if (new RegExp(`from ['"]\\./${bad.replace('.', '\\.')}['"]`).test(text) || new RegExp(`import\\(['"]\\./${bad.replace('.', '\\.')}['"]\\)`).test(text))
      add(registry, 'safety', `safety.forbidden_import:${m}:${bad}`, 'fail', `tool module ${m} imports ${bad}; publishing, provider models and the owner dialog must stay out of the agent tool surface`);
  }
  // Skills: every step names a registered tool.
  const known = new Set(names);
  for (const s of SKILLS) for (const [i, step] of s.steps.entries())
    if (!known.has(step.tool)) add(skills, 'coverage', `coverage.skill_step:${s.id}:${i + 1}`, 'fail', `skill "${s.id}" step ${i + 1} names tool "${step.tool}", which is not registered`);
  return { registry, skills };
}

// ---- main --------------------------------------------------------------------------------------------------------
export function loadAllowlist(file = ALLOWLIST_FILE): AllowEntry[] {
  if (!existsSync(file)) return [];
  const list = JSON.parse(readFileSync(file, 'utf8')) as AllowEntry[];
  for (const e of list) if (!e.tool || !e.check || !e.reason || e.reason.trim().length < 10) throw new Error(`allowlist entry needs tool, check and a reason: ${JSON.stringify(e)}`);
  return list;
}
const worst = (xs: Finding[]): GroupStatus => (xs.some((x) => x.level === 'fail' && !x.allowed) ? 'fail' : xs.some((x) => x.level === 'warn' && !x.allowed) ? 'warn' : 'pass');

export async function runToolCheck(opts: { tool?: string; skipModels?: boolean; allowlist?: AllowEntry[]; skipBehaviour?: boolean } = {}): Promise<Report> {
  const skipModels = opts.skipModels ?? process.env.THEIA_TOOLCHECK_SKIP_MODELS === '1';
  const allow = opts.allowlist ?? loadAllowlist();
  const hasFfmpeg = ffmpegAvailable();
  const root = mkdtempSync(join(tmpdir(), 'theia-toolcheck-')); const home = mkdtempSync(join(tmpdir(), 'theia-toolcheck-home-'));
  const built = hasFfmpeg && !opts.skipBehaviour ? await buildEnv(root, home) : null;
  // The registry is the same one the server serves; without FFmpeg only contract/safety/coverage can run.
  const fallbackApp = built ? null : Fastify();
  const toolset = built?.toolset ?? createEditorTools(fallbackApp!, root, undefined);
  try {
    const codes = documentedCodes();
    const repo = readRepoFiles();
    const reg = checkRegistry(toolset);
    const secretsInDefs = (t: EditorTool) => SECRET_PATTERNS.filter(([, re]) => re.test(`${t.description}\n${JSON.stringify(t.inputSchema)}`)).map(([n]) => n);
    const scores: ToolScore[] = [];
    const tools = toolset.tools.filter((t) => !opts.tool || t.name === opts.tool);
    if (opts.tool && !tools.length) throw new Error(`unknown tool "${opts.tool}"; registered: ${toolset.tools.map((t) => t.name).join(', ')}`);
    // smoke tools wrap handler so ToolError shape comes from the same path the server uses (validation + handler).
    for (const tool of tools) {
      const findings: Finding[] = [...checkContract(tool)];
      const skipped: Partial<Record<Group, string>> = {};
      let p = null as number | null, bytes = null as number | null;
      const wrapped: Wrapped = { ...tool, handlerCall: (a: Args) => toolset.call(tool.name, a) };
      if (built) {
        const s = await smokeTool(wrapped, built.env, codes, { skipModels });
        findings.push(...s.findings, ...s.hashIssue); p = s.p50; bytes = s.bytes;
        if (s.skipped) skipped.behaviour = s.skipped;
        for (const [n, re] of SECRET_PATTERNS) if (re.test(s.secretText)) add(findings, 'safety', 'safety.secret_in_result', 'fail', `result contains a ${n}-looking string`);
      } else skipped.behaviour = opts.skipBehaviour ? 'behaviour pass disabled' : 'FFmpeg not found';
      for (const n of secretsInDefs(tool)) add(findings, 'safety', 'safety.secret_in_definition', 'fail', `tool definition contains a ${n}-looking string`);
      // safety by name / flags
      if (/(publish|upload|youtube|post_to)/.test(tool.name)) add(findings, 'safety', 'safety.publish_tool', 'fail', `${tool.name} publishes or uploads; publishing is owner-only (local-guard.ts OWNER_ONLY) and must not be an agent tool`);
      if (/(^|_)(delete|remove|purge|wipe)(_|$)/.test(tool.name)) {
        if (!tool.destructive) add(findings, 'safety', 'safety.delete_flag', 'fail', 'a delete tool must be destructive: true');
        if (!('dry_run' in ((tool.inputSchema.properties ?? {}) as object)) && !/undo|restor|snapshot|version/i.test(tool.description)) add(findings, 'safety', 'safety.delete_undo', 'warn', 'a delete tool should offer dry_run or say how to undo');
      }
      if (/\b(provider|LLM|GPT|Claude|Gemini)\b/i.test(tool.description) && !/\b(no|never|not|without|cannot|nothing)\b[^.]*\b(provider|model|LLM)\b|\bprovider (proposed|never)/i.test(tool.description))
        add(findings, 'safety', 'safety.provider_mention', 'warn', 'description mentions a provider model without saying the tool never calls one');
      // coverage
      const q = `['"\`]${tool.name}['"\`]`;
      if (!new RegExp(q).test(repo.tests)) add(findings, 'coverage', 'coverage.test', 'fail', 'no test file names this tool (add a call in apps/server/test)');
      if (!new RegExp('`' + tool.name + '`').test(repo.docs)) add(findings, 'coverage', 'coverage.doc', 'fail', 'no doc page names this tool in backticks (add it to docs/cutroom-tools.md)');
      // allowlist
      for (const fnd of findings) {
        const hit = allow.find((a) => a.tool === tool.name && (a.check === fnd.id || fnd.id.startsWith(`${a.check}:`)));
        if (hit) fnd.allowed = hit.reason;
      }
      const groups = Object.fromEntries((['contract', 'behaviour', 'safety', 'coverage'] as Group[]).map((g) => {
        const gf = findings.filter((x) => x.group === g);
        const st: GroupStatus = g === 'behaviour' && skipped.behaviour && !gf.length ? 'skipped' : worst(gf);
        return [g, { status: st, ...(g === 'behaviour' && skipped.behaviour ? { skipped: skipped.behaviour } : {}) }];
      })) as ToolScore['groups'];
      scores.push({ name: tool.name, status: worst(findings), groups, findings, p50_ms: p, budget_ms: SLOW_TOOLS[tool.name] ?? DEFAULT_LATENCY_BUDGET_MS, result_bytes: bytes });
    }
    for (const fnd of [...reg.registry, ...reg.skills]) { const hit = allow.find((a) => a.tool === '(registry)' && (a.check === fnd.id || fnd.id.startsWith(`${a.check}:`))); if (hit) fnd.allowed = hit.reason; }
    const all = [...scores.flatMap((s) => s.findings), ...reg.registry, ...reg.skills];
    const used = new Set(all.filter((x) => x.allowed).map((x) => `${scores.find((s) => s.findings.includes(x))?.name ?? '(registry)'}|${x.id}`));
    const stale = allow.filter((a) => !opts.tool && ![...used].some((u) => { const [t, id] = u.split('|'); return t === a.tool && (id === a.check || id!.startsWith(`${a.check}:`)); }));
    const regStatus = worst([...reg.registry, ...reg.skills]);
    return {
      generated_at: new Date().toISOString(), ffmpeg: hasFfmpeg, skip_models: skipModels,
      summary: {
        tools: scores.length, pass: scores.filter((s) => s.status === 'pass').length, warn: scores.filter((s) => s.status === 'warn').length,
        fail: scores.filter((s) => s.status === 'fail').length + (regStatus === 'fail' ? 1 : 0),
        skipped_groups: scores.filter((s) => s.groups.behaviour.status === 'skipped').length,
        findings_fail: all.filter((x) => x.level === 'fail' && !x.allowed).length, findings_warn: all.filter((x) => x.level === 'warn' && !x.allowed).length, allowed: all.filter((x) => x.allowed).length,
      },
      tools: scores, registry: reg.registry, skills: reg.skills, stale_allowlist: stale,
    };
  } finally {
    await built?.close(); await fallbackApp?.close();
    rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
}

// ---- text output -------------------------------------------------------------------------------------------------
export function formatReport(r: Report): string {
  const mark: Record<GroupStatus, string> = { pass: 'pass', warn: 'WARN', fail: 'FAIL', skipped: 'skip' };
  const lines: string[] = [];
  lines.push(`${'tool'.padEnd(26)} ${'contract'.padEnd(9)}${'behaviour'.padEnd(10)}${'safety'.padEnd(8)}${'coverage'.padEnd(9)}${'p50 ms'.padStart(7)}  overall`);
  for (const t of r.tools)
    lines.push(`${t.name.padEnd(26)} ${mark[t.groups.contract.status].padEnd(9)}${mark[t.groups.behaviour.status].padEnd(10)}${mark[t.groups.safety.status].padEnd(8)}${mark[t.groups.coverage.status].padEnd(9)}${String(t.p50_ms ?? '-').padStart(7)}  ${mark[t.status]}`);
  const s = r.summary;
  lines.push('', `${s.tools} tools: ${s.pass} pass, ${s.warn} warn, ${s.fail} fail; behaviour skipped for ${s.skipped_groups}; findings: ${s.findings_fail} fail, ${s.findings_warn} warn, ${s.allowed} allowed${r.ffmpeg ? '' : '; FFmpeg missing, behaviour not run'}${r.skip_models ? '; model tools skipped' : ''}`);
  const detail = (name: string, fs: Finding[], skip?: string) => {
    const show = fs.filter((x) => x.level === 'fail' || x.level === 'warn' || x.allowed);
    if (!show.length && !skip) return;
    lines.push('', `${name}${skip ? `  (behaviour skipped: ${skip})` : ''}`);
    for (const x of show) lines.push(`  ${x.allowed ? 'allowed' : x.level.toUpperCase().padEnd(5)} ${x.id}: ${x.message}${x.allowed ? `  [reason: ${x.allowed}]` : ''}`);
  };
  for (const g of r.registry.length || r.skills.length ? [['(registry)', [...r.registry, ...r.skills]] as const] : []) detail(g[0], [...g[1]]);
  for (const t of r.tools) detail(t.name, t.findings, t.groups.behaviour.skipped);
  if (r.stale_allowlist.length) lines.push('', 'stale allowlist entries (no longer match a finding):', ...r.stale_allowlist.map((a) => `  ${a.tool} ${a.check}`));
  return lines.join('\n');
}
