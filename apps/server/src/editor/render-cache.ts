import { createHash, randomUUID } from 'node:crypto';
import { copyFile, link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Bump whenever the per-clip filter graph, the encoder arguments or the segment file layout changes
 * in a way the key inputs below cannot see (they already hash the final graph text and the arguments). */
export const CODE_VERSION = 3; // 2: colour, audio fx, overlays (RENDER-AV)
export const DEFAULT_CACHE_BYTES = 8 * 1024 ** 3;

/** One source file a segment reads. size + mtime stand in for its content. */
export interface SegmentSource { id: string; bytes: number; mtimeMs: number }
/** Everything that decides the bytes of ONE segment file (a clip's video elementary MP4, or its PCM WAV).
 * Add a field to `extra` (or a new optional member) for any input the graph text does not already contain. */
export interface SegmentKeyInput {
  kind: 'video' | 'audio';
  /** First line of `ffmpeg -version`: another FFmpeg build may produce other bytes. */
  tool: string;
  /** Input 0 (the clip's master) followed by every additional input, in input order. */
  sources: readonly SegmentSource[];
  /** FFmpeg arguments placed before the inputs that change decoding (`-ss`, `-t` per input), without paths. */
  inputArgs: readonly string[];
  /** The filter graph text for this output only (video chain or audio chain), exactly as given to FFmpeg. */
  graph: string;
  /** Data files the graph reads by relative name (caption / graphic text): name -> content. Names are
   * replaced by content hashes before hashing, so renumbered files do not change the key. */
  files?: Readonly<Record<string, string>>;
  /** Output arguments of this stream (codec, rate control, pixel format, colour tags). */
  outputArgs: readonly string[];
  /** Anything else that changes the output and is in none of the above (font file revisions, LUT ids…). */
  extra?: Readonly<Record<string, unknown>>;
}
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable((v as Record<string, unknown>)[k])])) : v;
/** Content address of a segment: sha256 over a canonical JSON of the inputs and CODE_VERSION. */
export function segmentKey(input: SegmentKeyInput): string {
  let graph = input.graph;
  for (const name of Object.keys(input.files ?? {}).sort((a, b) => b.length - a.length || (a < b ? -1 : 1)))
    graph = graph.replaceAll(name, `@${sha(input.files![name]!).slice(0, 32)}`);
  return sha(JSON.stringify(stable({ v: CODE_VERSION, kind: input.kind, tool: input.tool, sources: input.sources, inputArgs: input.inputArgs,
    graph, outputArgs: input.outputArgs, extra: input.extra ?? {} })));
}

type Entry = { bytes: number; usedAt: number };
type Index = { version: 1; entries: Record<string, Entry> };
const NAME = /^[0-9a-f]{64}\.(mp4|wav)$/;

/** Content-addressed segment files under <root>/render-cache with a size-tracking index and LRU eviction.
 * Files are complete before they get their final name (tmp + rename), the index is replaced atomically,
 * and a file whose size differs from the index is never served (it is dropped instead). Hits are hard
 * links into the caller's work folder, so eviction during a render cannot remove a segment in use. */
