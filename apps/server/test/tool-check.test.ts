// Runs the tool quality checker (src/editor/tool-check.ts) so `pnpm test` fails when any tool fails a check.
// Known exceptions live in src/editor/tool-check.allowlist.json, each with a reason. docs/tool-quality.md explains the rules.
import { existsSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as renders from '../src/editor/render.ts';
import * as registry from '../src/editor/tools.ts';
import { ffmpegAvailable, formatReport, loadAllowlist, runToolCheck, checkContract, diffTree, hashTree } from '../src/editor/tool-check.ts';

const good = {
  name: 'list_things', title: '목록', readOnly: true, destructive: false,
  description: 'List things with their ids and length (ms). Read only: nothing is changed.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['thing_id'], properties: { thing_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Thing id.' }, at_ms: { type: 'integer', minimum: 0, maximum: 1000, description: 'Position in ms.' } } },
} as const;
const ids = (t: Parameters<typeof checkContract>[0], level?: 'fail' | 'warn') => checkContract(t).filter((f) => !level || f.level === level).map((f) => f.id);

describe('tool quality checker: rules', () => {
  it('passes a well-formed tool', () => { expect(checkContract(good as never)).toEqual([]); });
  it('fails a badly named, undescribed, open schema', () => {
    const bad = { name: 'DoThing', title: '', readOnly: true, destructive: true, description: '', inputSchema: { type: 'object', properties: { x: {}, n: { type: 'integer' }, item_id: { type: 'string', description: 'id' } } } };
    const got = ids(bad as never, 'fail');
    for (const id of ['contract.name_verb_noun', 'contract.title', 'contract.description', 'contract.schema_additional', 'contract.property_type', 'contract.property_description', 'contract.numeric_bounds', 'contract.id_limits', 'contract.flags']) expect(got, id).toContain(id);
  });
  it('warns about a missing unit and a one-sided bound', () => {
    const t = { ...good, description: 'List things and return them. Reads only.', inputSchema: { ...good.inputSchema, properties: { at_ms: { type: 'integer', minimum: 0, description: 'Position.' } }, required: [] } };
    expect(ids(t as never, 'warn')).toEqual(expect.arrayContaining(['contract.numeric_bounds', 'contract.units']));
  });
  it('flags a description over the length budget', () => { expect(ids({ ...good, description: `List things. ${'x'.repeat(1600)}` } as never, 'fail')).toContain('contract.description_length'); });
  it('detects what a tool wrote to the data folder', () => {
    const a = new Map([['a', '1'], ['b', '1']]), b = new Map([['a', '2'], ['c', '1']]);
    expect(diffTree(a, b)).toEqual({ added: ['c'], removed: ['b'], changed: ['a'] });
    expect(hashTree('/nonexistent-tool-check-dir').size).toBe(0);
  });
  it('requires a reason for every allowlist entry', () => {
    const list = loadAllowlist();
    for (const e of list) expect(e.reason.length, `${e.tool} ${e.check}`).toBeGreaterThanOrEqual(10);
  });
});

// Hold the real worker at rm(work), after it has published terminal status. Both the
// queue waiter and the read-only handler can release it: whichever arrives first owns cleanup.
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, rm: vi.fn(fs.rm) };
});
function latch() {
  let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}
describe('tool quality checker: render cleanup ownership', () => {
  it.runIf(ffmpegAvailable()).each([false, true])('drains before a read-only probe; injected write = %s', async (write) => {
    const entered = latch(), release = latch(), removed = latch();
    const { rm: remove } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let sawAudio = false, finished = false, overlapped = false, unexpected = '';
    vi.mocked(rm).mockImplementation(async (p, options) => {
      if (typeof p !== 'string' || !p.endsWith('/work')) return remove(p, options);
      sawAudio = existsSync(join(p, 'audio.list')); entered.open(); await release.wait;
      await remove(p, options); finished = true; removed.open();
    });
    const register = renders.registerEditorRender, create = registry.createEditorTools;
    vi.spyOn(renders, 'registerEditorRender').mockImplementation((app, root) => {
      const idle = register(app, root);
      return async () => { await entered.wait; release.open(); await idle(); };
    });
    vi.spyOn(registry, 'createEditorTools').mockImplementation((app, root, services) => {
      const set = create(app, root, services), status = set.tools.find((t) => t.name === 'render_status')!;
      const read = status.handler;
      status.handler = async (args, ctx) => {
        overlapped ||= !finished; release.open(); await removed.wait;
        const r = await read(args, ctx);
        if (write) { unexpected = `renders/${r.render_id}/unexpected.txt`; writeFileSync(join(root, unexpected), 'unexpected'); }
        return r;
      };
      return set;
    });
    try {
      const report = await runToolCheck({ tool: 'render_status', skipModels: true });
      const hashes = report.tools[0]!.findings.filter((f) => f.id === 'contract.readonly_hash');
      expect(sawAudio).toBe(true);
      expect(hashes.map((f) => [f.level, f.message])).toEqual(write ? [['fail', `flagged readOnly but the data root changed: ${unexpected}`]] : []);
      expect(overlapped).toBe(false);
    } finally { release.open(); vi.restoreAllMocks(); vi.mocked(rm).mockImplementation(remove); }
  });
});

describe('tool quality check: every registered tool', () => {
  it('has no failing item (warnings are reported, not enforced)', async () => {
    const report = await runToolCheck({ skipModels: true });
    const fails = [...report.tools.flatMap((t) => t.findings.filter((f) => f.level === 'fail' && !f.allowed).map((f) => `${t.name} ${f.id}: ${f.message}`)),
      ...[...report.registry, ...report.skills].filter((f) => f.level === 'fail' && !f.allowed).map((f) => `(registry) ${f.id}: ${f.message}`)];
    if (fails.length) console.error(`\n${formatReport(report)}`);
    expect(fails).toEqual([]);
    expect(report.summary.tools).toBeGreaterThanOrEqual(49);
    expect(report.stale_allowlist, 'allowlist entries that no longer match a finding: delete them').toEqual([]);
    if (ffmpegAvailable()) expect(report.tools.filter((t) => t.groups.behaviour.status === 'skipped').length, 'only optional-dependency tools may skip').toBeLessThan(report.summary.tools / 2);
  }, 180_000);
});
