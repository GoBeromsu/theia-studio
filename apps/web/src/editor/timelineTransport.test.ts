// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { EditorAsset, EditorClip } from '../../../../contracts/editor.ts';
import { cutBoundary, frameUrls, gainLabel, indexSequence, loopBounds, peakPath, PreviewAudio, ProgramTransport, proposalMarks, spanAt, timecode, trimmed, MusicPreview, musicAt, musicLevel, speechAt, type AudioGraphContext, type MusicItem } from './timelineTransport.ts';
import { sequenceMusic } from '../../../../contracts/editor.ts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { Monitor } from './Monitor.tsx';
import { Timeline } from './Timeline.tsx';

const a: EditorAsset={id:'a',name:'Source',durationMs:10000,width:1920,height:1080,hasAudio:true,mediaUrl:'/a.mp4',posterUrl:'/a.jpg',frames:['0','1','2','3','4'],peaks:[0,0,.5,0,1]};
const b={...a,id:'b',mediaUrl:'/b.mp4'};
const clips: EditorClip[]=[{id:'1',assetId:'a',inMs:1000,outMs:2000},{id:'2',assetId:'a',inMs:2000,outMs:3000},{id:'3',assetId:'a',inMs:6000,outMs:7000},{id:'4',assetId:'b',inMs:300,outMs:1300}];
class FakeMedia {
  readyState=0; paused=true; seeking=false; ended=false; muted=false; duration=10; currentTime=0; src=''; error: {code: number}|null=null;
  pause=vi.fn(()=>{this.paused=true;}); play=vi.fn(async()=>{this.paused=false;});
  load=vi.fn(()=>{this.readyState=0; this.currentTime=0; this.ended=false;}); removeAttribute=vi.fn();
}
function rig(time=0,playing=true){
  const media=new FakeMedia(), clock=new ProgramTransport(media as unknown as HTMLVideoElement);
  const p={spans:indexSequence(clips,[a,b]),time,playing,muted:false,onTime:vi.fn(),onPlaying:vi.fn()};
  clock.sync(p); const ready=()=>{media.readyState=4;clock.ready();};
  const sync=(t:number,run=true)=>clock.sync({...p,time:t,playing:run});
  return {media,clock,p,ready,sync};
}
describe('edit-aware decoder transport',()=>{
  it('waits for metadata, maps program position to source even before first play',()=>{
    const {media,clock,p,ready}=rig(2400,false); clock.tick(); expect(p.onTime).not.toHaveBeenCalled();ready();expect(media.currentTime).toBe(6.4);expect(media.paused).toBe(true);
  });
  it('reopens one broken network range at the same cut, then stops rather than retrying forever',()=>{
    const {media,clock,ready,p}=rig(2400,true); ready(); media.error={code:2};
    expect(clock.failed()).toBe(true);expect(media.load).toHaveBeenCalledTimes(2);ready();expect(media.currentTime).toBe(6.4);
    expect(clock.failed()).toBe(false);expect(p.onPlaying).toHaveBeenLastCalledWith(false);
    const other=rig(0,true);other.ready();other.media.error={code:4};expect(other.clock.failed()).toBe(false);expect(other.media.load).toHaveBeenCalledTimes(1);
  });
  it('does not seek a contiguous split, and skips a removed range in the same source',()=>{
    const {media,clock,p,ready,sync}=rig();ready();media.currentTime=2.016;clock.tick();sync(1000);expect(media.currentTime).toBe(2.016);
    media.currentTime=3.006;clock.tick();expect(media.currentTime).toBe(6);expect(p.onTime).toHaveBeenLastCalledWith(2000);expect(media.load).toHaveBeenCalledTimes(1);expect(p.onPlaying).not.toHaveBeenCalled();
  });
  it('loads new assets at the incoming in-point and freezes while metadata is pending',()=>{
    const {media,clock,p,ready}=rig(2500);ready();media.currentTime=7.04;clock.tick();expect(media.src).toBe('/b.mp4');expect(p.onTime).toHaveBeenLastCalledWith(3000);
    clock.tick();expect(p.onTime).toHaveBeenCalledTimes(1);ready();expect(media.currentTime).toBe(.3);expect(media.paused).toBe(false);
  });
  it('distinguishes external seek from clock acknowledgements, and does not pause on seek or mute',()=>{
    const {media,clock,p,ready,sync}=rig();ready();media.currentTime=1.4005;clock.tick();sync(400);expect(media.currentTime).toBe(1.4005);
    sync(2750);expect(media.currentTime).toBe(6.75);clock.sync({...p,time:2750,muted:true});expect(media.muted).toBe(true);expect(media.paused).toBe(false);expect(p.onPlaying).not.toHaveBeenCalled();
    media.seeking=true;media.currentTime=6.8;clock.tick();expect(p.onTime).toHaveBeenCalledTimes(1);
  });
  it('can explicitly return to an earlier acknowledged position after a paused external seek',()=>{
    const {media,clock,ready,sync}=rig(); ready();media.currentTime=1.5;clock.tick();sync(500,false);
    sync(2340,false);expect(media.currentTime).toBe(6.34);sync(500,false);expect(media.currentTime).toBe(1.5);
  });
  it('bounded playback stops the native clock once at the OUT point within trimmed footage',()=>{
    const {media,clock,p,ready}=rig(2300,false); ready();clock.sync({...p,time:2300,playing:true,stopAtMs:2650});
    media.currentTime=6.40;clock.tick();expect(p.onTime).toHaveBeenLastCalledWith(2400);
    media.currentTime=6.665;clock.tick();expect(media.paused).toBe(true);expect(media.currentTime).toBeCloseTo(6.650);
    expect(p.onTime).toHaveBeenLastCalledWith(2650);clock.tick();expect(p.onPlaying).toHaveBeenCalledTimes(1);
  });
  it('an OUT at a cut loads the next frame paused without starting the next shot',()=>{
    const {media,clock,p,ready}=rig(2900,false);ready();clock.sync({...p,time:2900,playing:true,stopAtMs:3000});
    media.currentTime=7.018;clock.tick();expect(p.onTime).toHaveBeenLastCalledWith(3000);expect(p.onPlaying).toHaveBeenLastCalledWith(false);
    expect(media.src).toBe('/b.mp4');ready();expect(media.paused).toBe(true);
  });
  it('holds the last visible source frame, stops once, and restarts from the sequence beginning',()=>{
    const {media,clock,p,ready,sync}=rig(3500);ready();media.currentTime=1.31;clock.tick();clock.tick();expect(p.onTime).toHaveBeenLastCalledWith(4000);expect(p.onPlaying).toHaveBeenCalledTimes(1);
    expect(media.paused).toBe(true);expect(media.currentTime).toBeCloseTo(1.299);sync(4000,false);sync(4000,true);ready();expect(media.currentTime).toBe(1);expect(media.src).toBe('/a.mp4');expect(p.onTime).toHaveBeenLastCalledWith(0);
  });
  it('clamps a playhead when its tail is deleted and does not loop an explicit seek to the end',()=>{
    const {clock,p,ready}=rig(2500);ready();clock.sync({...p,spans:p.spans.slice(0,2)});expect(p.onTime).toHaveBeenLastCalledWith(2000);expect(p.onPlaying).toHaveBeenLastCalledWith(false);
    const r=rig(100);r.ready();r.sync(4000);expect(r.p.onPlaying).toHaveBeenCalledWith(false);expect(r.media.src).toBe('/b.mp4');
  });
});
describe('timeline geometry',()=>{
  const spans=indexSequence(clips,[a,b]);
  it('uses half-open boundaries including at exact cuts',()=>{expect(spanAt(spans,1000)?.clip.id).toBe('2');expect(spanAt(spans,4000)?.clip.id).toBe('4');expect(cutBoundary(spans,1000,-1)).toBe(0);expect(cutBoundary(spans,1000,1)).toBe(2000);});
  it('slices real source frames and peaks (not the entire original for every split)',()=>{
    expect(frameUrls(spans[2]!,2)).toEqual(['3','3']);expect(frameUrls({...spans[2]!,asset:{...a,frames:[]}},2)).toEqual(['/a.jpg','/a.jpg']);expect(peakPath(spans[2]!,3)).toBe('M1.50 13.00v0.00');
    expect(peakPath({...spans[2]!,clip:{...clips[2]!,inMs:8000,outMs:9000}},3)).toBe('M1.50 1.00v24.00');
  });
  it('clamps trims to file bounds and preserves one 30fps frame',()=>{expect(trimmed(clips[0]!,'in',9999,10000)).toEqual({inMs:1966,outMs:2000});expect(trimmed(clips[0]!,'out',9999,10000)).toEqual({inMs:1000,outMs:10000});expect(timecode(61000)).toBe('00:01:01:00');});
});

