import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { mediaError } from './media-errors.ts';

const appPath = '/Applications/Antigravity.app';
const requirement = 'anchor apple generic and identifier "com.google.antigravity" and certificate leaf[subject.OU] = "EQHXZ8M8AV"';
const exec = promisify(execFile);
const runFixed = async (program: string, argv: string[]) => { await exec(program, argv, { cwd: '/', env: { PATH: '/usr/bin:/bin' }, timeout: 15_000, maxBuffer: 16_384 }); };
/** Explicit human handoff only. Verify the Google signature, then request a normal app launch. Never pass a document, URL, prompt or project path. */
export async function openAntigravityApp(platform = process.platform, run = runFixed) {
  if (platform !== 'darwin') throw mediaError(409, 'antigravity_app_unavailable', '이 컴퓨터에서는 Antigravity 앱을 직접 열어 주세요.');
  try { await run('/usr/bin/codesign', ['--verify','--strict','-R=' + requirement,appPath]); }
  catch { throw mediaError(409, 'antigravity_app_unavailable', 'Google 서명을 확인한 Antigravity 앱을 찾지 못했습니다.'); }
  try { await run('/usr/bin/open', ['-a',appPath]); }
  catch { throw mediaError(409, 'antigravity_app_unavailable', 'Antigravity 앱을 열지 못했습니다. 응용 프로그램에서 직접 열어 주세요.'); }
  return { opened: true, shared: false } as const;
}
/** Register under the existing local-request guard, never on an externally accessible API. */
export function registerAntigravityHandoff(app: FastifyInstance, launch = () => openAntigravityApp()) {
  app.post('/editor/agents/antigravity/open', { bodyLimit: 128 }, async (req, reply) => {
    if (req.headers['x-studio-client'] !== 'web') throw mediaError(403, 'client_required', '편집실에서 직접 열어 주세요.');
    if (req.body !== undefined || Object.keys(req.query as object).length) throw mediaError(400, 'handoff_has_input', '앱을 열 때 편집 자료는 전달하지 않습니다.');
    return reply.header('Cache-Control','no-store').send(await launch());
  });
}
