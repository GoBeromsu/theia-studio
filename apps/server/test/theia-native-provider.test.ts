/** Every socket is rerouted to an ephemeral synthetic loopback listener. No fixed port or real model is contacted. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, request, type IncomingHttpHeaders, type RequestOptions, type Server, type ServerResponse } from 'node:http';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeProviderLayer, isNativeModelId } from '../src/theia-agent/native-provider.ts';
import type { ModelRequest } from '../src/theia-agent/model-types.ts';

type Deps = NonNullable<Parameters<typeof createNativeProviderLayer>[0]>;
type Seen = { path: string; method?: string; headers: IncomingHttpHeaders; body: any };
const LM = 'lmstudio-local', OL = 'ollama-local';
const a = 'synthetic/Editor-1.2@q4_k_m', b = 'synthetic/Llama-v1:Q4_K_M';
const env = () => ({ THEIA_LMSTUDIO_MODEL: a, THEIA_OLLAMA_MODEL: b });
const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
const proposal = { ok: true }, uniquePrompt = 'synthetic edit: no user material';
const answer = (model: string, ollama = false, content = JSON.stringify(proposal)) => {
  const message = { role: 'assistant', content };
  return ollama ? { model, done: true, done_reason: 'stop', message } : { model, choices: [{ finish_reason: 'stop', message }] };
};
let home: string, work: string; const servers: Server[] = [];
beforeAll(async () => { home = await mkdtemp(join(tmpdir(), 'theia-native-home-')); work = await mkdtemp(join(home, 'scratch-')); vi.stubEnv('HOME', home); });
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.close(() => r()); s.closeAllConnections(); }))); });
afterAll(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });
const args = (provider = LM, more: Partial<ModelRequest> = {}): ModelRequest => ({ provider, schema, cwd: work, signal: new AbortController().signal, images: [], prompt: uniquePrompt, ...more });
const json = (r: ServerResponse, value: unknown) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(value)); };
async function fake(handle: (seen: Seen, res: ServerResponse) => void) {
  const seen: Seen[] = [], routed: RequestOptions[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString(), row = { path: req.url!, method: req.method, headers: req.headers, body: text ? JSON.parse(text) : null };
    seen.push(row); handle(row, res);
  });
  servers.push(server); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address(); if (!address || typeof address === 'string') throw Error('synthetic listener');
  const port = address.port;
  const io: NonNullable<Deps['request']> = (opts, cb) => {
    // Assert the production target BEFORE replacing only its port for the synthetic server. A non-loopback target is never opened.
    expect(opts).toMatchObject({ protocol: 'http:', hostname: '127.0.0.1', family: 4 });
    expect([1234,11434]).toContain(opts.port); routed.push(opts);
    return request({ ...opts, hostname: '127.0.0.1', port }, cb);
  };
  return { port, seen, routed, layer: (e: NodeJS.ProcessEnv = env(), more: Partial<Deps> = {}) => createNativeProviderLayer({ ...more, env: e, request: io }) };
}
const failure = (code: string) => ({ name: 'DirectorProviderError', code: `director_${code}` });

describe('Theia native loopback model transport', () => {
  it('disabled or unsafe configs never discover, run, use ambient accounts, or activate from unrelated legacy planner settings', async () => {
    const io = vi.fn((): never => { throw Error('unexpected network'); });
    const layer = createNativeProviderLayer({ request: io, env: { CUTROOM_PLANNER_PROVIDER: 'ollama', CUTROOM_PLANNER_MODEL: 'x', CUTROOM_LOCAL_LLM: 'ollama', CUTROOM_LOCAL_MODEL: 'x', OPENAI_API_KEY: 'synthetic', OLLAMA_HOST: 'not-consulted' } });
    expect(await layer.nativeProviders()).toMatchObject({ recommended: null, providers: [{ id: LM, available: false }, { id: OL, available: false }] });
    expect(await layer.probeNativeProvider('claude-code')).toBeNull(); expect(layer.nativeProviderCheckedAt()).toEqual({});
    await expect(layer.runNativeProvider(args(OL))).rejects.toMatchObject(failure('provider_unavailable'));
    await expect(layer.runNativeProvider(args('http://example.invalid'))).rejects.toMatchObject(failure('provider_unknown'));
    for (const bad of ['foo:cloud', 'qwen:480b-cloud', 'CLOUD/test', 'ollama.com/library/model', 'localhost/model:Q4', 'https://example.invalid/model', 'a/../x', 'x?remote=1', 'x\n', '', 'x'.repeat(81), 'a@q4']) {
      expect(isNativeModelId(OL, bad)).toBe(false);
      const unsafe = createNativeProviderLayer({ request: io, env: { THEIA_OLLAMA_MODEL: bad } });
      expect((await unsafe.nativeProviders()).recommended).toBeNull(); await expect(unsafe.runNativeProvider(args(OL))).rejects.toMatchObject(failure('provider_unavailable'));
    }
    expect(isNativeModelId(LM, 'owner/nested/model.v2-1:q5@Q5_K_M')).toBe(true); expect(io).not.toHaveBeenCalled();
  });
  it('probes exact advertised model IDs, caches/coalesces checks, refreshes one, and never fails over', async () => {
    const cfg: NodeJS.ProcessEnv = env(); let now = 1500, listed = false;
    const f = await fake((q,r) => json(r, q.path === '/v1/models' ? { data: [{ id: listed ? a : 'some-other' }] } : { models: [{ name: b, model: b }] }));
    const l = f.layer(cfg, { now: () => now });
    const [one, two] = await Promise.all([l.nativeProviders(), l.nativeProviders()]); expect(one).toEqual(two);
    expect(one).toMatchObject({ providers: [{ available: false }, { available: true }], recommended: null });
    expect(f.seen.map(q => q.method)).toEqual(['GET','GET']); expect(f.seen.every(q => q.body === null)).toBe(true);
    expect(f.routed.map(q => [q.port,q.path])).toEqual([[1234,'/v1/models'],[11434,'/api/tags']]);
    expect(l.nativeProviderCheckedAt()).toEqual({ [LM]: now, [OL]: now });
    cfg.THEIA_NATIVE_DEFAULT = LM; expect((await l.nativeProviders()).recommended).toBeNull();
    listed = true; now++; expect(await l.probeNativeProvider(LM)).toMatchObject({ available: true, defaultModel: a, listedModels: [{ id: a, images: false }] });
    expect((await l.nativeProviders()).recommended).toBe(LM); expect(l.nativeProviderCheckedAt()[OL]).toBe(1500);
    cfg.THEIA_LMSTUDIO_VISION = '1'; expect((await l.nativeProviders()).providers[0]?.listedModels?.[0]?.images).toBe(true);
    cfg.THEIA_NATIVE_DEFAULT = 'other'; expect((await l.nativeProviders()).recommended).toBeNull(); expect(f.seen.length).toBe(3);
    delete cfg.THEIA_LMSTUDIO_MODEL; delete cfg.THEIA_NATIVE_DEFAULT; expect((await l.nativeProviders()).recommended).toBe(OL);
    expect(l.nativeProviderCheckedAt()[LM]).toBeUndefined(); now += 30001; await l.nativeProviders(); expect(f.seen.length).toBe(4);
    cfg.THEIA_OLLAMA_MODEL = 'changed'; expect((await l.nativeProviders()).recommended).toBeNull(); expect(f.seen.length).toBe(5);
  });
  it('a pinned card checks only its own daemon and reuses that check for verification', async () => {
    const f = await fake((q, res) => { expect(q.path).toBe('/api/tags'); json(res, { models: [{ name: b, model: b }] }); });
    const l = f.layer({ ...env(), THEIA_NATIVE_DEFAULT: OL });
    for (let i = 0; i < 2; i++) expect(await l.nativeProviders(OL)).toMatchObject({ recommended: OL, providers: [{ id: OL, available: true }] });
    expect(f.routed.map(q => [q.port, q.path])).toEqual([[11434, '/api/tags']]);
    expect(Object.keys(l.nativeProviderCheckedAt())).toEqual([OL]);
  });
  it.each([LM,OL])('sends exactly one structured, text-only POST to %s with no tools, URL, proxy, bearer or hidden fallback', async id => {
    const model = id === LM ? a : b, f = await fake((_q,r) => json(r, answer(model, id === OL)));
    const trap = await fake((_q,r) => json(r, { unexpected: true }));
    const badUrl = `http://127.0.0.1:${trap.port}`;
    const cfg = { ...env(), HTTP_PROXY: badUrl, HTTPS_PROXY: badUrl, OPENAI_BASE_URL: badUrl, OLLAMA_HOST: badUrl, OPENAI_API_KEY: 'synthetic-only' };
    const q = Object.assign(args(id, { model, cwd: '/no/file-read-for-text' }), { endpoint: badUrl, tools: ['shell'], integrations: ['server'] });
    const l = f.layer(cfg); expect(await l.runNativeProvider(q)).toEqual({ plan: proposal, engine: `${id}/${model}` });
    expect(f.seen).toHaveLength(1); expect(trap.seen).toHaveLength(0); const { path, method, headers, body } = f.seen[0]!;
    expect([method,path]).toEqual(['POST', id === LM ? '/v1/chat/completions' : '/api/chat']); expect(headers.authorization).toBeUndefined(); expect(headers.cookie).toBeUndefined();
    expect(id === LM ? body.max_tokens : body.options.num_predict).toBe(8192);
    expect(body.model).toBe(model); expect(body.stream).toBe(false); expect(body.messages[1]).toEqual({ role: 'user', content: uniquePrompt });
    expect(id === LM ? body.response_format : body.format).toEqual(id === LM ? { type: 'json_schema', json_schema: { name:'theia_proposal', strict:true, schema } } : schema);
    expect(Object.keys(body)).not.toContain('tools'); expect(body).not.toHaveProperty('integrations'); expect(JSON.stringify(body)).not.toContain(badUrl);
    await expect(l.runNativeProvider(args(id, { model: 'auto' }))).rejects.toMatchObject(failure('provider_model_mismatch'));
    await expect(l.runNativeProvider(args(id, { effort: 'high' }))).rejects.toMatchObject(failure('provider_option'));
    await expect(l.runNativeProvider(args(id, { schema: { type:'object', $ref:'https://example.invalid/schema' } }))).rejects.toMatchObject(failure('prompt_invalid'));
    await expect(l.runNativeProvider(args(id, { prompt: '한'.repeat(90000) }))).rejects.toMatchObject(failure('prompt_invalid'));
    expect(f.seen).toHaveLength(1);
  });
  it.each([LM, OL])('allows only integer output budgets of 1..8192 for %s', async id => {
    const f=await fake((q,r)=>json(r,answer(q.body.model,id===OL))), l=f.layer();
    for(const n of [0,-1,1.5,NaN,8193]) await expect(l.runNativeProvider(args(id,{maxOutputTokens:n}))).rejects.toMatchObject(failure('provider_output_budget'));
    await l.runNativeProvider(args(id,{maxOutputTokens:900})); expect(f.seen).toHaveLength(1);
    const body=f.seen[0]!.body; expect(id===LM ? body.max_tokens : body.options.num_predict).toBe(900);
  });
  it('can lower but not raise POST byte caps in trusted composition; model request fields cannot expand them', async () => {
    const f=await fake((_q,r)=>json(r,{...answer(a),padding:'x'.repeat(32*1024)}));
    for(const cap of [0,1.5,512*1024+1]) expect(()=>f.layer(env(),{maxReplyBytes:cap})).toThrow();
    const l=f.layer(env(),{maxReplyBytes:32*1024});
    await expect(l.runNativeProvider(Object.assign(args(),{maxReplyBytes:512*1024}))).rejects.toMatchObject(failure('provider_output_limit'));
    expect(f.seen).toHaveLength(1);
  });
  it('does not follow even a local redirect and bounds list/chunked/header-delimited inference bodies', async () => {
    const trap = await fake((_q,r) => json(r, { fail: true })); let mode = 'redirect';
    const f = await fake((_q,r) => { if (mode === 'redirect') { r.writeHead(307, { location: `http://127.0.0.1:${trap.port}/never` }); r.end(); }
      else if (mode === 'header') { r.writeHead(200, { 'content-type':'application/json', 'content-length': 2**22 }); r.write('{}'); }
      else { r.writeHead(200, { 'content-type':'application/json' }); r.write('{"x":"'); r.end('x'.repeat(530*1024)+'"}'); } });
    const l = f.layer({ THEIA_LMSTUDIO_MODEL: a });
    expect(await l.probeNativeProvider(LM)).toMatchObject({ available: false });
    await expect(l.runNativeProvider(args())).rejects.toMatchObject(failure('provider_redirect'));
    expect(trap.seen).toHaveLength(0); for (mode of ['header','chunked']) {
      await expect(l.runNativeProvider(args())).rejects.toMatchObject(failure('provider_output_limit'));
      expect(await l.probeNativeProvider(LM)).toMatchObject({ available:false }); }
    expect(f.seen.map(x => x.method)).toEqual(['GET','POST','POST','GET','POST','GET']);
  });
  it('rejects wrong model, tools, truncation, wrong shape/type, invalid content-type and malformed JSON without exposing prompt or server text', async () => {
    const lm = (msg: object, reason = 'stop') => ({ model:a, choices:[{finish_reason:reason,message:{role:'assistant',content:'{}',...msg}}] });
    const cases: [unknown,string][] = [[answer('switched'),'provider_model_mismatch'],[lm({tool_calls:[{name:'shell'}]}),'provider_policy'],[lm({function_call:{name:'tool'}}),'provider_policy'],
      [lm({},'tool_calls'),'provider_policy'],[lm({},'length'),'provider_output_limit'],[lm({content: '`json {}`'}),'provider_bad_reply'],[lm({content:'[]'}),'provider_bad_reply'],
      [lm({content:'{"ok":1}'}),'provider_bad_reply'],[lm({content:'{"ok":true,"extra":3}'}),'provider_bad_reply'],[lm({content:'x'.repeat(256*1024+1)}),'provider_output_limit'],
      [{model:a,choices:[]},'provider_bad_reply'],[lm({role:'tool'}),'provider_bad_reply'],[{error:uniquePrompt},'provider_unavailable']];
    let data: unknown, type = 'application/json'; const f = await fake((_q,r) => { r.writeHead(200,{'content-type':type});r.end(JSON.stringify(data)); }); const l=f.layer();
    for (const [v,code] of cases) { data=v; const err=await l.runNativeProvider(args()).catch(e=>e);expect(err).toMatchObject(failure(code));expect(err.message).not.toContain(uniquePrompt); }
    type='text/event-stream'; data=answer(a);await expect(l.runNativeProvider(args())).rejects.toMatchObject(failure('provider_bad_reply'));
    expect(f.seen).toHaveLength(cases.length + 1);
  });
  it('blocks known cloud manifest aliases and unfinished/remote Ollama responses', async () => {
    let remote=true, finished=true; const f=await fake((q,r)=>json(r,q.method==='GET'?{models:[{name:b,...(remote?{remote_host:'synthetic.invalid'}:{})}]}:
      {...answer(b,true),done:finished,...(remote?{remote_model:'cloud'}:{})})); const l=f.layer(env());
    expect(await l.probeNativeProvider(OL)).toMatchObject({available:false}); await expect(l.runNativeProvider(args(OL))).rejects.toMatchObject(failure('provider_policy'));expect(f.seen).toHaveLength(1);
    remote=false; expect(await l.probeNativeProvider(OL)).toMatchObject({available:true}); finished=false;
    await expect(l.runNativeProvider(args(OL))).rejects.toMatchObject(failure('provider_bad_reply'));finished=true;remote=true;
    await expect(l.runNativeProvider(args(OL))).rejects.toMatchObject(failure('provider_policy'));
  });
  it('reports independent caller cancellation and wall timeout, including a server that never sends headers', async () => {
    let arrived!:()=>void; const got=new Promise<void>(r=>{arrived=r;});const f=await fake(()=>{arrived();});const l=f.layer({THEIA_LMSTUDIO_MODEL:a},{timeoutMs:1000,probeTimeoutMs:40});
    const abort=new AbortController();const pending=expect(l.runNativeProvider(args(LM,{signal:abort.signal}))).rejects.toMatchObject(failure('provider_cancelled'));
    await got;abort.abort();await pending;await expect(l.runNativeProvider(args(LM,{signal:abort.signal}))).rejects.toMatchObject(failure('provider_cancelled'));expect(f.seen.length).toBe(1);
    await expect(f.layer(env(),{timeoutMs:40}).runNativeProvider(args())).rejects.toMatchObject(failure('provider_timeout'));
    expect(await l.probeNativeProvider(LM)).toMatchObject({available:false});expect(f.seen.length).toBe(3);
  });
  it('requires explicit vision opt-in and prepared private scratch frames; refuses links, duplicates, escapes, invalid and unbounded images', async () => {
    const cfg: NodeJS.ProcessEnv=env();const f=await fake((q,r)=>json(r,answer(q.body.model,q.path==='/api/chat'))),l=f.layer(cfg);
    // Complete synthetic 1x1 grayscale JPEG: one DC-zero/EOB block, a one-bit code for each Huffman table.
    const huff=[1,...Array(15).fill(0),0];
    const bytes=Buffer.from([255,216,255,219,0,67,0,...Array(64).fill(1),255,192,0,11,8,0,1,0,1,1,1,17,0,
      255,196,0,38,0,...huff,16,...huff,255,218,0,8,1,1,0,0,63,0,63,255,217]), file=join(work,'frame-1.jpg');await writeFile(file,bytes,{mode:0o600});
    await expect(l.runNativeProvider(args(LM,{images:[file]}))).rejects.toMatchObject(failure('provider_vision_disabled'));expect(f.seen).toHaveLength(0);
    cfg.THEIA_LMSTUDIO_VISION=cfg.THEIA_OLLAMA_VISION='1';for(const id of [LM,OL])await l.runNativeProvider(args(id,{images:[file]}));
    const data=bytes.toString('base64');expect(f.seen[0]!.body.messages[1].content).toEqual([{type:'text',text:uniquePrompt},{type:'image_url',image_url:{url:`data:image/jpeg;base64,${data}`}}]);
    expect(f.seen[1]!.body.messages[1]).toEqual({role:'user',content:uniquePrompt,images:[data]});expect(JSON.stringify(f.seen.map(q=>q.body))).not.toContain(work);
    const target=join(home,'frame-3.jpg'),sym=join(work,'frame-2.jpg'),hard=join(work,'frame-3.jpg'),bad=join(work,'frame-4.jpg'),big=join(work,'frame-5.jpg');
    await writeFile(target,bytes);await symlink(target,sym);await link(target,hard);await writeFile(bad,Buffer.from([0xff,0xd8,0xff,0xe0,0,2,0xff,0xd9]));await writeFile(big,Buffer.alloc(512001));
    const dirLink=join(home,'alias');await symlink(work,dirLink);await mkdir(join(work,'nested'));await writeFile(join(work,'nested','frame-7.jpg'),bytes);
    for(const images of [[target],[sym],[hard],[bad],[big],[file,file],Array(9).fill(file),[join(work,'missing')],[join(work,'nested','frame-7.jpg')],[`${work}/../${work.split('/').pop()}/frame-1.jpg`]]){
      await expect(l.runNativeProvider(args(LM,{images}))).rejects.toMatchObject(failure('images_invalid'));}
    await expect(l.runNativeProvider(args(LM,{cwd:dirLink,images:[join(dirLink,'frame-1.jpg')]}))).rejects.toMatchObject(failure('images_invalid'));
    expect(f.seen).toHaveLength(2);
  });
});
