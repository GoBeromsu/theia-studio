import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTheiaRuntime, runTheiaSession } from '../src/theia-agent/runtime.mjs';
import type { TheiaDecision, TheiaRuntimeEvent, TheiaSessionOptions, TheiaTool } from '../src/theia-agent/runtime.mjs';

// These are decisions, not a fake SDK/model/provider. Resolution of the pinned
// Senpi package must succeed: lack of a configured installation is a test failure.
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const empty = { type: 'object', properties: {}, additionalProperties: false };
const op = (name: string, execute: TheiaTool['execute'] = () => undefined, terminal = false): TheiaTool =>
  ({ name, execute, terminal, description: name, parameters: empty });
const pick = (name: string, args = {}): TheiaDecision => ({ type: 'tool', name, args });
const base = (more: Partial<TheiaSessionOptions> = {}): TheiaSessionOptions => ({
  instruction: 'Use the supplied tools for this local editing task.', tools: [], maxModelTurns: 2,
  decide: async () => ({ type: 'finish', text: 'finished' }), ...more,
});
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'theia-runtime-test-'));
  const home = join(dir, 'home'), scratch = join(dir, 'scratch');
  await Promise.all([mkdir(home), mkdir(scratch)]);
  await writeFile(join(home, 'canary'), 'not a credential');
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']) vi.stubEnv(key, home);
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, scratch);
  vi.stubEnv('OPENAI_API_KEY', 'theia-test-synthetic-canary');
  vi.stubEnv('ANTHROPIC_API_KEY', 'theia-test-synthetic-canary');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    expect(await readdir(join(dir, 'scratch'))).toEqual([]);
    expect(await readdir(join(dir, 'home'))).toEqual(['canary']);
    expect(await readFile(join(dir, 'home', 'canary'), 'utf8')).toBe('not a credential');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

