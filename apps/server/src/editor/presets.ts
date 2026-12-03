/** Presets library: named JSON values the owner saves and reuses (audio FX chains, grades, caption styles, ...).
 *   <root>/presets/<kind>/<id>.json   one user preset per file, written atomically
 * Built-ins are read-only records supplied by a registry other modules fill (registerPresetKind); nothing is
 * copied to disk for them. A preset is DATA: it is validated by the kind's validator and returned as JSON.
 * Nothing in a preset is ever executed, resolved as a path, or interpolated into a command. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import type { FastifyInstance } from 'fastify';

export const PRESET_KINDS = ['audio-fx', 'grade', 'caption-style', 'graphic-style', 'export', 'style-profile'] as const;
export type PresetKind = (typeof PRESET_KINDS)[number];
export type PresetValue = Record<string, unknown>;
export interface Preset {
  /** User presets: a UUID. Built-ins: the registry id (e.g. 'voice-outdoor'). Unique within a kind. */
  id: string;
  kind: PresetKind;
  name: string;
  value: PresetValue;
  /** true = read-only, from the contract; cannot be renamed, changed or deleted. */
  builtin: boolean;
  /** One teaching sentence, built-ins only. */
  tooltip?: string;
  createdAt?: string;
  updatedAt?: string;
}
export interface PresetBuiltin { id: string; name: string; value: PresetValue; tooltip?: string }
export interface PresetKindSpec {
  /** true when the value is a valid preset of this kind. Must be pure. */
  validate: (value: unknown) => boolean;
  builtins?: readonly PresetBuiltin[];
}
export const MAX_PRESET_NAME = 40, MAX_PRESETS_PER_KIND = 200, MAX_PRESET_BYTES = 32 * 1024;

const plain = (v: unknown): v is PresetValue => typeof v === 'object' && v !== null && !Array.isArray(v);
const isKind = (v: unknown): v is PresetKind => (PRESET_KINDS as readonly unknown[]).includes(v);
const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
const BUILTIN_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const registry = new Map<PresetKind, PresetKindSpec>();
/** Other modules call this once at load (contract owners: audio fx, looks, caption presets...). Calling it again
 * for the same kind replaces the earlier registration. Built-ins that are malformed are ignored, never thrown. */
export function registerPresetKind(kind: PresetKind, spec: PresetKindSpec): void {
  if (!isKind(kind)) throw new Error(`unknown preset kind: ${String(kind)}`);
  const seen = new Set<string>();
  const builtins = (spec.builtins ?? []).filter((b) => {
    const ok = plain(b) && typeof b.id === 'string' && BUILTIN_ID.test(b.id) && !UUID.test(b.id) && !seen.has(b.id) && typeof b.name === 'string' && b.name.trim() !== '' && plain(b.value);
    if (ok) seen.add(b.id);
    return ok;
  });
  registry.set(kind, { validate: spec.validate, builtins });
}
/** Tests only. */
export function resetPresetKinds(): void { registry.clear(); }
const specOf = (kind: PresetKind): PresetKindSpec => registry.get(kind) ?? { validate: plain };
const builtinsOf = (kind: PresetKind): Preset[] =>
  (specOf(kind).builtins ?? []).map((b) => ({ id: b.id, kind, name: b.name, value: structuredClone(b.value), builtin: true, ...(b.tooltip ? { tooltip: b.tooltip } : {}) }));

/** Seeds built-ins from the contract when those exports exist (CONTRACT3). Missing exports are simply skipped, and a
 * kind somebody already registered is left alone. Accepts an array or a record of { id?, title|name, tooltip?, ... }. */
