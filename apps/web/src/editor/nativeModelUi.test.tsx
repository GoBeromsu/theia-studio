// @vitest-environment jsdom
import './ui/test-dom.ts';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { AgentSettingsProvider, type AgentProvider, type AgentSettings } from './agentSettings.tsx';
import { ChatPanel, type ChatPanelProps } from './ChatPanel.tsx';
import { CrewControllerProvider } from './CrewPanel.tsx';
import { DirectorPanel } from './DirectorPanel.tsx';
import { SettingsDialog } from './Dialogs.tsx';
import { resetConnectionsForTest } from './connections.ts';
import { setLocale } from './theiaLocale.ts';
import { UIProvider } from './ui/index.ts';

const project:EditorProject = {version:1,title:'private test',aspect:'16:9',muted:false,clips:[{id:'c',assetId:'a',inMs:0,outMs:2000}],captions:[]};
const controller = {project,projectId:'p',blocked:false,latest:()=>project,onBusy:vi.fn(),onCrewChange:vi.fn(),onPreview:vi.fn(()=>true)};
const chat:ChatPanelProps = {...controller,assets:[],focusRequest:0,timeMs:0,range:null,selectedId:null,proposal:null,preview:false,localBusy:'',localError:'',saveState:'',importedRequest:0,details:false,onDetails:vi.fn(),detailsSlot:null,onLocal:vi.fn(),onOpenSettings:vi.fn(),onOpenDraft:vi.fn(),onCompare:vi.fn(),onDiscard:vi.fn(),onImport:vi.fn(),onSeek:vi.fn(),onSelectClip:vi.fn(),onSetRange:vi.fn()};
const old = {provider:'claude-code',model:'opus',effort:'high' as const};
function serve(opts:{old?:boolean; offline?:boolean}={}) {
  let settings:AgentSettings = {roles:opts.old ? {director:old,cut:old} : {},showAgentsAtWork:true};
  const make = (id:string, via:string, model:string, available:boolean):AgentProvider => ({id,via,label:via,available,defaultModel:model,listedModels:[{id:model,images:false,efforts:[]}],models:[],efforts:[],color:'#aaa',subscription:null,detail:''});
  const providers=[make('lmstudio-local','LM Studio','qwen/lm',true),make('ollama-local','Ollama','qwen:7b',!opts.offline)];
  const status = {providers,recommended:'lmstudio-local',runtime:'pi',modelTransport:'native-local'};
  const view = () => ({...status,settings,roles:['director','cut'].map(id=>({id,title:id,assigned:settings.roles[id as 'director'|'cut'] ?? {provider:'lmstudio-local'}})), efforts:[],modelPattern:'^[A-Za-z0-9._:/-]{1,80}$'});
  const calls:{method:string;path:string;body?:Record<string,unknown>}[]=[];
  vi.stubGlobal('fetch',vi.fn(async (url:string,init:RequestInit={})=>{
    const path=String(url).replace(/^\/api/,''),method=init.method??'GET',body=init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({path,method,body});const json=(v:unknown,code=200)=>new Response(JSON.stringify(v),{status:code});
    if(path==='/editor/agents/settings'){if(method==='PUT')settings=body;return json(view());}
    if(path==='/editor/director/status')return json(status);
    if(path==='/editor/agents/connections')return json({providers:providers.map(p=>({...p,native:true,enabled:true,installed:null,login_hint:null,checked_at:null,state:p.available?'connected':'setup_needed'})),inbound:{enabled:false,last_seen_at:null,calls:0,mcp_url:null}});
    if(path.startsWith('/editor/agent/runs?'))return json({runtime:'pi',runs:[]});
    if(path.includes('crew/jobs/latest'))return json({job:null});
    if(path==='/editor/crew/plan')return json({total:body.roles.length,calls:body.roles.map((role:string)=>({role,planned:1}))});
    if(path==='/editor/crew/jobs' || path==='/editor/director/jobs')return json({id:'j',projectId:'p',agents:[],status:'failed',error:'fixture stop'});
    return json({error:{code:'not_found',message:'fixture'}},404);
  }));
  return calls;
}
beforeEach(()=>{resetConnectionsForTest();setLocale('en');});
afterEach(()=>{vi.unstubAllGlobals();setLocale('ko');});
const wrap = (child:React.ReactNode) => render(<UIProvider><AgentSettingsProvider>{child}</AgentSettingsProvider></UIProvider>);