// Browser-independent render contracts; actual decoding is covered separately by
// the clock state-machine cases above, not inferred from a <video> tag in this markup.
const project: EditorProject={version:1,title:'테스트',aspect:'9:16',muted:false,clips,captions:[{id:'caption',clipId:'3',startMs:6050,endMs:6350,text:'여기에서만 표시'}]};
const noop=()=>{};
const monitorAt=(time:number)=>renderToStaticMarkup(createElement(Monitor,{project,assets:[a,b],time,playing:false,onTime:noop,onPlaying:noop,onMute:noop,onAspect:noop}));
describe('monitor and timeline output',()=>{
  it('shows source-local caption text only inside its edited half-open program range',()=>{
    expect(monitorAt(2049)).not.toContain('여기에서만 표시');expect(monitorAt(2050)).toContain('여기에서만 표시');expect(monitorAt(2349)).toContain('여기에서만 표시');expect(monitorAt(2350)).not.toContain('여기에서만 표시');
  });
  it('draws a waveform only for measured peaks and keeps audio clips available for local refinement',()=>{
    const props={project,assets:[a,b],time:2140,selectedId:'3',onSeek:noop,onSelect:noop,onCaption:noop,onSplit:noop,onDelete:noop,onTrim:noop,onReorder:noop,onAddAsset:noop,onAddCaption:noop,onUndo:noop,onRedo:noop,canUndo:true,canRedo:false};
    const markup = (assets: EditorAsset[]) => new DOMParser().parseFromString(renderToStaticMarkup(createElement(Timeline,{...props,assets})), 'text/html');
    const measured=markup(props.assets);
    expect(measured.querySelector('svg.ed-tl-wave[data-waveform="overview"] path')).not.toBeNull();
    expect(measured.querySelector('img[src="3"]')).not.toBeNull(); expect(measured.body.textContent).toContain('여기에서만 표시');
    const pending=markup(props.assets.map(asset=>({...asset,peaks:[]})));
    expect(pending.querySelector('.ed-tl-audio .ed-tl-wave-missing')).not.toBeNull(); expect(pending.querySelector('svg.ed-tl-wave')).toBeNull();
    const silentVideo=markup(props.assets.map(asset=>({...asset,hasAudio:false,peaks:[]})));
    expect(silentVideo.querySelector('[data-audio-clip-id]')).toBeNull();
  });
});

