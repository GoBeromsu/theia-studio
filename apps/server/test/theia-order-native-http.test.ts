import { createHash } from 'node:crypto';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { CardOutput, OrderSettings } from '@studio/contracts';
import { METADATA_WORK_SCHEMA } from '../../../cards/metadata/schemas.ts';
import { createRuntime, type Runtime } from '../src/runtime.ts';

const HOST = '127.0.0.1', PORT = 11434, MODEL = 'fixture/metadata:exact', ENGINE = `ollama-local/${MODEL}`;
const readFixture = (name: string) => readFile(new URL(`../../../contracts/fixtures/${name}`, import.meta.url), 'utf8');
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const roles = ['meta.candidates', 'meta.localizations', 'meta.pinned_comment', 'meta.studio_plan'];
interface Chat { model: string; format: Record<string, unknown>; stream: boolean; messages: { role: string; content: string; images?: string[] }[] }

// Run only metadata: seed a completed transcript fixture, not a metadata attempt, verdict or candidate.
// A stopped first runtime creates the real order and its rows without scheduling unrelated cards.
async function seed(env: NodeJS.ProcessEnv, root: string) {
  const rt = await createRuntime({ env });
  try {
    await rt.engine.stop();
    const source = join(root, 'fixture.txt'); await writeFile(source, 'synthetic placeholder; no source media');
    const settings = JSON.parse(await readFixture('order-settings.json')) as OrderSettings;
    const v = await rt.engine.createVideo({ source_path: source, settings, transcribe_language: 'en', title_hint: 'native metadata synthetic order' });
    const t = await readFixture('roles/cards/transcript/transcript-final.json');
    const path = 'cards/transcript/transcript-final.json', sha256 = sha(t);
    await writeFile(join(root, v.id, 'blobs', `${sha256}.json`), t);
    const out = { schema: 'card-output/1', video_id: v.id, card: 'transcript', attempt: 1, status: 'passed',
      outputs: [{ role: 'transcript.final', path, sha256 }], checks: { machine: 'cards/transcript/checks.json', verdict: null }, defaults_taken: [], hard_blockers: [], usage: { calls: 1, wait_ms: 0 } };
    rt.db.prepare(`INSERT INTO attempts(id,card_id,video_id,card,order_id,attempt,status,input_digest,output_json,started_at,finished_at)
      SELECT 'fixture-transcript',id,video_id,card,order_id,1,'passed',?,?,?,? FROM cards WHERE video_id=? AND card='transcript'`)
      .run(sha256, JSON.stringify(out), v.created_at, v.created_at, v.id);
    rt.db.prepare(`UPDATE cards SET state=CASE WHEN card IN ('preflight','cut','transcript') THEN 'done' WHEN card='metadata' THEN 'blocked' ELSE 'needs_owner' END WHERE video_id=?`).run(v.id);
    rt.db.prepare(`UPDATE cards SET attempt=1,current_attempt_id='fixture-transcript' WHERE video_id=? AND card='transcript'`).run(v.id);
    return v.id;
  } finally { rt.db.close(); }
}

