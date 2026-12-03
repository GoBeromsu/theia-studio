import { describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import {
  LOUDNESS_OPTIONS, interchangeUrl, loudnessFromValue, loudnessToValue, projectLoudness,
  errorText, outputGeometry, pollRender, readStored, restore, snapshotSource, storageKey, validReceipt, writeStored,
  type RenderStatus, type Stored,
} from './exportLogic.ts';

const project: EditorProject = { version: 1, title: 'T', aspect: '16:9', muted: false, clips: [], captions: [] };
const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};
const receipt = { videoId: 'v1', url: null, privacy: 'private' as const, simulated: true };

describe('geometry', () => {
  it('maps explicit aspect', () => {
    expect(outputGeometry({ aspect: '16:9' })).toEqual({ label: '16:9', width: 1920, height: 1080 });
    expect(outputGeometry({ aspect: '9:16' })).toEqual({ label: '9:16', width: 1080, height: 1920 });
    expect(outputGeometry({ aspect: '1:1' })).toEqual({ label: '1:1', width: 1080, height: 1080 });
  });
});

describe('storage and restore', () => {
  const source = snapshotSource(project);
  const base: Stored = { source, origin: 'http://a', renderId: 'r1', receipt, receiptRenderId: 'r1', title: 'x' };

  it('keys by real project id', () => {
    expect(storageKey('f1')).not.toBe(storageKey('f2'));
  });
  it('round-trips and never contains consent', () => {
    const s = mem();
    writeStored(s, 'k', base);
    expect(readStored(s, 'k')).toEqual(base);
    expect(s.getItem('k')).not.toMatch(/confirm/i);
  });
  it('restores exact source on same origin', () => {
    const r = restore(base, source, 'http://a');
    expect(r.renderId).toBe('r1');
    expect(r.receipt).toEqual(receipt);
    expect(r.stale).toBe(false);
  });
  it('drops render and receipt on different source (even same length) and flags stale', () => {
    const other = snapshotSource({ ...project, title: 'U' });
    expect(other.length).toBe(source.length);
    const r = restore(base, other, 'http://a');
    expect(r).toMatchObject({ renderId: null, receipt: null, stale: true, title: 'x' });
  });
  it('drops receipt across origins', () => {
    expect(restore(base, source, 'http://b')).toMatchObject({ renderId: null, receipt: null, stale: true });
  });
  it('drops receipt that belongs to another render', () => {
    expect(restore({ ...base, receiptRenderId: 'r0' }, source, 'http://a').receipt).toBeNull();
  });
  it('tolerates corrupt storage', () => {
    const s = mem();
    s.setItem('k', '{nope');
    expect(readStored(s, 'k')).toBeNull();
    expect(restore(null, source, 'o')).toEqual({ renderId: null, receipt: null, stale: false });
  });
});

describe('errors and receipts', () => {
  it('parses {error:{message}}', () => {
    expect(errorText(400, JSON.stringify({ error: { message: '나쁨' } }))).toBe('400 나쁨');
    expect(errorText(500, JSON.stringify({ error: 'x' }))).toBe('500 x');
    expect(errorText(502, 'bad gateway')).toBe('502 bad gateway');
  });
  it('validates receipts: private only, url may be null', () => {
    expect(validReceipt(receipt)).toBe(true);
    expect(validReceipt({ ...receipt, privacy: 'public' })).toBe(false);
    expect(validReceipt({ videoId: '', url: null, privacy: 'private', simulated: true })).toBe(false);
  });
});