it('preserves a migrated role on open and other setting edits; explicit remapping drops its old model and effort',async()=>{
  const calls=serve({old:true,offline:true}),user=userEvent.setup();
  wrap(<SettingsDialog tab="agents" onTab={vi.fn()} overrides={{}} onChange={vi.fn()} onClose={vi.fn()}/>);
  expect((await screen.findByTestId('agent-provider-cut')).textContent).toBe('claude-code');
  expect(screen.getByTestId('agent-mapping-cut').textContent).toContain('explicitly select');
  expect(screen.getByTestId('connection-ollama-local').textContent).toMatch(/Local model setup needed.*Ollama.*check again/);
  expect(screen.queryByTestId('connection-hint-ollama-local')).toBeNull();
  expect(screen.getByTestId('agent-connections').textContent).toContain('embedded SDK');
  expect(calls.filter(c=>c.method!=='GET')).toHaveLength(0);
  await user.click(screen.getByTestId('agents-at-work'));
  await waitFor(()=>expect(calls.filter(c=>c.method==='PUT')[0]?.body?.roles).toEqual({cut:old,director:old}));
  await user.click(screen.getByTestId('agent-provider-cut'));
  expect(screen.getByRole('option',{name:'Ollama'}).getAttribute('aria-disabled')).toBe('true');
  await user.click(screen.getByRole('option',{name:'LM Studio'}));
  await waitFor(()=>expect(calls.filter(c=>c.method==='PUT').at(-1)?.body?.roles).toEqual({cut:{provider:'lmstudio-local'},director:old}));
  await user.click(screen.getByTestId('agent-model-cut'));
  expect(screen.getByRole('option',{name:'qwen/lm'})).toBeTruthy(); expect(screen.queryByRole('option',{name:'Custom'})).toBeNull();
},15000);

it('never substitutes the recommendation for an unavailable director; status and lazy history name Pi, not Senpi',async()=>{
  const calls=serve({old:true}),user=userEvent.setup();
  wrap(<DirectorPanel {...controller} onCreate={vi.fn()}/>);
  await waitFor(()=>expect(screen.getByTestId('director-provider-disabled').textContent).toContain('claude-code'));
  expect((screen.getByTestId('director-submit') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByTestId('theia-agent-identity').textContent).toContain('Pi SDK');
  expect(calls.some(c=>c.path.startsWith('/editor/agent/runs?'))).toBe(false);
  await user.click(screen.getByTestId('theia-history-toggle')); await screen.findByText('No runs recorded for this project.');
  expect(screen.getByTestId('theia-agent-identity').textContent).not.toContain('Senpi');
  await user.click(screen.getByTestId('director-settings')); await user.click(screen.getByTestId('director-provider'));
  await user.click(screen.getByRole('option',{name:'Ollama · qwen:7b'}));
  fireEvent.keyDown(document.activeElement!,{key:'Escape'});
  await user.click(screen.getByTestId('theia-context-grant')); await user.click(screen.getByTestId('director-submit'));
  await waitFor(()=>expect(calls.find(c=>c.path==='/editor/director/jobs')?.body).toMatchObject({provider:'ollama-local',contextTurns:2,consent:true,nativeOnly:true}));
  expect(calls.filter(c=>c.method==='PUT')).toEqual([]);
},15000);

it('chat lists both native model services without subscriptions; a choice and extra turn apply only to an explicit job',async()=>{
  const calls=serve({old:true}),user=userEvent.setup();
  wrap(<CrewControllerProvider {...controller}><ChatPanel {...chat}/></CrewControllerProvider>);
  await waitFor(()=>expect(screen.getByTestId('chat-model').textContent).toContain('claude-code'));
  await user.click(screen.getByTestId('chat-model')); await user.click(screen.getByTestId('chat-provider-cut'));
  const list=screen.getByRole('listbox');expect(within(list).getByRole('option',{name:'LM Studio · qwen/lm'})).toBeTruthy();
  await user.click(within(list).getByRole('option',{name:'Ollama · qwen:7b'}));
  fireEvent.keyDown(document.activeElement!,{key:'Escape'});
  const field=screen.getByTestId('chat-input');fireEvent.change(field,{target:{value:'Review this cut'}});
  await waitFor(()=>expect((screen.getByTestId('chat-context-grant') as HTMLButtonElement).disabled).toBe(false));
  await user.click(screen.getByTestId('chat-context-grant'));
  expect(calls.filter(c=>c.path==='/editor/crew/jobs' || c.method==='PUT')).toEqual([]);
  await user.click(screen.getByTestId('chat-send'));
  await waitFor(()=>expect(calls.filter(c=>c.path==='/editor/crew/jobs')[0]?.body).toMatchObject({contextTurns:2,consent:true,nativeOnly:true,overrides:{cut:{provider:'ollama-local',model:'qwen:7b'}}}));
  await waitFor(()=>expect(screen.queryByTestId('chat-stop')).toBeNull());
  fireEvent.change(field,{target:{value:'Review this cut again'}}); await user.click(screen.getByTestId('chat-send'));
  await waitFor(()=>expect(calls.filter(c=>c.path==='/editor/crew/jobs')).toHaveLength(2));
  expect(calls.filter(c=>c.path==='/editor/crew/jobs')[1]?.body).not.toHaveProperty('contextTurns');
  expect(calls.some(c=>c.method==='PUT')).toBe(false);
},15000);
