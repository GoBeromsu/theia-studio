import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@studio/engine';
import { MAX_PRESET_BYTES, PRESET_KINDS, presetLibrary, registerEditorPresets, registerPresetKind, resetPresetKinds, seedContractPresets, type Preset, type PresetListResponse, type PresetResponse } from '../src/editor/presets.ts';

describe('presets library', () => {
  let root: string, clock: number;
  async function make() {
    const app = Fastify();
    app.setErrorHandler((err, _req, rep) => (err instanceof HttpError ? rep.status(err.status).send({ error: { code: err.code, message: err.message } }) : rep.status(500).send({})));
    await registerEditorPresets(app, root, { now: () => clock, seed: false });
    return app;
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cutroom-presets-')); clock = Date.UTC(2026, 5, 1);
    resetPresetKinds();
    registerPresetKind('audio-fx', {
      validate: (v) => typeof (v as { hpfHz?: unknown }).hpfHz === 'number' && (v as { hpfHz: number }).hpfHz >= 20 && (v as { hpfHz: number }).hpfHz <= 300,
      builtins: [
        { id: 'voice-outdoor', name: '야외 목소리', tooltip: '바람 소리를 줄입니다.', value: { hpfHz: 120 } },
        { id: 'raw', name: '원본', value: {} },
        { id: 'BAD ID', name: 'x', value: {} }, { id: 'voice-outdoor', name: '중복', value: {} }, // ignored
      ],
    });
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); resetPresetKinds(); });

  it('lists built-ins first, creates, reads, renames, updates and deletes user presets as files per kind', async () => {
    const app = await make();
    const list = async (kind?: string) => (await app.inject(`/editor/presets${kind ? `?kind=${kind}` : ''}`)).json<PresetListResponse>().presets;
    expect(await list('audio-fx')).toEqual([
      { id: 'voice-outdoor', kind: 'audio-fx', name: '야외 목소리', value: { hpfHz: 120 }, builtin: true, tooltip: '바람 소리를 줄입니다.' },
      { id: 'raw', kind: 'audio-fx', name: '원본', value: {}, builtin: true },
    ]);
    expect(await list('grade')).toEqual([]); // no registration: kind still works, no built-ins
    const made = await app.inject({ method: 'POST', url: '/editor/presets', payload: { kind: 'audio-fx', name: '  내   마이크 ', value: { hpfHz: 90, comp: { ratio: 3 } } } });
    expect(made.statusCode).toBe(201);
    const p = made.json<PresetResponse>().preset;
    expect(p).toMatchObject({ kind: 'audio-fx', name: '내 마이크', value: { hpfHz: 90, comp: { ratio: 3 } }, builtin: false, createdAt: '2026-06-01T00:00:00.000Z' });
    expect(readdirSync(join(root, 'presets', 'audio-fx'))).toEqual([`${p.id}.json`]);
    await app.inject({ method: 'POST', url: '/editor/presets', payload: { kind: 'grade', name: '내 마이크', value: { exposure: 0.3 } } }); // same name, other kind: fine
    expect((await list()).map((x) => `${x.kind}/${x.name}`)).toEqual(['audio-fx/야외 목소리', 'audio-fx/원본', 'audio-fx/내 마이크', 'grade/내 마이크']);
    expect((await app.inject(`/editor/presets/audio-fx/${p.id}`)).json<PresetResponse>().preset).toEqual(p);
    expect((await app.inject('/editor/presets/audio-fx/raw')).json<PresetResponse>().preset.builtin).toBe(true);
    clock += 5000;
    const renamed = (await app.inject({ method: 'PUT', url: `/editor/presets/audio-fx/${p.id}`, payload: { name: '스튜디오' } })).json<PresetResponse>().preset;
    expect(renamed).toMatchObject({ id: p.id, name: '스튜디오', value: p.value, createdAt: p.createdAt, updatedAt: '2026-06-01T00:00:05.000Z' });
    const changed = (await app.inject({ method: 'PUT', url: `/editor/presets/audio-fx/${p.id}`, payload: { value: { hpfHz: 60 } } })).json<PresetResponse>().preset;
    expect(changed).toMatchObject({ name: '스튜디오', value: { hpfHz: 60 } });
    expect((await app.inject({ method: 'DELETE', url: `/editor/presets/audio-fx/${p.id}` })).json()).toEqual({ deleted: p.id });
    expect(existsSync(join(root, 'presets', 'audio-fx', `${p.id}.json`))).toBe(false);
    expect((await app.inject(`/editor/presets/audio-fx/${p.id}`)).statusCode).toBe(404);
    await app.close();
  });

  it('refuses bad names, duplicate names, invalid values, unknown kinds and any change to a built-in', async () => {
    const app = await make();
    const post = (payload: object) => app.inject({ method: 'POST', url: '/editor/presets', payload });
    const mine = (await post({ kind: 'audio-fx', name: 'Mic A', value: { hpfHz: 80 } })).json<PresetResponse>().preset;
    const other = (await post({ kind: 'audio-fx', name: 'Mic B', value: { hpfHz: 80 } })).json<PresetResponse>().preset;
    const cases: [Awaited<ReturnType<typeof post>>, number, string][] = [
      [await post({ kind: 'audio-fx', name: '', value: { hpfHz: 80 } }), 400, 'invalid_preset_name'],
      [await post({ kind: 'audio-fx', name: 'x'.repeat(41), value: { hpfHz: 80 } }), 400, 'invalid_preset_name'],
      [await post({ kind: 'audio-fx', name: 42, value: { hpfHz: 80 } }), 400, 'invalid_preset_name'],
      [await post({ kind: 'audio-fx', name: ' mic  a ', value: { hpfHz: 80 } }), 409, 'preset_name_taken'], // case and spacing insensitive
      [await post({ kind: 'audio-fx', name: '야외 목소리', value: { hpfHz: 80 } }), 409, 'preset_name_taken'], // built-in names are taken too
      [await post({ kind: 'audio-fx', name: 'bad value', value: { hpfHz: 5 } }), 400, 'invalid_preset'],
      [await post({ kind: 'audio-fx', name: 'array', value: [1] }), 400, 'invalid_preset'],
      [await post({ kind: 'grade', name: 'string', value: 'rm -rf' }), 400, 'invalid_preset'],
      [await post({ kind: 'grade', name: 'big', value: { blob: 'x'.repeat(MAX_PRESET_BYTES) } }), 413, 'preset_too_large'],
      [await post({ kind: 'scripts', name: 'n', value: {} }), 400, 'invalid_preset_kind'],
      [await app.inject('/editor/presets?kind=nope'), 400, 'invalid_preset_kind'],
      [await app.inject({ method: 'PUT', url: `/editor/presets/audio-fx/${other.id}`, payload: { name: 'MIC A' } }), 409, 'preset_name_taken'],
      [await app.inject({ method: 'PUT', url: `/editor/presets/audio-fx/${other.id}`, payload: {} }), 400, 'invalid_request'],
      [await app.inject({ method: 'PUT', url: `/editor/presets/audio-fx/${other.id}`, payload: { value: { hpfHz: 9999 } } }), 400, 'invalid_preset'],
      [await app.inject({ method: 'PUT', url: '/editor/presets/audio-fx/raw', payload: { name: 'mine' } }), 403, 'preset_builtin'],
      [await app.inject({ method: 'DELETE', url: '/editor/presets/audio-fx/raw' }), 403, 'preset_builtin'],
      [await app.inject({ method: 'DELETE', url: '/editor/presets/audio-fx/..%2F..%2Fx' }), 404, 'preset_not_found'],
      [await app.inject(`/editor/presets/grade/${mine.id}`), 404, 'preset_not_found'], // right id, wrong kind
    ];
    for (const [res, status, code] of cases) {
      expect([res.statusCode, res.json().error.code]).toEqual([status, code]);
      expect(res.json().error.message).toMatch(/[가-힣]/);
    }
    // Renaming to its own name (different case) is allowed.
    expect((await app.inject({ method: 'PUT', url: `/editor/presets/audio-fx/${mine.id}`, payload: { name: 'mic a' } })).statusCode).toBe(200);
    expect(readdirSync(join(root, 'presets', 'audio-fx')).sort()).toEqual([`${mine.id}.json`, `${other.id}.json`].sort());
    await app.close();
  });

  it('treats a preset as data only: values are stored as plain JSON and stray or damaged files are ignored', async () => {
    const lib = presetLibrary(root);
    const value = { cmd: '$(touch /tmp/x)', path: '../../etc/passwd', __proto__: { polluted: true }, when: new Date(0), fn: undefined };
    const p = lib.create('export', 'weird', value);
    expect(p.value).toEqual({ cmd: '$(touch /tmp/x)', path: '../../etc/passwd', when: '1970-01-01T00:00:00.000Z' });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    const dir = join(root, 'presets', 'export');
    writeFileSync(join(dir, 'not-a-preset.json'), '{}');
    writeFileSync(join(dir, '11111111-1111-4111-8111-111111111111.json'), '{broken');
    writeFileSync(join(dir, 'evil.js'), 'throw 1');
    mkdirSync(join(root, 'presets', 'unknown-kind'), { recursive: true });
    expect(lib.list('export').map((x: Preset) => x.id)).toEqual([p.id]);
    expect(lib.list().map((x) => x.kind)).toEqual(['audio-fx', 'audio-fx', 'export']);
    expect(() => registerPresetKind('nope' as never, { validate: () => true })).toThrow();
    // A validator that throws is a refusal, not a crash.
    registerPresetKind('grade', { validate: () => { throw new Error('boom'); } });
    expect(() => lib.create('grade', 'g', {})).toThrow(HttpError);
  });

  it('seeds contract built-ins when they exist and stays quiet when they do not', async () => {
    resetPresetKinds();
    const loaded: string[] = [];
    const seeded = await seedContractPresets(async (path) => {
      loaded.push(path);
      if (path.endsWith('editor-audio.ts')) return { AUDIO_FX_PRESETS: [{ id: 'voice-room', title: '실내 목소리', tooltip: '울림을 줄입니다.', fx: { hpfHz: 80 } }, { id: 'broken' }] };
      if (path.endsWith('editor-grade.ts')) throw new Error('module not found');
      return { CAPTION_PRESETS: { 'clean-bottom': { title: '기본', style: { preset: 'clean-bottom' } } } };
    });
    expect(seeded).toEqual(['audio-fx', 'caption-style']);
    expect(loaded).toHaveLength(3);
    const lib = presetLibrary(root);
    expect(lib.list('audio-fx')).toEqual([{ id: 'voice-room', kind: 'audio-fx', name: '실내 목소리', value: { hpfHz: 80 }, builtin: true, tooltip: '울림을 줄입니다.' }]);
    expect(lib.list('caption-style')).toEqual([{ id: 'clean-bottom', kind: 'caption-style', name: '기본', value: { preset: 'clean-bottom' }, builtin: true }]);
    // An existing registration wins over seeding; the real contract (whatever has landed) never throws.
    registerPresetKind('audio-fx', { validate: () => true });
    expect(await seedContractPresets(async () => ({ AUDIO_FX_PRESETS: [{ id: 'x', title: 'x', fx: {} }] }))).toEqual([]);
    resetPresetKinds();
    const real = await seedContractPresets();
    for (const k of real) expect(PRESET_KINDS).toContain(k);
  });
});