describe('pollRender (reopen resume / blocked until ready)', () => {
  const resp = (body: unknown, ok = true, status = 200) =>
    ({ ok, status, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
  const noWait = async () => {};

  it('polls until ready and reports each state', async () => {
    const seq: RenderStatus[] = [
      { id: 'r1', status: 'queued', progress: 0 },
      { id: 'r1', status: 'rendering', progress: 50 },
      { id: 'r1', status: 'ready', progress: 100, videoUrl: '/v.mp4' },
    ];
    const urls: string[] = [];
    const seen: string[] = [];
    await pollRender({
      id: 'r1', signal: new AbortController().signal, wait: noWait,
      fetchFn: (async (u: string) => { urls.push(u); return resp(seq.shift()); }) as unknown as typeof fetch,
      onUpdate: (s) => seen.push(s.status), onError: () => {},
    });
    expect(seen).toEqual(['queued', 'rendering', 'ready']);
    expect(urls.every((u) => u === '/api/editor/renders/r1')).toBe(true);
  });
  it('stops on failed', async () => {
    let calls = 0;
    await pollRender({
      id: 'r1', signal: new AbortController().signal, wait: noWait,
      fetchFn: (async () => { calls++; return resp({ id: 'r1', status: 'failed', progress: 3, error: 'boom' }); }) as unknown as typeof fetch,
      onUpdate: () => {}, onError: () => {},
    });
    expect(calls).toBe(1);
  });
  it('retries then reports fatal, never ready', async () => {
    const errs: Array<[string | null, boolean]> = [];
    let ready = false;
    await pollRender({
      id: 'r1', signal: new AbortController().signal, wait: noWait, maxFails: 3,
      fetchFn: (async () => resp({ error: { message: '없음' } }, false, 404)) as unknown as typeof fetch,
      onUpdate: () => { ready = true; }, onError: (m, f) => errs.push([m, f]),
    });
    expect(ready).toBe(false);
    expect(errs).toHaveLength(3);
    expect(errs[2]![1]).toBe(true);
    expect(errs[0]![0]).toContain('404 없음');
  });
  it('stops when aborted (dialog closed)', async () => {
    const ac = new AbortController();
    let calls = 0;
    await pollRender({
      id: 'r1', signal: ac.signal, wait: async () => ac.abort(),
      fetchFn: (async () => { calls++; return resp({ id: 'r1', status: 'rendering', progress: 1 }); }) as unknown as typeof fetch,
      onUpdate: () => {}, onError: () => {},
    });
    expect(calls).toBe(1);
  });
});

import { isLiveWatchUrl, receiptConsistent, receiptVsMode } from './exportLogic.ts';

describe('receipt vs publish mode', () => {
  const sim = { videoId: 'abc123', url: null, privacy: 'private' as const, simulated: true };
  const live = { videoId: 'abc123', url: 'https://www.youtube.com/watch?v=abc123', privacy: 'private' as const, simulated: false };

  it('is pending until the mode resolves', () => {
    expect(receiptVsMode(sim, null)).toBe('pending');
    expect(receiptVsMode(live, null)).toBe('pending');
  });
  it('matches only same-kind receipts', () => {
    expect(receiptVsMode(sim, 'simulation')).toBe('ok');
    expect(receiptVsMode(live, 'live')).toBe('ok');
    expect(receiptVsMode(live, 'simulation')).toBe('mismatch');
    expect(receiptVsMode(sim, 'live')).toBe('mismatch');
  });
  it('keeps the cache when disabled (cannot contradict)', () => {
    expect(receiptVsMode(sim, 'disabled')).toBe('unknown');
    expect(receiptVsMode(live, 'disabled')).toBe('unknown');
  });
  it('rejects inconsistent receipts regardless of mode', () => {
    expect(receiptConsistent({ ...sim, url: 'https://www.youtube.com/watch?v=abc123' })).toBe(false);
    expect(receiptConsistent({ ...live, url: null })).toBe(false);
    expect(receiptVsMode({ ...sim, url: 'https://x.test' }, 'simulation')).toBe('mismatch');
  });
  it('accepts only the exact live watch link', () => {
    expect(isLiveWatchUrl('https://www.youtube.com/watch?v=abc123', 'abc123')).toBe(true);
    for (const u of [
      'http://www.youtube.com/watch?v=abc123',
      'https://youtube.com/watch?v=abc123',
      'https://www.youtube.com.evil.test/watch?v=abc123',
      'https://evil@www.youtube.com/watch?v=abc123',
      'https://www.youtube.com/watch?v=other',
      'https://www.youtube.com/shorts/abc123',
      'https://www.youtube.com:8443/watch?v=abc123',
      'javascript:alert(1)',
      'not a url',
    ]) expect(isLiveWatchUrl(u, 'abc123'), u).toBe(false);
  });
});

describe('loudness target and edit-list links', () => {
  it('reads project.loudness defensively', () => {
    expect(projectLoudness(project)).toBeNull();
    expect(projectLoudness({ ...project, loudness: { targetLufs: -14 } })).toBe(-14);
    expect(projectLoudness({ ...project, loudness: { targetLufs: -15 } })).toBeNull();
    expect(projectLoudness({ ...project, loudness: null })).toBeNull();
    expect(projectLoudness(null)).toBeNull();
  });
  it('round-trips every option through the select value; anything else is off', () => {
    expect(LOUDNESS_OPTIONS.map((o) => o.value)).toEqual([null, -14, -16, -23]);
    for (const o of LOUDNESS_OPTIONS) expect(loudnessFromValue(loudnessToValue(o.value))).toBe(o.value);
    expect(loudnessFromValue('-20')).toBeNull();
    expect(loudnessFromValue('abc')).toBeNull();
  });
  it('a project without loudness serialises exactly as before', () => {
    expect(snapshotSource(project)).not.toContain('loudness');
  });
  it('builds the interchange URLs only for a saved project', () => {
    expect(interchangeUrl('a b', 'otio')).toBe('/api/editor/projects/a%20b/export.otio');
    expect(interchangeUrl('p1', 'edl')).toBe('/api/editor/projects/p1/export.edl');
    expect(interchangeUrl(undefined, 'edl')).toBeNull();
  });
});
