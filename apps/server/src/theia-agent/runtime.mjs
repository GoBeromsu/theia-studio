import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';

// This is an operator choice between two exact dependencies, not a module path.
const engines = new Map([
  ['senpi', { label: 'Senpi', pkg: '@code-yeongyu/senpi', pin: '2026.11.21-2' }],
  ['pi', { label: 'Pi', pkg: '@earendil-works/pi-coding-agent', pin: '1.8.0' }],
]);
function checkedEngine(value) {
  if (!engines.has(value)) throw new TypeError('Invalid Theia runtime; expected "senpi" or "pi"');
  return value;
}
/** Read at the product boundary. An unset selector uses Senpi; even an empty
 * or whitespace-only override is a configuration error, not a fallback. */
export function getTheiaRuntime() {
  return checkedEngine(process.env.THEIA_AGENT_RUNTIME ?? 'senpi');
}
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

async function sdkLocation({ pkg: name, pin }, override) {
  if (override !== undefined && (typeof override !== 'string' || !isAbsolute(override))) {
    throw new Error('Theia sdkEntry must be a trusted absolute SDK entry path');
  }
  let entry, pkg;
  try {
    entry = await realpath(override ?? fileURLToPath(import.meta.resolve(name)));
    pkg = JSON.parse(await readFile(findPackageJSON(pathToFileURL(entry)), 'utf8'));
  } catch (cause) {
    throw new Error(`Theia requires ${name}@${pin}; install the pinned project dependency`, { cause });
  }
  if (pkg.name !== name || pkg.version !== pin) {
    throw new Error(`Theia requires ${name}@${pin}; found ${pkg.name}@${pkg.version}`);
  }
  return entry;
}

function jsonCopy(x) {
  // Model arguments and public schemas are JSON. Do not silently drop an
  // unsupported property from a decision and then execute a different call.
  return JSON.parse(JSON.stringify(x, (_key, value) => {
    if (['undefined', 'function', 'symbol', 'bigint'].includes(typeof value) ||
        (typeof value === 'number' && !Number.isFinite(value))) throw new TypeError('Non-JSON tool data');
    return value;
  }));
}

function catalog(tools) {
  if (!Array.isArray(tools)) throw new TypeError('Theia tools must be an array');
  const map = new Map(), definitions = [];
  for (const t of tools) {
    if (!t || typeof t.name !== 'string' || !t.name.trim() || t.name !== t.name.trim()) throw new TypeError('Empty or invalid Theia tool name');
    if (map.has(t.name)) throw new TypeError(`Duplicate Theia tool: ${t.name}`);
    if (typeof t.execute !== 'function' || typeof t.description !== 'string' || !record(t.parameters) || t.parameters.type !== 'object' ||
        (t.terminal !== undefined && typeof t.terminal !== 'boolean')) throw new TypeError(`Invalid Theia tool: ${t.name}`);
    const def = { name: t.name, description: t.description, parameters: jsonCopy(t.parameters), terminal: t.terminal === true };
    definitions.push(def);
    map.set(t.name, { execute: t.execute.bind(t), terminal: def.terminal });
  }
  return { map, definitions };
}

/** A real AgentSession in a same-process worker. Only Theia's host can pay for
 * model decisions or execute domain tools. No credentials cross IPC. */
