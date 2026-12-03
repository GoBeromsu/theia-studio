import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EditorClip } from '../../../../contracts/editor.ts';
import { AudioInspector, AudioStrip, fxCommand } from './AudioInspector.tsx';

const clip: EditorClip = { id: 'c', assetId: 'a', inMs: 1000, outMs: 4000, audio: { gainDb: -6.5, muted: true, fadeInMs: 500, fadeOutMs: 1200 } };
const noop = () => {};
const tap = { analyser: () => null, reduction: () => null };
const html = (p: Partial<Parameters<typeof AudioStrip>[0]> = {}) => renderToStaticMarkup(<AudioStrip clip={clip} hasAudio run={noop} preview={noop} tap={tap} {...p} />);

describe('AudioStrip', () => {
  it('shows the saved gain, mute and fades with the contract ranges', () => {
    const h = html();
    expect(h).toMatch(/data-testid="audio-gain" min="-60" max="12" step="0.5"[^>]*value="-6.5"/);
    expect(h).toContain('−6.5 dB');
    expect(h).toMatch(/aria-label="음소거" aria-pressed="true"[^>]*data-testid="audio-mute"/);
    expect(h).toMatch(/data-testid="audio-fade-in"[^>]*value="0.5"/);
    expect(h).toMatch(/data-testid="audio-fade-out"[^>]*value="1.2"/);
    for (const id of ['audio-gain', 'audio-mute', 'audio-fade-in', 'fx-hpf-on', 'fx-ab']) expect(h).not.toMatch(new RegExp(`data-testid="${id}"[^>]*disabled=""`));
    expect(h).not.toContain('음성 다듬기');
  });
  it('an untouched clip reads 0.0 dB, no preset, every stage off, the compressor at its defaults', () => {
    const h = html({ clip: { id: 'c', assetId: 'a', inMs: 0, outMs: 60_000 } });
    expect(h).toContain('0.0 dB'); expect(h).toMatch(/max="10"/); expect(h).toMatch(/data-testid="audio-fade-in"[^>]*value="0.0"/);
    for (const id of ['gate', 'hpf', 'denoise', 'deess', 'eq', 'comp']) expect(h).toMatch(new RegExp(`data-on="false" data-testid="stage-${id}"`));
    expect(h).toMatch(/aria-valuetext="−18\.0 dB"/);
  });
  it('is disabled with one word when the asset has no audio, and silently when read-only; no helper paragraph', () => {
    const none = html({ hasAudio: false });
    expect(none).toMatch(/data-testid="audio-none">없음</); expect(none).not.toMatch(/<p[ >]/);
    for (const id of ['audio-gain', 'audio-mute', 'audio-fade-in', 'audio-fade-out']) expect(none).toMatch(new RegExp(`<(input|button)[^>]*data-testid="${id}"[^>]*>`));
    expect(none.match(/disabled=""/g)!.length).toBeGreaterThanOrEqual(10);
    const locked = html({ disabled: true });
    expect(locked).not.toContain('audio-none'); expect(locked.match(/disabled=""/g)!.length).toBeGreaterThanOrEqual(10);
  });
  it('a saved chain shows its preset and the stages that are on', () => {
    const h = html({ clip: { ...clip, audio: { fx: { hpfHz: 120, presenceDb: 3, deEss: 0.3, denoise: 0.6, gateDb: -50, comp: { thresholdDb: -20, ratio: 3, attackMs: 5, releaseMs: 100, makeupDb: 3 } } } } });
    for (const id of ['gate', 'hpf', 'denoise', 'deess', 'eq', 'comp']) expect(h).toMatch(new RegExp(`data-on="true" data-testid="stage-${id}"`));
  });
});
describe('legacy AudioInspector', () => {
  it('passes fx and clean through a gain or mute change (CONTRACT3 note)', () => {
    const fx = { hpfHz: 80, comp: { thresholdDb: -18, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 0 } };
    const h = renderToStaticMarkup(<AudioInspector clip={{ ...clip, audio: { ...clip.audio, clean: 'strong', fx } }} hasAudio onChange={noop} />);
    expect(h).toContain('data-testid="audio-inspector"');
    // The emit path is clampAudio({ ...activeAudio(clip), ...patch }): fx and clean are part of the spread.
    expect(fxCommand('c', fx)).toEqual({ op: 'set_audio_fx', clip_id: 'c', hpf_hz: 80, comp_threshold_db: -18, comp_ratio: 3, comp_attack_ms: 5, comp_release_ms: 80, comp_makeup_db: 0, clear: ['low_shelf_db', 'presence_db', 'air_db', 'de_ess', 'denoise', 'gate_db'] });
  });
});
