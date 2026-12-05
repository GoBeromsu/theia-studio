/** Theia-owned, trusted source-code registry. No plugin loading, HTTP registration, SDK, IO or command
 * executor. Register at application composition time, never from a request. A read receives one
 * frozen, already-authorized projection; it cannot request a project, another window, text or media.
 * This API is not a sandbox for arbitrary JavaScript: the implementations themselves are host code. */
import type { SettingRole } from '../editor/agent-settings.ts';
import type { AgentContextSummary, ContextTool } from './context.ts';

export const AGENT_CONTEXT_LIMITS = Object.freeze({
  defaultBytes: 4096, maxBytes: 8192, minBytes: 256, defaultResultBytes: 1024, maxResultBytes: 2048,
  defaultTotalResultBytes: 8192, maxTotalResultBytes: 16384, rows: 32, pageSize: 6, excerptBytes: 240,
});
const L = AGENT_CONTEXT_LIMITS;
const baseline = ['read_timeline_summary', 'read_sharing_policy', 'read_caption_window'] as const;
const CLIPS = 'read_clip_window';
/** Safe names for default local receipts, not authority to execute any tool. */
export const THEIA_CONTEXT_TOOL_NAMES = Object.freeze([...baseline, CLIPS] as const);
const roles = ['director', 'cut', 'audio', 'caption', 'motion', 'translate', 'color', 'shorts'] as const satisfies readonly SettingRole[];
/** Translate receives lean cue rows, and shorts ranks candidates, not role clip rows. */
export const CLIP_WINDOW_ROLES = Object.freeze(['director', 'cut', 'audio', 'caption', 'motion', 'color'] as const satisfies readonly SettingRole[]);

export type ClipWindowRow = Readonly<{ clip_id: string; startMs: number; endMs: number }>;
type Scope = Exclude<AgentContextSummary['scope'], 'unavailable'>;
type Views = {
  summary: Readonly<{ summary: AgentContextSummary }>;
  clips: Readonly<{ summary: AgentContextSummary; clips: readonly ClipWindowRow[] }>;
};
export type DomainReadJson = null | string | boolean | number | readonly DomainReadJson[] | { readonly [key: string]: DomainReadJson };
type Arg = Readonly<{ type: 'integer'; minimum: number; maximum: number } | { type: 'boolean' } | { type: 'string'; enum: readonly string[] }>;
type Fields = Readonly<Record<string, Arg>>;
type Parsed<F extends Fields> = { readonly [K in keyof F]: F[K] extends { type: 'integer' } ? number : F[K] extends { type: 'boolean' } ? boolean : F[K] extends { enum: readonly (infer V extends string)[] } ? V : never };
export interface TheiaReadDefinition<P extends keyof Views, F extends Fields> {
  readonly name: `read_${string}`;
  readonly description: string;
  readonly roles: readonly SettingRole[];
  readonly scopes: readonly Scope[];
  readonly projection: P;
  /** All fields required; closed at registration. Arbitrary JSON schemas or selectors are not accepted. */
  readonly args: F;
  readonly read: (view: Views[P], args: Parsed<F>, maxResultBytes: number) => DomainReadJson;
}
export interface TheiaReadRegistry {
  register<const P extends keyof Views, const F extends Fields>(definition: TheiaReadDefinition<P, F>): void;
}