export async function runTheiaSession({ runtime = 'senpi', instruction, tools, decide, signal, maxModelTurns, onEvent, sdkEntry }) {
  signal?.throwIfAborted();
  const engine = engines.get(checkedEngine(runtime));
  if (typeof instruction !== 'string' || !instruction.trim() || typeof decide !== 'function' ||
      !Number.isSafeInteger(maxModelTurns) || maxModelTurns < 1 || (onEvent !== undefined && typeof onEvent !== 'function')) {
    throw new TypeError('Invalid Theia session instruction, decision callback, or model turn budget');
  }
  const { map, definitions } = catalog(tools);
  const entry = await sdkLocation(engine, sdkEntry !== undefined ? sdkEntry : runtime === 'senpi' ? process.env.THEIA_SENPI_SDK_ENTRY : undefined);
  signal?.throwIfAborted();
  const root = await mkdtemp(join(tmpdir(), `theia-${runtime}-`));
  const lifetime = new AbortController();
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  let worker;
  try {
    active.throwIfAborted();
    worker = new Worker(new URL('./sdk-worker.mjs', import.meta.url), {
      execArgv: [], argv: [], stdout: true, stderr: true,
      env: { HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root, PATH: '', XDG_CONFIG_HOME: root,
        XDG_DATA_HOME: root, XDG_CACHE_HOME: root, XDG_STATE_HOME: root, PI_CODING_AGENT_DIR: root, SENPI_CODING_AGENT_DIR: root,
        PI_OFFLINE: '1', SENPI_OFFLINE: '1', NO_COLOR: '1', CI: '1' },
      workerData: { root, entry, runtime, instruction, definitions },
    });
    worker.stdout.resume(); worker.stderr.resume();
    return await new Promise((resolve, reject) => {
      let settled = false, turns = 0, pending, finished = false, terminal = false;
      const history = [];
      function settle(fn, value) {
        if (!settled) { settled = true; active.removeEventListener('abort', abort); fn(value); }
      }
      const fail = err => settle(reject, err);
      const abort = () => fail(active.reason);
      const guard = () => { active.throwIfAborted(); if (settled) throw new Error('Theia session is closed'); };
      const send = (id, value) => { guard(); worker.postMessage({ id, value }); };
      const emit = async event => { guard(); await onEvent?.(event); guard(); };
      function checkReceipts(receipts) {
        if (!Array.isArray(receipts) || receipts.length !== history.length ||
            !receipts.every((r, i) => r.id === history[i].id && r.name === history[i].name && r.ok === true)) {
          throw new Error(`${engine.label} tool transcript does not match completed Theia calls`);
        }
      }
      async function handle(m) {
        guard();
        switch (m.type) {
          case 'decision': {
            if (pending || finished || terminal) throw new Error(`Unexpected ${engine.label} decision`);
            checkReceipts(m.receipts);
            if (turns >= maxModelTurns) throw new Error(`Theia model turn budget exhausted (${maxModelTurns})`);
            const turn = ++turns;
            await emit({ type: 'model.turn', turn });
            guard();
            const decision = await decide({ turn, remaining: maxModelTurns - turn + 1, signal: active,
              history: history.map(({ name, args, result }) => ({ name, args: structuredClone(args), result })) });
            guard();
            if (decision?.type === 'finish' && typeof decision.text === 'string') {
              finished = true; send(m.id, { type: 'finish', text: decision.text }); return;
            }
            if (decision?.type !== 'tool' || !record(decision.args)) throw new Error('Invalid Theia decision');
            if (!map.has(decision.name)) throw new Error('Requested Theia tool is not allowed');
            const args = jsonCopy(decision.args);
            if (!record(args)) throw new Error('Invalid Theia tool arguments');
            pending = { name: decision.name, args, turn, ran: false };
            send(m.id, { type: 'tool', name: pending.name, args }); return;
          }
          case 'invoke': {
            if (!pending || pending.ran || pending.name !== m.name || !isDeepStrictEqual(jsonCopy(m.args), pending.args)) {
              throw new Error(`${engine.label} dispatched an unapproved tool or changed its arguments`);
            }
            const call = pending;
            call.ran = true; call.id = m.callId;
            await emit({ type: 'tool.start', name: call.name, turn: call.turn });
            try {
              guard();
              call.result = await map.get(call.name).execute(m.args);
            } catch (cause) {
              await emit({ type: 'tool.end', name: call.name, turn: call.turn, ok: false });
              throw new Error(`Theia tool failed: ${call.name}`, { cause });
            }
            // The transport receives only this receipt. Actual results stay in
            // the host ledger and reach the next decision after SDK completion.
            send(m.id, true); return;
          }
          case 'end': {
            if (!pending || !m.ok || !pending.ran || m.callId !== pending.id || m.name !== pending.name) {
              if (pending) await emit({ type: 'tool.end', name: pending.name, turn: pending.turn, ok: false });
              throw new Error(`${engine.label} rejected or failed tool: ${pending?.name ?? '(unapproved)'}`);
            }
            history.push(pending); terminal = map.get(pending.name).terminal;
            await emit({ type: 'tool.end', name: pending.name, turn: pending.turn, ok: true });
            pending = undefined; return;
          }
          case 'complete': {
            if (pending || (!terminal && !finished) || typeof m.text !== 'string') throw new Error(`Incomplete ${engine.label} session`);
            checkReceipts(m.receipts);
            settle(resolve, { runtime, version: engine.pin, toolCalls: history.map(h => h.name), modelTurns: turns, text: m.text }); return;
          }
          case 'error': throw new Error(`The embedded ${engine.label} session failed`, { cause: new Error(m.message) });
          default: throw new Error(`Unexpected ${engine.label} worker message`);
        }
      }
      active.addEventListener('abort', abort, { once: true });
      if (active.aborted) return abort();
      let queue = Promise.resolve();
      worker.on('message', m => { queue = queue.then(() => handle(m)).catch(fail); });
      worker.once('error', fail);
      worker.once('exit', code => fail(new Error(`${engine.label} worker exited before completion (${code})`)));
    });
  } finally {
    lifetime.abort();
    try { if (worker) await worker.terminate(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}
