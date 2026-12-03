import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODE_VERSION, RenderCache, segmentKey, type SegmentKeyInput } from '../src/editor/render-cache.ts';

const base: SegmentKeyInput = { kind: 'video', tool: 'ffmpeg version 9.1', sources: [{ id: 'asset', bytes: 10, mtimeMs: 5 }], inputArgs: ['-ss', '0', '-t', '2.25'],
  graph: "[0:v:0]fps=30,drawtext=textfile=caption-3-0.txt:enable='between(n,3,9)'[v]", files: { 'caption-3-0.txt': '안녕' }, outputArgs: ['-c:v', 'libx264', '-crf', '18'] };
const key = (over: Partial<SegmentKeyInput> = {}) => segmentKey({ ...base, ...over });

describe('segment key', () => {
  it('is a stable sha256 that ignores object key order and data file numbering', () => {
    expect(key()).toMatch(/^[0-9a-f]{64}$/); expect(key()).toBe(key()); expect(CODE_VERSION).toBeGreaterThanOrEqual(1);
    expect(segmentKey({ outputArgs: base.outputArgs, files: base.files, graph: base.graph, inputArgs: base.inputArgs, sources: [{ mtimeMs: 5, bytes: 10, id: 'asset' }], tool: base.tool, kind: 'video' })).toBe(key());
    // The same clip at another position in the project writes caption-7-0.txt with the same text: same segment.
    expect(key({ graph: base.graph.replace('caption-3-0', 'caption-7-0'), files: { 'caption-7-0.txt': '안녕' } })).toBe(key());
    expect(key({ extra: {} })).toBe(key());
  });
  it('changes with every input that changes the output', () => {
    const others = [key({ kind: 'audio' }), key({ tool: 'ffmpeg version 9.2' }), key({ sources: [{ id: 'asset', bytes: 11, mtimeMs: 5 }] }), key({ sources: [{ id: 'asset', bytes: 10, mtimeMs: 6 }] }),
      key({ sources: [{ id: 'other', bytes: 10, mtimeMs: 5 }] }), key({ sources: [...base.sources, { id: 'overlay', bytes: 1, mtimeMs: 1 }] }), key({ inputArgs: ['-ss', '1', '-t', '2.25'] }),
      key({ graph: base.graph.replace('n,3,9', 'n,4,9') }), key({ files: { 'caption-3-0.txt': '안녕!' } }), key({ outputArgs: ['-c:v', 'libx264', '-crf', '24'] }), key({ extra: { font: 'rev2' } })];
    expect(new Set([key(), ...others]).size).toBe(others.length + 1);
  });
});

