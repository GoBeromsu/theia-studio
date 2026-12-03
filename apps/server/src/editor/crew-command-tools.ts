/** Crew command tools: prompt routing, prompt presets and the typed crew command, as deterministic tools.
 * Registry integration (owned by tools.ts): `...crewCommandTools(root)` with the same HttpError -> ToolError wrapper
 * as glossaryTools. Served by REST /editor/tools/:name, MCP and scripts/crew-command.ts (offline, same functions).
 * Store: <root>/crew-presets/presets.json, written atomically. Local only; never shared, published or synced.
 * Nothing here calls a model, chooses a provider, or starts a crew job (that needs per-run consent elsewhere). */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import {
  CREW_COMMAND_KINDS, CREW_LANGS, CREW_PRESET_LIMITS, CREW_PROMPT_MAX, CREW_ROLES, applyCrewPreset, crewCapabilities, explainCrewRoute, parseCrewCommand,
  parseCrewPresetInput, resolveCrewRoles, routeCrewPrompt, type CrewCommand, type CrewPreset,
} from '../../../../contracts/crew-command.ts';

const bad = (m: string) => new HttpError(400, 'invalid_arguments', m);
const notFound = () => new HttpError(404, 'not_found', 'no crew preset with this id');
const file = (root: string) => join(root, 'crew-presets', 'presets.json');

export function readCrewPresets(root: string): CrewPreset[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file(root), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new HttpError(500, 'crew_presets_unreadable', 'crew-presets/presets.json is not valid JSON; fix or move it');
  }
  const list = (raw as { presets?: unknown })?.presets;
  if (!Array.isArray(list)) return [];
  // Records are re-validated on read: a hand-edited file cannot smuggle consent or sharing into a preset.
  return list.flatMap((p): CrewPreset[] => {
    const { id, createdAt, updatedAt, ...rest } = (p ?? {}) as Record<string, unknown>;
    const v = parseCrewPresetInput(rest);
    if (typeof v === 'string' || typeof id !== 'string') return [];
    return [{ ...v, roles: v.roles ?? null, id, createdAt: String(createdAt ?? ''), updatedAt: String(updatedAt ?? '') }];
  });
}
function writeCrewPresets(root: string, presets: CrewPreset[]) {
  mkdirSync(join(root, 'crew-presets'), { recursive: true });
  const tmp = file(root) + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify({ version: 1, presets }, null, 2)); renameSync(tmp, file(root));
}

export type CrewCommandResult = Record<string, unknown>;
/** The ONE executor of crew commands (tools, CLI and provider proposals all land here). */
export function executeCrewCommand(root: string, input: unknown, opts: { dryRun?: boolean; now?: () => Date } = {}): CrewCommandResult {
  const cmd: CrewCommand | string = parseCrewCommand(input);
  if (typeof cmd === 'string') throw bad(cmd);
  const now = (opts.now ?? (() => new Date()))().toISOString(), dry = !!opts.dryRun;
  switch (cmd.kind) {
    case 'route': {
      const route = routeCrewPrompt(cmd.prompt), resolved = resolveCrewRoles(route, cmd.roles);
      return { route, resolved, explain: { ko: explainCrewRoute(route, 'ko'), en: explainCrewRoute(route, 'en') }, writes: false,
        next: resolved.roles.length ? 'POST /editor/crew/plan with these roles for the free call count; POST /editor/crew/jobs needs the owner\'s consent:true for that run.' : 'No role matched: pass roles explicitly (manual override).' };
    }
    case 'list_presets': return { presets: readCrewPresets(root), writes: false };
    case 'apply_preset': {
      const p = readCrewPresets(root).find((x) => x.id === cmd.id);
      if (!p) throw notFound();
      return { preset: p, applied: applyCrewPreset(p), writes: false };
    }
    case 'save_preset': {
      const all = readCrewPresets(root), at = cmd.id ? all.findIndex((x) => x.id === cmd.id) : -1, prev = at >= 0 ? all[at] : undefined;
      if (all.some((x, i) => i !== at && x.name === cmd.preset.name)) throw new HttpError(409, 'name_taken', 'a crew preset already has this name');
      if (!prev && all.length >= CREW_PRESET_LIMITS.presets) throw new HttpError(409, 'too_many', `at most ${CREW_PRESET_LIMITS.presets} crew presets`);
      const next: CrewPreset = { ...cmd.preset, roles: cmd.preset.roles ?? null, id: prev?.id ?? cmd.id ?? randomUUID(), createdAt: prev?.createdAt ?? now, updatedAt: now };
      if (!dry) { const list = [...all]; if (at >= 0) list[at] = next; else list.push(next); writeCrewPresets(root, list); }
      return { preset: next, previous: prev ?? null, dryRun: dry, writes: !dry };
    }
    case 'delete_preset': {
      const all = readCrewPresets(root), p = all.find((x) => x.id === cmd.id);
      if (!p) throw notFound();
      if (!dry) writeCrewPresets(root, all.filter((x) => x !== p));
      return { deleted: p, undo: { kind: 'save_preset', id: p.id, preset: { name: p.name, prompt: p.prompt, roles: p.roles, ...(p.languages ? { languages: p.languages } : {}) } }, dryRun: dry, writes: !dry };
    }
  }
}

