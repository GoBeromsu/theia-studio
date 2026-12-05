/** Local backend only. macOS Command Line Tools (/usr/bin/swift) are needed for a nonempty
 * credential operation, never for import, construction, signed-out status, or disconnect.
 * The only process boundary is a fixed helper returning a wrapping key; no OAuth data crosses it. */
import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants as F, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { ChatGptAccountStore, ChatGptPlanRecord } from './chatgpt-account.ts';

type Mode = 'read' | 'create';
/** Each result is a fresh, caller-owned buffer; the vault zeroes it on every exit. */
type SecretProvider = (hostId: string, mode: Mode, signal: AbortSignal) => Promise<Buffer>;
type Options = { root: string; secretProvider: SecretProvider } | { root?: never; secretProvider?: never };
type Box = { iv: string; tag: string; ciphertext: string };
type State = { version: 1; hostId: string; revision: string; sealed: Box | null };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_PLAIN = 224 * 1024, MAX_FILE = 320 * 1024;
const invalid = (): never => { throw new Error('ChatGPT plan private store unavailable'); };
function check(signal: AbortSignal) { if (signal.aborted) throw new DOMException('Cancelled', 'AbortError'); }
const uuid = (x: unknown): x is string => typeof x === 'string' && x.length === 36 && UUID.test(x);
const host = (x: unknown): x is string => typeof x === 'string' && x.startsWith('urn:uuid:') && uuid(x.slice(9));
const aad = (s: State) => Buffer.from(`Theia Studio\0chatgpt-plan\0v1\0${s.hostId}\0${s.revision}`);
const exact = (x: unknown, keys: string): x is Record<string, unknown> => {
  const names = keys.split(' ');
  return !!x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype &&
    Reflect.ownKeys(x).length === names.length && names.every(k => { const d = Object.getOwnPropertyDescriptor(x, k); return d?.enumerable && 'value' in d; });
};
const opaque = (s: unknown, n: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= n && !/[^\x21-\x7e]/.test(s);
const date = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
function scopes(x: unknown): boolean {
  if (!Array.isArray(x) || Object.getPrototypeOf(x) !== Array.prototype || x.length < 1 || x.length > 64 || Reflect.ownKeys(x).length !== x.length + 1) return false;
  for (let i = 0; i < x.length; i++) { const d = Object.getOwnPropertyDescriptor(x, i); if (!d || !('value' in d) || !opaque(d.value, 256)) return false; }
  return true;
}
// This layer checks storage shape. Grant policy, JWT signature/claims and expiry at the
// current time belong to the authorizer, not to a second competing copy of that policy.
function record(x: unknown, hostId: string): x is ChatGptPlanRecord {
  return exact(x, 'version issuer subject clientId hostId idToken accessToken refreshToken tokenType scopes savedAt expiresAt idTokenExpiresAt') &&
    x.version === 1 && x.issuer === 'https://auth.openai.com' && x.hostId === hostId && host(hostId) &&
    opaque(x.subject, 255) && opaque(x.clientId, 255) && /^[\w.~-]+$/.test(x.clientId) && x.tokenType === 'Bearer' &&
    [x.idToken, x.accessToken, x.refreshToken].every(t => opaque(t, 65_536)) &&
    scopes(x.scopes) &&
    date(x.savedAt) && date(x.expiresAt) && date(x.idTokenExpiresAt) && x.expiresAt > x.savedAt && x.idTokenExpiresAt > x.savedAt;
}
function base64(x: unknown, min: number, max = min): x is string {
  if (typeof x !== 'string' || x.length > 4 * Math.ceil(max / 3)) return false;
  const b = Buffer.from(x, 'base64'); return b.length >= min && b.length <= max && b.toString('base64') === x;
}
function state(x: unknown): x is State {
  return exact(x, 'version hostId revision sealed') && x.version === 1 && host(x.hostId) && uuid(x.revision) &&
    (x.sealed === null || (exact(x.sealed, 'iv tag ciphertext') && base64(x.sealed.iv, 12) && base64(x.sealed.tag, 16) && base64(x.sealed.ciphertext, 1, MAX_PLAIN)));
}
function decodeOwned(bytes: Buffer): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes), value: unknown = JSON.parse(text);
  // Only this writer produces the format. Reject duplicate keys and ambiguous encodings.
  if (JSON.stringify(value) !== text) return invalid(); return value;
}
function unseal(current: State, box: Box, key: Buffer): ChatGptPlanRecord {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'), { authTagLength: 16 });
  d.setAAD(aad(current)); d.setAuthTag(Buffer.from(box.tag, 'base64'));
  const provisional = d.update(Buffer.from(box.ciphertext, 'base64'));
  try {
    d.final(); // Authenticate before parsing. GCM emits no trailing plaintext.
    const value = decodeOwned(provisional); if (!record(value, current.hostId)) return invalid(); return value;
  } finally { provisional.fill(0); }
}
const keychain: SecretProvider = (id, mode, signal) => new Promise((resolve, reject) => {
  check(signal);
  // No shell, inherited environment, open stdin, project cwd, or unbounded diagnostics.
  const proc = execFile('/usr/bin/swift', [fileURLToPath(new URL('./provider-account-vault.swift', import.meta.url)), mode, id],
    { cwd: '/', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, encoding: 'buffer', maxBuffer: 8192, timeout: 30_000, signal }, (err, out, stderr) => {
      stderr.fill(0);
      if (err || signal.aborted || out.length !== 32) { out.fill(0); reject(new Error('Keychain unavailable')); }
      else resolve(out);
    });
  proc.stdin?.end();
});

