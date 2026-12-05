#!/usr/bin/env node
// Theia: one local command for the editor, its tools and its local audio models.
//   pnpm theia doctor                        what is installed, what is missing and how to fix it
//   pnpm theia start                         editor + API on this Mac (loopback only)
//   pnpm theia tools | call | workflow | mcp-config   the deterministic editing tools (same as the editor uses)
//   pnpm theia tools check [--json] [--tool name] [--skip-models]   tool quality scorecard, in-process on a temp data root (docs/tool-quality.md)
//   pnpm theia skills | skill <id> <project> ['<json args>']   run a skill (a fixed recipe of the same tools) and print its steps
//   pnpm theia audio capabilities            which local speech models can run here
//   pnpm theia audio enhance IN OUT [--wet 0.7]       local noise reduction (DeepFilterNet), blended with the original
//   pnpm theia audio diarize IN              who speaks when (local Sortformer), JSON
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { doctor, printDoctor } from './theia-doctor.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const [command, ...rest] = process.argv.slice(2);
// The child's exit code becomes ours; a child killed by a signal (code null) exits 1.
const spawnAndExit = (cmd, args) => spawn(cmd, args, { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1));
const run = (file, args) => spawnAndExit(process.execPath, [join(here, file), ...args]);
const python = process.env.THEIA_AUDIO_PYTHON || join(homedir(), '.local/share/uv/tools/mlx-audio/bin/python');
const usage = `Theia (local video editing workbench)

  pnpm theia doctor [--json]             check what is installed and how to fix what is missing
  pnpm theia start                       open the editor on this Mac
  pnpm theia accounts setup-claude        install the verified Claude Console helper in this checkout only
  pnpm theia --version
  pnpm theia tools                       list editing tools
  pnpm theia call <tool> '<json>'        run one tool
  pnpm theia tools check [--json] [--tool name] [--skip-models]   score every tool (contract, behaviour, safety, coverage); needs no server
  pnpm theia workflow ...                plan, review and save an edit from the terminal
  pnpm theia mcp-config                  print optional external MCP client connection snippets
  pnpm theia skills                      list skills (recipes made of those tools)
  pnpm theia skill <id> <project> ['<json args>']   run one on a new draft; prints each step as it finishes
  pnpm theia audio capabilities          local speech models available here
  pnpm theia audio enhance IN.wav OUT.wav [--wet 0.7]
  pnpm theia audio diarize IN.wav

Native Theia agents run with THEIA_AGENT_RUNTIME=senpi (default) or pi.
Set THEIA_LMSTUDIO_MODEL or THEIA_OLLAMA_MODEL on the server to the local model ID;
optionally select its provider with THEIA_NATIVE_DEFAULT=lmstudio-local|ollama-local.
Deterministic editing tools need neither a model nor a model-agent CLI.
`;
function capabilities() {
  const has = existsSync(python);
  const probe = has ? spawnSync(python, ['-c', 'import mlx_audio.sts.models.deepfilternet, mlx_audio.vad.utils'], { encoding: 'utf8' }) : null;
  const ready = !!probe && probe.status === 0;
  return {
    runtime: ready ? 'mlx-audio' : null,
    enhance: ready, diarize: ready,
    install: ready ? null : 'uv tool install mlx-audio   (Apple silicon; models download once from Hugging Face on first use)',
    separate_stems: false,
    note: 'Everything runs on this Mac. Music/voice stem separation is not included.',
  };
}
// Thin client of /editor/skills: the server runs the recipe; this only starts it and prints the steps as they finish.
async function skills(cmd, args) {
  const base = (process.env.STUDIO_API_URL || 'http://127.0.0.1:4317').replace(/\/+$/, '');
  const headers = { 'x-studio-client': 'agent' };
  const api = async (method, path, body) => {
    let res;
    try { res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); }
    catch { process.stderr.write(`Theia is not running at ${base}. Start it with: pnpm theia start\n`); process.exit(1); }
    const json = await res.json().catch(() => null);
    if (!res.ok) { process.stdout.write(`${JSON.stringify(json ?? { error: { code: 'http_' + res.status } }, null, 2)}\n`); process.exit(1); }
    return json;
  };
  if (cmd === 'skills') {
    for (const s of (await api('GET', '/editor/skills')).skills) process.stdout.write(`${s.id.padEnd(12)} ${s.slash.join(' ').padEnd(22)} ${s.title.ko} | ${s.description.en}\n             ${s.steps.join(' -> ')}\n`);
    return;
  }
  const [skill, project, raw] = args;
  if (!skill || !project) { process.stderr.write("usage: pnpm theia skill <id> <project_id> ['<json args>']   (ids: pnpm theia skills; projects: pnpm theia call list_projects '{}')\n"); process.exit(2); }
  let extra;
  if (raw !== undefined) { try { extra = JSON.parse(raw); } catch { process.stderr.write('the third argument must be JSON, e.g. \'{"padding_ms":150}\'\n'); process.exit(2); } }
  const { id } = await api('POST', '/editor/skills/runs', { skill, project_id: project, ...(extra === undefined ? {} : { args: extra }) });
  const mark = { done: 'ok  ', skipped: 'skip', failed: 'FAIL' }, printed = new Set();
  let stopping = false;
  process.on('SIGINT', () => { if (stopping) process.exit(130); stopping = true; api('DELETE', `/editor/skills/runs/${id}`).catch(() => {}); });
  for (;;) {
    const run = await api('GET', `/editor/skills/runs/${id}`);
    for (const s of run.steps) {
      if (printed.has(s.n) || !mark[s.status]) continue;
      printed.add(s.n);
      process.stdout.write(`${s.n}/${run.steps.length} ${mark[s.status]} ${s.tool.padEnd(24)} ${s.summary?.ko ?? ''}${s.ms === null ? '' : `  (${s.ms} ms)`}\n`);
    }
    if (run.status !== 'running') {
      process.stdout.write(`${run.status}${run.draft_id ? `  draft ${run.draft_id}` : ''}\n${run.result?.summary?.ko ?? ''}\n${run.result?.summary?.en ?? ''}\n`);
      process.exit(run.status === 'ready' ? 0 : 1);
    }
    await new Promise((ok) => setTimeout(ok, 400));
  }
}
if (command === '--version' || command === 'version') process.stdout.write(`${JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version}\n`);
else if (command === 'doctor') {
  const result = await doctor();
  if (rest.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`); else printDoctor(result);
  process.exit(result.ready ? 0 : 1);
} else if (command === 'start') run('studio-dev.mjs', rest);
else if (command === 'accounts' && rest.length === 1 && rest[0] === 'setup-claude') run('setup-claude-account.mjs', []);
else if (command === 'tools' && rest[0] === 'check') {
  // In-process: builds the tool registry on a temp data root, so no server (and none of the editor ports) is involved.
  const env = { ...process.env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin:${join(homedir(), '.local/bin')}` };
  spawn(process.execPath, [join(here, '..', 'apps/server/src/editor/tool-check-cli.ts'), ...rest.slice(1)], { stdio: 'inherit', env, cwd: join(here, '..', 'apps/server') }).on('exit', (code) => process.exit(code ?? 1));
} else if (['tools', 'call', 'workflow', 'mcp-config'].includes(command)) run('cutroom.mjs', [command, ...rest]);
else if (command === 'skills' || command === 'skill') await skills(command, rest);
else if (command === 'audio') {
  const [sub, ...args] = rest;
  if (sub === 'capabilities') process.stdout.write(`${JSON.stringify(capabilities(), null, 2)}\n`);
  else if (sub === 'enhance' || sub === 'diarize') {
    const c = capabilities();
    if (!c.runtime) { process.stdout.write(`${JSON.stringify({ error: { code: 'audio_runtime_missing', hint: c.install } }, null, 2)}\n`); process.exit(1); }
    spawnAndExit(python, [join(here, 'theia-audio.py'), sub, ...args]);
  } else { process.stderr.write(usage); process.exit(2); }
} else { process.stderr.write(usage); process.exit(command && !['help', '--help', '-h'].includes(command) ? 2 : 0); }
