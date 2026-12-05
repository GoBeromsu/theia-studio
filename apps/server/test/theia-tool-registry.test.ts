import { describe, expect, it, vi } from 'vitest';
import { buildContextTools, makeAgentContext, type AgentContextInput } from '../src/theia-agent/context.ts';
import { createTheiaReadRegistry, THEIA_CONTEXT_TOOL_NAMES, type TheiaReadRegistry } from '../src/theia-agent/tools.ts';

const packet = { sequenceDurationMs: 1000, window: { startMs: 200, endMs: 650 }, captionTextShared: true,
  clips: [{ clip_id: 'c7', startMs: 200, endMs: 400, id: 'private-clip', file: '/private/video.mov', asset_id: 'a2' }],
  captions: [{ caption_id: 'cap87', clip_id: 'c7', startMs: 214, endMs: 274, text: '비공개 대사' }], frames: ['private pixels'], request: 'unrelated instruction' };
const input = (extra: AgentContextInput = {}): AgentContextInput => ({ role: 'audio', projectId: 'private-project',
  brief: { consent: true, shareText: false, shareFrames: false }, evidence: { projectId: 'private-project', role: 'audio', data: packet }, ...extra });
const find = (input: AgentContextInput, registry: TheiaReadRegistry, name: string) => buildContextTools(makeAgentContext(input), { registry }).find(t => t.name === name);
const definition = { name: 'read_scope_band', description: 'Read only the current coarse count.', roles: ['audio'], scopes: ['window'], projection: 'summary',
  args: { detailed: { type: 'boolean' }, unit: { type: 'string', enum: ['clips','seconds'] }, multiplier: { type: 'integer', minimum: 1, maximum: 3 } },
} as const;
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

