import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildContextTools, makeAgentContext } from '../src/theia-agent/context.ts';
import { getTheiaRuntime, runTheiaSession } from '../src/theia-agent/runtime.mjs';
import type { TheiaDecision, TheiaRuntime, TheiaRuntimeEvent, TheiaSessionOptions, TheiaTool } from '../src/theia-agent/runtime.mjs';

const cases = [
  { runtime: 'senpi', pkg: '@code-yeongyu/senpi', version: '2026.11.21-2' },
  { runtime: 'pi', pkg: '@earendil-works/pi-coding-agent', version: '1.8.0' },
] as const;
const params = { type: 'object', properties: {}, additionalProperties: false };
const tool = (name: string, execute: TheiaTool['execute'], terminal = false): TheiaTool => ({ name, description: name, parameters: params, execute, terminal });
const pick = (name: string, args = {}): TheiaDecision => ({ type: 'tool', name, args });
const finish = (text: string): TheiaDecision => ({ type: 'finish', text });
const base = { instruction: 'Use only this edit window.', maxModelTurns: 2, tools: [] };
let dir: string, home: string, scratch: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'theia-native-compare-')); home = join(dir, 'home'); scratch = join(dir, 'scratch');
  await Promise.all([mkdir(home), mkdir(scratch)]);
  for (const k of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']) vi.stubEnv(k, home);
  for (const k of ['TMP', 'TEMP', 'TMPDIR']) vi.stubEnv(k, scratch);
  vi.stubEnv('OPENAI_API_KEY', 'synthetic-environment-canary');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  try { expect(await readdir(home)).toEqual([]); expect(await readdir(scratch)).toEqual([]); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

it('validates the operator selector exactly and never interprets it as a module or silently defaults after an error', async () => {
  vi.stubEnv('THEIA_AGENT_RUNTIME', undefined); expect(getTheiaRuntime()).toBe('senpi');
  for (const value of ['pi', 'senpi']) { vi.stubEnv('THEIA_AGENT_RUNTIME', value); expect(getTheiaRuntime()).toBe(value); }
  const decide = vi.fn(async () => finish('unused'));
  for (const value of ['', ' PI ', 'PI', 'unknown', '/not/a/module', '__proto__']) {
    vi.stubEnv('THEIA_AGENT_RUNTIME', value); expect(() => getTheiaRuntime()).toThrow(/Invalid Theia runtime/);
    await expect(runTheiaSession({ ...base, runtime: value as TheiaRuntime, decide })).rejects.toThrow(/Invalid Theia runtime/);
  }
  expect(decide).not.toHaveBeenCalled();
});

// The entry instrumentation re-exports the pinned implementation; it neither
// implements tools/dispatch nor replaces the model loop. Other cases use the
// ordinary package entry without instrumentation. No disk audit hooks in production.
async function observedEntry(pkg: string) {
  const real = pkg === '@code-yeongyu/senpi' && process.env.THEIA_SENPI_SDK_ENTRY
    ? pathToFileURL(process.env.THEIA_SENPI_SDK_ENTRY).href : import.meta.resolve(pkg);
  const manifest = findPackageJSON(real), ai = findPackageJSON('@earendil-works/pi-ai', real);
  if (!manifest || !ai) throw new Error('Both pinned workspace SDKs and their actual dependencies are required');
  const loc = join(dir, 'probe'), deps = join(loc, 'node_modules', '@earendil-works'); await mkdir(deps, { recursive: true });
  await copyFile(manifest, join(loc, 'package.json')); await symlink(dirname(ai), join(deps, 'pi-ai'), 'dir');
  const entry = join(loc, 'observed.mjs');
  await writeFile(entry, `export * from ${JSON.stringify(real)};
import { createAgentSession as actual } from ${JSON.stringify(real)};
import assert from 'node:assert/strict'; import { homedir, userInfo } from 'node:os'; import { isMainThread, workerData } from 'node:worker_threads';
assert.equal(isMainThread,false); assert.equal(process.cwd(),homedir()); assert.equal(homedir(),userInfo().homedir); assert.equal(homedir(),process.env.HOME);
assert.equal(process.env.OPENAI_API_KEY,undefined); assert.equal(process.env.PATH,''); assert.equal(process.env.NODE_OPTIONS,undefined);
assert.equal(await fetch('data:text/plain,isolated').then(()=>true,()=>false),false);
assert.ok(!JSON.stringify(workerData).includes('cue-proof-'));
export async function createAgentSession(options) {
  const r=options.resourceLoader; assert.deepEqual(r.getExtensions().extensions,[]); assert.deepEqual(r.getSkills().skills,[]);
  assert.deepEqual(r.getAgentsFiles().agentsFiles,[]); assert.deepEqual(r.getPrompts().prompts,[]);
  assert.equal(options.sessionManager.getSessionFile(),undefined);
  const x=await actual(options), s=x.session; const prompt=s.prompt.bind(s);
  s.prompt=async (...args)=>{ await prompt(...args);
    const messages=s.messages; const receipts=messages.filter(m=>m.role==='toolResult');
    assert.deepEqual(receipts.map(r=>r.toolName),['read_caption_window','accept_cue']);
    for(const r of receipts) assert.deepEqual(r.content,[{type:'text',text:r.toolCallId}]);
    assert.ok(!JSON.stringify(messages).includes('cue-proof-'));
    const responses=messages.filter(m=>m.role==='assistant');
    assert.deepEqual(responses.map(m=>m.stopReason),['toolUse','toolUse']);
  }; return x;
}`);
  return entry;
}

describe.each(cases)('$runtime $version: genuine local SDK and Theia host', ({ runtime, pkg, version }) => {
  it('dispatches the real caption-window tool; only the host consumes its fresh result before terminal handoff', async () => {
    const text = `cue-proof-${randomBytes(6).toString('hex')}`;
    const ctx = makeAgentContext({ projectId: 'test-project', role: 'caption', brief: { consent: true, shareText: true },
      evidence: { projectId: 'test-project', data: { sequenceDurationMs: 500, captionTextShared: true,
        captions: [{ startMs: 35, endMs: 95, text, caption_id: 'cap7' }] } } });
    const read = buildContextTools(ctx).find(t => t.name === 'read_caption_window')!;
    const execute = vi.fn(read.execute.bind(read)); const accepted = vi.fn();
    let selected: string | undefined;
    const decide = vi.fn<TheiaSessionOptions['decide']>(async ({ turn, remaining, history, signal }) => {
      expect(signal.aborted).toBe(false); expect(remaining).toBe(3 - turn);
      if (turn === 1) { expect(history).toEqual([]); return pick(read.name, { offset: 0, limit: 1 }); }
      expect(history).toEqual([{ name: read.name, args: { offset: 0, limit: 1 }, result: { kind: 'untrusted-caption-data',
        items: [{ startMs: 35, endMs: 95, caption_id: 'cap7', text }], nextOffset: null } }]);
      selected = (history[0]!.result as { items: { text: string }[] }).items[0]!.text;
      return pick('accept_cue');
    });
    const events: TheiaRuntimeEvent[] = [];
    const result = await runTheiaSession({ ...base, runtime, sdkEntry: await observedEntry(pkg), decide,
      tools: [{ ...read, execute }, tool('accept_cue', () => { accepted(selected); }, true)], onEvent: e => { events.push(e); } });
    expect(result).toEqual({ runtime, version, toolCalls: [read.name, 'accept_cue'], modelTurns: 2, text: '' });
    expect(execute).toHaveBeenCalledTimes(1); expect(accepted.mock.calls).toEqual([[text]]); expect(decide).toHaveBeenCalledTimes(2);
    expect(events.map(e => e.type)).toEqual(['model.turn', 'tool.start', 'tool.end', 'model.turn', 'tool.start', 'tool.end']);
    expect(events.at(-1)).toEqual({ type: 'tool.end', name: 'accept_cue', turn: 2, ok: true });
  });
  it('returns exact finish text with an empty tool surface and no other engine lookup', async () => {
    if (runtime === 'pi') vi.stubEnv('THEIA_SENPI_SDK_ENTRY', join(dir, 'unavailable'));
    const decide = vi.fn(async () => finish('verbatim\n local response'));
    expect(await runTheiaSession({ ...base, runtime, decide })).toEqual({ runtime, version, modelTurns: 1, toolCalls: [], text: 'verbatim\n local response' });
    expect(decide).toHaveBeenCalledTimes(1);
  });
  it('denies a builtin outside the palette without any host tool executing', async () => {
    const execute = vi.fn(), decide = vi.fn(async () => pick('bash'));
    await expect(runTheiaSession({ ...base, runtime, tools: [tool('allowed', execute)], decide })).rejects.toThrow(/not allowed/);
    expect(decide).toHaveBeenCalledTimes(1); expect(execute).not.toHaveBeenCalled();
  });
  it('enforces the decision budget before a second callback', async () => {
    const execute = vi.fn(() => 1), decide = vi.fn(async () => pick('metered'));
    await expect(runTheiaSession({ ...base, runtime, maxModelTurns: 1, tools: [tool('metered', execute)], decide })).rejects.toThrow(/budget exhausted/);
    expect(decide).toHaveBeenCalledTimes(1); expect(execute).toHaveBeenCalledTimes(1);
  });
  it('preserves the exact transport failure and never retries', async () => {
    const error = Object.assign(new Error('synthetic transport limit'), { code: 'agent_limit' });
    const decide = vi.fn(async () => { throw error; });
    await expect(runTheiaSession({ ...base, runtime, decide })).rejects.toBe(error); expect(decide).toHaveBeenCalledTimes(1);
  });
  it('cancels before dispatch and prevents late host work', async () => {
    const controller = new AbortController(), execute = vi.fn(), decide = vi.fn(async () => pick('late'));
    await expect(runTheiaSession({ ...base, runtime, signal: controller.signal, decide, tools: [tool('late', execute)],
      onEvent: e => { if (e.type === 'tool.start') controller.abort(); } })).rejects.toMatchObject({ name: 'AbortError' });
    expect(decide).toHaveBeenCalledTimes(1); expect(execute).not.toHaveBeenCalled();
  });
  it('rejects the other pinned package before a decision, import or fallback', async () => {
    const other = cases.find(c => c.runtime !== runtime)!;
    const entry = join(dir, 'wrong.mjs'); await writeFile(join(dir, 'package.json'), JSON.stringify({ name: other.pkg, version: other.version }));
    await writeFile(entry, 'throw new Error("must not import me");'); const decide = vi.fn(async () => finish('unused'));
    await expect(runTheiaSession({ ...base, runtime, sdkEntry: entry, decide })).rejects.toThrow(`requires ${pkg}@${version}; found ${other.pkg}@${other.version}`);
    expect(decide).not.toHaveBeenCalled();
  });
});
