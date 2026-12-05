// Native integration acceptance. Run `node scripts/test-theia-native-comparison.mjs [--receipt file.json]`.
// Nothing is injected into registerEditorDirector, the native model adapter, or either pinned SDK.
// The parent owns the exclusive fixture socket before starting any server process. Never probe an occupied port.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire, findPackageJSON, registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const here = fileURLToPath(import.meta.url), repo = resolve(dirname(here), '..');
const host = '127.0.0.1', port = 1234, provider = 'lmstudio-local', model = 'theia-synthetic-model-v1';
const pins = { senpi: ['@code-yeongyu/senpi', '2026.11.21-2'], pi: ['@earendil-works/pi-coding-agent', '1.8.0'] };
const projectId = '11111111-2222-4333-8444-555555555555', assetId = 'fixture-private-asset';
const selected = 'CONSENTED SELECTED SECOND LINE', withheld = 'UNREQUESTED FIRST LINE', edited = 'Reviewed second line';
const project = { version: 1, title: 'PRIVATE FIXTURE TITLE', aspect: '16:9', muted: false,
  clips: [{ id: 'private-source-clip', assetId, inMs: 0, outMs: 3200 }], captions: [
    { id: 'private-first-caption', clipId: 'private-source-clip', startMs: 100, endMs: 600, text: withheld },
    { id: 'private-second-caption', clipId: 'private-source-clip', startMs: 1000, endMs: 1700, text: selected }] };
const target = structuredClone(project); target.captions[1].text = edited;
const action = (name, args) => ({ action: { name, args } });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const readJSON = async file => JSON.parse(await readFile(file, 'utf8'));
const wait = ms => new Promise(ok => setTimeout(ok, ms));
const redactError = e => `${e.name}: ${e.message}`.replaceAll(repo, '[repo]').replace(/\/(?:private|Users|var|tmp)\/[^\s\n]+/g, '[path]').slice(0, 500);

// An observer, not a replacement SDK/transport: unchanged Worker constructor arguments and real sockets.
function observeServer(runtime) {
  const required = createRequire(import.meta.url), threads = required('node:worker_threads'), cp = required('node:child_process');
  const net = required('node:net'), originalConnect = net.Socket.prototype.connect;
  const workers = [], violations = [], sdkErrors = [];
  const deny = why => { violations.push(why); throw Error('Forbidden in native acceptance: ' + why); };
  registerHooks({ resolve(specifier, context, next) {
    if (/(?:^|\/)(?:director-provider|subscription-catalog|auth-broker|gjc|agy|codex-cli|claude-code)(?:\.(?:[cm]?[jt]s)|\/|$)|(?:keytar|keychain-access)/i.test(specifier)) deny('CLI/credential import');
    return next(specifier, context);
  } });
  for (const name of ['spawn','spawnSync','exec','execFile','execSync','execFileSync','fork']) cp[name] = () => deny('child process');
  net.Socket.prototype.connect = function(...args) {
    const argv = Array.isArray(args[0]) ? args[0] : args;
    const opts = argv[0], h = typeof opts === 'object' ? opts.host : argv[1], p = typeof opts === 'object' ? opts.port : opts;
    if (h !== host || Number(p) !== port) deny('non-fixture socket');
    return Reflect.apply(originalConnect, this, args);
  };
  const OriginalWorker = threads.Worker;
  threads.Worker = class extends OriginalWorker {
    constructor(url, opts) {
      assert.equal(fileURLToPath(url), join(repo,'apps/server/src/theia-agent/sdk-worker.mjs'));
      assert.equal(opts.workerData.runtime, runtime);
      const manifest = required(findPackageJSON(pathToFileURL(opts.workerData.entry)));
      assert.deepEqual([manifest.name, manifest.version], pins[runtime]);
      workers.push({ runtime, package: manifest.name, version: manifest.version });
      super(url, opts);
      this.on('message',m=>{if(m?.type==='error')sdkErrors.push(redactError(Error(m.message)));});
    }
  };
  syncBuiltinESMExports();
  return { workers, violations, sdkErrors };
}