describe('segment cache store', () => {
  let root: string; const k = (n: number) => n.toString(16).padStart(64, '0');
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), 'cutroom-cache-')); });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });
  const make = async (name: string, bytes: number, fill = 7) => { const f = join(root, name); await writeFile(f, Buffer.alloc(bytes, fill)); return f; };
  const objects = (dir: string) => readdir(join(dir, 'render-cache', 'objects'));

  it('stores, serves hard links with the same bytes, survives a restart and tracks sizes', async () => {
    const dir = await mkdtemp(join(root, 'a-')); const cache = new RenderCache(dir, 10_000);
    expect(await cache.get(k(1), 'mp4', join(root, 'miss.mp4'))).toBe(false);
    expect(await cache.put(k(1), 'mp4', await make('one.mp4', 1000))).toBe(true); expect(await cache.put(k(2), 'wav', await make('two.wav', 500, 9))).toBe(true);
    expect(await cache.bytes()).toBe(1500);
    await rm(join(root, 'one.mp4')); // the work folder is deleted after a render: the cached copy must not depend on it
    expect(await cache.get(k(1), 'mp4', join(root, 'out.mp4'))).toBe(true);
    expect((await readFile(join(root, 'out.mp4'))).equals(Buffer.alloc(1000, 7))).toBe(true);
    expect(await cache.get(k(1), 'wav', join(root, 'out.wav'))).toBe(false);
    await cache.flush();
    const reopened = new RenderCache(dir, 10_000);
    expect(await reopened.bytes()).toBe(1500); expect(await reopened.get(k(2), 'wav', join(root, 'out.wav'))).toBe(true);
    expect((await readdir(join(dir, 'render-cache'))).sort()).toEqual(['index.json', 'objects']); // no temporaries left
  });
  it('evicts least recently used segments when over the size limit, never the one just stored', async () => {
    const dir = await mkdtemp(join(root, 'b-')); const cache = new RenderCache(dir, 2500);
    for (const n of [1, 2]) await cache.put(k(n), 'mp4', await make(`e${n}.mp4`, 1000));
    expect(await cache.get(k(1), 'mp4', join(root, 'touch.mp4'))).toBe(true); // 1 is now newer than 2
    await cache.put(k(3), 'mp4', await make('e3.mp4', 1000));
    expect((await objects(dir)).sort()).toEqual([`${k(1)}.mp4`, `${k(3)}.mp4`]); expect(await cache.bytes()).toBe(2000);
    expect(await cache.get(k(2), 'mp4', join(root, 'gone.mp4'))).toBe(false);
    expect(await cache.put(k(4), 'mp4', await make('huge.mp4', 3000))).toBe(false); // larger than the whole cache: not stored
    expect(await cache.bytes()).toBe(2000);
  });
  it('never serves a file whose size differs from the index, and drops it', async () => {
    const dir = await mkdtemp(join(root, 'c-')); const cache = new RenderCache(dir, 10_000);
    await cache.put(k(1), 'mp4', await make('s.mp4', 1000)); await cache.put(k(2), 'mp4', await make('s2.mp4', 1000));
    await truncate(join(dir, 'render-cache', 'objects', `${k(1)}.mp4`), 400);
    expect(await cache.get(k(1), 'mp4', join(root, 'bad.mp4'))).toBe(false);
    await expect(stat(join(root, 'bad.mp4'))).rejects.toThrow(); expect(await objects(dir)).toEqual([`${k(2)}.mp4`]); expect(await cache.bytes()).toBe(1000);
    await rm(join(dir, 'render-cache', 'objects', `${k(2)}.mp4`));
    expect(await cache.get(k(2), 'mp4', join(root, 'bad.mp4'))).toBe(false); expect(await cache.bytes()).toBe(0);
  });
  it('recovers from a crash: unknown files and temporaries are removed, a damaged index means an empty cache', async () => {
    const dir = await mkdtemp(join(root, 'd-')); const cache = new RenderCache(dir, 10_000);
    await cache.put(k(1), 'mp4', await make('r.mp4', 1000));
    await writeFile(join(dir, 'render-cache', 'objects', `${k(9)}.mp4`), 'renamed but never indexed');
    await writeFile(join(dir, 'render-cache', 'objects', '.half.tmp'), 'partial');
    const reopened = new RenderCache(dir, 10_000);
    expect(await reopened.get(k(9), 'mp4', join(root, 'orphan.mp4'))).toBe(false); expect(await objects(dir)).toEqual([`${k(1)}.mp4`]);
    await writeFile(join(dir, 'render-cache', 'index.json'), '{"version":1,"entries":{"' + k(1));
    const damaged = new RenderCache(dir, 10_000);
    expect(await damaged.bytes()).toBe(0); expect(await objects(dir)).toEqual([]);
    expect(await damaged.put(k(1), 'mp4', await make('again.mp4', 10))).toBe(true); expect(await damaged.bytes()).toBe(10);
  });
  it('keeps the index consistent under concurrent puts and gets', async () => {
    const dir = await mkdtemp(join(root, 'e-')); const cache = new RenderCache(dir, 100_000);
    const files = await Promise.all(Array.from({ length: 24 }, (_, i) => make(`p${i}.mp4`, 100 + i, i)));
    await Promise.all(files.map((f, i) => cache.put(k(100 + i), 'mp4', f)));
    const got = await Promise.all(files.map((_, i) => cache.get(k(100 + i), 'mp4', join(root, `g${i}.mp4`))));
    expect(got.every(Boolean)).toBe(true); expect(await cache.bytes()).toBe(files.reduce((n, _f, i) => n + 100 + i, 0));
    const index = JSON.parse(await readFile(join(dir, 'render-cache', 'index.json'), 'utf8')); expect(Object.keys(index.entries)).toHaveLength(24);
  });
});