const plain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) && !Array.isArray(v);
const ownData = (obj: object, k: string) => { const d = Object.getOwnPropertyDescriptor(obj, k); return d?.enumerable === true && Object.hasOwn(d, 'value'); };
const badArgs = () => new TypeError('Invalid context tool arguments');
const badDef = () => new TypeError('Invalid trusted read definition');
/** Do not invoke getters, inherit fields, silently drop symbols, or coerce model JSON. */
export function exactArgs(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!plain(value) || Reflect.ownKeys(value).length !== keys.length || !keys.every(k => ownData(value, k))) throw badArgs();
  return value;
}
function closed(value: unknown, keys: readonly string[]) {
  if (!plain(value) || Reflect.ownKeys(value).length !== keys.length || !keys.every(k => ownData(value, k))) throw badDef();
}
function choices<T extends string>(values: readonly T[], allowed: readonly T[]): readonly T[] {
  if (!Array.isArray(values) || !values.length || values.length > allowed.length || new Set(values).size !== values.length || !values.every(v => allowed.includes(v))) throw badDef();
  return Object.freeze([...values]);
}
const restricted = /(?:^|_)(?:terminal|shell|bash|sh|exec|execute|eval|script|command|commands|write|apply|save|create|delete|remove|set|update|edit|approve|publish|submit|proposal|file|files|filesystem|path|url|network|process|plugin|token|secret|credential)(?:_|$)/;
const reservedArgs = new Set(['constructor','prototype','project','projectId','project_id','role','grant','scope','window','signal','schema','parameters','execute','terminal','tool','path']);
function compileArgs(input: Fields) {
  if (!plain(input) || Reflect.ownKeys(input).length > 12) throw badDef();
  const properties: Record<string, Arg> = Object.create(null);
  for (const k of Reflect.ownKeys(input)) {
    if (typeof k !== 'string' || !/^[a-z][a-zA-Z0-9_]{0,39}$/.test(k) || reservedArgs.has(k) || !ownData(input, k)) throw badDef();
    const f = input[k]; if (!plain(f) || !ownData(f, 'type')) throw badDef();
    if (f.type === 'boolean') { closed(f, ['type']); properties[k] = Object.freeze({ type: 'boolean' }); }
    else if (f.type === 'integer') {
      closed(f, ['type','minimum','maximum']);
      if (!Number.isSafeInteger(f.minimum) || !Number.isSafeInteger(f.maximum) || f.minimum > f.maximum) throw badDef();
      properties[k] = Object.freeze({ type: 'integer', minimum: f.minimum, maximum: f.maximum });
    } else if (f.type === 'string') {
      closed(f, ['type','enum']);
      if (!Array.isArray(f.enum) || !f.enum.length || f.enum.length > 32 || !f.enum.every(v => typeof v === 'string' && v.length > 0 && v.length <= 64) || new Set(f.enum).size !== f.enum.length) throw badDef();
      properties[k] = Object.freeze({ type: 'string', enum: Object.freeze([...f.enum]) });
    } else throw badDef();
  }
  const keys = Object.freeze(Object.keys(properties));
  return { parameters: Object.freeze({ type: 'object', properties: Object.freeze(properties), required: keys, additionalProperties: false }),
    parse(args: unknown) {
      const data = exactArgs(args, keys), out: Record<string, number | boolean | string> = Object.create(null);
      for (const k of keys) {
        const f = properties[k]!, v = data[k];
        if (f.type === 'integer' && typeof v === 'number' && Number.isSafeInteger(v) && v >= f.minimum && v <= f.maximum ||
            f.type === 'boolean' && typeof v === 'boolean' || f.type === 'string' && typeof v === 'string' && f.enum.includes(v)) out[k] = v;
        else throw badArgs();
      }
      return Object.freeze(out);
    } };
}
/** Snapshot strict JSON results before charging/sending. JSON.stringify alone can omit hidden data or
 * invoke toJSON/getters and leave the actual returned object larger or different from what was metered. */
function resultCopy(v: unknown, maxBytes: number, depth = 0, work = { nodes: 0 }): DomainReadJson {
  const bad = () => new TypeError('Invalid trusted read result');
  if (depth > 24) throw bad();
  // Every JSON value costs at least one byte. Bound work even if host code returns a recursive DAG.
  if (++work.nodes > maxBytes) throw new Error('Context tool byte budget exhausted');
  if (v === null || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') { if (v.length > maxBytes) throw new Error('Context tool byte budget exhausted'); return v; }
  if (Array.isArray(v)) {
    if (Object.getPrototypeOf(v) !== Array.prototype || v.length > maxBytes || Reflect.ownKeys(v).length !== v.length + 1) throw bad();
    return Array.from({ length: v.length }, (_, i) => { if (!ownData(v, String(i))) throw bad(); return resultCopy(v[i], maxBytes, depth + 1, work); });
  }
  if (!plain(v)) throw bad();
  const out: Record<string, DomainReadJson> = Object.create(null);
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k !== 'string' || !ownData(v,k) || k === '__proto__' || k === 'toJSON') throw bad();
    out[k] = resultCopy(v[k], maxBytes, depth + 1, work);
  }
  return out;
}

