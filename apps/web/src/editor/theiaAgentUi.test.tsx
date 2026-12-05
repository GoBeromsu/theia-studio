// @vitest-environment jsdom
import './ui/test-dom.ts';
import { createHash, webcrypto } from 'node:crypto';
import { useLayoutEffect } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { CrewPanel, crewRequest, startCrew } from './CrewPanel.tsx';
import { DirectorPanel, TheiaAgentHeader, directorRequest, sanitizeForDirector, useContextGrant } from './DirectorPanel.tsx';
import { theiaBaseFingerprint } from './theiaAgentReview.ts';
import { UIProvider } from './ui/index.ts';

const project: EditorProject = {version:1, title:'PRIVATE TITLE', aspect:'16:9', muted:false,
  clips:[{id:'c1',assetId:'a1',inMs:0,outMs:5000}], captions:[{id:'k1',clipId:'c1',startMs:0,endMs:1000,text:'PRIVATE CAPTION'}]};
const proposed = {project:sanitizeForDirector(project, false), engine:'synthetic', summary:'단어 수정안', details:[]};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status});
const props = () => ({project,projectId:'p1',blocked:false,latest:()=>project,onBusy:vi.fn(),onPreview:vi.fn(()=>true),onCreate:vi.fn(async()=>{})});
type Called = {path:string,method:string,body?:Record<string,unknown>};
function fakeEndpoints(over?: (call: Called) => Response | Promise<Response> | undefined) {
  const calls: Called[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input:RequestInfo|URL, init:RequestInit={}) => {
    const path = String(input).replace(/^\/api/,''), method = init.method ?? 'GET';
    const call = {path,method,...(init.body ? {body: JSON.parse(String(init.body))} : {})};
    calls.push(call); const custom = over?.(call); if(custom) return custom;
    if(path==='/editor/director/status') return json({providers:[{id:'mock',available:true,label:'mock',detail:'mock'}],recommended:'mock'});
    if(path.includes('/editor/agent/runs?')) return json({agent:{id:'identity',name:'Theia'},runtime:'senpi',runs:[{id:'ready1',kind:'crew',state:'ready',updatedAt:3},{id:'stopped',kind:'role',state:'interrupted',updatedAt:2}]});
    if(path.endsWith('/review')) return json({proposal:proposed,kind:'crew'});
    if(path==='/editor/crew/plan') return json({calls:[{role:'cut',planned:2},{role:'audio',planned:1}],total:2});
    if(path.includes('crew/jobs/latest')) return json({job:null});
    if(path.endsWith('/jobs') && method==='POST') return json({id:'j1',status:'failed',agents:[],error:'fixture stopped'});
    return json({error:{code:'not_found',message:'test only'}},404);
  }));
  return calls;
}
const starts = (calls:Called[]) => calls.filter(c=>c.path.endsWith('/jobs')&&c.method==='POST');
const knownFingerprint = createHash('sha256').update(JSON.stringify(project,(_k,v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,(v as Record<string,unknown>)[k]])) : v)).digest('hex');
beforeEach(()=>vi.stubGlobal('crypto',webcrypto));
afterEach(()=>vi.unstubAllGlobals());

