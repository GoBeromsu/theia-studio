// Runs the tool quality checker (src/editor/tool-check.ts) so `pnpm test` fails when any tool fails a check.
// Known exceptions live in src/editor/tool-check.allowlist.json, each with a reason. docs/tool-quality.md explains the rules.
import { describe, expect, it } from 'vitest';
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