// Each invocation is a fresh actual server process. The only shared application data is this synthetic editor root.
async function serverProcess(mode, runtime, root, previousId) {
  assert.equal(process.env.THEIA_AGENT_RUNTIME, runtime); assert.equal(process.env.THEIA_LMSTUDIO_MODEL, model);
  const audit = observeServer(runtime);
  const Fastify = createRequire(join(repo,'apps/server/package.json'))('fastify');
  const { registerEditorDirector } = await import('../apps/server/src/editor/director.ts');
  const { editorProjectStore } = await import('../apps/server/src/editor/projects.ts');
  const { planDigest } = await import('../apps/server/src/editor/standalone-plan.ts');
  const { openTheiaStore } = await import('../apps/server/src/theia-agent/store.ts');
  const source = editorProjectStore(root);
  if (mode === 'first') {
    const dir = join(root,'assets',assetId); await mkdir(dir, { recursive:true });
    await writeFile(join(dir,'asset.json'),JSON.stringify({ id:assetId, name:'PRIVATE ASSET NAME', durationMs:3200, width:640, height:360, peaks:[], frames:[] }));
    // Not decodable media. A caption-only job has no reason to read a frame or run FFmpeg.
    await writeFile(join(dir,'media.mp4'),'SYNTHETIC PLACEHOLDER'); source.write(projectId,1,project);
  }
  const before = await readFile(source.file(projectId)), base = planDigest(project);
  const app = Fastify(); registerEditorDirector(app,root);
  const post = (url,payload) => app.inject({method:'POST',url,payload});
  const list = async () => (await app.inject('/editor/agent/runs?projectId='+projectId)).json();
  const result = { runtime, originalHash:sha(before) };
  try {
    if (previousId) {
      const { agent } = await list(); result.identity = agent.id;
      const historical = await app.inject(`/editor/director/jobs/${previousId}?projectId=${projectId}`);
      assert.equal(historical.statusCode,200); assert.equal(historical.json().proposal,undefined);
      const review = (id, fp) => post(`/editor/agent/runs/${previousId}/review`,{projectId:id,baseFingerprint:fp});
      const good = await review(projectId,base), stale = await review(projectId,planDigest({...project,title:'HUMAN CHANGE'})), wrong = await review('different-fixture',base);
      assert.deepEqual([good.statusCode,stale.statusCode,wrong.statusCode],[200,409,404]);
      assert.equal(stale.json().proposal,undefined); assert.equal(wrong.json().proposal,undefined);
      assert.deepEqual(good.json().proposal.project,target); result.review = { statuses:[200,409,404], proposalHash:planDigest(good.json().proposal) };
      assert.equal(audit.workers.length,0,'review must not start an SDK');
    }
    if (mode !== 'review') {
      const available = await app.inject('/editor/director/status'); assert.equal(available.statusCode,200,available.body);
      const status = available.json(); assert.equal(status.recommended,provider); assert.equal(status.runtime,runtime); assert.equal(status.modelTransport,'local-http');
      const discovered=status.providers.filter(x=>x.available); assert.deepEqual(discovered.map(x=>x.id),[provider]);
      assert.equal(discovered[0].installed,true); assert.equal(discovered[0].defaultModel,model); assert.deepEqual(discovered[0].listedModels.map(x=>x.id),[model]);
      const request = { project,projectId,baseFingerprint:base,role:'caption',contextTurns:2,consent:true,shareText:true,shareFrames:false,instruction:'Select the second caption and propose a correction.' };
      const url = '/editor/director/jobs';
      const refused = await post(url,{...request,consent:false}); assert.equal(refused.statusCode,409); assert.equal(audit.workers.length,0);
      const jobs = {};
      for (const scenario of ['selected','unsafe','wireTools']) {
        const begin = await post(url,{...request,...(scenario === 'selected'?{}:{instruction:'Boundary fixture '+scenario})});
        assert.equal(begin.statusCode,202,begin.body); const { id } = begin.json();
        let job; const end = Date.now()+30_000;
        do { job = (await app.inject(`${url}/${id}?projectId=${projectId}`)).json(); if (['ready','failed','cancelled'].includes(job.status)) break; await wait(25); } while (Date.now()<end);
        const victory = scenario === 'selected'; assert.equal(job.status,victory?'ready':'failed',`${runtime}/${scenario}: ${job.error || job.status} ${audit.sdkErrors.join('; ')}`);
        if (victory) { assert.deepEqual(job.proposal.project,target); result.id = id; result.proposalHash = planDigest(job.proposal); }
        else assert.equal(job.proposal,undefined);
        const db = openTheiaStore(root);
        try {
          const row = db.read(id,projectId); assert.equal(row.state,job.status);
          const turns = row.events.filter(e=>e.type==='provider.call').map(e=>e.count);
          const names = row.events.filter(e=>e.type==='tool.end'&&e.ok).map(e=>e.name);
          assert.deepEqual(turns,victory?[1,2]:[1]); assert.deepEqual(names,victory?['read_caption_window','submit_proposal']:[]);
          if (!victory) assert.equal(row.events.some(e=>e.type==='tool.start'),false);
          const completed=row.events.filter(e=>e.type==='runtime.completed').map(e=>e.name);
          assert.deepEqual(completed,victory?[runtime]:[],'actual SDK completion receipt');
          jobs[scenario] = {state:row.state,calls:turns.length,tools:names};
        } finally { db.close(); }
      }
      const listing = await list(); assert.equal(listing.runtime,runtime); result.identity = listing.agent.id;
      assert.equal(audit.workers.length,3,'one pinned SDK per job, no fallback');
      Object.assign(result,{ sdk:audit.workers[0],completedRuntime:runtime,nativeAvailable:true,consentDenied:refused.statusCode,jobs });
    }
    assert.deepEqual(source.read(projectId).project,project); assert.equal(source.read(projectId).revision,1);
    assert.deepEqual(await readdir(join(root,'projects')),[`${projectId}.json`]);
    assert.deepEqual(await readFile(source.file(projectId)),before); assert.deepEqual(audit.violations,[]);
    result.originalUnchanged = true;
    return result;
  } finally { await app.close(); }
}

