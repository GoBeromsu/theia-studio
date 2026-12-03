import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { openAntigravityApp, registerAntigravityHandoff } from '../src/editor/antigravity-handoff.ts';
import { settingsView, DEFAULT_AGENT_SETTINGS, assign } from '../src/editor/agent-settings.ts';
import { createDirectorProviderLayer, defaultConfig, gjcListedModels } from '../src/editor/director-provider.ts';

describe('subscription catalog and explicit handoff (no account, application or model contacted)',()=>{
  it.each([true,false])('does not launch any CLI even when agy is installed=%s',async installed=>{
    const cfg=defaultConfig({}), spawn=vi.fn(()=>{throw Error('must not start');});
    cfg.trust=async p=>installed && p===cfg.agyPath?p:null;
    const layer=createDirectorProviderLayer(cfg,spawn), status=await layer.agentProviders();
    const v=settingsView(DEFAULT_AGENT_SETTINGS,status), agy=v.providers.find(p=>p.id==='google-antigravity')!;
    expect(agy).toMatchObject({installed,available:false,readiness:installed?'installed-blocked':'not-detected',models:[],inputs:{text:false,frames:false,video:false}});
    expect(status.recommended).toBeNull();
    await expect(layer.runDirectorProvider({provider:agy.id,model:'unknown',images:['private.mp4'],prompt:'private',schema:{},cwd:'/invalid',signal:new AbortController().signal})).rejects.toMatchObject({code:'director_provider_unavailable'});
    expect(spawn).not.toHaveBeenCalled();
  });
  it('uses the provider row, not canonicals or an API provider; keeps the rest of the role assignments',()=>{
    const listed=gjcListedModels('gpt-6.2-astra openai-codex/gpt-6.2-astra 1 600K 128K\nopenai gpt-6.2-astra 600K 128K low yes\nopenai-codex gpt-6.2-astra 600K 128K low,medium,high,xhigh,max yes');
    expect(listed).toEqual([{id:'gpt-6.2-astra',images:true,efforts:['low','medium','high','xhigh','max']}]);
    const mapping={roles:{cut:{provider:'gjc-openai-codex',model:'gpt-6.2-astra'},audio:{provider:'claude-code',model:'sonnet'}},showAgentsAtWork:false};
    const v=settingsView(mapping,{providers:[{id:'gjc-openai-codex',label:'GJC',detail:'verified',available:true,listedModels:listed}],recommended:'gjc-openai-codex'});
    expect(v.providers[0]?.models.map(m=>m.id)).toEqual(['gpt-6.2-astra']);expect(v.providers[0]?.inputs.video).toBe(false);expect(v.settings).toEqual(mapping);expect(assign(v.settings,'audio',v.recommended)).toEqual(mapping.roles.audio);
  });
  it('does not start another program on signature failure; success passes no project/media/auth args',async()=>{
    const run=vi.fn(async()=>{});await expect(openAntigravityApp('linux',run)).rejects.toMatchObject({code:'antigravity_app_unavailable'});expect(run).not.toHaveBeenCalled();
    run.mockRejectedValueOnce(Error());await expect(openAntigravityApp('darwin',run)).rejects.toMatchObject({code:'antigravity_app_unavailable'});expect(run).toHaveBeenCalledTimes(1);run.mockClear();
    expect(await openAntigravityApp('darwin',run)).toEqual({opened:true,shared:false});expect(run.mock.calls).toEqual([['/usr/bin/codesign',['--verify','--strict',expect.stringContaining('EQHXZ8M8AV'),'/Applications/Antigravity.app']],['/usr/bin/open',['-a','/Applications/Antigravity.app']]]);
  });
  it('never opens on GET, missing client header, input body or query',async()=>{
    const app=Fastify(), launch=vi.fn(async()=>({opened:true,shared:false} as const));registerAntigravityHandoff(app,launch);const url='/editor/agents/antigravity/open',headers={'x-studio-client':'web'};
    try { expect((await app.inject({url,headers})).statusCode).toBe(404);for(const req of [{url},{url:url+'?path=file',headers},{url,headers,payload:{prompt:'private'}}])expect((await app.inject({method:'POST',...req})).statusCode).toBeGreaterThanOrEqual(400);
      expect(launch).not.toHaveBeenCalled();expect((await app.inject({method:'POST',url,headers})).json()).toEqual({opened:true,shared:false});expect(launch).toHaveBeenCalledTimes(1);
    } finally {await app.close();}
  });
});
