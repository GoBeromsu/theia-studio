// One command starts the actual loopback API and the web editor. Does not start legacy jobs.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, delimiter } from 'node:path';
import { homedir } from 'node:os';
const repo = fileURLToPath(new URL('../', import.meta.url));
const apiPort = Number(process.env.STUDIO_PORT || 4317),
  webPort = Number(process.env.STUDIO_WEB_PORT || 5173);
const children = [];
let closing = false;
function stop(code) {
  if (closing) return;
  closing = true;
  for (const ch of children) ch.kill('SIGTERM');
  process.exitCode = code;
}
function run(args, cwd, env) {
  const ch = spawn(process.execPath, args, { cwd, env, stdio: 'inherit' });
  children.push(ch);
  ch.on('error', (err) => {
    console.error(err.message);
    stop(1);
  });
  ch.on('exit', (code) => stop(code ?? 1));
}
const env = {
  ...process.env,
  PATH: [process.env.PATH, '/opt/homebrew/bin', resolve(homedir(), '.local/bin')].filter(Boolean).join(delimiter),
  STUDIO_PORT: String(apiPort),
  STUDIO_API_URL: `http://127.0.0.1:${apiPort}`,
};
console.log(`Cutroom → http://127.0.0.1:${webPort}/`);
run(['apps/server/src/editor-main.ts'], repo, env);
run(
  [
    resolve(repo, 'apps/web/node_modules/vite/bin/vite.js'),
    '--host',
    '127.0.0.1',
    '--port',
    String(webPort),
    '--strictPort',
  ],
  resolve(repo, 'apps/web'),
  env,
);
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