const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const existsError = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'EEXIST';
function privateFile(s: Stats | undefined): asserts s is Stats {
  if (!s?.isFile() || s.nlink !== 1 || s.uid !== process.getuid!() || (s.mode & 0o7777) !== 0o600) invalid();
}
// Walk before creating. Never follow a symlink or chmod someone else's pre-existing path.
// Root-owned sticky system temp ancestors are admitted only for injected test roots.
function safeDir(root: string, create: boolean, testing: boolean): boolean {
  const uid = process.getuid!(); let path = sep as string;
  for (const component of root.split(sep).filter(Boolean)) {
    path = join(path, component); let s = stat(path);
    if (!s) {
      if (!create) return false;
      try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if (!existsError(e)) throw e; }
      s = stat(path);
    }
    if (!s?.isDirectory() || (s.uid !== uid && s.uid !== 0)) return invalid();
    if ((s.mode & 0o022) && !(testing && s.uid === 0 && (s.mode & 0o1000))) return invalid();
    if (path === root || (!testing && path === dirname(root))) {
      if (s.uid !== uid || (s.mode & 0o7777) !== 0o700) return invalid();
    }
  }
  return true;
}
const dataFile = (root: string) => join(root, 'account.json');
function readState(root: string): State | null {
  const path = dataFile(root), s = stat(path); if (!s) return null;
  privateFile(s);
  const fd = openSync(path, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
  try {
    const opened = fstatSync(fd); privateFile(opened);
    if (opened.size < 1 || opened.size > MAX_FILE) return invalid();
    const bytes = Buffer.alloc(opened.size + 1); let used = 0;
    while (used < bytes.length) { const n = readSync(fd, bytes, used, bytes.length - used, null); if (!n) break; used += n; }
    if (used !== opened.size) return invalid();
    const parsed = decodeOwned(bytes.subarray(0, used));
    if (!state(parsed)) return invalid(); return parsed;
  } finally { closeSync(fd); }
}
// SQLite supplies a crash-released OS advisory write lock across server instances. No SQLite
// records/SQL writes, lease timeouts, stale lock removal, WAL, or secrets in this empty file.
function serialized<T>(root: string, init: boolean, fn: () => T): T {
  const p = join(root, 'commit.lock');
  if (init && !stat(p)) {
    try { closeSync(openSync(p, F.O_WRONLY | F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW, 0o600)); } catch (e) { if (!existsError(e)) throw e; }
  }
  const s = stat(p); privateFile(s);
  if (s.size !== 0 || ['-journal', '-wal', '-shm'].some(suffix => stat(p + suffix))) return invalid();
  const db = new DatabaseSync(p, { timeout: 1500, allowExtension: false });
  try { db.exec('BEGIN IMMEDIATE'); return fn(); } finally { db.close(); }
}
function replace(root: string, value: State, signal: AbortSignal) {
  const path = join(root, `.account-${randomUUID()}.tmp`);
  const fd = openSync(path, F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW | F.O_WRONLY, 0o600);
  let published = false;
  try {
    try { privateFile(fstatSync(fd)); writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    // No asynchronous filesystem job may outlive cancellation. This is the linearization point.
    check(signal); renameSync(path, dataFile(root)); published = true;
    // Flush directory metadata when supported. Once rename succeeds we must not report a
    // rolled-back mutation because the volume doesn't support fsync on directories.
    try { const dir = openSync(root, F.O_DIRECTORY | F.O_NOFOLLOW | F.O_RDONLY); try { fsyncSync(dir); } finally { closeSync(dir); } } catch { /* already committed */ }
  } finally { if (!published) unlinkSync(path); }
}

/** The root/provider override is a paired test seam, never request data or environment config. */
export function createChatGptAccountStore(options: Options = {}): ChatGptAccountStore {
  const { root: override, secretProvider } = options, testing = override !== undefined;
  if (testing !== (typeof secretProvider === 'function') || (testing &&
      (!isAbsolute(override) || normalize(override) !== override || override === sep || override.endsWith(sep)))) invalid();
  const provider = secretProvider ?? keychain;
  // One operation signal spans the first read, browser/revocation wait and final commit.
  // null means observed absence; undefined means this operation hasn't seen the store yet.
  const revisions = new WeakMap<AbortSignal, string | null>();
  function observe(signal: AbortSignal, state: State | null) {
    const observed = revisions.get(signal), current = state?.revision ?? null;
    if (observed !== undefined && observed !== current) return invalid();
    revisions.set(signal, current);
  }
  function location() {
    if (!testing && process.platform !== 'darwin') return invalid();
    // OS account database, not HOME or project-controlled configuration.
    return override ?? join(userInfo().homedir, 'Library', 'Application Support', 'Theia Studio', 'auth', 'chatgpt-plan');
  }
  async function run<T>(signal: AbortSignal, work: (root: string) => T | Promise<T>): Promise<T> {
    check(signal); try { return await work(location()); } catch { check(signal); return invalid(); }
  }
  async function usingKey<T>(id: string, mode: Mode, signal: AbortSignal, use: (key: Buffer) => T) {
    check(signal); const key = await provider(id, mode, signal);
    try { check(signal); if (!Buffer.isBuffer(key) || key.length !== 32) return invalid(); return use(key); }
    finally { if (Buffer.isBuffer(key)) key.fill(0); }
  }
  const read = (root: string) => safeDir(root, false, testing) ? readState(root) : null;
  return {
    getOrCreateHostId: signal => run(signal, root => {
      if (revisions.has(signal)) observe(signal, read(root)); // Don't recreate a location that disappeared after load.
      safeDir(root, true, testing);
      return serialized(root, true, () => {
        const current = readState(root); observe(signal, current); if (current) return current.hostId;
        const hostId = `urn:uuid:${randomUUID()}`;
        const revision = randomUUID(); replace(root, { version: 1, hostId, revision, sealed: null }, signal);
        revisions.set(signal, revision); return hostId;
      });
    }),
    load: signal => run(signal, root => {
      const current = read(root), box = current?.sealed; observe(signal, current); if (!current || !box) return null;
      return usingKey(current.hostId, 'read', signal, key => {
        const latest = read(root); observe(signal, latest);
        if (!latest || JSON.stringify(latest) !== JSON.stringify(current)) return invalid();
        return unseal(current, box, key);
      });
    }),
    save: (value, signal) => run(signal, async root => {
      const current = read(root); observe(signal, current); if (!current || !record(value, current.hostId)) return invalid();
      const { subject, clientId, savedAt } = value, plain = Buffer.from(JSON.stringify(value));
      try {
        if (plain.length > MAX_PLAIN) return invalid();
        await usingKey(current.hostId, current.sealed ? 'read' : 'create', signal, key => {
          // A changed key or damaged prior blob is not permission to silently replace it.
          if (current.sealed) {
            const prior = unseal(current, current.sealed, key);
            if (prior.subject !== subject || prior.clientId !== clientId || savedAt < prior.savedAt) return invalid();
          }
          const next: State = { ...current, revision: randomUUID(), sealed: null }, iv = randomBytes(12);
          const c = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 }); c.setAAD(aad(next));
          const bytes = Buffer.concat([c.update(plain), c.final()]);
          next.sealed = { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ciphertext: bytes.toString('base64') };
          if (!safeDir(root, false, testing)) return invalid();
          serialized(root, false, () => {
            const latest = readState(root); observe(signal, latest);
            if (!latest || JSON.stringify(latest) !== JSON.stringify(current)) return invalid();
            replace(root, next, signal); revisions.set(signal, next.revision);
          });
        });
      } finally { plain.fill(0); }
    }),
    clear: signal => run(signal, root => {
      const before = read(root); observe(signal, before); if (!before) return; // No identity/keys initialized.
      serialized(root, false, () => {
        const current = readState(root); observe(signal, current);
        if (!current || JSON.stringify(current) !== JSON.stringify(before)) return invalid();
        const revision = randomUUID(); replace(root, { ...current, revision, sealed: null }, signal);
        revisions.set(signal, revision);
      });
    }),
  };
}