describe('local evidence, bounded subscription consent and history',()=>{
  it('fingerprints every private word, preserving canonical key order and never substituting redacted text',async()=>{
    const changed = {...project,captions:[{...project.captions[0]!,text:'different private words'}]};
    expect(sanitizeForDirector(project,false)).toEqual(sanitizeForDirector(changed,false));
    const fingerprint=await theiaBaseFingerprint(project);
    expect(fingerprint).toBe(knownFingerprint);
    expect(await theiaBaseFingerprint(changed)).not.toBe(fingerprint);
    expect(await theiaBaseFingerprint(Object.fromEntries(Object.entries(project).reverse()) as unknown as EditorProject)).toBe(fingerprint);
    vi.stubGlobal('crypto',{}); expect(await theiaBaseFingerprint(project)).toBeUndefined();
  });
  it('omits the optional budget in prior requests; only an affirmative choice grants a second turn',()=>{
    const a=directorRequest(project,'p','x',false,false), b=crewRequest(project,['cut'],'x',{text:false,frames:false});
    expect(a).not.toHaveProperty('contextTurns'); expect(b).not.toHaveProperty('contextTurns');
    expect(directorRequest(project,'p','x',false,false,'cut',2)).toEqual({...a,role:'cut',contextTurns:2});
    expect(crewRequest(project,['cut'],'x',{text:false,frames:false},{},[],2)).toEqual({...b,contextTurns:2});
  });
  it('retains a fresh consent even when it arrives at the same commit as subscription discovery',()=>{
    function OnReady({scope}:{scope:string}) {
      const choice=useContextGrant(project,scope);
      useLayoutEffect(()=>{if(scope==='new-provider')choice.set(true);},[scope]);
      return <output>{String(choice.allowed)}</output>;
    }
    const view=render(<OnReady scope="checking"/>); view.rerender(<OnReady scope="new-provider"/>);
    expect(screen.getByRole('status').textContent).toBe('true');
    view.rerender(<OnReady scope="different-provider"/>);
    expect(screen.getByRole('status').textContent).toBe('false');
  });
  it('direct POST includes the local project and original witness; the next attempt has no inherited spending grant',async()=>{
    let connect!: (r:Response)=>void;
    const waitingForProvider = new Promise<Response>(r=>{connect=r;});
    const calls=fakeEndpoints(c=>c.path==='/editor/director/status'?waitingForProvider:undefined), p=props();
    render(<UIProvider><DirectorPanel {...p}/></UIProvider>);
    const choice = screen.getByTestId('theia-context-grant') as HTMLButtonElement;
    expect(choice.disabled).toBe(true);
    await act(async()=>connect(json({providers:[{id:'mock',available:true,label:'mock',detail:'mock'}],recommended:'mock'})));
    await waitFor(()=>expect(choice.disabled).toBe(false));
    fireEvent.click(choice);
    await waitFor(()=>expect(choice.getAttribute('aria-checked')).toBe('true'));
    expect((screen.getByTestId('director-submit') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('director-submit'));
    await screen.findByTestId('director-error');
    expect(starts(calls)).toHaveLength(1);
    expect(starts(calls)[0]?.body).toMatchObject({projectId:'p1',contextTurns:2,consent:true,nativeOnly:true,baseFingerprint:knownFingerprint});
    expect(JSON.stringify(starts(calls)[0])).not.toContain('PRIVATE');
    expect(screen.getByTestId('theia-context-grant').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByTestId('director-retry')); await waitFor(()=>expect(starts(calls)).toHaveLength(2));
    expect(starts(calls)[1]!.body).not.toHaveProperty('contextTurns');
    expect(starts(calls)[1]!.body).toHaveProperty('nativeOnly', true);
  });
  it('shows a bounded crew cost, but an external composer cannot inherit that dock grant',async()=>{
    const calls=fakeEndpoints(), p=props(); const wrap=(id:string)=><UIProvider><CrewPanel {...p} projectId={id} pollMs={5} planMs={2}/></UIProvider>;
    const dom=render(wrap('p1')); await waitFor(()=>expect(screen.getByTestId('crew-cost').textContent).toBe('호출 2회'));
    fireEvent.click(screen.getByTestId('theia-context-grant')); expect(screen.getByTestId('crew-cost').textContent).toContain('최대 4회');
    act(()=>{expect(startCrew({roles:['cut'],message:'x'})).toBe(true);}); await screen.findByTestId('director-error');
    expect(starts(calls)[0]!.body).not.toHaveProperty('contextTurns');
    expect(starts(calls)[0]!.body).toHaveProperty('nativeOnly', true);
    expect(calls.find(c => c.path === '/editor/crew/plan')?.body).not.toHaveProperty('nativeOnly');
    fireEvent.click(screen.getByTestId('theia-context-grant')); dom.rerender(wrap('p2'));
    expect(screen.getByTestId('theia-context-grant').getAttribute('aria-checked')).toBe('false');
    await waitFor(()=>expect((screen.getByTestId('theia-context-grant') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('theia-context-grant')); fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(()=>expect(starts(calls)).toHaveLength(2)); expect(starts(calls)[1]!.body).toMatchObject({projectId:'p2',contextTurns:2,nativeOnly:true});
  });
  it.each(['director','crew'] as const)('scopes %s polling and cancellation to the starting project',async kind=>{
    let complete!: (v:Response)=>void;
    const waiting = new Promise<Response>(r=>{complete=r;});
    const jobs = `/editor/${kind}/jobs`, scoped = `${jobs}/j1?projectId=p1`;
    const calls = fakeEndpoints(c=>{
      if(c.path===jobs&&c.method==='POST') return json({id:'j1',projectId:'p1',status:kind==='director'?'queued':'running',message:'',agents:[]},202);
      if(c.path===scoped&&c.method==='GET') return waiting;
      if(c.path===scoped&&c.method==='DELETE') return json({id:'j1',projectId:'p1',status:'cancelled',message:'',agents:[]});
    });
    const p=props(); const view=(id:string)=><UIProvider>{kind==='director' ? <DirectorPanel {...p} projectId={id}/> : <CrewPanel {...p} projectId={id} planMs={2} pollMs={2}/>}</UIProvider>;
    const ui=render(view('p1')); await waitFor(()=>expect((screen.getByTestId('director-submit') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(()=>expect(calls.some(c=>c.method==='GET'&&c.path===scoped)).toBe(true));
    if(kind==='director') ui.rerender(view('p2')); else fireEvent.click(screen.getByTestId('director-cancel'));
    await waitFor(()=>expect(calls.some(c=>c.method==='DELETE'&&c.path===scoped)).toBe(true));
    expect(calls.filter(c=>c.path.includes('/jobs/j1')).map(c=>c.path)).toEqual([scoped,scoped]);
    await act(async()=>complete(json({id:'j1',status:'cancelled',projectId:'p1',message:'',agents:[]})));
    expect(p.onPreview).not.toHaveBeenCalled(); expect(starts(calls)).toHaveLength(1);
  });
  it('honours an explicit crew stop made before the pending start receipt arrives',async()=>{
    let accept!: (v:Response)=>void; const delayed = new Promise<Response>(r=>{accept=r;});
    const stop='/editor/crew/jobs/late?projectId=p1';
    const calls=fakeEndpoints(c=>c.path==='/editor/crew/jobs'&&c.method==='POST' ? delayed : c.path===stop&&c.method==='DELETE' ? json({status:'cancelled'}) : undefined);
    const p=props(); render(<UIProvider><CrewPanel {...p}/></UIProvider>); fireEvent.click(screen.getByTestId('director-submit'));
    await waitFor(()=>expect(starts(calls)).toHaveLength(1));
    fireEvent.click(screen.getByRole('button',{name:'시작 요청 취소'}));
    await act(async()=>accept(json({id:'late',status:'running',projectId:'p1',agents:[]},202)));
    await waitFor(()=>expect(calls.some(c=>c.path===stop&&c.method==='DELETE')).toBe(true));
    expect(p.onPreview).not.toHaveBeenCalled(); expect(starts(calls)).toHaveLength(1);
  });
  it('opens history only on demand; interrupted jobs stay stopped and linked ready proposals go only to preview',async()=>{
    const calls=fakeEndpoints(), p=props(); render(<UIProvider><TheiaAgentHeader {...p}/></UIProvider>);
    expect(calls).toEqual([]); fireEvent.click(screen.getByTestId('theia-history-toggle'));
    const preview=await screen.findByRole('button',{name:'제안 미리보기'}); expect(screen.getByText(/자동 재시작 없음/)).toBeTruthy();
    expect(calls.map(c=>c.method)).toEqual(['GET']); expect(p.onPreview).not.toHaveBeenCalled();
    fireEvent.click(preview); await waitFor(()=>expect(p.onPreview).toHaveBeenCalledTimes(1));
    expect(calls.map(c=>c.path)).toEqual(['/editor/agent/runs?projectId=p1','/editor/agent/runs/ready1/review']);
    expect(calls[1]!.body).toEqual({projectId:'p1',baseFingerprint:await theiaBaseFingerprint(project)});
    expect(p.onPreview).toHaveBeenCalledWith(expect.objectContaining({project:expect.objectContaining({title:project.title,captions:project.captions})}),project); expect(p.onCreate).not.toHaveBeenCalled();
  });
  it('drops a review if private words changed during the request, even in the same project',async()=>{
    let resolve!: (r:Response)=>void;
    const pending = new Promise<Response>(r=>{resolve=r;}); const calls=fakeEndpoints(c=>c.path.endsWith('/review')?pending:undefined);
    let current=project; const p={...props(), latest:()=>current};
    const view=(base:EditorProject)=><UIProvider><TheiaAgentHeader {...p} project={base}/></UIProvider>;
    const dom=render(view(current)); fireEvent.click(screen.getByTestId('theia-history-toggle')); fireEvent.click(await screen.findByRole('button',{name:'제안 미리보기'}));
    await waitFor(()=>expect(calls.at(-1)?.path).toContain('/review'));
    current={...project,captions:[{...project.captions[0]!,text:'new private line'}]}; dom.rerender(view(current));
    await act(async()=>resolve(json({kind:'crew',proposal:proposed}))); expect(screen.getByRole('alert').textContent).toContain('편집본이 달라졌');
    expect(p.onPreview).not.toHaveBeenCalled(); expect(starts(calls)).toEqual([]);
  });
  it.each([[410,'theia_review_expired','보관 기간'],[409,'theia_review_partial','일부 구간']] as const)('explains unavailable stored results without resubmitting (%s %s)',async(status,code,reason)=>{
    const calls=fakeEndpoints(c=>c.path.endsWith('/review')?json({error:{code,message:'refused'}},status):undefined), p=props();
    render(<UIProvider><TheiaAgentHeader {...p}/></UIProvider>); fireEvent.click(screen.getByTestId('theia-history-toggle'));
    fireEvent.click(await screen.findByRole('button',{name:'제안 미리보기'})); expect((await screen.findByRole('alert')).textContent).toContain(reason);
    expect(p.onPreview).not.toHaveBeenCalled(); expect(starts(calls)).toEqual([]);
  });
  it('rejects a mismatching or missing start witness (409) without rerun, apply or fallback',async()=>{
    const calls=fakeEndpoints(c=>c.path.endsWith('/review')?json({error:{code:'theia_review_stale',message:'no witness'}},409):undefined), p=props();
    render(<UIProvider><TheiaAgentHeader {...p}/></UIProvider>); fireEvent.click(screen.getByTestId('theia-history-toggle'));
    fireEvent.click(await screen.findByRole('button',{name:'제안 미리보기'})); expect((await screen.findByRole('alert')).textContent).toContain('기준 기록');
    expect(p.onPreview).not.toHaveBeenCalled(); expect(starts(calls)).toEqual([]); expect(calls).toHaveLength(2);
  });
});