describe('proposal comparison', () => {
  it('ignores ripple offsets from deletions and insertions, including captions on surviving clips', () => {
    const changed = { ...project, clips:[{ ...clips[0]!, id:'new' }, ...clips.slice(2)] };
    const marks = proposalMarks(changed, project);
    expect([...marks.clips.keys()]).toEqual(['new']);
    expect(marks.counts).toEqual({ new:1, trimmed:0, moved:0, edited:0 });
    expect(marks.captions.size).toBe(0);
    expect(marks.removedClips).toBe(2);
    expect(marks.removedCaptions).toBe(0);
  });
  it('marks source ranges and actual reorderings independently, even for repeated assets', () => {
    const changed = { ...project, clips:[{ ...clips[2]!, inMs:6010 }, clips[1]!, clips[3]!] };
    const marks = proposalMarks(changed, project);
    expect(marks.clips.get('3')?.kinds).toEqual(['trimmed','moved']);
    expect(marks.clips.get('2')?.kinds).toEqual(['moved']);
    expect(marks.clips.has('4')).toBe(false);
    expect(marks.captions.size).toBe(0);
  });
  it('compares caption text, source interval and clip ID, not derived sequence positions', () => {
    const original = project.captions[0]!;
    for (const change of [{ text:'바뀐 문구' }, { startMs:6100 }, { endMs:6349 }, { clipId:'2', startMs:2050, endMs:2350 }]) {
      const next = { ...project, captions:[{ ...original, ...change }, { ...original, id:'new-caption' }] };
      const marks = proposalMarks(next,project);
      expect(marks.captions.get(original.id)?.kinds).toEqual(['edited']);
      expect(marks.captions.get('new-caption')?.kinds).toEqual(['new']);
      expect(marks.counts).toEqual({ new:1, trimmed:0, moved:0, edited:1 });
    }
  });
  it('omits marks, legend and descriptions from accepted, discarded and original views', () => {
    const changed={...project,clips: [{...clips[0]!,inMs:1111},...clips.slice(1)],captions:[]};
    const props={project:changed,assets:[a,b],time:0,selectedId:'1',onSeek:noop,onSelect:noop,onCaption:noop,onSplit:noop,onDelete:noop,onTrim:noop,onReorder:noop,onAddAsset:noop,onAddCaption:noop,onUndo:noop,onRedo:noop,canUndo:false,canRedo:false};
    const comparison=renderToStaticMarkup(createElement(Timeline,{...props,baseline:project}));
    expect(comparison).toContain('data-proposal-change="trimmed"');
    expect(comparison).toContain('편집안 변경 범례');
    expect(comparison).toContain('원본 구간 1000–2000ms → 1111–2000ms');
    expect(comparison).toContain('삭제된 클립 0개, 자막 1개');
    for (const activeProject of [changed, project]) {
      const ordinary=renderToStaticMarkup(createElement(Timeline,{...props,project:activeProject}));
      expect(ordinary).not.toMatch(/data-proposal-change|ed-tl-review-badge|편집안 변경 범례|원본 구간 1000/);
    }
  });
  it('shows no item flags for an identical program or project-only changes', () => {
    const marks=proposalMarks({...structuredClone(project),muted:true,title:'다른 이름'},project);
    expect(marks.clips.size+marks.captions.size+marks.removedClips+marks.removedCaptions).toBe(0);
  });
});