describe('embedded production Senpi AgentSession', () => {
  it('keeps legacy direct callers on Senpi unless they explicitly pass the operator choice', async () => {
    vi.stubEnv('THEIA_AGENT_RUNTIME', 'pi');
    expect(getTheiaRuntime()).toBe('pi');
    const result = await runTheiaSession(base());
    expect(result.runtime).toBe('senpi'); expect(result.version).toBe('2026.11.21-2');
  });

  it.each(['blue', 'green'])('dispatches the tool named by the actual %s result and stops locally', async shade => {
    const events: TheiaRuntimeEvent[] = [], executed: string[] = [];
    const secret = Symbol('host-only result'); // not transferable through worker threads
    let calls = 0;
    const result = await runTheiaSession(base({
      tools: [op('inspect', () => ({ shade, secret })), ...['green', 'blue'].map(name => ({
        ...op(name, args => { expect(args).toEqual({ ack: 3 }); executed.push(name); }, true),
        parameters: { type: 'object', properties: { ack: { type: 'integer' } }, required: ['ack'], additionalProperties: false },
      }))],
      decide: async ({ turn, remaining, history, signal }) => {
        calls++;
        expect(signal.aborted).toBe(false);
        expect(remaining).toBe(3 - turn);
        if (!history.length) return pick('inspect');
        expect(history).toEqual([{ name: 'inspect', args: {}, result: { shade, secret } }]);
        return pick((history[0]!.result as { shade: string }).shade, { ack: 3 });
      },
      onEvent: e => { events.push(e); },
    }));
    expect(calls).toBe(2); expect(executed).toEqual([shade]);
    expect(result).toEqual({ runtime: 'senpi', version: '2026.11.21-2', modelTurns: 2, toolCalls: ['inspect', shade], text: '' });
    expect(events).toEqual([
      { type: 'model.turn', turn: 1 }, { type: 'tool.start', name: 'inspect', turn: 1 }, { type: 'tool.end', name: 'inspect', turn: 1, ok: true },
      { type: 'model.turn', turn: 2 }, { type: 'tool.start', name: shade, turn: 2 }, { type: 'tool.end', name: shade, turn: 2, ok: true },
    ]);
  });

  it('returns exact host finish text, accepts no tools, and starts fresh on each run', async () => {
    const decide: TheiaSessionOptions['decide'] = async ({ history }) => {
      expect(history).toEqual([]); return { type: 'finish', text: 'verbatim\n host text' };
    };
    for (let i = 0; i < 2; i++) expect(await runTheiaSession(base({ decide }))).toEqual({
      runtime: 'senpi', version: '2026.11.21-2', toolCalls: [], modelTurns: 1, text: 'verbatim\n host text',
    });
  });

  it('denies unknown tools before any tool callback', async () => {
    const execute = vi.fn();
    await expect(runTheiaSession(base({ tools: [op('known', execute)], decide: async () => pick('bash') }))).rejects.toThrow(/not allowed/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate and empty names before invoking the decision transport', async () => {
    const decide = vi.fn<TheiaSessionOptions['decide']>();
    await expect(runTheiaSession(base({ tools: [op('x'), op('x')], decide }))).rejects.toThrow(/Duplicate/);
    await expect(runTheiaSession(base({ tools: [op(' ')], decide }))).rejects.toThrow(/invalid.*name/i);
    expect(decide).not.toHaveBeenCalled();
  });

  it('enforces the paid turn budget before another decision', async () => {
    const decide = vi.fn(async () => pick('probe')), execute = vi.fn(() => 1);
    await expect(runTheiaSession(base({ decide, tools: [op('probe', execute)], maxModelTurns: 1 }))).rejects.toThrow(/budget exhausted/);
    expect(decide).toHaveBeenCalledTimes(1); expect(execute).toHaveBeenCalledTimes(1);
  });

  it('preserves the original typed host decision failure', async () => {
    const error = Object.assign(new Error('transport response limit'), { code: 'output_limit' });
    await expect(runTheiaSession(base({ decide: async () => { throw error; } }))).rejects.toBe(error);
  });

  it('records failed executions as unsuccessful and never continues or returns success', async () => {
    const events: TheiaRuntimeEvent[] = [], decide = vi.fn(async () => pick('fail'));
    await expect(runTheiaSession(base({ decide, tools: [op('fail', () => { throw new Error('private failure detail'); })], onEvent: e => { events.push(e); } }))).rejects.toThrow(/^Theia tool failed: fail$/);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toEqual({ type: 'tool.end', name: 'fail', turn: 1, ok: false });
  });

  it('enforces SDK parameter validation before executing a tool', async () => {
    const execute = vi.fn(), decide = vi.fn(async () => pick('needs_id'));
    const tool = { ...op('needs_id', execute), parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } };
    await expect(runTheiaSession(base({ decide, tools: [tool] }))).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled(); expect(decide).toHaveBeenCalledTimes(1);
  });

  it('aborts before starting and cancels an already-pending decision without invoking its late tool', async () => {
    const c = new AbortController(), execute = vi.fn(), seen = deferred<AbortSignal>(), late = deferred<TheiaDecision>();
    const decide: TheiaSessionOptions['decide'] = async ({ signal }) => { seen.resolve(signal); return late.promise; };
    const options = base({ decide, tools: [op('late', execute)], signal: c.signal });
    const running = runTheiaSession(options);
    const inner = await Promise.race([seen.promise, running.then(() => { throw new Error('Unexpected completion'); })]);
    c.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect(inner.aborted).toBe(true);
    late.resolve(pick('late')); await Promise.resolve();
    const denied = vi.fn<TheiaSessionOptions['decide']>();
    await expect(runTheiaSession({ ...options, decide: denied })).rejects.toMatchObject({ name: 'AbortError' });
    expect(denied).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
  });

  it.each(['model.turn', 'tool.start'])('rechecks cancellation after %s observers', async at => {
    const controller = new AbortController(), execute = vi.fn(), decide = vi.fn(async () => pick('x'));
    await expect(runTheiaSession(base({ signal: controller.signal, tools: [op('x', execute)], decide,
      onEvent: e => { if (e.type === at) controller.abort(); },
    }))).rejects.toMatchObject({ name: 'AbortError' });
    expect(execute).not.toHaveBeenCalled(); expect(decide).toHaveBeenCalledTimes(at === 'model.turn' ? 0 : 1);
  });

  it('isolates the SDK from ordinary provider credentials and disables worker fetch', async () => {
    // Instrument admission only: this trusted entry re-exports the actual SDK
    // and pi-ai dependency. The other integration cases use its normal entry.
    const installed = process.env.THEIA_SENPI_SDK_ENTRY;
    const real = installed ? pathToFileURL(installed).href : import.meta.resolve('@code-yeongyu/senpi');
    const pkg = findPackageJSON(real), ai = findPackageJSON('@earendil-works/pi-ai', real);
    if (!pkg || !ai) throw new Error('The real pinned Senpi SDK is required');
    const location = join(dir, 'probe'), deps = join(location, 'node_modules', '@earendil-works');
    await mkdir(deps, { recursive: true });
    await copyFile(pkg, join(location, 'package.json'));
    await symlink(dirname(ai), join(deps, 'pi-ai'), 'dir');
    const entry = join(location, 'probe.mjs');
    await writeFile(entry, `export * from ${JSON.stringify(real)};\nimport { isMainThread } from 'node:worker_threads';\nimport { homedir, userInfo } from 'node:os';\nif (homedir() !== process.env.HOME || userInfo().homedir !== process.env.HOME || process.cwd() !== process.env.HOME) throw Error('Worker exposed ambient home or working directory');\nif (isMainThread || process.env.PATH !== '' || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.NODE_OPTIONS) throw Error('Ambient credential/executable exposure');\nif (await fetch('data:text/plain,offline-probe').then(() => true, () => false)) throw Error('SDK fetch is enabled');`);
    expect((await runTheiaSession(base({ sdkEntry: entry }))).text).toBe('finished');
  });

  it('rejects relative/missing and wrong-version overrides without importing them or falling back', async () => {
    const decide = vi.fn<TheiaSessionOptions['decide']>();
    await expect(runTheiaSession(base({ decide, sdkEntry: './dist/index.js' }))).rejects.toThrow(/trusted absolute/);
    await expect(runTheiaSession(base({ decide, sdkEntry: join(dir, 'missing.mjs') }))).rejects.toThrow(/requires.*2026\.11\.21-2/);
    const entry = join(dir, 'unused.mjs');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@code-yeongyu/senpi', version: '0.0.0' }));
    await writeFile(entry, 'throw new Error("must never import an incompatible SDK");');
    await expect(runTheiaSession(base({ decide, sdkEntry: entry }))).rejects.toThrow(/found @code-yeongyu\/senpi@0\.0\.0/);
    expect(decide).not.toHaveBeenCalled();
  });
});