export class RenderCache {
  private index: Index | null = null; private queue: Promise<unknown> = Promise.resolve(); private tick = 0;
  readonly dir: string; readonly maxBytes: number;
  constructor(root: string, maxBytes = DEFAULT_CACHE_BYTES) { this.dir = resolve(root, 'render-cache'); this.maxBytes = Math.max(0, maxBytes); }
  private file = (name: string) => join(this.dir, 'objects', name);
  private run<T>(job: () => Promise<T>): Promise<T> { const next = this.queue.then(job, job); this.queue = next.catch(() => {}); return next; }
  private stamp() { return Date.now() * 1000 + (this.tick = (this.tick + 1) % 1000); }
  private async load(): Promise<Index> {
    if (this.index) return this.index;
    await mkdir(join(this.dir, 'objects'), { recursive: true, mode: 0o700 });
    let index: Index = { version: 1, entries: {} };
    try {
      const saved = JSON.parse(await readFile(join(this.dir, 'index.json'), 'utf8')) as Index;
      if (saved?.version === 1 && saved.entries && typeof saved.entries === 'object')
        for (const [name, e] of Object.entries(saved.entries))
          if (NAME.test(name) && Number.isSafeInteger(e?.bytes) && e.bytes > 0 && Number.isFinite(e.usedAt)) index.entries[name] = { bytes: e.bytes, usedAt: e.usedAt };
    } catch { index = { version: 1, entries: {} }; }
    // Files the index does not know (crash between rename and index write) and stale temporaries are removed.
    for (const name of await readdir(join(this.dir, 'objects')).catch(() => [] as string[]))
      if (!index.entries[name]) await rm(this.file(name), { force: true });
    return this.index = index;
  }
  private async save(index: Index) {
    const tmp = join(this.dir, `index.${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify(index), { mode: 0o600 }); await rename(tmp, join(this.dir, 'index.json'));
  }
  private async drop(index: Index, name: string) { delete index.entries[name]; await rm(this.file(name), { force: true }); }
  /** Total size the index accounts for. */
  bytes(): Promise<number> { return this.run(async () => Object.values((await this.load()).entries).reduce((n, e) => n + e.bytes, 0)); }
  /** Place the cached segment at `dest` (hard link, copy on another volume). False when absent or damaged. */
  get(key: string, ext: 'mp4' | 'wav', dest: string): Promise<boolean> {
    const name = `${key}.${ext}`;
    return this.run(async () => {
      const index = await this.load(), entry = index.entries[name];
      if (!entry) return false;
      try {
        if ((await stat(this.file(name))).size !== entry.bytes) throw Error('size');
        await rm(dest, { force: true });
        await link(this.file(name), dest).catch(() => copyFile(this.file(name), dest));
        if ((await stat(dest)).size !== entry.bytes) throw Error('size');
      } catch { await rm(dest, { force: true }); await this.drop(index, name); await this.save(index).catch(() => {}); return false; }
      entry.usedAt = this.stamp();
      return true;
    });
  }
  /** Add a finished segment file. Never throws: a full disk only means the next render encodes again. */
  put(key: string, ext: 'mp4' | 'wav', source: string): Promise<boolean> {
    const name = `${key}.${ext}`;
    return this.run(async () => {
      const tmp = this.file(`.${randomUUID()}.tmp`);
      try {
        const index = await this.load(), bytes = (await stat(source)).size;
        await mkdir(join(this.dir, 'objects'), { recursive: true, mode: 0o700 });
        if (!bytes || bytes > this.maxBytes) return false;
        await link(source, tmp).catch(() => copyFile(source, tmp));
        if ((await stat(tmp)).size !== bytes) throw Error('size');
        await rename(tmp, this.file(name));
        index.entries[name] = { bytes, usedAt: this.stamp() };
        let total = Object.values(index.entries).reduce((n, e) => n + e.bytes, 0);
        for (const [old, e] of Object.entries(index.entries).sort((a, b) => a[1].usedAt - b[1].usedAt)) {
          if (total <= this.maxBytes) break;
          if (old === name) continue;
          total -= e.bytes; await this.drop(index, old);
        }
        await this.save(index);
        return true;
      } catch { await rm(tmp, { force: true }).catch(() => {}); return false; }
    });
  }
  /** Persist last-use times (called once per render; a lost flush only makes LRU order slightly stale). */
  flush(): Promise<void> { return this.run(async () => { if (this.index) await this.save(this.index).catch(() => {}); }); }
}
const caches = new Map<string, RenderCache>();
/** One cache object per data root and size: all renders of a server share the index in memory. */
export function renderCache(root: string, maxBytes = DEFAULT_CACHE_BYTES): RenderCache {
  const id = `${resolve(root)}\0${maxBytes}`;
  if (!caches.has(id)) caches.set(id, new RenderCache(root, maxBytes));
  return caches.get(id)!;
}
/** Used by tests that delete a root: forget the in-memory index. */
export const forgetRenderCache = (root: string) => { for (const k of caches.keys()) if (k.startsWith(resolve(root) + '\0')) caches.delete(k); };