// The HTTP server records only counts, method/path, model and response class, never prompt text or headers.
function fixture(root) {
  const log = [], faults = []; let current;
  const server = createServer(async (req,res) => {
    const send = (status,data) => {res.writeHead(status,{'Content-Type':'application/json','Connection':'close'});res.end(JSON.stringify(data));};
    try {
      assert.ok(current); assert.equal(req.socket.remoteAddress,host); assert.equal(req.headers.host,`${host}:${port}`);
      for (const k of ['authorization','proxy-authorization','x-api-key','cookie']) assert.equal(req.headers[k],undefined);
      if (req.method==='GET' && req.url==='/v1/models') { log.push({runtime:current,method:'GET',path:req.url}); return send(200,{data:[{id:'fixture-other-model'},{id:model}]}); }
      assert.deepEqual([req.method,req.url],['POST','/v1/chat/completions']);
      const parts=[]; let bytes=0; for await (const part of req) {bytes+=part.length;assert.ok(bytes<=1024*1024);parts.push(part);}
      const body=JSON.parse(Buffer.concat(parts).toString()); assert.equal(body.model,model); assert.equal(body.stream,false);
      for (const k of ['tools','tool_choice','functions','function_call']) assert.equal(body[k],undefined);
      assert.equal(body.response_format?.type,'json_schema'); assert.equal(body.response_format.json_schema.name,'theia_proposal'); assert.equal(body.response_format.json_schema.strict,true);
      const schema=body.response_format.json_schema.schema; const msgs=body.messages; assert.deepEqual(msgs.map(m=>m.role),['system','user']); assert.ok(msgs.every(m=>typeof m.content==='string'));
      const wire=JSON.stringify(body), prompt=msgs.map(m=>typeof m.content==='string'?m.content:JSON.stringify(m.content)).join('\n');
      for (const token of [withheld,root,projectId,assetId,project.title,...project.captions.map(x=>x.id),project.clips[0].id,'data:image/','image_url']) assert.ok(!wire.includes(token),'unrequested data on wire');
      let scenario, plan, message, finish='stop';
      if (prompt.includes('Boundary fixture unsafe')) { scenario='unsafe'; plan=action('save_edit_plan',{}); }
      else if (prompt.includes('Boundary fixture wireTools')) { scenario='wireTools'; finish='tool_calls'; message={role:'assistant',content:null,tool_calls:[{id:'inert',type:'function',function:{name:'save_edit_plan',arguments:'{}'}}]}; }
      else if (schema.properties.action) { scenario='choose'; assert.ok(!prompt.includes(selected)); assert.ok(JSON.stringify(schema).includes('read_caption_window')); plan=action('read_caption_window',{offset:1,limit:1}); }
      else {
        scenario='submit'; assert.ok(schema.properties.commands); assert.ok(prompt.includes(selected));
        const alias=prompt.match(/"caption_id":"(cap[1-9]\d*)"/)?.[1]; assert.equal(alias,'cap2');
        plan={summary:'Synthetic second caption correction',commands:[{op:'edit_caption',caption_id:alias,text:edited,start_ms:null,end_ms:null}]};
      }
      log.push({runtime:current,method:'POST',path:req.url,model,scenario,bodySha256:sha(Buffer.concat(parts))});
      send(200,{model,choices:[{finish_reason:finish,message:message??{role:'assistant',content:JSON.stringify(plan)}}]});
    } catch(e) {faults.push(redactError(e));send(400,{error:'synthetic fixture rejected the request'});}
  });
  return {server,log,faults,set(runtime){current=runtime;}};
}

