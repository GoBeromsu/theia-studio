import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openTheiaStore, type TheiaBegin, type TheiaEvent, type TheiaStore } from '../src/theia-agent/store.ts';

const roots: string[] = [], stores: TheiaStore[] = [];
function root() { const dir=mkdtempSync(join(tmpdir(),'theia-agent-fixture-')); roots.push(dir); return dir; }
function open(r:string) { const s=openTheiaStore(r); stores.push(s); return s; }
afterEach(()=>{vi.useRealTimers(); for(const s of stores.splice(0)) s.close(); for(const r of roots.splice(0)) rmSync(r,{recursive:true,force:true});});
const project = {version:1,title:'Synthetic draft',aspect:'16:9',muted:false,clips:[{id:'clip-1',assetId:'asset-1',inMs:0,outMs:1000}],captions:[{id:'cue-1',clipId:'clip-1',startMs:0,endMs:400,text:'LOCAL_EDIT_ONLY'}]};
const proposal = {project,summary:'Fixture edit',details:['Changed one cue'],engine:'fixture'};
const ready = (id:string,projectId='p1') => ({id,projectId,status:'ready',message:'Completed fixture',proposal});
const dbPath = (r:string)=>join(r,'agent','agent.db');

describe('Theia private local run ledger',()=>{
  it('opens lazily, hardens owned files, uses WAL and keeps one installation identity per verified root',()=>{
    const r=root(), a=open(r); expect(existsSync(join(r,'agent'))).toBe(false);
    const identity=a.identity(); expect(identity).toEqual({id:expect.stringMatching(/^[a-f0-9-]{36}$/),name:'Theia'});
    const b=open(r); expect(b.identity()).toEqual(identity); expect(open(root()).identity().id).not.toBe(identity.id);
    a.begin({id:'r',kind:'role'}); expect(statSync(join(r,'agent')).mode&0o777).toBe(0o700);
    for(const file of readdirSync(join(r,'agent'))) expect(statSync(join(r,'agent',file)).mode&0o777).toBe(0o600);
    const d=new DatabaseSync(dbPath(r),{readOnly:true});try{expect(d.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');}finally{d.close();}
    a.close(); b.close(); expect(open(r).identity()).toEqual(identity); expect(()=>a.identity()).toThrow('closed');
  });
  it('commits a validated proposal and terminal state atomically, first finish wins, original wire shape survives reopen',()=>{
    const r=root(), a=open(r), init={id:'r',kind:'director',projectId:'p1',expectedRevision:2,baseFingerprint:'c'.repeat(64)};
    a.begin(init); a.begin(init); expect(()=>a.begin({...init,projectId:'p2'})).toThrow('conflict');
    a.event('r',{type:'tool.start',name:'read_timeline_summary',count:1,ok:false});
    a.finish('r',{state:'ready',snapshot:ready('r')}); a.finish('r',{state:'cancelled'}); a.finish('r',{state:'ready',snapshot:{wrong:true}}); a.close();
    const b=open(r); expect(b.read('r','p1')).toMatchObject({...init,state:'ready',snapshot:ready('r'),events:[{type:'tool.start',name:'read_timeline_summary',count:1,ok:false}]});
    expect(b.read('r','p2')).toBeUndefined(); expect(b.read('r','')).toBeUndefined(); expect(b.read('missing')).toBeUndefined(); expect(b.list('p2')).toEqual([]);
    expect(b.list('p1')).toHaveLength(1); expect(b.list('p1')[0]).not.toHaveProperty('snapshot'); expect(b.list('p1')[0]).not.toHaveProperty('baseFingerprint'); expect(JSON.stringify(b.list('p1'))).not.toContain('LOCAL_EDIT_ONLY');
    const d=new DatabaseSync(dbPath(r),{readOnly:true});try{expect(d.prepare('SELECT count(*) AS n FROM runs').get()?.n).toBe(1);expect(d.prepare('SELECT count(*) AS n FROM results').get()?.n).toBe(1);expect(JSON.stringify(d.prepare('SELECT * FROM runs, journal').all())).not.toContain('LOCAL_EDIT_ONLY');}finally{d.close();}
  });
  it('keeps successful crew receipts, exact result and source binding, and filters by project and kind before LIMIT',()=>{
    const s=open(root()); s.begin({id:'crew-1',kind:'crew',projectId:'p1'});
    const j={...ready('crew-1'),source:{project_id:'p1',revision:2,sha256:'a'.repeat(64)},events:[{kind:'command.validated',label:'Verified',role:'caption',op:'edit_caption',at:Date.now(),seq:1,target:{lane:'caption',clipId:'clip-1',seqStartMs:0,seqEndMs:400,source:{clipId:'clip-1',assetId:'asset-1',atMs:0,endMs:400}}}],calls:[{role:'caption',planned:1,done:1}],agents:[{role:'caption',title:'Caption',provider:'fixture',model:'fixture',color:'#abcabc',state:'done',activity:'Finished',calls:{planned:1,done:1},steps:[{op:'edit_caption',summary:'Updated cue',target:{lane:'caption',clipId:'clip-1'}}]}]};
    s.finish('crew-1',{state:'ready',snapshot:j}); expect(s.read('crew-1','p1')?.snapshot).toEqual(j);
    for(const [id,kind,projectId] of [['newer','shorts','p1'],['other','crew','p2']] as const){s.begin({id,kind,projectId});s.finish(id,{state:'ready'});}
    expect(s.list('p1',1)[0]?.id).toBe('newer'); expect(s.list('p1',1,'crew')[0]?.id).toBe('crew-1'); expect(s.list('p2',1,'crew')[0]?.id).toBe('other');
  });
  it('polls only metadata by exact id, kind and optional project, without even decoding a result payload',()=>{
    const r=root(),s=open(r);s.begin({id:'d',kind:'director',projectId:'p1',baseFingerprint:'a'.repeat(64)});s.finish('d',{state:'ready',snapshot:ready('d')});
    expect(s.read('d','p1','a'.repeat(64))?.snapshot).toEqual(ready('d'));
    const d=new DatabaseSync(dbPath(r));try{d.prepare('UPDATE results SET payload=? WHERE run_id=?').run('{synthetic-unparseable','d');}finally{d.close();}
    const stale=s.read('d','p1','b'.repeat(64));expect(stale?.state).toBe('ready');expect(stale).not.toHaveProperty('snapshot');expect(stale).not.toHaveProperty('baseFingerprint');
    expect(s.read('d','p2','a'.repeat(64))).toBeUndefined();expect(s.read('d',undefined,'a'.repeat(64))).toBeUndefined();
    for(const projectId of ['p1',undefined]) {const m=s.metadata('d','director',projectId);expect(m).toMatchObject({id:'d',projectId:'p1',state:'ready'});for(const privateKey of ['events','snapshot','baseFingerprint'])expect(m).not.toHaveProperty(privateKey);}
    expect(s.metadata('d','shorts')).toBeUndefined();expect(s.metadata('d','director','p2')).toBeUndefined();expect(s.metadata('d','shorts','p1')).toBeUndefined();expect(s.metadata('missing','director','p1')).toBeUndefined();
  });
  it('validates metadata before disk access and never records unknown names, raw inputs, paths or error contents',()=>{
    const r=root(), s=open(r); const good={id:'job',projectId:'p1',kind:'director'};
    for(const x of [{...good,id:'../x'}, {...good,id:'x/y'}, {...good,projectId:'../p'}, {...good,kind:'my-secret'}, {...good,role:'private'}, {...good,expectedRevision:-1}, {...good,prompt:'FORBIDDEN_MARKER'}, {...good,baseFingerprint:'not-a-digest'}]) expect(()=>s.begin(x as TheiaBegin)).toThrow('invalid input');
    expect(existsSync(join(r,'agent'))).toBe(false); s.begin(good);
    for(const e of [{type:'tool',name:'FORBIDDEN_MARKER'},{type:'prompt'},{type:'stage',name:'/private/file'},{type:'stage',count:NaN},{type:'tool.end',ok:true,transcript:'FORBIDDEN_MARKER'}]) expect(()=>s.event('job',e as TheiaEvent)).toThrow('invalid input');
    s.finish('job',{state:'failed',snapshot:{prompt:'FORBIDDEN_MARKER'}}); s.close();
    expect(readFileSync(dbPath(r)).includes(Buffer.from('FORBIDDEN_MARKER'))).toBe(false); expect(open(r).read('job')).toMatchObject({state:'failed',eventCount:0});
  });
  it('bounds the journal and rejects ineligible, untyped, cross-bound, excessively large, or sensitive snapshots without losing terminal status',()=>{
    const r=root(), s=open(r); s.begin({id:'log',kind:'role',projectId:'p1'});
    for(let i=0;i<70;i++) s.event('log',{type:'model.turn',count:i}); const log=s.read('log','p1'); expect(log?.eventCount).toBe(70);expect(log?.events).toHaveLength(64);expect(log?.events[0]?.seq).toBe(7);
    const bad: {projectId?:string; kind?:string; state?:'ready'|'cancelled'; payload:unknown}[]=[
      {payload:{...proposal,prompt:'FORBIDDEN_MARKER'}}, {payload:{...proposal,project:{...project,clips:[{...project.clips[0],frames:['FORBIDDEN_MARKER']}]}}},
      {payload:{...proposal,summary:'x '.repeat(2_100_000)}}, {payload:{...proposal,details:['/private/synthetic/FORBIDDEN_MARKER']}}, {payload:ready('bad4','other')},
      {kind:'shorts',payload:proposal}, {projectId:undefined,payload:proposal},{state:'cancelled',payload:proposal}, {payload:{id:'bad8',status:'ready',proposal,message:'done',events:[{prompt:'FORBIDDEN_MARKER'}]}}];
    bad.forEach((item,i)=>{const id=`bad${i}`;s.begin({id,kind:item.kind??'director',projectId:'projectId' in item?item.projectId:'p1'});s.finish(id,{state:item.state??'ready',snapshot:item.payload});expect(s.read(id)?.state).toBe(item.state??'ready');expect(s.read(id)).not.toHaveProperty('snapshot');});
    s.close();expect(readFileSync(dbPath(r)).includes(Buffer.from('FORBIDDEN_MARKER'))).toBe(false);
  });
  it('caps retained results independently of historical metadata and hides expired results before maintenance',()=>{
    vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T00:00Z'));const r=root(),s=open(r);
    for(let i=0;i<34;i++){const id=`r-${i}`;s.begin({id,kind:'director',projectId:'p1'});s.finish(id,{state:'ready',snapshot:proposal});}
    expect(s.read('r-0')?.state).toBe('ready');expect(s.read('r-0')).not.toHaveProperty('snapshot');expect(s.read('r-33')?.snapshot).toEqual(proposal);
    vi.setSystemTime(new Date('2026-01-09T00:00Z'));expect(s.read('r-33')).not.toHaveProperty('snapshot');s.close();open(r).identity();
    const d=new DatabaseSync(dbPath(r),{readOnly:true});try{expect(d.prepare('SELECT count(*) n FROM results').get()?.n).toBe(0);expect(d.prepare('SELECT count(*) n FROM runs').get()?.n).toBe(34);}finally{d.close();}
  });
  it('never interrupts another live handle, allows parallel jobs, and only the original owner can mutate them',()=>{
    const r=root(), a=open(r), b=open(r); a.begin({id:'a',kind:'crew',projectId:'p'});b.begin({id:'b',kind:'crew',projectId:'p'});
    a.begin({id:'c',kind:'role',projectId:'p'}); expect(a.interruptRunning()).toBe(0);expect(b.interruptRunning()).toBe(0);
    a.finish('b',{state:'cancelled'});b.event('a',{type:'tool.end',ok:true});expect(a.read('a')?.eventCount).toBe(0);a.finish('a',{state:'ready'});a.close();
    expect(b.read('a')?.state).toBe('ready');expect(b.read('b')?.state).toBe('running');expect(b.read('c')?.state).toBe('interrupted');b.finish('b',{state:'cancelled'});expect(b.read('b')?.state).toBe('cancelled');
  });
  it('recovers a real process death with fresh OS locks, without spend, retries, duplicate runs or lost ready proposals',async()=>{
    const r=root(), s=open(r); const url=new URL('../src/theia-agent/store.ts',import.meta.url).href;
    const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module','-e',`import {openTheiaStore} from ${JSON.stringify(url)};const s=openTheiaStore(process.argv[1]);s.begin({id:'done',projectId:'p1',kind:'director'});s.finish('done',{state:'ready',snapshot:${JSON.stringify(proposal)}});s.begin({id:'abandoned',projectId:'p1',kind:'crew'});process.stdout.write('begun\\n');setInterval(()=>{},1000);`,r],{stdio:['ignore','pipe','pipe']});
    const exited=once(child,'exit');try{
      await Promise.race([once(child.stdout,'data'),exited.then(()=>{throw Error('fixture exited before begin');})]);
      expect(s.interruptRunning()).toBe(0);expect(s.read('abandoned')?.state).toBe('running');child.kill('SIGKILL');await exited;
      expect(s.interruptRunning()).toBe(1);expect(s.interruptRunning()).toBe(0);expect(s.read('abandoned','p1')).toMatchObject({state:'interrupted',eventCount:0});
      expect(s.read('done','p1')?.snapshot).toEqual(proposal);expect(s.list('p1')).toHaveLength(2);
    }finally{if(child.exitCode===null && child.signalCode===null){child.kill('SIGKILL');await exited;}}
  });
  it('refuses path traversal, unowned destinations and redirected database/sidecar links without touching their target',()=>{
    const r=root(), outside=root(), sentinel=join(outside,'sentinel');writeFileSync(sentinel,'unchanged');
    expect(()=>open('relative').identity()).toThrow();expect(()=>open(join(r,'not-there')).identity()).toThrow();expect(()=>open(`${r}/../${r.split('/').at(-1)}`).identity()).toThrow();
    symlinkSync(outside,join(r,'agent'));expect(()=>open(r).identity()).toThrow();expect(readdirSync(outside)).toEqual(['sentinel']);
    for(const name of ['agent.db','agent.db-wal','agent.db-shm','agent.db-journal']){const q=root();mkdirSync(join(q,'agent'));symlinkSync(sentinel,join(q,'agent',name));expect(()=>open(q).identity()).toThrow();}
    const h=root();mkdirSync(join(h,'agent'));linkSync(sentinel,dbPath(h));expect(()=>open(h).identity()).toThrow();expect(readFileSync(sentinel,'utf8')).toBe('unchanged');
    const q=root();mkdirSync(join(q,'agent'));const db=new DatabaseSync(dbPath(q));db.exec('CREATE TABLE unrelated(id PRIMARY KEY)');db.close();expect(()=>open(q).identity()).toThrow();
  });
});