export async function seedContractPresets(load: (path: string) => Promise<Record<string, unknown>> = (p) => import(p) as Promise<Record<string, unknown>>): Promise<PresetKind[]> {
  const sources: { kind: PresetKind; module: string; name: string; value: (row: PresetValue) => unknown }[] = [
    { kind: 'audio-fx', module: '../../../../contracts/editor-audio.ts', name: 'AUDIO_FX_PRESETS', value: (r) => r.fx },
    { kind: 'grade', module: '../../../../contracts/editor-grade.ts', name: 'LOOKS', value: (r) => (plain(r.grade) ? { look: r.id, grade: r.grade } : { look: r.id }) },
    { kind: 'caption-style', module: '../../../../contracts/editor.ts', name: 'CAPTION_PRESETS', value: (r) => (plain(r.style) ? r.style : { preset: r.id }) },
  ];
  const seeded: PresetKind[] = [];
  for (const s of sources) {
    if (registry.has(s.kind)) continue;
    let raw: unknown;
    try { raw = (await load(s.module))[s.name]; } catch { continue; }
    const rows = Array.isArray(raw) ? raw : plain(raw) ? Object.entries(raw).map(([id, v]) => (plain(v) ? { id, ...v } : null)) : [];
    const builtins: PresetBuiltin[] = [];
    for (const row of rows) {
      if (!plain(row) || typeof row.id !== 'string') continue;
      const name = typeof row.title === 'string' ? row.title : typeof row.name === 'string' ? row.name : row.id, value = s.value(row);
      if (plain(value)) builtins.push({ id: row.id, name, value, ...(typeof row.tooltip === 'string' ? { tooltip: row.tooltip } : {}) });
    }
    if (builtins.length) { registerPresetKind(s.kind, { validate: plain, builtins }); seeded.push(s.kind); }
  }
  return seeded;
}

const bad = (code: string, message: string, status = 400) => new HttpError(status, code, message);
const notFound = () => bad('preset_not_found', '프리셋을 찾을 수 없습니다. 목록을 새로 고치세요.', 404);
const nameKey = (name: string) => name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
function cleanName(v: unknown): string {
  const text = typeof v === 'string' ? v.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (!text || [...text].length > MAX_PRESET_NAME || /[\u0000-\u001f\u007f]/.test(text)) throw bad('invalid_preset_name', `프리셋 이름은 1~${MAX_PRESET_NAME}자로 적으세요.`);
  return text;
}
function kindOf(v: unknown): PresetKind {
  if (!isKind(v)) throw bad('invalid_preset_kind', `프리셋 종류는 ${PRESET_KINDS.join(', ')} 중 하나여야 합니다.`);
  return v;
}

