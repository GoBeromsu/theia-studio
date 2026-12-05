import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runWorkflow } from './cutroom-workflow.mjs';

const cli = fileURLToPath(new URL('./theia.mjs', import.meta.url));
// Exercise the real controller entry, but simulate all subprocesses, use an empty home, and refuse all HTTP.
// Record calls even when doctor catches a thrown probe error. A regression cannot launch a real CLI or infer a model.
const probe = 'data:text/javascript,' + encodeURIComponent(`
  import cp from 'node:child_process'; import { appendFileSync } from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
  const log = (cmd, args) => appendFileSync(process.env.PROBE_LOG, JSON.stringify([cmd, ...args]) + '\\n');
  cp.spawnSync = (cmd, args) => {
    log(cmd, args);
    if (cmd === 'pnpm') return { status: 0, stdout: '10.32.1', stderr: '' };
    if (cmd === 'ffmpeg') return { status: 0, stdout: 'ffmpeg libx264 drawtext ass equalizer loudnorm', stderr: '' };
    if (cmd === '/usr/bin/which' && args[0] === 'ffprobe') return { status: 0, stdout: '/mock/ffprobe', stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  };
  for (const fn of ['spawn', 'exec', 'execFile', 'execSync', 'execFileSync', 'fork']) cp[fn] = (...args) => { log(fn, [String(args[0])]); throw Error('unexpected subprocess'); };
  syncBuiltinESMExports(); globalThis.fetch = (...args) => { log('fetch', [String(args[0])]); throw Error('unexpected network call'); };
`);

function doctor(vars = {}) {
  const home = mkdtempSync(join(tmpdir(), 'theia-doctor-test-'));
  try {
    const log = join(home, 'calls.jsonl');
    const child = spawnSync(process.execPath, ['--import', probe, cli, 'doctor', '--json'], {
      encoding: 'utf8', env: { HOME: home, PATH: '', STUDIO_DATA_ROOT: home, STUDIO_PORT: '0', STUDIO_WEB_PORT: '0', PROBE_LOG: log, ...vars },
    });
    assert.ifError(child.error);
    const { checks } = JSON.parse(child.stdout);
    const allowed = new Set(['pnpm --version', 'ffmpeg -hide_banner -version', 'ffmpeg -hide_banner -encoders', 'ffmpeg -hide_banner -filters',
      '/usr/bin/which ffprobe', '/usr/bin/which swiftc', '/usr/bin/which mlx_whisper']);
    for (const args of readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))) assert(allowed.has(args.join(' ')), `unexpected doctor probe: ${args.join(' ')}`);
    assert.doesNotMatch(child.stdout, /claude|codex|antigravity|\bgjc\b|login/i);
    return Object.fromEntries(checks.map((row) => [row.name, row]));
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('doctor identifies optional native configuration without checking accounts, executables, or connectivity', () => {
  const empty = doctor();
  assert.match(empty['Theia agent runtime'].detail, /senpi selected \(not started\)/);
  assert.equal(empty['Native model configuration'].ok, false);
  assert.equal(empty['Native model configuration'].level, 'optional');
  for (const [provider, key] of [['lmstudio-local', 'THEIA_LMSTUDIO_MODEL'], ['ollama-local', 'THEIA_OLLAMA_MODEL']]) {
    const valid = doctor({ THEIA_AGENT_RUNTIME: 'pi', [key]: 'offline-fixture', THEIA_NATIVE_DEFAULT: provider });
    assert.match(valid['Theia agent runtime'].detail, /pi selected/);
    assert.equal(valid['Native model configuration'].ok, true);
    assert(valid['Native model configuration'].detail.includes(provider));
    assert.match(valid['Native model configuration'].detail, /connection not tested/);
  }
});

test('doctor never treats a different configured backend as the requested default or an invalid runtime as ready', () => {
  const wrong = doctor({ THEIA_AGENT_RUNTIME: 'external', THEIA_OLLAMA_MODEL: 'offline-fixture', THEIA_NATIVE_DEFAULT: 'lmstudio-local' });
  assert.equal(wrong['Theia agent runtime'].ok, false);
  assert.equal(wrong['Native model configuration'].ok, false);
  assert.match(wrong['Native model configuration'].detail, /no model ID configured for lmstudio-local/);
  assert.equal(doctor({ THEIA_LMSTUDIO_MODEL: 'offline-fixture', THEIA_NATIVE_DEFAULT: 'unknown' })['Native model configuration'].ok, false);
  const two = doctor({ THEIA_LMSTUDIO_MODEL: 'one', THEIA_OLLAMA_MODEL: 'two' });
  assert.match(two['Native model configuration'].detail, /select a provider or set THEIA_NATIVE_DEFAULT/);
});

