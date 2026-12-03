// @vitest-environment jsdom
import './ui/test-dom.ts';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SubscriptionConnections, mergeSettingsEdit, type AgentProvider } from './agentSettings.tsx';
import { api } from '../lib/api.ts';

const google:AgentProvider={id:'google-antigravity',label:'Google Antigravity',subscription:'Google Antigravity',via:'agy',available:false,detail:'개인 구독과 파일 접근 차단을 확인할 수 없습니다.',color:'#4285F4',defaultModel:'',models:[],efforts:[],readiness:'installed-blocked',inputs:{text:false,frames:false,video:false}};
describe('Antigravity subscription picker',()=>{
  it('only writes the explicitly edited role against a later snapshot',()=>{
    const base={roles:{},showAgentsAtWork:true};const cut={provider:'gjc-openai-codex',model:'gpt-6.2-astra'},audio={provider:'claude-code',model:'sonnet'};
    expect(mergeSettingsEdit(base,{roles:{cut},showAgentsAtWork:true},{roles:{audio},showAgentsAtWork:false})).toEqual({roles:{cut,audio},showAgentsAtWork:false});
  });
  it('shows installed != ready, and shares nothing on mount or when manually opening the app',async()=>{
    const post=vi.spyOn(api,'post').mockResolvedValue({opened:true,shared:false});
    try {render(<SubscriptionConnections providers={[google]}/>);expect(screen.getByText('설치됨 · 실행 차단')).toBeTruthy();expect(screen.getByText(google.detail)).toBeTruthy();expect(post).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button',{name:'Antigravity 수동으로 열기'})); await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('보내지 않았습니다'));
      expect(post.mock.calls).toEqual([['/editor/agents/antigravity/open']]);
    }finally{post.mockRestore();}
  });
});