export function presetLibrary(root: string, opts: { now?: () => number } = {}) {
  const now = () => new Date((opts.now ?? Date.now)()).toISOString();
  const dirOf = (kind: PresetKind) => join(root, 'presets', kind);
  const fileOf = (kind: PresetKind, id: string) => { if (!UUID.test(id)) throw notFound(); return join(dirOf(kind), `${id}.json`); };
  const parse = (kind: PresetKind, id: string, text: string): Preset | null => {
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return null; }
    if (!plain(raw) || typeof raw.name !== 'string' || !plain(raw.value)) return null; // a damaged file is skipped, not fatal for the list
    return { id, kind, name: raw.name, value: raw.value, builtin: false, ...(typeof raw.createdAt === 'string' ? { createdAt: raw.createdAt } : {}), ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}) };
  };
  const users = (kind: PresetKind): Preset[] => {
    const dir = dirOf(kind);
    if (!existsSync(dir)) return [];
    const out: Preset[] = [];
    for (const n of readdirSync(dir).sort()) {
      if (!n.endsWith('.json') || !UUID.test(n.slice(0, -5))) continue;
      const p = parse(kind, n.slice(0, -5), readFileSync(join(dir, n), 'utf8'));
      if (p) out.push(p);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'ko') || a.id.localeCompare(b.id));
  };
  const list = (kind?: PresetKind): Preset[] => (kind ? [kind] : [...PRESET_KINDS]).flatMap((k) => [...builtinsOf(k), ...users(k)]);
  const get = (kind: PresetKind, id: string): Preset => {
    const hit = builtinsOf(kind).find((b) => b.id === id);
    if (hit) return hit;
    const f = fileOf(kind, id);
    const p = existsSync(f) ? parse(kind, id, readFileSync(f, 'utf8')) : null;
    if (!p) throw notFound();
    return p;
  };
  const checkValue = (kind: PresetKind, value: unknown): PresetValue => {
    let size = Infinity, ok = false;
    try { size = Buffer.byteLength(JSON.stringify(value) ?? ''); ok = plain(value) && specOf(kind).validate(value) === true; } catch { ok = false; }
    if (size > MAX_PRESET_BYTES) throw bad('preset_too_large', '프리셋이 너무 큽니다. 값을 줄여 다시 저장하세요.', 413);
    if (!ok) throw bad('invalid_preset', '프리셋 값이 이 종류의 형식과 맞지 않습니다. 현재 설정에서 다시 저장하세요.');
    return JSON.parse(JSON.stringify(value)) as PresetValue; // plain JSON only: drops anything that is not data
  };
  const unique = (kind: PresetKind, name: string, exceptId?: string) => {
    if (list(kind).some((p) => p.id !== exceptId && nameKey(p.name) === nameKey(name))) throw bad('preset_name_taken', '같은 이름의 프리셋이 이미 있습니다. 다른 이름을 쓰세요.', 409);
  };
  const store = (p: Preset) => {
    mkdirSync(dirOf(p.kind), { recursive: true, mode: 0o700 });
    const f = fileOf(p.kind, p.id), tmp = `${f}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ name: p.name, value: p.value, createdAt: p.createdAt, updatedAt: p.updatedAt }), { mode: 0o600 });
    renameSync(tmp, f);
    return p;
  };
  const create = (kindInput: unknown, nameInput: unknown, valueInput: unknown): Preset => {
    const kind = kindOf(kindInput), name = cleanName(nameInput), value = checkValue(kind, valueInput);
    unique(kind, name);
    if (users(kind).length >= MAX_PRESETS_PER_KIND) throw bad('preset_limit', `프리셋은 종류마다 ${MAX_PRESETS_PER_KIND}개까지 저장합니다. 쓰지 않는 프리셋을 지우세요.`, 409);
    const at = now();
    return store({ id: randomUUID(), kind, name, value, builtin: false, createdAt: at, updatedAt: at });
  };
  const readOnly = () => bad('preset_builtin', '기본 프리셋은 바꾸거나 지울 수 없습니다. 다른 이름으로 저장해 쓰세요.', 403);
  const update = (kindInput: unknown, id: string, patch: { name?: unknown; value?: unknown }): Preset => {
    const kind = kindOf(kindInput), before = get(kind, id);
    if (before.builtin) throw readOnly();
    if (patch.name === undefined && patch.value === undefined) throw bad('invalid_request', '바꿀 이름이나 값을 보내 주세요.');
    const name = patch.name === undefined ? before.name : cleanName(patch.name), value = patch.value === undefined ? before.value : checkValue(kind, patch.value);
    unique(kind, name, id);
    return store({ ...before, name, value, updatedAt: now() });
  };
  const remove = (kindInput: unknown, id: string) => {
    const kind = kindOf(kindInput);
    if (get(kind, id).builtin) throw readOnly();
    rmSync(fileOf(kind, id), { force: true });
    return { deleted: id };
  };
  return { list, get, create, update, remove };
}

export interface PresetListResponse { presets: Preset[] }
export interface PresetResponse { preset: Preset }

export async function registerEditorPresets(app: FastifyInstance, root: string, opts: { now?: () => number; seed?: boolean } = {}) {
  if (opts.seed !== false) await seedContractPresets();
  const lib = presetLibrary(root, opts);
  type KP = { kind: string; id: string };
  app.get<{ Querystring: { kind?: string } }>('/editor/presets', async (req): Promise<PresetListResponse> => ({ presets: lib.list(req.query.kind === undefined ? undefined : kindOf(req.query.kind)) }));
  app.post<{ Body?: { kind?: unknown; name?: unknown; value?: unknown } }>('/editor/presets', { bodyLimit: 2 * MAX_PRESET_BYTES }, async (req, reply) =>
    reply.code(201).send({ preset: lib.create(req.body?.kind, req.body?.name, req.body?.value) } satisfies PresetResponse));
  app.get<{ Params: KP }>('/editor/presets/:kind/:id', async (req): Promise<PresetResponse> => ({ preset: lib.get(kindOf(req.params.kind), req.params.id) }));
  app.put<{ Params: KP; Body?: { name?: unknown; value?: unknown } }>('/editor/presets/:kind/:id', { bodyLimit: 2 * MAX_PRESET_BYTES }, async (req): Promise<PresetResponse> =>
    ({ preset: lib.update(req.params.kind, req.params.id, { name: req.body?.name, value: req.body?.value }) }));
  app.delete<{ Params: KP }>('/editor/presets/:kind/:id', async (req) => lib.remove(req.params.kind, req.params.id));
  return lib;
}