test('controller help explains embedded agents and labels external MCP clients optional', () => {
  const help = spawnSync(process.execPath, [cli, '--help'], { env: {}, encoding: 'utf8' });
  assert.equal(help.status, 0); assert.match(help.stderr, /THEIA_AGENT_RUNTIME=senpi \(default\) or pi/);
  for (const key of ['THEIA_LMSTUDIO_MODEL', 'THEIA_OLLAMA_MODEL', 'THEIA_NATIVE_DEFAULT']) assert(help.stderr.includes(key));
  const mcp = spawnSync(process.execPath, [cli, 'mcp-config'], { env: {}, encoding: 'utf8' });
  assert.equal(mcp.status, 0); assert.match(mcp.stdout, /Optional external clients; not required/);
  assert(mcp.stdout.indexOf('Any compatible MCP client') < mcp.stdout.indexOf('Optional client: Claude Code'));
  assert.match(mcp.stdout, /Optional client: Codex/);
});

const flags = ['project_1', '--roles', 'cut,audio', '--brief', 'fixture', '--share-text', 'no', '--share-frames', 'no'];
test('crew refuses legacy/external providers and missing local-model consent before reading a project', async () => {
  const dead = 'http://127.0.0.1:1';
  for (const provider of ['claude-code', 'codex-chatgpt', 'gjc-openai-codex', 'google-antigravity', 'local', 'mock', '']) {
    for (const cmd of ['crew-plan', 'crew-start']) {
      const denied = await runWorkflow([cmd, ...flags, '--provider', provider, ...(cmd === 'crew-start' ? ['--consent-provider'] : [])], dead);
      assert.equal(denied.error.code, 'unknown_provider'); assert.deepEqual(denied.calls, []);
    }
  }
  const missing = await runWorkflow(['crew-start', ...flags], dead);
  assert.equal(missing.error.code, 'consent_required'); assert.match(missing.error.hint, /local model/); assert.deepEqual(missing.calls, []);
});

test('crew forwards native provider IDs and explicit consent, leaves unoverridden choices to the server and reports stored identities verbatim', async () => {
  const posts = [];
  const server = createServer(async (req, res) => {
    let bytes = ''; for await (const chunk of req) bytes += chunk;
    const body = bytes ? JSON.parse(bytes) : null;
    const route = req.url;
    let result;
    if (route === '/editor/tools/get_project') result = { revision: 1, duration_ms: 1000, sequence: { clips: [] }, project: {} };
    else if (route === '/editor/crew/jobs/old') result = { id: 'old', status: 'ready', agents: [{ role: 'cut', provider: 'claude-code', model: 'archived' }] };
    else { posts.push({ route, body }); result = route.endsWith('/plan') ? { total: 2 } : { id: 'new', status: 'running', agents: [{ role: 'cut', ...body.overrides.cut }] }; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(result));
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await runWorkflow(['crew-plan', ...flags], base)).result.total, 2);
    assert(!Object.hasOwn(posts[0].body, 'overrides')); assert.equal(posts[0].body.consent, false); assert.equal(posts[0].body.nativeOnly, true);
    for (const id of ['lmstudio-local', 'ollama-local']) {
      const started = await runWorkflow(['crew-start', ...flags, '--provider', id, '--model', 'fixture', '--consent-provider'], base);
      assert.equal(started.result.agents[0].provider, id);
      assert.deepEqual(posts.at(-1).body.overrides, { cut: { provider: id, model: 'fixture' }, audio: { provider: id, model: 'fixture' } });
      assert.equal(posts.at(-1).body.consent, true); assert.equal(posts.at(-1).body.nativeOnly, true);
    }
    const historical = await runWorkflow(['crew-status', 'old'], base);
    assert.equal(historical.result.agents[0].provider, 'claude-code'); assert.equal(historical.result.agents[0].model, 'archived');
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('an already-running legacy server cannot interpret local-model consent as subscription consent', async () => {
  const jobs = [];
  const server = createServer(async (req, res) => {
    let input = ''; for await (const chunk of req) input += chunk;
    const body = JSON.parse(input);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/editor/tools/get_project') return res.end(JSON.stringify({ revision: 1, duration_ms: 1000, sequence: { clips: [] }, project: {} }));
    jobs.push(body);
    // Historical /crew/jobs parse() rejected unknown keys before checking any account or reserving a job.
    if (Object.hasOwn(body, 'nativeOnly')) { res.statusCode = 400; return res.end(JSON.stringify({ error: { code: 'crew_invalid', message: 'unsupported setting' } })); }
    res.end(JSON.stringify({ id: 'wrong-server', status: 'running' }));
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const result = await runWorkflow(['crew-start', ...flags, '--consent-provider'], `http://127.0.0.1:${server.address().port}`);
    assert.equal(result.error.code, 'crew_invalid'); assert.equal(jobs.length, 1); assert.equal(jobs[0].nativeOnly, true);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
