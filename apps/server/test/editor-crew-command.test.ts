import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeCrewPrompt, resolveCrewRoles, parseCrewPresetInput, parseCrewCommand, applyCrewPreset, crewCapabilities } from '../../../contracts/crew-command.ts';
import { crewCommandTools, executeCrewCommand, readCrewPresets } from '../src/editor/crew-command-tools.ts';
import { crewCli } from '../../../scripts/crew-command.ts';
import { crewPlan } from '../src/editor/crew.ts';

describe('routeCrewPrompt (KO/EN)', () => {
  it('routes Korean with reasons and a negated role excluded', () => {
    const r = routeCrewPrompt('무음 잘라 주고 자막 오탈자 고쳐 주세요. 소리는 그대로');
    expect(r.roles).toEqual(['cut', 'caption']);
    expect(r.reasons.find((x) => x.role === 'cut')!.matched).toContain('무음');
    expect(r.excluded).toEqual([{ role: 'audio', matched: ['소리'] }]);
    expect(r.language).toBe('ko');
    expect(r.needs).toEqual({ captionText: true, frames: 'unused' });
  });
  it('routes English and detects translation targets', () => {
    const r = routeCrewPrompt('Trim the silences, fix caption typos and translate the subtitles into Japanese');
    expect(r.roles).toEqual(['cut', 'caption', 'translate']);
    expect(r.languages).toEqual(['ja']); expect(r.language).toBe('en');
  });
  it('"자막을 영어로" is translation only; no match routes nothing', () => {
    expect(routeCrewPrompt('자막을 영어로').roles).toEqual(['translate']);
    expect(routeCrewPrompt('자막을 영어로').languages).toEqual(['en']);
    expect(routeCrewPrompt('안녕하세요').roles).toEqual([]);
    expect(routeCrewPrompt('Add a title graphic and match the colour').roles).toEqual(['motion', 'color']);
  });
  it('keeps a positive mention even when another clause negates it', () => {
    expect(routeCrewPrompt('1초 넘는 무음을 잘라 주세요. 말하는 도중은 자르지 마세요.').roles).toEqual(['cut']);
  });
  it('manual override wins and reports the difference', () => {
    expect(resolveCrewRoles({ roles: ['cut', 'caption'] }, ['audio', 'cut'])).toEqual({ roles: ['cut', 'audio'], source: 'manual', added: ['audio'], removed: ['caption'] });
  });
});

describe('presets and commands', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'crew-cmd-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it('rejects consent, sharing, provider and publish fields', () => {
    for (const k of ['consent', 'shareText', 'shareFrames', 'provider', 'publish', 'visibility']) expect(parseCrewPresetInput({ name: 'a', prompt: 'b', [k]: true })).toMatch(/cannot be saved/);
    expect(parseCrewPresetInput({ name: 'a', prompt: 'b', roles: ['nope'] })).toMatch(/roles/);
    expect(parseCrewCommand({ kind: 'start_crew' })).toMatch(/kind/);
  });
  it('save / dry run / apply / delete with undo; files stay local and clean', () => {
    const dry = executeCrewCommand(root, { kind: 'save_preset', preset: { name: '정리', prompt: '무음 잘라 주세요' } }, { dryRun: true });
    expect(dry.writes).toBe(false); expect(readCrewPresets(root)).toEqual([]);
    const saved = executeCrewCommand(root, { kind: 'save_preset', preset: { name: '정리', prompt: '무음 잘라 주세요', roles: ['audio', 'cut'] } }).preset as { id: string; roles: string[] };
    expect(saved.roles).toEqual(['cut', 'audio']);
    expect(() => executeCrewCommand(root, { kind: 'save_preset', preset: { name: '정리', prompt: 'x' } })).toThrow(/name/);
    const applied = executeCrewCommand(root, { kind: 'apply_preset', id: saved.id }).applied as ReturnType<typeof applyCrewPreset>;
    expect(applied).toMatchObject({ roles: ['cut', 'audio'], source: 'manual', shareText: false, shareFrames: false, consent: false });
    const del = executeCrewCommand(root, { kind: 'delete_preset', id: saved.id });
    expect(readCrewPresets(root)).toEqual([]);
    executeCrewCommand(root, del.undo);
    expect(readCrewPresets(root).map((p) => p.id)).toEqual([saved.id]);
    expect(readFileSync(join(root, 'crew-presets', 'presets.json'), 'utf8')).not.toMatch(/consent|share|provider/);
  });
  it('a hand-edited record with consent is not loaded', () => {
    mkdirSync(join(root, 'crew-presets'));
    writeFileSync(join(root, 'crew-presets', 'presets.json'), JSON.stringify({ presets: [{ id: 'x', name: 'a', prompt: 'b', consent: true }] }));
    expect(readCrewPresets(root)).toEqual([]);
  });
  it('tools: schema shape, boundaries, and the CLI share one executor', async () => {
    const tools = crewCommandTools(root);
    expect(tools.map((t) => t.name)).toEqual(['crew_capabilities', 'route_crew_prompt', 'list_crew_presets', 'apply_crew_preset', 'save_crew_preset', 'delete_crew_preset', 'run_crew_command']);
    for (const t of tools) expect(t.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(crewCapabilities().boundaries)).toEqual(['provider', 'proposals', 'dryRun', 'permission', 'paid', 'evidence', 'undo', 'sharing']);
    tools.find((t) => t.name === 'save_crew_preset')!.handler({ name: 'n', prompt: 'Add a title' });
    expect(crewCli(['presets', '--root', root]).out).toMatchObject({ presets: [{ name: 'n' }] });
    expect(crewCli(['exec', JSON.stringify({ kind: 'route', prompt: 'translate into French' }), '--root', root]).out).toMatchObject({ route: { roles: ['translate'], languages: ['fr'] } });
    expect(crewCli(['exec', '{"kind":"save_preset","preset":{"name":"z","prompt":"p","consent":true}}', '--root', root]).code).toBe(1);
  });
});

describe('synthetic end-to-end: prompt -> route -> real crew plan route (no provider)', () => {
  it('routed roles feed POST /editor/crew/plan of the existing crew', async () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-e2e-'));
    try {
      const project = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 4000 }], captions: [{ id: 'k1', clipId: 'c1', startMs: 0, endMs: 1000, text: '안녕하세요' }] } as never;
      const routed = executeCrewCommand(root, { kind: 'route', prompt: 'Trim silences and translate captions into English' }) as { resolved: { roles: string[] } };
      expect(routed.resolved.roles).toEqual(['cut', 'translate']);
      const plan = crewPlan({ project, roles: routed.resolved.roles as never, shareText: true, languages: ['en'] });
      expect(plan.calls.map((c) => c.role)).toEqual(['cut', 'translate']);
      expect(plan.total).toBeGreaterThanOrEqual(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