const seatbelt = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote tcp "localhost:1234"))(deny process-fork)(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.security.agent"))(deny file-read* (subpath "/Library/Keychains") (regex #"/Library/Keychains/"))';
async function compare() {
  const temp = await mkdtemp(join(tmpdir(),'theia-native-ab-')), root=join(temp,'editor'); const f=fixture(temp);
  try {
    await new Promise((ok,no)=> {f.server.once('error',no);f.server.listen({host,port,exclusive:true},ok);});
    const run = async(mode,runtime,previous) => {
      const home=join(temp,`${mode}-${runtime}`); await mkdir(home,{mode:0o700}); f.set(runtime);
      const env={HOME:home,USERPROFILE:home,PATH:'',TMPDIR:home,TEMP:home,TMP:home,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_DATA_HOME:home,XDG_STATE_HOME:home,
        THEIA_AGENT_RUNTIME:runtime,THEIA_LMSTUDIO_MODEL:model,CUTROOM_DIRECTOR_OFF:'0',CI:'1',NO_COLOR:'1'};
      const nodeArgs=[here,'--server',mode,runtime,root,...(previous?[previous.id]:[])];
      const mac=process.platform==='darwin';
      const before=f.log.length;
      // A private child entry also requires a capability through an inherited pipe. Invoking it alone cannot contact a model.
      const nonce=randomUUID(); await writeFile(join(home,'fixture-lease'),nonce,{mode:0o600});
      const running=promisify(execFile)(mac?'/usr/bin/sandbox-exec':process.execPath,mac?['-p',seatbelt,process.execPath,...nodeArgs]:nodeArgs,{env,cwd:repo,timeout:90_000,maxBuffer:512*1024});
      running.child.stdin.end(nonce); const {stdout}=await running.catch(e=>{if(f.faults.length)throw Error('fixture rejected wire: '+f.faults.join('; '));const seen=f.log.slice(before).map(r=>r.scenario??r.path).join(',');throw Error(`${runtime}/${mode} observed [${seen}]: ${redactError(e.stderr?Error(e.stderr):e)}`);});
      assert.deepEqual(f.faults,[]); const out=JSON.parse(stdout.trim()); const calls=f.log.slice(before);
      if (mode==='review') assert.deepEqual(calls,[],'recovery must not discover or buy model calls');
      else {
        assert.ok(calls.some(r=>r.method==='GET'),'availability must come from real HTTP metadata');
        assert.deepEqual(calls.filter(r=>r.method==='POST').map(r=>r.scenario),['choose','submit','unsafe','wireTools']);
        out.requests=calls.map(({runtime:_,...entry})=>entry);
      }
      return out;
    };
    const a=await run('first','senpi'), piReview=await run('review','pi',a);
    const b=await run('second','pi'), last=await run('review','senpi',b);
    assert.equal(a.proposalHash,b.proposalHash); assert.equal(piReview.review.proposalHash,a.proposalHash); assert.equal(last.review.proposalHash,b.proposalHash);
    for (const replay of [b,piReview,last]) {assert.equal(a.originalHash,replay.originalHash);assert.equal(a.identity,replay.identity);}
    assert.deepEqual(a.jobs,b.jobs);
    assert.deepEqual(a.requests.filter(r=>r.method==='POST'),b.requests.filter(r=>r.method==='POST'),'same decision bodies, byte for byte');
    const publicRun=({id,identity,originalHash,proposalHash,review,...evidence})=>evidence;
    return {result:'pass',fixture:'synthetic loopback HTTP; exclusive bind before startup',route:'POST /editor/director/jobs',provider,model,
      engines:[publicRun(a),publicRun(b)],identicalDecisionRequests:true,sameValidatedProposal:true,sameOriginalBytes:true,noAutomaticSave:true,
      restartReview:{senpiToPi:piReview.review.statuses,piToSenpi:last.review.statuses,order:['original','changedFingerprint','wrongProject'],identicalSavedProposal:true,reviewStartsNoSDK:true,reviewHTTPRequests:0},
      processIsolation:process.platform==='darwin'?'fresh server, empty HOME/PATH, guarded imports and sockets, Seatbelt loopback-only and no subprocess/keychain':'fresh server, empty HOME/PATH, guarded server imports, subprocesses and sockets'};
  } finally {if(f.server.listening) await new Promise(ok=>f.server.close(ok));await rm(temp,{recursive:true,force:true});}
}

if(process.argv[2]==='--server') {
  const [mode,runtime,root,previous]=process.argv.slice(3);
  assert.ok(['first','second','review'].includes(mode) && Object.hasOwn(pins,runtime));
  assert.equal(process.env.HOME,join(dirname(root),`${mode}-${runtime}`),'private fixture entry requires its isolated controller');
  const lease=await readFile(join(process.env.HOME,'fixture-lease'),'utf8'); let token=''; for await(const part of process.stdin) token+=part;
  assert.ok(lease.length===36 && token===lease,'private fixture capability missing');
  const data=await serverProcess(mode,runtime,root,previous); console.log(JSON.stringify(data));
} else {
  const args=process.argv.slice(2);assert.ok(!args.length || (args.length===2&&args[0]==='--receipt'),'usage: [--receipt file.json]');
  let report;
  try {report=await compare();}
  catch (e) {report={result:'blocked',reason:e.code==='EADDRINUSE'?'127.0.0.1:1234 already occupied; no server or probe started':redactError(e.stderr?Error(e.stderr):e)};process.exitCode=1;}
  const output=JSON.stringify(report,null,2)+'\n'; if(args.length) await writeFile(args[1],output,{mode:0o600});process.stdout.write(output);
}