const roles = { type: 'array', maxItems: 6, items: { type: 'string', enum: [...CREW_ROLES] }, description: 'Manual role choice; wins over the route.' };
const langs = { type: 'array', items: { type: 'string', enum: [...CREW_LANGS] }, maxItems: 10, description: 'Languages the preset also produces; omit for none.' };
const idProp = { type: 'string', minLength: 1, maxLength: 64, description: 'Crew preset id.' };
const dryRun = { type: 'boolean', description: 'Validate and report the change without writing.' };
const flag = (a: Record<string, unknown>) => a.dry_run === true;

export function crewCommandTools(root: string) {
  const ex = (c: unknown, a: Record<string, unknown> = {}) => executeCrewCommand(root, c, { dryRun: flag(a) });
  return [
    { name: 'crew_capabilities', title: '크루 명령 안내', readOnly: true, destructive: false, description: 'Describe the provider-neutral crew command surface: roles with routing keywords, command schema, and the dry-run / permission / paid / evidence / undo / sharing boundaries. Never calls a model.', inputSchema: { type: 'object', additionalProperties: false, properties: {} }, handler: () => crewCapabilities() },
    { name: 'route_crew_prompt', title: '크루 담당 배정', readOnly: true, destructive: false, description: 'Route ONE Korean or English edit prompt to crew roles (cut, audio, caption, motion, color, translate) by keywords, explaining each role with the matched words. roles = manual override. No match returns no roles (never a default). Writes nothing, calls no model.', inputSchema: { type: 'object', additionalProperties: false, required: ['prompt'], properties: { prompt: { type: 'string', minLength: 1, maxLength: CREW_PROMPT_MAX, description: 'The edit request in Korean or English, one prompt.' }, roles } }, handler: (a: Record<string, unknown>) => ex({ kind: 'route', prompt: a.prompt, ...(a.roles ? { roles: a.roles } : {}) }) },
    { name: 'list_crew_presets', title: '크루 프리셋 목록', readOnly: true, destructive: false, description: 'List saved crew prompt presets (name, prompt, optional roles and languages). Presets never hold consent, sharing, provider or publish settings.', inputSchema: { type: 'object', additionalProperties: false, properties: {} }, handler: () => ex({ kind: 'list_presets' }) },
    { name: 'apply_crew_preset', title: '크루 프리셋 적용', readOnly: true, destructive: false, description: 'Resolve a preset into prompt + roles (manual, or routed when the preset has none) + languages. Sharing and consent stay off; nothing runs.', inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idProp } }, handler: (a: Record<string, unknown>) => ex({ kind: 'apply_preset', id: a.id }) },
    { name: 'save_crew_preset', title: '크루 프리셋 저장', readOnly: false, destructive: false, description: 'Save (or with id, replace) a crew prompt preset locally. Rejects consent/sharing/provider/publish fields. Returns the previous record for undo.', inputSchema: { type: 'object', additionalProperties: false, required: ['name', 'prompt'], properties: { id: idProp, name: { type: 'string', minLength: 1, maxLength: CREW_PRESET_LIMITS.name, description: 'Preset name, unique among presets.' }, prompt: { type: 'string', minLength: 1, maxLength: CREW_PROMPT_MAX, description: 'The edit request saved with the preset.' }, roles: { ...roles, description: 'Fixed roles; omit to route the prompt on apply.' }, languages: langs, dry_run: dryRun } }, handler: (a: Record<string, unknown>) => { const { id, dry_run: _d, ...preset } = a; return ex({ kind: 'save_preset', preset, ...(id ? { id } : {}) }, a); } },
    { name: 'delete_crew_preset', title: '크루 프리셋 삭제', readOnly: false, destructive: true, description: 'Delete a crew preset. Returns the deleted record and an `undo` command (save_preset) that restores it.', inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idProp, dry_run: dryRun } }, handler: (a: Record<string, unknown>) => ex({ kind: 'delete_preset', id: a.id }, a) },
    { name: 'run_crew_command', title: '크루 명령 실행', readOnly: false, destructive: true, description: `Execute ONE typed crew command a provider proposed (kind: ${CREW_COMMAND_KINDS.join(' | ')}). Validated deterministically; cannot start a crew job or enable sharing. Use dry_run to preview writes.`, inputSchema: { type: 'object', additionalProperties: false, required: ['command'], properties: { command: { type: 'object', description: 'See crew_capabilities().schema.command.' }, dry_run: dryRun } }, handler: (a: Record<string, unknown>) => ex(a.command, a) },
  ];
}