// Real pinned SDKs, order factory, model discovery and wire protocol. The only model is this deterministic
// responder. An occupied port is a hard failure before runtime startup, never a reason to try the incumbent.
it('runs the real metadata card through native Ollama HTTP and persists its host-stamped verifier on default Senpi and opt-in Pi', async () => {
  const metadata = JSON.parse(await readFixture('workers/responses/work-metadata.json')).output;
  const verify = JSON.parse(await readFixture('workers/responses/verify-pass.json')).output;
  verify.verifier = { adapter: 'codex-cli', model: 'not-the-host' };
  const calls: string[] = [], chats: Chat[] = [], violations: string[] = [];
  const server = createServer(async (req, res) => {
    function json(code: number, body: unknown) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
    try {
      calls.push(`${req.method} ${req.url}`);
      if (req.socket.localAddress !== HOST || req.socket.localPort !== PORT || req.headers.host !== `${HOST}:${PORT}` || req.headers.authorization || req.headers.cookie) throw Error('unexpected host or credentials');
      if (req.url === '/api/tags' && req.method === 'GET') return json(200, { models: [{ name: MODEL, model: MODEL }] });
      if (req.url !== '/api/chat' || req.method !== 'POST') throw Error('unexpected route');
      const buffers: Buffer[] = []; for await (const chunk of req) buffers.push(Buffer.from(chunk));
      const chat: Chat = JSON.parse(Buffer.concat(buffers).toString('utf8')); chats.push(chat);
      if (chat.model !== MODEL || chat.stream !== false || !chat.format || chat.messages[1]?.images) throw Error('unexpected inference request');
      const plan = chat.format.title === 'MetadataWork' ? metadata : (chat.format.properties as {schema?: { const?: string }})?.schema?.const === 'verify-verdict/1' ? verify : undefined;
      if (!plan) throw Error('unexpected real schema');
      json(200, { model: MODEL, done: true, done_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(plan) } });
    } catch (e) { violations.push(String(e)); json(400, { error: 'fixture rejected request' }); }
  });
  await new Promise<void>((yes, no) => { server.once('error', no); server.listen({ host: HOST, port: PORT, exclusive: true }, yes); });
  try {
    // Observe real sockets, not a mocked transport. Fail closed on child processes or off-fixture connects.
    const original = Socket.prototype.connect;
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args: any[]) {
      const a = Array.isArray(args[0]) ? args[0] : args, o = a[0];
      if ((typeof o === 'object' ? o.host : a[1]) !== HOST || Number(typeof o === 'object' ? o.port : o) !== PORT) {
        violations.push('non-fixture socket'); throw Error('non-fixture socket');
      }
      return Reflect.apply(original, this, args);
    });
    for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const)
      vi.spyOn(childProcess, method).mockImplementation(() => { violations.push(method); throw Error(`no ${method} in native order`); });
    syncBuiltinESMExports();
    vi.stubEnv('THEIA_SENPI_SDK_ENTRY', undefined);
    for (const [runtime, version] of [['senpi', '2026.11.21-2'], ['pi', '1.8.0']] as const) {
      vi.stubEnv('THEIA_AGENT_RUNTIME', runtime === 'pi' ? 'pi' : undefined);
      const root = await mkdtemp(join(tmpdir(), 'theia-order-native-http-')); let rt: Runtime | undefined;
      try {
        const env = { STUDIO_DB: join(root, 'db.sqlite'), STUDIO_DATA_ROOT: root, STUDIO_TOOLS: 'fixture', STUDIO_YOUTUBE: 'fake', STUDIO_IC3: '1', THEIA_OLLAMA_MODEL: MODEL };
        const video = await seed(env, root), receipts: Record<string, unknown>[] = [], adapters: string[] = [];
        const first = calls.length, start = chats.length;
        rt = await createRuntime({ env, log: (_level, msg, fields) => { if (msg === 'theia.order.worker' && fields) receipts.push(fields); },
          observeWorkers: registry => id => { adapters.push(id); if (!['api-theia-work', 'api-theia-verify'].includes(id)) throw Error(`unexpected adapter: ${id}`); return registry(id); } });
        await rt.engine.start(); await rt.engine.whenIdle();
        const attempt = rt.db.prepare(`SELECT status,work_adapter,verify_adapter,output_json,verdict_json,usage_json FROM attempts WHERE video_id=? AND card='metadata' ORDER BY attempt`).all(video);
        expect(attempt, JSON.stringify({ attempt, violations })).toHaveLength(1);
        expect(attempt[0], String(attempt[0]?.verdict_json)).toMatchObject({ status: 'passed', work_adapter: 'api-theia-work', verify_adapter: 'api-theia-verify' });
        expect(JSON.parse(String(attempt[0]!.verdict_json))).toEqual({ ...verify, verifier: { adapter: 'api-theia-verify', model: ENGINE } });
        expect(JSON.parse(String(attempt[0]!.usage_json))).toMatchObject({ calls: 2 });
        const out = JSON.parse(String(attempt[0]!.output_json)) as CardOutput;
        expect(out.outputs.map(x => x.role).sort()).toEqual(roles);
        for (const f of out.outputs) expect(sha(await readFile(join(root, video, f.path)))).toBe(f.sha256);
        expect(rt.db.prepare(`SELECT state FROM cards WHERE video_id=? AND card='metadata'`).get(video)).toMatchObject({ state: 'done' });
        expect(rt.db.prepare(`SELECT candidate_id FROM candidates WHERE video_id=? AND card='metadata' ORDER BY candidate_id`).all(video).map(x => x.candidate_id)).toEqual(['title_1','title_2','title_3']);
        expect(adapters).toEqual(['api-theia-work','api-theia-verify']);
        expect(calls.slice(first)).toEqual(['GET /api/tags','POST /api/chat','POST /api/chat']);
        expect(receipts.map(r => [r.video,r.card,r.phase,r.adapter,r.runtime,r.version,r.provider,r.model,r.engine,r.modelCalls])).toEqual(['work','verify'].map(p => [video,'metadata',p,`api-theia-${p}`,runtime,version,'ollama-local',MODEL,ENGINE,1]));
        const [w, v] = chats.slice(start); expect(w!.format).toEqual(METADATA_WORK_SCHEMA);
        expect(w!.messages[1]!.content).toContain('Today I want to show you how one recording becomes a finished video.');
        expect(JSON.stringify(v!.format)).not.toMatch(/\$defs|\$ref/);
        const text = v!.messages[1]!.content, packet = JSON.parse(text.slice(text.indexOf('\n') + 1));
        expect(packet.task).toContain('metadata.title_unique');
        expect(packet.outputs.map((o: {role: string}) => o.role).sort()).toEqual(roles);
        expect(packet.outputs.find((o: {role: string}) => o.role === 'meta.pinned_comment').value.text).toBe(metadata.pinned_comment);
        expect(violations).toEqual([]);
      } finally { if (rt) { await rt.engine.stop(); rt.db.close(); } await rm(root, { recursive: true, force: true }); }
    }
  } finally {
    vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllEnvs();
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
  }
}, 150_000); // Four real SDK worker cold starts can overlap the rest of the server test suite.