type Binder = (summary: AgentContextSummary, clips: readonly ClipWindowRow[], maxBytes: number) => ContextTool | undefined;
const catalogs = new WeakMap<TheiaReadRegistry, Map<string, Binder>>();
export function createTheiaReadRegistry(): TheiaReadRegistry {
  const catalog = new Map<string, Binder>();
  const registry: TheiaReadRegistry = Object.freeze({ register<const P extends keyof Views, const F extends Fields>(d: TheiaReadDefinition<P, F>) {
    closed(d, ['name','description','roles','scopes','projection','args','read']);
    const { name, description, projection, read } = d;
    if (typeof name !== 'string' || name.length > 64 || !/^read_[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(name) || restricted.test(name) || (baseline as readonly string[]).includes(name) || catalog.has(name)) throw new TypeError('Reserved or duplicate trusted read name');
    if (typeof description !== 'string' || !description.trim() || description.length > 512 || /[\u0000-\u001f]/.test(description) || typeof read !== 'function' || !['summary','clips'].includes(projection)) throw badDef();
    const allowRoles = choices(d.roles, roles), scopes = choices(d.scopes, ['window','sequence']);
    const { parameters, parse } = compileArgs(d.args);
    catalog.set(name, (summary, clips, maxBytes) => {
      if (summary.scope === 'unavailable' || !scopes.includes(summary.scope) || !allowRoles.includes(summary.role ?? 'director') || projection === 'clips' && !clips.length) return;
      const view = Object.freeze(projection === 'clips' ? { summary, clips } : { summary });
      return { name, description, parameters, execute: args => resultCopy(read(view as Views[P], parse(args) as Parsed<F>, maxBytes), maxBytes) };
    });
  } });
  catalogs.set(registry, catalog);
  registry.register({ name: CLIPS, description: 'Read a page of fully contained clips in this approved packet. Only supplied clip_id aliases and sequence startMs/endMs. Start at offset 0 and follow nextOffset.',
    roles: CLIP_WINDOW_ROLES, scopes: ['sequence', 'window'], projection: 'clips',
    args: { offset: { type: 'integer', minimum: 0, maximum: L.rows }, limit: { type: 'integer', minimum: 1, maximum: L.pageSize } },
    read({ clips }, { offset, limit }, maxBytes) {
      if (offset > clips.length) throw new RangeError('Invalid clip page');
      const items = clips.slice(offset, offset + limit);
      const page = () => ({ kind: 'clip-window', items, nextOffset: offset + items.length < clips.length ? offset + items.length : null });
      while (Buffer.byteLength(JSON.stringify(page()), 'utf8') > maxBytes) {
        if (items.length <= 1) throw new Error('Context tool byte budget exhausted');
        items.pop();
      }
      return page();
    } });
  return registry;
}
const defaults = createTheiaReadRegistry();
/** Internal to buildContextTools. There is no unmetered registration/binding API: all accepted
 * implementations are wrapped with the same synchronous run-local meter and revocation signal. */
export function bindReadPalette(builtins: readonly ContextTool[], summary: AgentContextSummary, clips: readonly ClipWindowRow[],
  { registry = defaults, maxResultBytes, maxTotalResultBytes, signal }: { registry?: TheiaReadRegistry; maxResultBytes: number; maxTotalResultBytes: number; signal?: AbortSignal }): ContextTool[] {
  const catalog = catalogs.get(registry);
  if (!catalog) throw badDef(); // Never accept a deserialized registry or a user-provided binding method.
  const extra = [...catalog.values()].flatMap(bind => bind(summary, clips, maxResultBytes) ?? []);
  let remaining = maxTotalResultBytes;
  return [...builtins, ...extra].map(tool => ({ ...tool, execute(args) {
    if (signal?.aborted) throw new Error('Context grant revoked');
    const result = tool.execute(args), n = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (signal?.aborted) throw new Error('Context grant revoked');
    if (n > maxResultBytes || n > remaining) throw new Error('Context tool byte budget exhausted');
    remaining -= n; return result;
  } }));
}