describe('shuttle rate, loop and stepping', () => {
  const spans = indexSequence(clips, [a, b]);
  it('applies a clamped playback rate to the decoder, also after a source change', () => {
    const { media, clock, p } = rig(0, false);
    expect((media as unknown as { playbackRate: number }).playbackRate).toBe(1);
    clock.sync({ ...p, playbackRate: 4 }); expect((media as unknown as { playbackRate: number }).playbackRate).toBe(4);
    expect((media as unknown as { defaultPlaybackRate: number }).defaultPlaybackRate).toBe(4);
    clock.sync({ ...p, playbackRate: 99 }); expect((media as unknown as { playbackRate: number }).playbackRate).toBe(4);
    clock.sync({ ...p, playbackRate: Number.NaN }); expect((media as unknown as { playbackRate: number }).playbackRate).toBe(1);
  });
  it('resolves loop bounds: off, whole sequence, a usable range, a degenerate range', () => {
    expect(loopBounds({ spans, loop: false })).toBeNull();
    expect(loopBounds({ spans, loop: true })).toEqual({ startMs: 0, endMs: 4000 });
    expect(loopBounds({ spans, loop: true, loopRange: { startMs: 500, endMs: 2500 } })).toEqual({ startMs: 500, endMs: 2500 });
    expect(loopBounds({ spans, loop: true, loopRange: { startMs: 900, endMs: 910 } })).toEqual({ startMs: 0, endMs: 4000 });
    expect(loopBounds({ spans: [], loop: true })).toBeNull();
  });
  it('wraps at the sequence end without stopping', () => {
    const { media, clock, p, ready } = rig(3500); clock.sync({ ...p, loop: true }); ready();
    media.currentTime = 1.31; clock.tick();
    expect(p.onTime).toHaveBeenLastCalledWith(0); expect(p.onPlaying).not.toHaveBeenCalled();
    expect(media.src).toBe('/a.mp4'); ready(); expect(media.currentTime).toBe(1); expect(media.paused).toBe(false);
  });
  it('wraps at the range end in the media clock and ignores stopAtMs while looping', () => {
    const { media, clock, p, ready } = rig(600); clock.sync({ ...p, loop: true, loopRange: { startMs: 500, endMs: 1500 }, stopAtMs: 800 }); ready();
    media.currentTime = 1.9; clock.tick(); expect(p.onTime).toHaveBeenLastCalledWith(900);
    clock.sync({ ...p, time: 900, loop: true, loopRange: { startMs: 500, endMs: 1500 }, stopAtMs: 800 });
    media.currentTime = 2.3; clock.tick(); clock.tick(); expect(p.onTime).toHaveBeenLastCalledWith(1300);
    media.currentTime = 2.51; clock.tick(); expect(p.onTime).toHaveBeenLastCalledWith(500);
    expect(media.currentTime).toBe(1.5); expect(p.onPlaying).not.toHaveBeenCalled();
  });
  it('coalesces paused seeks: the latest target is applied once the decoder finishes the one in flight', () => {
    const { media, clock, sync } = rig(0, false); media.readyState = 4; clock.ready();
    media.seeking = true; sync(500, false); sync(400, false); sync(300, false);
    expect(media.currentTime).toBe(1);
    media.seeking = false; clock.ready(); expect(media.currentTime).toBe(1.3);
  });
});

