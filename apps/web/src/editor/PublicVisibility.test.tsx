// @vitest-environment jsdom
import './ui/test-dom.ts';
import {render,screen,waitFor} from '@testing-library/react';import userEvent from '@testing-library/user-event';
import {expect,it,vi,afterEach} from 'vitest';import {PublicVisibility} from './PublicVisibility.tsx';import {UIProvider} from './ui/index.ts';
const target={renderId:'r',videoId:'mock',mode:'live' as const};
const review={...target,title:'실제 영상 제목',channelTitle:'검증한 채널',channelId:'UC'+'a'.repeat(22),digest:'b'.repeat(64),nonce:'c'.repeat(43),expiresAt:Date.now()+120_000};
const saved={...review,action:'public_readback',confirmedAt:new Date().toISOString(),simulated:false};
const open=()=>render(<UIProvider><PublicVisibility {...target}/></UIProvider>);
afterEach(()=>vi.unstubAllGlobals());
it('only reads local history on mount; explicit review and separate unchecked public consent precede one write',async()=>{
 const calls:string[]=[];const fetcher=vi.fn(async(u:string,i:RequestInit)=>{const a=u.split('/').pop()!;calls.push(a);if(a==='confirm')expect(JSON.parse(String(i.body))).toMatchObject({nonce:review.nonce,confirmPublic:true,title:review.title});return Response.json(a==='receipt'?{receipt:null}:a==='preview'?{review}:{receipt:saved});});vi.stubGlobal('fetch',fetcher);
 const user=userEvent.setup();open();expect(calls).toEqual(['receipt']);await user.click(screen.getByRole('button',{name:'공개 전환 검토'}));expect(await screen.findByText(review.title)).toBeTruthy();expect(screen.getByText(/누구나/)).toBeTruthy();expect(screen.getByText(review.channelId)).toBeTruthy();const submit=screen.getByRole('button',{name:'지금 공개하기'}) as HTMLButtonElement;expect(submit.disabled).toBe(true);
 await user.click(screen.getByRole('checkbox'));await user.click(submit);expect(await screen.findByText('공개 전환 확인 기록')).toBeTruthy();expect(calls).toEqual(['receipt','preview','confirm']);expect(screen.getByText(/현재 상태 아님/)).toBeTruthy();expect(JSON.stringify(localStorage)).not.toContain(review.nonce);
});
it('cancel and reopen discard consent; a historical receipt never offers another write',async()=>{
 let historical=false;const fetcher=vi.fn(async(u:string)=>Response.json(u.endsWith('/receipt')?{receipt:historical?saved:null}:{review}));vi.stubGlobal('fetch',fetcher);const user=userEvent.setup();const ui=open();await user.click(screen.getByRole('button',{name:'공개 전환 검토'}));await user.click(await screen.findByRole('checkbox'));await user.click(screen.getByRole('button',{name:'취소'}));await user.click(screen.getByRole('button',{name:'공개 전환 검토'}));expect((await screen.findByRole('checkbox')).getAttribute('aria-checked')).toBe('false');ui.unmount();historical=true;open();await waitFor(()=>expect(screen.getByText('공개 전환 확인 기록')).toBeTruthy());expect(screen.queryByRole('button',{name:'공개 전환 검토'})).toBeNull();expect(fetcher.mock.calls.every(([u])=>!u.endsWith('confirm'))).toBe(true);
});
