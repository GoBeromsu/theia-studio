import { createCipheriv, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatGptPlanRecord } from '../src/editor/chatgpt-account.ts';
import { createChatGptAccountStore } from '../src/editor/provider-account-vault.ts';

// Fail even if a future refactor accidentally reaches the production native helper or account home.
const forbidden = vi.hoisted(() => ({ execFile: vi.fn(() => { throw Error('No subprocess in a vault test'); }),
  userInfo: vi.fn(() => { throw Error('No real user home in a vault test'); }) }));
vi.mock('node:child_process', () => ({ execFile: forbidden.execFile }));
vi.mock('node:os', () => ({ userInfo: forbidden.userInfo }));
const temporary: string[] = [];
const live = () => new AbortController().signal;
function deferredKey() { let resolve!: (key: Buffer) => void; const promise = new Promise<Buffer>(done => { resolve = done; }); return {promise, resolve}; }
function setup() {
  const parent = mkdtempSync(join(realpathSync('/tmp'), 'theia-test-vault-')); temporary.push(parent);
  const root = join(parent, 'auth'), file = join(root, 'account.json');
  const secret = randomBytes(32), secretProvider = vi.fn(async (_id: string, _mode: 'read'|'create', _signal: AbortSignal): Promise<Buffer> => Buffer.from(secret));
  const open = () => createChatGptAccountStore({ root, secretProvider });
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as { hostId: string; revision: string; sealed: { iv: string; ciphertext: string; tag: string } | null };
  return { root, parent, file, secret, secretProvider, open, store: open(), read };
}
function fixture(hostId: string, label = 'one'): ChatGptPlanRecord {
  return { version: 1, issuer: 'https://auth.openai.com', subject: `fictional-subject-${label}`, clientId: `fictional-client-${label}`, hostId,
    idToken: `synthetic-id-${label}`, accessToken: `synthetic-access-${label}`, refreshToken: `synthetic-refresh-${label}`, tokenType: 'Bearer',
    scopes: ['openid', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'], savedAt: 1000, expiresAt: 2000, idTokenExpiresAt: 3000 };
}
afterEach(() => {
  try { expect(forbidden.execFile).not.toHaveBeenCalled(); expect(forbidden.userInfo).not.toHaveBeenCalled(); }
  finally { while (temporary.length) rmSync(temporary.pop()!, { recursive: true, force: true }); }
});
const unavailable = /private store unavailable/;
describe.skipIf(process.platform === 'win32')('Theia private plan vault (isolated files + ephemeral fixture key)', () => {
  it('constructs lazily; missing load, clear and invalid save create nothing and request no key', async () => {
    createChatGptAccountStore(); const f = setup();
    expect(await f.store.load(live())).toBeNull(); await f.store.clear(live());
    await expect(f.store.save(fixture('not-a-host'), live())).rejects.toThrow(unavailable);
    expect(existsSync(f.root)).toBe(false); expect(f.secretProvider).not.toHaveBeenCalled();
    expect(() => createChatGptAccountStore({ root: f.root } as never)).toThrow(unavailable);
  });
  it('initializes a stable opaque host only on explicit action; empty state never requests a key', async () => {
    const f = setup(); const ids = await Promise.all(Array.from({ length: 12 }, () => f.open().getOrCreateHostId(live())));
    expect(new Set(ids).size).toBe(1); expect(ids[0]).toMatch(/^urn:uuid:[\da-f-]{36}$/);
    expect(await f.open().load(live())).toBeNull(); await f.store.clear(live());
    expect(f.read().hostId).toBe(ids[0]); expect(f.read().sealed).toBeNull(); expect(f.secretProvider).not.toHaveBeenCalled();
    expect(lstatSync(f.root).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(f.root)) expect(lstatSync(join(f.root,name)).mode & 0o777).toBe(0o600);
  });
  it('reopens a sealed record with fresh IV, local-only contents, a read-only key lookup and no plaintext', async () => {
    const f = setup(), r = fixture(await f.store.getOrCreateHostId(live())); await f.store.save(r, live());
    const first = f.read().sealed!; expect(await f.open().load(live())).toEqual(r);
    await f.open().save(r, live()); const second = f.read().sealed!;
    expect(first.iv).not.toBe(second.iv); expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(f.secretProvider.mock.calls.map(c => c[1])).toEqual(['create','read','read']);
    expect(readdirSync(f.root).sort()).toEqual(['account.json','commit.lock']);
    for (const name of readdirSync(f.root)) {
      const bytes = readFileSync(join(f.root,name)); expect(bytes.includes(f.secret)).toBe(false);
      for (const value of [r.subject,r.clientId,r.idToken,r.accessToken,r.refreshToken,...r.scopes]) expect(bytes.includes(value)).toBe(false);
    }
    expect(readFileSync(join(f.root,'commit.lock'))).toHaveLength(0);
  });
  it.each(['tag','iv','ciphertext','revision','host'] as const)('rejects tampered %s; binds even a shared fake key to the host and revision', async field => {
    const f = setup(), r = fixture(await f.store.getOrCreateHostId(live())); await f.store.save(r,live()); const s = f.read();
    if (field === 'revision' || field === 'host') { const other = setup(); await other.store.getOrCreateHostId(live());
      if (field === 'revision') s.revision = other.read().revision; else s.hostId = other.read().hostId;
    } else { const b = Buffer.from(s.sealed![field],'base64'); b[0] = b[0]! ^ 1; s.sealed![field] = b.toString('base64'); }
    writeFileSync(f.file, JSON.stringify(s)); await expect(f.store.load(live())).rejects.toThrow(unavailable);
    const damaged=readFileSync(f.file); await expect(f.open().save(r,live())).rejects.toThrow(unavailable); expect(readFileSync(f.file)).toEqual(damaged);
  });
  it.each(['truncated','oversize','extra','bad-encoding'] as const)('rejects %s before any key lookup', async kind => {
    const f = setup(); await f.store.getOrCreateHostId(live()); const s = f.read();
    const bad = kind==='truncated' ? '{' : kind==='oversize' ? Buffer.alloc(400_000) : kind==='extra' ? JSON.stringify({...s,extra:true}) : JSON.stringify({...s,sealed:{iv:'?',tag:'?',ciphertext:'?'}});
    writeFileSync(f.file,bad); await expect(f.store.load(live())).rejects.toThrow(unavailable); expect(f.secretProvider).not.toHaveBeenCalled();
  });
  it('rejects duplicate envelope fields and rejects an authenticated payload outside the record schema', async () => {
    const f=setup(), id=await f.store.getOrCreateHostId(live()), s=f.read(), text=readFileSync(f.file,'utf8');
    writeFileSync(f.file, text.replace('{','{"version":1,')); await expect(f.store.load(live())).rejects.toThrow(unavailable); expect(f.secretProvider).not.toHaveBeenCalled();
    const iv=randomBytes(12), c=createCipheriv('aes-256-gcm',f.secret,iv); c.setAAD(Buffer.from(`Theia Studio\0chatgpt-plan\0v1\0${id}\0${s.revision}`));
    const cipher=Buffer.concat([c.update(JSON.stringify({...fixture(id),extra:true})),c.final()]);
    writeFileSync(f.file,JSON.stringify({...s,sealed:{iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),ciphertext:cipher.toString('base64')}}));
    await expect(f.store.load(live())).rejects.toThrow(unavailable); expect(f.secretProvider).toHaveBeenCalledTimes(1);
  });
  it('honors an independent OS-backed write lock and leaves the prior state intact on contention', async () => {
    const f=setup(), id=await f.store.getOrCreateHostId(live()), before=readFileSync(f.file), other=new DatabaseSync(join(f.root,'commit.lock'));
    try { other.exec('BEGIN IMMEDIATE'); await expect(f.store.save(fixture(id),live())).rejects.toThrow(unavailable); expect(readFileSync(f.file)).toEqual(before); }
    finally { other.close(); }
    await f.store.save(fixture(id),live()); expect(await f.open().load(live())).toEqual(fixture(id));
  });
  it('rejects foreign/extra fields, malformed types, oversize input and mismatched host without modifying disk', async () => {
    const f=setup(), r=fixture(await f.store.getOrCreateHostId(live())), before=readFileSync(f.file);
    for (const delta of [{extra:true},{issuer:'https://example.invalid'},{hostId:'other'},{scopes:[false]},{accessToken:'x'.repeat(65_537)},{savedAt:-1},{tokenType:'Other'}])
      await expect(f.store.save({...r,...delta} as ChatGptPlanRecord,live())).rejects.toThrow(unavailable);
    expect(f.secretProvider).not.toHaveBeenCalled(); expect(readFileSync(f.file)).toEqual(before);
  });
  it('locked, lost, wrong or malformed key fails closed, redacts errors and cannot overwrite the saved record', async () => {
    const f=setup(), r=fixture(await f.store.getOrCreateHostId(live()));
    f.secretProvider.mockRejectedValueOnce(Error('synthetic secret diagnostic')); await expect(f.store.save(r,live())).rejects.toThrow(unavailable); expect(f.read().sealed).toBeNull();
    await f.store.save(r,live()); const before=readFileSync(f.file);
    f.secretProvider.mockRejectedValueOnce(Error('synthetic secret diagnostic')); await expect(f.store.load(live())).rejects.toThrow(/^ChatGPT plan private store unavailable$/);
    f.secretProvider.mockResolvedValueOnce(randomBytes(32)); await expect(f.store.load(live())).rejects.toThrow(unavailable);
    f.secretProvider.mockResolvedValueOnce(randomBytes(32)); await expect(f.store.save(r,live())).rejects.toThrow(unavailable);
    f.secretProvider.mockResolvedValueOnce(Buffer.alloc(2)); await expect(f.store.save(r,live())).rejects.toThrow(unavailable);
    expect(readFileSync(f.file)).toEqual(before); f.secretProvider.mockClear(); await f.store.clear(live());
    expect(f.secretProvider).not.toHaveBeenCalled(); expect(await f.store.load(live())).toBeNull();
  });
  it.each(['root-link','ancestor-link','unsafe-parent','unsafe-root','file-link','hardlink','public-file','lock-link'] as const)('refuses %s without touching its target or relaxing permissions', async kind => {
    const f=setup(), foreign=join(f.parent,'elsewhere'); mkdirSync(foreign,{mode:0o700}); const outside=join(foreign,'untouched'); writeFileSync(outside,'not a credential',{mode:0o600});
    let op: Promise<unknown>;
    if(kind==='root-link') { symlinkSync(foreign,f.root); op=f.store.getOrCreateHostId(live()); }
    else if(kind==='ancestor-link') { symlinkSync(foreign,f.root); op=createChatGptAccountStore({root:join(f.root,'child'),secretProvider:f.secretProvider}).load(live()); }
    else if(kind==='unsafe-parent') { chmodSync(f.parent,0o777); op=f.store.getOrCreateHostId(live()); }
    else if(kind==='unsafe-root') { mkdirSync(f.root,{mode:0o755}); chmodSync(f.root,0o755); op=f.store.getOrCreateHostId(live()); }
    else { await f.store.getOrCreateHostId(live());
      if(kind==='lock-link') { const lock=join(f.root,'commit.lock'); unlinkSync(lock); symlinkSync(outside,lock); op=f.store.clear(live()); }
      else { if(kind==='public-file') chmodSync(f.file,0o644); else { unlinkSync(f.file); if(kind==='file-link') symlinkSync(outside,f.file); else linkSync(outside,f.file); } op=f.store.load(live()); }
    }
    await expect(op).rejects.toThrow(unavailable); expect(f.secretProvider).not.toHaveBeenCalled(); expect(readFileSync(outside,'utf8')).toBe('not a credential'); expect(readdirSync(foreign)).toEqual(['untouched']);
  });
  it('checks already-aborted operations without creating anything', async () => {
    const f=setup(), s=AbortSignal.abort(); for(const op of [()=>f.store.getOrCreateHostId(s),()=>f.store.load(s),()=>f.store.save(fixture('not-a-host'),s),()=>f.store.clear(s)])
      await expect(op()).rejects.toMatchObject({name:'AbortError'});
    expect(existsSync(f.root)).toBe(false); expect(f.secretProvider).not.toHaveBeenCalled();
  });
  it.each(['save','clear'] as const)('aborts %s at the last check after fsync, before publishing the staged file', async kind => {
    const f=setup(), r=fixture(await f.store.getOrCreateHostId(live())); await f.store.save(r,live()); const before=readFileSync(f.file), ctl=new AbortController();
    const native=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted')!.get!;
    Object.defineProperty(ctl.signal,'aborted',{get(){if(readdirSync(f.root).some(n=>n.endsWith('.tmp'))) ctl.abort(); return native.call(ctl.signal) as boolean; }});
    await expect(kind==='save'? f.store.save({...r,accessToken:'synthetic-replacement'},ctl.signal):f.store.clear(ctl.signal)).rejects.toMatchObject({name:'AbortError'});
    expect(readFileSync(f.file)).toEqual(before); expect(readdirSync(f.root).sort()).toEqual(['account.json','commit.lock']);
  });
  it.each([true,false])('disconnect fences an in-flight save across handles, even with a cancellation-ignoring provider (aborted=%s)', async abort => {
    const f=setup(), id=await f.store.getOrCreateHostId(live()), ctl=new AbortController(), pending=deferredKey();
    f.secretProvider.mockImplementationOnce(()=>pending.promise); const old=f.store.save(fixture(id,'old'),ctl.signal);
    if(abort) ctl.abort(); await f.open().clear(live()); expect(f.read().sealed).toBeNull();
    const next=fixture(id,'new'); await f.open().save(next,live()); const delivered=Buffer.from(f.secret); pending.resolve(delivered);
    await expect(old).rejects.toThrow(); expect(delivered.equals(Buffer.alloc(32))).toBe(true);
    expect(await f.open().load(live())).toEqual(next); expect(await f.open().getOrCreateHostId(live())).toBe(id);
  });
  it('allows exactly one concurrent login on two server handles; stale writer cannot replace the winner', async () => {
    const f=setup(), id=await f.store.getOrCreateHostId(live()), pending=deferredKey(), winner=fixture(id,'winner');
    f.secretProvider.mockImplementationOnce(()=>pending.promise); const first=f.store.save(fixture(id,'stale'),live());
    await f.open().save(winner,live()); pending.resolve(Buffer.from(f.secret)); await expect(first).rejects.toThrow(unavailable);
    expect(await f.open().load(live())).toEqual(winner);
  });
  it('fences a browser login that returns after another server connected or cleared, before its save even starts', async () => {
    const f=setup(), browser=live(), id=await f.store.getOrCreateHostId(browser), other=f.open(), winner=fixture(id);
    await other.save(winner,live()); await expect(f.store.save(winner,browser)).rejects.toThrow(unavailable);
    await expect(f.store.save(fixture(id,'foreign'),live())).rejects.toThrow(unavailable); expect(await other.load(live())).toEqual(winner);
    const retry=live(); await f.store.getOrCreateHostId(retry); await other.clear(live());
    await expect(f.store.save(winner,retry)).rejects.toThrow(unavailable); expect(await f.open().load(live())).toBeNull();
  });
  it.each(['disconnect','reauthorize'] as const)('cannot update the observed login revision after another server performs %s between load and host lookup', async action => {
    const f=setup(), other=f.open(), prior=fixture(await f.store.getOrCreateHostId(live())), login=live(); await other.save(prior,live());
    expect(await f.store.load(login)).toEqual(prior);
    if(action==='disconnect') await other.clear(live()); else await other.save({...prior,accessToken:'synthetic-newer'},live());
    const winner=readFileSync(f.file); f.secretProvider.mockClear();
    await expect(f.store.getOrCreateHostId(login)).rejects.toThrow(unavailable);
    await expect(f.store.save(prior,login)).rejects.toThrow(unavailable);
    expect(f.secretProvider).not.toHaveBeenCalled(); expect(readFileSync(f.file)).toEqual(winner);
  });
  it('does not erase a newer same-account login after disconnect read and remote-revocation wait', async () => {
    const f=setup(), other=f.open(), prior=fixture(await other.getOrCreateHostId(live())), disconnect=live(); await other.save(prior,live());
    expect(await f.store.load(disconnect)).toEqual(prior); const newer={...prior,refreshToken:'synthetic-new-grant'};
    await other.save(newer,live()); const winner=readFileSync(f.file); f.secretProvider.mockClear();
    await expect(f.store.clear(disconnect)).rejects.toThrow(unavailable); expect(f.secretProvider).not.toHaveBeenCalled();
    expect(readFileSync(f.file)).toEqual(winner); expect(await other.load(live())).toEqual(newer);
  });
  it.each(['absent','empty'] as const)('pins an %s first load, even if the next revision also has no sealed credentials', async initial => {
    const f=setup(), other=f.open(), op=live(); if(initial==='empty') await other.getOrCreateHostId(live());
    expect(await f.store.load(op)).toBeNull(); if(initial==='absent') expect(existsSync(f.root)).toBe(false);
    if(initial==='absent') await other.getOrCreateHostId(live()); else await other.clear(live()); const winner=readFileSync(f.file);
    await expect(f.store.getOrCreateHostId(op)).rejects.toThrow(unavailable); await expect(f.store.clear(op)).rejects.toThrow(unavailable);
    await expect(f.store.load(op)).rejects.toThrow(unavailable); expect(readFileSync(f.file)).toEqual(winner); expect(f.secretProvider).not.toHaveBeenCalled();
  });
  it('only advances an operation’s observation after its own successful initialization or commit', async () => {
    const f=setup(), op=live(); expect(await f.store.load(op)).toBeNull(); await f.store.clear(op); expect(existsSync(f.root)).toBe(false);
    const id=await f.store.getOrCreateHostId(op), r=fixture(id); await f.store.save(r,op); expect(await f.store.load(op)).toEqual(r);
    await f.store.clear(op); expect(await f.store.load(op)).toBeNull(); expect(await f.store.getOrCreateHostId(op)).toBe(id);
  });
  it('does not deliver an obsolete in-flight load after a separate handle disconnects', async () => {
    const f=setup(), id=await f.store.getOrCreateHostId(live()); await f.store.save(fixture(id),live()); const pending=deferredKey();
    f.secretProvider.mockImplementationOnce(()=>pending.promise); const old=f.store.load(live()); await f.open().clear(live()); pending.resolve(Buffer.from(f.secret));
    await expect(old).rejects.toThrow(unavailable); expect(await f.open().load(live())).toBeNull();
  });
});