describe('preview audio', () => {
  const louder: EditorClip[] = [
    { id: '1', assetId: 'a', inMs: 1000, outMs: 3000, audio: { gainDb: -6, fadeInMs: 500, fadeOutMs: 1000 } },
    { id: '2', assetId: 'a', inMs: 5000, outMs: 6000, audio: { gainDb: 6 } },
    { id: '3', assetId: 'a', inMs: 7000, outMs: 8000, audio: { muted: true, gainDb: 12 } },
    { id: '4', assetId: 'a', inMs: 8000, outMs: 9000 },
  ];
  function context(state = 'running') {
    const gain = { gain: { value: 1 }, connect: vi.fn() }, source = { connect: vi.fn() };
    const ctx = { state, destination: {}, resume: vi.fn(async () => {}), createGain: vi.fn(() => gain), createMediaElementSource: vi.fn(() => source) };
    return { ctx: ctx as unknown as AudioGraphContext & typeof ctx, gain };
  }
  function play(time: number, make?: () => AudioGraphContext | null) {
    const media = new FakeMedia() as FakeMedia & { volume: number }; media.volume = 1;
    const clock = new ProgramTransport(media as unknown as HTMLVideoElement, make ?? (() => null));
    const p = { spans: indexSequence(louder, [a]), time, playing: true, muted: false, onTime: vi.fn(), onPlaying: vi.fn() };
    clock.sync(p); media.readyState = 4; clock.ready();
    return { media, clock, p };
  }
  it('follows gain and fades in SOURCE time on the element volume when no boost is needed', () => {
    const { media, clock } = play(0);
    expect(media.volume).toBe(0); // fade-in starts silent before the first decoder tick
    media.currentTime = 1.25; clock.tick(); expect(media.volume).toBeCloseTo(10 ** (-6 / 20) * 0.5, 5);
    media.currentTime = 1.75; clock.tick(); expect(media.volume).toBeCloseTo(10 ** (-6 / 20), 5);
    media.currentTime = 2.5; clock.tick(); expect(media.volume).toBeCloseTo(10 ** (-6 / 20) * 0.5, 5);
  });
  it('keeps fades on the clip after a trim (same source time, new edges)', () => {
    const { media, clock, p } = play(0);
    const trimmedClips = [{ ...louder[0]!, inMs: 1500 }, ...louder.slice(1)];
    clock.sync({ ...p, spans: indexSequence(trimmedClips, [a]) }); media.readyState = 4; clock.ready();
    media.currentTime = 1.75; clock.tick(); expect(media.volume).toBeCloseTo(10 ** (-6 / 20) * 0.5, 5);
  });
  it('without Web Audio a boost is capped at full element volume and playback continues', () => {
    const { media, clock, p } = play(2000);
    media.currentTime = 5.5; clock.tick(); expect(media.volume).toBe(1); expect(p.onPlaying).not.toHaveBeenCalled();
    const thrown = play(2000, () => { throw new Error('blocked'); });
    thrown.media.currentTime = 5.5; thrown.clock.tick(); expect(thrown.media.volume).toBe(1); expect(thrown.p.onPlaying).not.toHaveBeenCalled();
  });
  it('routes through ONE gain node for a boost, mutes a muted clip and returns to unity', () => {
    const { ctx, gain } = context(), make = vi.fn(() => ctx);
    const { media, clock, p } = play(2000, make);
    media.currentTime = 5.5; clock.tick();
    expect(gain.gain.value).toBeCloseTo(10 ** (6 / 20), 5); expect(media.volume).toBe(1);
    media.currentTime = 6.01; clock.tick(); clock.sync({ ...p, time: 3000 }); media.readyState = 4; clock.ready();
    media.currentTime = 7.5; clock.tick(); expect(gain.gain.value).toBe(0);
    media.currentTime = 8.01; clock.tick(); media.currentTime = 8.5; clock.tick(); expect(gain.gain.value).toBe(1);
    // A second transport on the same element (remount) reuses the context and never re-creates the source.
    const again = new ProgramTransport(media as unknown as HTMLVideoElement, make);
    again.sync({ ...p, time: 2000, playing: true }); media.readyState = 4; again.ready(); media.currentTime = 5.5; again.tick();
    expect(make).toHaveBeenCalledTimes(1); expect(ctx.createMediaElementSource).toHaveBeenCalledTimes(1);
  });
  it('a suspended context is never wired in: element volume carries the sound', () => {
    const { ctx } = context('suspended');
    const { media, clock } = play(2000, () => ctx);
    media.currentTime = 5.5; clock.tick();
    expect(ctx.resume).toHaveBeenCalled(); expect(ctx.createMediaElementSource).not.toHaveBeenCalled(); expect(media.volume).toBe(1);
    const audio = new PreviewAudio(media as unknown as HTMLVideoElement, () => ctx); audio.set(0.25); expect(media.volume).toBe(0.25);
  });
  it('formats gain labels with a true minus sign', () => {
    expect([gainLabel(3), gainLabel(-6.5), gainLabel(0), gainLabel(0, 1), gainLabel(-60, 1)]).toEqual(['+3 dB', '−6.5 dB', '0 dB', '0.0 dB', '−60.0 dB']);
  });
});