describe('Theia trusted domain reads', () => {
  it('registers independent strict host code; it receives only its named immutable projection', () => {
    const registry = createTheiaReadRegistry(), used = vi.fn();
    registry.register({ ...definition, read(view, { detailed, unit, multiplier }) {
      expect(Object.keys(view)).toEqual(['summary']); expect(Object.isFrozen(view)).toBe(true); expect(Object.isFrozen(view.summary)).toBe(true);
      expect(JSON.stringify(view)).not.toMatch(/private|pixels|utterance|cap87|c7|대사|instruction/); used();
      return { band: detailed && unit === 'clips' ? view.summary.clipRows ?? 'unknown' : 'coarse', multiplier };
    } });
    const tool = find(input(), registry, 'read_scope_band')!;
    expect(tool.parameters).toEqual({ type: 'object', properties: definition.args, required: ['detailed','unit','multiplier'], additionalProperties: false });
    const ok = { detailed: true, unit: 'clips', multiplier: 2 };
    expect(tool.execute(ok)).toEqual({ band: '1', multiplier: 2 });
    for (const args of [undefined, null, [], 'json', {}, { ...ok, multiplier: 0 }, { ...ok, multiplier: 1.5 }, { ...ok, multiplier: Infinity },
      { ...ok, unit: 'captions' }, { ...ok, detailed: 'true' }, { ...ok, projectId: 'other' }, { ...ok, role: 'director' }, { ...ok, schema: {} },
      { ...ok, execute() {} }, { ...ok, [Symbol('private')]: 0 }, Object.create(ok), Object.defineProperty({ ...ok }, 'unit', { get() { throw new Error('getter invoked'); } })]) {
      expect(() => tool.execute(args)).toThrow('Invalid context tool arguments');
    }
    expect(used).toHaveBeenCalledTimes(1);
    expect(find(input(), createTheiaReadRegistry(), 'read_scope_band')).toBeUndefined();
    // A captured run's palette cannot grow when more trusted code is registered for future runs.
    const oldPalette = buildContextTools(makeAgentContext(input()), { registry });
    registry.register({ ...definition, name: 'read_other_band', read: () => true });
    expect(oldPalette.some(t => t.name === 'read_other_band')).toBe(false);
  });

  it('withholds custom reads without fresh source, consent, projection, role, project and declared current-window scope', () => {
    const r = createTheiaReadRegistry();
    r.register({ ...definition, read: () => 1 });
    r.register({ ...definition, name: 'read_one_clip', projection: 'clips', args: {}, read({ clips }) { return clips[0]!.clip_id; } });
    const mismatch = input().evidence!;
    for (const x of [input({ brief: { consent: false } }), input({ brief: undefined }), input({ evidence: undefined }), input({ role: 'caption' }),
      input({ role: 'unknown-role' }), input({ evidence: { ...mismatch, projectId: 'another-project' } }), input({ evidence: { ...mismatch, role: 'cut' } }),
      input({ role: 'cut', evidence: { ...mismatch, role: 'cut' } }), input({ evidence: { ...mismatch, data: { ...packet, window: undefined } } }),
      input({ evidence: { ...mismatch, data: { ...packet, window: { startMs: 200, endMs: 1001 } } } })]) {
      expect(find(x,r,'read_scope_band')).toBeUndefined(); expect(find(x,r,'read_one_clip')).toBeUndefined();
    }
    const noRows = input({ evidence: { ...mismatch, data: { ...packet, clips: [{ clip_id: 'c9', startMs: 650, endMs: 720 }] } } });
    expect(find(noRows,r,'read_scope_band')).toBeDefined(); expect(find(noRows,r,'read_one_clip')).toBeUndefined();
    const select = find(input(), r, 'read_one_clip')!; expect(select.execute({})).toBe('c7');
    expect(() => select.execute({ window: { startMs: 0, endMs: 200 } })).toThrow();
    expect(() => buildContextTools(makeAgentContext(input()), { registry: JSON.parse('{"register":{}}') })).toThrow();
  });

  it('rejects collisions, non-reads, terminal flags, external descriptors and arbitrary schemas', () => {
    const r = createTheiaReadRegistry(); const good = { ...definition, read: () => false };
    r.register(good);
    for (const name of [...THEIA_CONTEXT_TOOL_NAMES, 'read_scope_band', 'read_edit_evidence','submit_proposal','apply_commands','save_edit_plan','read_shell','read_terminal','read_write_project','read_publish','read_exec','read_scope_band\n']) {
      expect(() => r.register({ ...good, name } as typeof good)).toThrow();
    }
    for (const invalid of [{ ...good, name:'read_test', terminal: true }, { ...good, name:'read_test', parameters:{} }, { ...good, name:'read_test', read:'serialized JavaScript' },
      { ...good, name:'read_test', scopes: ['unavailable'] }, { ...good, name:'read_test', roles:['unknown'] }, { ...good, name:'read_test', projection:'project' },
      { ...good, name:'read_test', args:{ selector:{type:'object',additionalProperties:true} } }, { ...good, name:'read_test', args:{ other:{type:'string'} } },
      { ...good, name:'read_test', args:{ read:{type:'integer',minimum:20,maximum:1} } }, { ...good, name:'read_test', args: { projectId: { type:'string',enum:['another'] } } }]) {
      expect(() => r.register(invalid as unknown as typeof good)).toThrow();
    }
  });

  it('charges escaped UTF-8 bytes against one meter for baseline, new and registered reads; revokes retained readers', () => {
    const registry = createTheiaReadRegistry(), source = '한💿"\\\n'; let n = 2, calls = 0;
    registry.register({ ...definition, args: {}, read() { calls++; return { text: source.repeat(n) }; } });
    const ctx = makeAgentContext(input()), controller = new AbortController();
    const get = (name: string) => palette.find(t => t.name === name)!;
    const palette = buildContextTools(ctx,{ registry, maxResultBytes: 256, maxTotalResultBytes: 256, signal: controller.signal });
    let charged = size(get('read_timeline_summary').execute({}));
    charged += size(get('read_clip_window').execute({ offset:0,limit:1 }));
    const reg = get('read_scope_band'), cost = size({ text:source.repeat(n) });
    const fit = Math.floor((256 - charged) / cost); expect(fit).toBeGreaterThan(0);
    for (let i=0;i<fit;i++) expect(reg.execute({})).toEqual({ text:source.repeat(n) });
    expect(() => reg.execute({})).toThrow('Context tool byte budget exhausted');
    controller.abort('private-reason'); const before = calls;
    for (const tool of palette) expect(() => tool.execute({})).toThrow('Context grant revoked');
    expect(calls).toBe(before);
    n = 25; expect(JSON.stringify({ text:source.repeat(n) }).length).toBeLessThan(256); expect(size({ text:source.repeat(n) })).toBeGreaterThan(256);
    const fresh = buildContextTools(ctx,{ registry,maxResultBytes:256 }).find(t => t.name === 'read_scope_band')!;
    expect(() => fresh.execute({})).toThrow('Context tool byte budget exhausted'); n = 1; expect(fresh.execute({})).toEqual({ text:source });
  });

  it('does not return unsupported objects, invisible fields, unmetered accessor output or a result after mid-read revocation', () => {
    const r = createTheiaReadRegistry(), controller = new AbortController(); let result: unknown;
    r.register({ ...definition, args:{}, read: () => result as never });
    const tool = buildContextTools(makeAgentContext(input()),{registry:r}).find(t => t.name === 'read_scope_band')!;
    for (result of [undefined, Infinity, 1n, new Date(), new Map(), { hidden: undefined }, [1, , 2], Object.defineProperty({},'secret',{value:'x'}),
      { get data(){ throw new Error('getter invoked'); } }, { toJSON(){ return {}; }, raw:'not serialized' }]) expect(() => tool.execute({})).toThrow('Invalid trusted read result');
    r.register({ ...definition, name:'read_revoked_band', args:{}, read() { controller.abort('private reason'); return { ok:true }; } });
    expect(() => buildContextTools(makeAgentContext(input()),{registry:r,signal:controller.signal}).find(t=>t.name==='read_revoked_band')!.execute({})).toThrow('Context grant revoked');
  });
});
