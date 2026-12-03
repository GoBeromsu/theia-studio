// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorAsset } from '../../../../contracts/editor.ts';
import { useWaveformPeaks, waveformPath, waveView, waveY, type WaveTile } from './useWaveformPeaks.ts';
const asset = (id: string, peaks: number[] = []) => ({ id, hasAudio: true, durationMs: 65536, peaks } as EditorAsset);
const fp = 'a'.repeat(64);
function success(raw: URL, amp=16384) { const q=raw.searchParams, bins=Number(q.get('bins')); return Response.json({ assetId: raw.pathname.split('/')[4], durationMs:65536, version:1, encoding:'s16', fingerprint:fp, from:Number(q.get('from')),to:Number(q.get('to')),bins,min:Array(bins).fill(-amp),max:Array(bins).fill(amp) }); }
function Clip({a, start=0, end=65536, from=0, to=1, width=512}: {a: EditorAsset; start?:number; end?:number; from?:number; to?:number; width?:number}) {
  const wave=useWaveformPeaks(a,start,end,from,to,width,1); return <svg data-kind={wave.kind} data-range={`${wave.sourceFrom},${wave.sourceTo}`}><path d={wave.path}/></svg>;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe('source-indexed timeline envelopes', () => {
  it('requests finer bounded tiles when zooming a trimmed clip, not its timeline time or the entire source', () => {
    const full=waveView('a',1_592_433,60000,70000,0,1,100), zoom=waveView('a',1_592_433,60000,70000,.45,.55,4000);
    expect([zoom.from,zoom.to]).toEqual([64500,65500]); expect(zoom.tiles[0]!.from).toBeGreaterThan(63000);
    expect(full.tiles[0]!.to-full.tiles[0]!.from).toBeGreaterThan(zoom.tiles[0]!.to-zoom.tiles[0]!.from);
    expect(zoom.tiles.every(t=>t.bins<=512 && t.to-t.from <=1024)).toBe(true);
  });
  it('has no imaginary bars, no peak outside the cut, and headroom even for boosted full-scale peaks', () => {
    const v=waveView('a',8,2,6,0,1,40), t:WaveTile={ id:'a',duration:8,from:0,to:8,bins:4,fingerprint:fp,min:Int16Array.from([-32768,0,0,-32768]),max:Int16Array.from([32767,0,0,32767]) };
    expect(waveformPath(v,[t], [1],8,40,1)).toBe(''); expect(waveformPath(v,null,undefined,8,40,1)).toBe('');
    expect(waveformPath(v,null,[0,0],8,40,1)).toBe(''); expect(waveformPath(v,null,[.25],8,40,1).match(/M/g)).toHaveLength(1);
    expect(waveY(1,4)).toBe(1.5); expect(waveY(-1,4)).toBe(24.5); expect(waveY(.85,4)).toBeGreaterThan(waveY(.95,4));
  });
  it('104 different cuts on one source share one request; measured overview refines even without overview data', async () => {
    const fetcher=vi.fn(async (url: URL) => success(url)); vi.stubGlobal('fetch',fetcher); const a=asset('many',[.2]);
    const r=render(<>{Array.from({length:104},(_,i)=><Clip key={i} a={a} start={i*500} end={i*500+500} width={500/128}/>)}</>);
    expect(r.container.querySelectorAll('[data-kind="overview"]')).toHaveLength(104);
    await waitFor(()=>expect(r.container.querySelectorAll('[data-kind="pcm"]')).toHaveLength(104)); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![0].hostname).toBe('localhost');
    r.rerender(<Clip a={asset('no-overview')}/>); await waitFor(()=>expect(r.container.querySelector('[data-kind="pcm"]')).not.toBeNull());
  });
  it('discards a late response after a pan, shows silence as empty geometry and keeps missing measurements empty', async () => {
    const pending: {url:URL; send:(r:Response)=>void}[]=[]; vi.stubGlobal('fetch', (url: URL)=>new Promise<Response>(send=>pending.push({url,send})));
    const a=asset('pan'); const r=render(<Clip a={a} start={1000} end={1400} width={400} from={.25} to={.5}/>);
    await waitFor(()=>expect(pending).toHaveLength(1)); r.rerender(<Clip a={a} start={5100} end={5500} width={400} from={.25} to={.5}/>);
    await waitFor(()=>expect(pending).toHaveLength(2));
    await act(async()=>{pending[1]!.send(success(pending[1]!.url,0));});
    await act(async()=>{pending[0]!.send(success(pending[0]!.url,30000));});
    expect(r.container.querySelector('svg')?.dataset).toMatchObject({kind:'pcm',range:'5200,5300'}); expect(r.container.querySelector('path')?.getAttribute('d')).toBe('');
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(null,{status:404}))); r.rerender(<Clip a={asset('missing')}/>);
    await act(async()=>{}); expect(r.container.querySelector('svg')?.dataset.kind).toBe('none');
  });
});