describe('audio lane and markers markup', () => {
  const audioProject: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, captions: [],
    clips: [{ id: '1', assetId: 'a', inMs: 1000, outMs: 3000, audio: { gainDb: 3, fadeInMs: 500, fadeOutMs: 250 } }, { id: '2', assetId: 'a', inMs: 5000, outMs: 6000, audio: { muted: true } }, { id: '3', assetId: 'a', inMs: 7000, outMs: 8000 }],
    markers: [{ id: 'm2', clipId: '2', atMs: 5500, label: '' }, { id: 'm1', clipId: '1', atMs: 1500, label: '인트로 끝' }, { id: 'gone', clipId: '1', atMs: 9000, label: '잘린 구간' }] };
  const props = { project: audioProject, assets: [a], time: 500, selectedId: null, onSeek: noop, onSelect: noop, onCaption: noop, onSplit: noop, onDelete: noop, onTrim: noop, onReorder: noop, onAddAsset: noop, onAddCaption: noop, onUndo: noop, onRedo: noop, canUndo: false, canRedo: false };
  const html = renderToStaticMarkup(createElement(Timeline, props));
  it('labels gain, dims muted clips and draws fade wedges only where set', () => {
    const lane = new DOMParser().parseFromString(html,'text/html');
    const first=lane.querySelector<HTMLElement>('[data-audio-clip-id="1"]'), second=lane.querySelector<HTMLElement>('[data-audio-clip-id="2"]');
    expect(first?.dataset).toMatchObject({gainDb:'3',fadeInMs:'500',fadeOutMs:'250'}); expect(first?.querySelector('.ed-tl-audio-tag')?.textContent).toBe('+3 dB');
    expect(second?.classList.contains('ed-tl-audio-muted')).toBe(true); expect(second?.dataset.muted).toBe('true'); expect(second?.querySelector('.ed-tl-audio-tag')?.textContent).toBe('음소거');
    expect(first?.querySelector('.ed-tl-fade-in')).not.toBeNull(); expect(first?.querySelector('.ed-tl-fade-out')).not.toBeNull();
    expect(lane.querySelectorAll('.ed-tl-fade-in')).toHaveLength(1); expect(lane.querySelectorAll('.ed-tl-fade-out')).toHaveLength(1); expect(lane.querySelectorAll('.ed-tl-audio-tag')).toHaveLength(2);
  });
  it('renders markers in sequence time, sorted, with accessible names and the playhead highlight', () => {
    const found = [...html.matchAll(/data-testid="tl-marker" data-ms="(\d+)" data-marker-id="(\w+)"( data-current="true")?[^>]*aria-label="([^"]+)"/g)].map(m => [m[1], m[2], !!m[3], m[4]]);
    expect(found).toEqual([['500', 'm1', true, '마커: 인트로 끝'], ['2500', 'm2', false, '마커: 00:00:02:15']]);
    expect(html).toContain('마커 2개');
    const none = renderToStaticMarkup(createElement(Timeline, { ...props, project: { ...audioProject, markers: undefined } }));
    expect(none).not.toContain('tl-marker'); expect(none).not.toContain('마커');
    const override = renderToStaticMarkup(createElement(Timeline, { ...props, markers: [{ id: 'x', seqMs: 100, label: 'A' }] }));
    expect(override.match(/data-testid="tl-marker"/g)).toHaveLength(1);
  });
  it('monitor shows the shuttle rate and a loop toggle only when asked', () => {
    const base = { project: audioProject, assets: [a], time: 0, playing: false, onTime: noop, onPlaying: noop, onMute: noop, onAspect: noop };
    const plain = renderToStaticMarkup(createElement(Monitor, base));
    expect(plain).not.toContain('mon-rate'); expect(plain).not.toContain('mon-loop');
    const shuttle = renderToStaticMarkup(createElement(Monitor, { ...base, playbackRate: 2, loop: true, onLoop: noop }));
    expect(shuttle).toContain('2×'); expect(shuttle).toMatch(/aria-label="반복 재생" aria-pressed="true" data-testid="mon-loop"/);
  });
});

