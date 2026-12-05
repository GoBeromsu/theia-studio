// `pnpm theia doctor`: checks the local editing toolchain. Installs nothing and makes no model or account calls.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const run = (cmd, args) => { try { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 8000 }); return r.status === 0 ? `${r.stdout}${r.stderr}` : null; } catch { return null; } };
const which = (cmd) => (run('/usr/bin/which', [cmd]) ?? '').trim() || null;
const newer = (have, want) => { const a = have.split('.').map(Number), b = want.split('.').map(Number); for (let i = 0; i < b.length; i++) { if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i]; } return true; };
const portFree = (port) => new Promise((resolve) => { const s = createServer(); s.once('error', () => resolve(false)); s.once('listening', () => s.close(() => resolve(true))); s.listen(port, '127.0.0.1'); });

export async function doctor() {
  const checks = [];
  const add = (name, level, ok, detail, fix = null) => checks.push({ name, level, ok, detail, ...(ok || !fix ? {} : { fix }) });
  add('macOS', 'required', process.platform === 'darwin', process.platform === 'darwin' ? `macOS (${process.arch})` : `${process.platform}: Theia is built and tested on macOS`, 'Run on a Mac; other systems are untested.');
  const node = process.versions.node;
  add('Node.js', 'required', newer(node, '24.0.0'), `v${node}`, 'Install Node 24 or newer for the embedded Senpi runtime: brew install node');
  const pnpm = (run('pnpm', ['--version']) ?? '').trim();
  add('pnpm', 'required', !!pnpm, pnpm ? `v${pnpm}` : 'not found', 'npm install -g pnpm@10');
  const ffmpeg = run('ffmpeg', ['-hide_banner', '-version']), ffprobe = which('ffprobe');
  const ffHelp = 'brew install ffmpeg-full; export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"';
  add('FFmpeg', 'required', !!ffmpeg && !!ffprobe, ffmpeg ? ffmpeg.split('\n')[0].slice(0, 60) : 'not found', ffHelp);
  if (ffmpeg) {
    const encoders = run('ffmpeg', ['-hide_banner', '-encoders']) ?? '', filters = run('ffmpeg', ['-hide_banner', '-filters']) ?? '';
    add('H.264 encoder (libx264)', 'required', encoders.includes('libx264'), encoders.includes('libx264') ? 'present' : 'missing', ffHelp);
    add('Thumbnail text (drawtext)', 'required', /\bdrawtext\b/.test(filters), /\bdrawtext\b/.test(filters) ? 'present' : 'missing', ffHelp);
    add('Caption burn-in (libass)', 'required', /\bass\b/.test(filters), /\bass\b/.test(filters) ? 'present' : 'missing', ffHelp);
    add('Hardware encode (VideoToolbox)', 'optional', encoders.includes('h264_videotoolbox'), encoders.includes('h264_videotoolbox') ? 'present: faster export' : 'missing: export uses x264');
    add('Loudness and EQ filters', 'required', filters.includes('loudnorm') && filters.includes('equalizer'), filters.includes('loudnorm') ? 'present' : 'missing', ffHelp);
  }
  add('Face-aware layout (swiftc)', 'optional', !!which('swiftc'), which('swiftc') ? 'present: cards and thumbnails avoid faces' : 'missing: layouts fall back to safe defaults', 'xcode-select --install');
  const audio = existsSync(join(homedir(), '.local/share/uv/tools/mlx-audio/bin/python'));
  add('Local noise reduction and speakers (mlx-audio)', 'optional', audio, audio ? 'present' : 'not installed', 'uv tool install mlx-audio   (Apple silicon)');
  add('Local speech-to-text (mlx-whisper)', 'optional', !!which('mlx_whisper'), which('mlx_whisper') ? 'present: word-timed captions' : 'not installed: caption timing uses estimates', 'uv tool install mlx-whisper');
  // Check declarations only: no provider discovery, inference, process launch, or account lookup.
  const runtime = process.env.THEIA_AGENT_RUNTIME ?? 'senpi';
  const validRuntime = runtime === 'senpi' || runtime === 'pi';
  add('Theia agent runtime', 'optional', validRuntime, validRuntime ? `${runtime} selected (not started)` : 'invalid THEIA_AGENT_RUNTIME', 'Select senpi (default) or pi with THEIA_AGENT_RUNTIME.');
  const modelVars = { 'lmstudio-local': 'THEIA_LMSTUDIO_MODEL', 'ollama-local': 'THEIA_OLLAMA_MODEL' };
  const configured = Object.keys(modelVars).filter((id) => process.env[modelVars[id]]?.trim());
  const preferred = process.env.THEIA_NATIVE_DEFAULT;
  const usableSelection = preferred === undefined ? configured.length > 0 : configured.includes(preferred);
  const detail = preferred !== undefined && !Object.hasOwn(modelVars, preferred) ? 'invalid THEIA_NATIVE_DEFAULT'
    : preferred !== undefined && !usableSelection ? `no model ID configured for ${preferred}`
    : configured.length ? `model ID set for ${configured.join(', ')}${preferred ? `; preferred: ${preferred}` : configured.length > 1 ? '; select a provider or set THEIA_NATIVE_DEFAULT' : ''}; connection not tested`
    : 'no model ID configured; deterministic editing does not need one';
  add('Native model configuration', 'optional', usableSelection, detail, 'Set THEIA_LMSTUDIO_MODEL or THEIA_OLLAMA_MODEL to a locally served model ID. If set, THEIA_NATIVE_DEFAULT must name its provider (lmstudio-local or ollama-local).');
  const root = process.env.STUDIO_DATA_ROOT || join(homedir(), 'StudioData', 'cutroom');
  let writable = true; try { mkdirSync(root, { recursive: true }); accessSync(root, constants.W_OK); } catch { writable = false; }
  add('Data folder', 'required', writable, root, `Make this folder writable or set STUDIO_DATA_ROOT`);
  const api = Number(process.env.STUDIO_PORT || 4317), web = Number(process.env.STUDIO_WEB_PORT || 5173);
  const [a, w] = await Promise.all([portFree(api), portFree(web)]);
  add('Ports', 'info', a && w, a && w ? `${api} and ${web} are free` : `${[!a && api, !w && web].filter(Boolean).join(' and ')} in use: Theia may already be running, or set STUDIO_PORT / STUDIO_WEB_PORT`);
  const ready = checks.every((c) => c.ok || c.level !== 'required');
  return { ready, checks };
}

export function printDoctor({ ready, checks }) {
  const mark = (c) => (c.ok ? 'ok  ' : c.level === 'required' ? 'MISS' : c.level === 'optional' ? 'opt ' : 'note');
  for (const c of checks) { process.stdout.write(`${mark(c)}  ${c.name.padEnd(46)} ${c.detail}\n`); if (c.fix) process.stdout.write(`      -> ${c.fix}\n`); }
  process.stdout.write(`\n${ready ? 'Ready. Start with: pnpm theia start' : 'Not ready: fix the lines marked MISS, then run pnpm theia doctor again.'}\n`);
}