describe('music lane: preview and markup', () => {
  const song: EditorAsset = { ...a, id: 'song', name: 'theme.mp3', kind: 'audio', mediaUrl: '/song.mp3', durationMs: 20000, width: 0, height: 0, posterUrl: '', frames: [] };
  const project = { id: 'p', title: 't', aspect: '16:9', muted: false, version: 1, captions: [], clips: [{ id: 'c1', assetId: 'a', inMs: 0, outMs: 4000 }, { id: 'c2', assetId: 'a', inMs: 5000, outMs: 7000, audio: { muted: true } }],
    music: [{ id: 'mu1', assetId: 'song', startMs: 1000, inMs: 2000, outMs: 6000, gainDb: -6, fadeInMs: 1000, duck: true }] } as unknown as EditorProject;
  const spans = indexSequence(project.clips, [a, song]);
  const items: MusicItem[] = sequenceMusic(project).map(m => ({ ...m, url: '/song.mp3' }));
  class FakeAudio { readyState = 4; paused = true; muted = false; volume = 1; currentTime = 0; src = ''; playbackRate = 1; defaultPlaybackRate = 1; dataset: Record<string, string> = {};
    pause = vi.fn(() => { this.paused = true; }); play = vi.fn(async () => { this.paused = false; }); load = vi.fn(); }
  const base = { items, spans, muted: false };
  it('speechAt: unknown without data, false in silence, in a muted clip and outside the sequence', () => {
    const silence = [{ clipId: 'c1', ranges: [{ startMs: 500, endMs: 900 }] }];
    expect(speechAt(spans, undefined, 100)).toBeNull();
    expect(speechAt(spans, silence, 100)).toBe(true);
    expect(speechAt(spans, silence, 600)).toBe(false);
    expect(speechAt(spans, silence, 4500)).toBe(false);
    expect(speechAt(spans, [], 2000)).toBe(true);
  });
  it('level = gain x fade, lowered by 12 dB under speech only when the clip ducks', () => {
    const m = items[0]!;
    expect(musicAt(items, 999)).toBeUndefined(); expect(musicAt(items, 1000)).toBe(m); expect(musicAt(items, 5000)).toBeUndefined();
    expect(musicLevel(m, 1500, null)).toBeCloseTo(10 ** (-6 / 20) * .5, 3);
    expect(musicLevel(m, 3000, null)).toBeCloseTo(10 ** (-6 / 20), 3);
    expect(musicLevel(m, 3000, true)).toBeCloseTo(10 ** (-18 / 20), 3);
    expect(musicLevel({ ...m, duck: false }, 3000, true)).toBeCloseTo(10 ** (-6 / 20), 3);
    expect(musicLevel({ ...m, gainDb: 12 }, 3000, null)).toBe(1);
  });
  it('follows the clock: seeks on scrub, plays and pauses with the transport, corrects drift only', () => {
    const el = new FakeAudio(), mp = new MusicPreview(el as unknown as HTMLMediaElement);
    mp.sync({ ...base, time: 0, playing: false });
    expect(el.src).toBe(''); expect(el.play).not.toHaveBeenCalled();
    mp.sync({ ...base, time: 2000, playing: false });
    expect(el.src).toBe('/song.mp3'); expect(el.currentTime).toBeCloseTo(3); expect(el.paused).toBe(true);
    expect(el.dataset.musicId).toBe('mu1');
    mp.sync({ ...base, time: 2000, playing: true, playbackRate: 2, muted: true });
    expect(el.play).toHaveBeenCalledTimes(1); expect(el.playbackRate).toBe(2); expect(el.muted).toBe(true);
    el.currentTime = 3.1; mp.sync({ ...base, time: 2033, playing: true });
    expect(el.currentTime).toBe(3.1); // 67 ms off: left alone
    mp.sync({ ...base, time: 4000, playing: true }); // seek while playing
    expect(el.currentTime).toBeCloseTo(5);
    mp.sync({ ...base, time: 5200, playing: true }); // past the music end
    expect(el.paused).toBe(true); expect(el.dataset.musicId).toBeUndefined();
    mp.sync({ ...base, time: 1200, playing: true }); // loop wrap back into the clip
    expect(el.currentTime).toBeCloseTo(2.2); expect(el.paused).toBe(false);
  });
  it('ducks with silence data and never throws when the element fails', () => {
    const el = new FakeAudio(), mp = new MusicPreview(el as unknown as HTMLMediaElement);
    mp.sync({ ...base, time: 3000, playing: false, silence: [] });
    expect(el.dataset.ducked).toBe('true'); expect(el.volume).toBeCloseTo(10 ** (-18 / 20), 3);
    mp.sync({ ...base, time: 3000, playing: false, silence: [{ clipId: 'c1', ranges: [{ startMs: 2500, endMs: 3500 }] }] });
    expect(el.dataset.ducked).toBeUndefined(); expect(el.volume).toBeCloseTo(10 ** (-6 / 20), 3);
    el.play = vi.fn(() => { throw new Error('blocked'); });
    expect(() => mp.sync({ ...base, time: 3000, playing: true })).not.toThrow();
    el.play = vi.fn(async () => { throw new Error('rejected'); });
    expect(() => mp.sync({ ...base, time: 3100, playing: true })).not.toThrow();
  });
  it('A2 lane: hidden until used (thin with all tracks shown); clip shows name, gain, fade wedge and duck badge; menu and handles only when commands are wired', () => {
    const props = { project, assets: [a, song], time: 0, selectedId: null, onSeek: noop, onSelect: noop, onCaption: noop, onSplit: noop, onDelete: noop, onTrim: noop, onReorder: noop, onAddAsset: noop, onAddCaption: noop, onUndo: noop, onRedo: noop, canUndo: false, canRedo: false };
    const none = renderToStaticMarkup(createElement(Timeline, { ...props, project: { ...project, music: undefined } }));
    expect(none).not.toContain('data-testid="tl-music"');
    expect(none).not.toContain('data-testid="tl-music-lane"');
    expect(renderToStaticMarkup(createElement(Timeline, { ...props, allTracks: true, project: { ...project, music: undefined } }))).toMatch(/aria-label="A2 오디오 트랙" data-testid="tl-music-lane" data-lane="2" data-empty="true"/);
    const html = renderToStaticMarkup(createElement(Timeline, props));
    expect(html).toContain('aria-label="A2 오디오 트랙"');
    expect(html).toMatch(/aria-label="음악: theme.mp3" data-testid="tl-music" data-music-id="mu1" data-start-ms="1000" data-in-ms="2000" data-out-ms="6000" data-gain-db="-6" data-duck="true" data-fade-in-ms="1000"/);
    expect(html).toContain('−6 dB'); expect(html).toContain('data-testid="tl-music-duck"');
    expect(html).not.toContain('data-music-trim');
    const wired = renderToStaticMarkup(createElement(Timeline, { ...props, onCommands: noop }));
    expect(wired.match(/data-music-trim/g)).toHaveLength(2);
    // Music past the sequence end is drawn only up to the end.
    const long = renderToStaticMarkup(createElement(Timeline, { ...props, project: { ...project, music: [{ id: 'm', assetId: 'song', startMs: 5000, inMs: 0, outMs: 9000 }] } as EditorProject }));
    expect(long).toMatch(/data-start-ms="5000" data-in-ms="0" data-out-ms="1000"/);
  });
  it('monitor mounts one hidden music element only when the project has music', () => {
    const m = { project, assets: [a, song], time: 0, playing: false, onTime: noop, onPlaying: noop, onMute: noop, onAspect: noop };
    expect(renderToStaticMarkup(createElement(Monitor, m)).match(/data-testid="mon-music"/g)).toHaveLength(1);
    expect(renderToStaticMarkup(createElement(Monitor, { ...m, project: { ...project, music: undefined } }))).not.toContain('mon-music');
  });
});
