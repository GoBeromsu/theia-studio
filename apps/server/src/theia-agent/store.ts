/** Local Theia run ledger. Nothing here invokes a model, opens media, applies proposals, or publishes. */
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { COMMANDS } from '../../../../contracts/editor-commands.ts';
import { THEIA_CONTEXT_TOOL_NAMES } from './tools.ts';
import { validateEditorProjectShape } from '../../../../contracts/editor.ts';

export type TheiaRunState = 'running' | 'ready' | 'failed' | 'cancelled' | 'interrupted';
export interface TheiaBegin { id: string; projectId?: string; kind: string; role?: string; expectedRevision?: number; baseFingerprint?: string }
export interface TheiaEvent { type: string; name?: string; count?: number; ok?: boolean }
export interface TheiaFinish { state: 'ready' | 'failed' | 'cancelled'; snapshot?: unknown }
export interface TheiaRunMetadata extends Omit<TheiaBegin,'baseFingerprint'> { state: TheiaRunState; createdAt: number; updatedAt: number; eventCount: number }
export interface TheiaRun extends TheiaRunMetadata { baseFingerprint?: string; events: (TheiaEvent & { seq: number; at: number })[]; snapshot?: unknown }
export interface TheiaStore {
  identity(): { id: string; name: 'Theia' }; begin(input: TheiaBegin): void; event(id: string, input: TheiaEvent): void;
  finish(id: string, input: TheiaFinish): void; read(id: string, projectId?: string, reviewFingerprint?: string): TheiaRun | undefined;
  metadata(id: string, kind: string, projectId?: string): TheiaRunMetadata | undefined;
  list(projectId: string, limit?: number, kind?: string): TheiaRunMetadata[]; interruptRunning(): number; close(): void;
}
const MAX_BYTES = 4 * 1024 * 1024, TTL = 7 * 24 * 3600_000, MAX_RESULTS = 32, JOURNAL_LIMIT = 64;
const kinds = new Set(['director','crew','role','shorts','assist','edit','tool']);
const roles = new Set(['director','crew','role','shorts','cut','audio','caption','motion','translate','color']);
const eventTypes = new Set('runtime.completed start stage step tool model.turn provider.call tool.call tool.result tool.start tool.end tool_call tool_result job.start role.start evidence.read command.validated window.empty window.failed role.done role.partial role.failed job.ready job.partial job.failed job.cancelled proposal.validated'.split(' '));
const names = new Set([...roles, ...Object.keys(COMMANDS), ...THEIA_CONTEXT_TOOL_NAMES, 'trusted_read', 'senpi', 'pi', ...'queued analyzing planning validating running ready failed cancelled interrupted propose proposal validate apply get_project list_projects list_media get_captions analyze_silence analyze_loudness list_commands create_draft apply_commands preview_edit_plan save_edit_plan get_job get_context submit_plan read_edit_evidence submit_proposal'.split(' ')]);
const failure = (s = 'invalid input'): never => { throw new Error(`Theia store: ${s}`); };
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const fields = (v: unknown, allowed: string): v is Record<string, unknown> => plain(v) && Object.keys(v).every(k => allowed.split(' ').includes(k));
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(v) && !/^((sk|gh[opsu])[-_]|AIza|AKIA[A-Z0-9]{16})/i.test(v);
const integer = (v: unknown, max = 2_147_483_647): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
const optional = (v: unknown, validate: (x: unknown) => boolean) => v === undefined || validate(v);
const oneOf = (v: unknown, set: Set<string>) => typeof v === 'string' && set.has(v);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
// Do not let V8 collect a native ownership lock during an async gap with no JS references to a service.
// Only active owners are retained; last terminal result, explicit close, or process death releases the lock.
const activeLeases = new Set<DatabaseSync>();
const version = 1, appId = 0x54484941; // THIA; do not adopt some other SQLite database.

function stat(file: string) { return lstatSync(file, { throwIfNoEntry: false }); }
function owned(file: string, directory: boolean, mode?: number) {
  const s = stat(file);
  if (!s || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) || (process.getuid && s.uid !== process.getuid())) failure('unsafe storage location');
  if (mode !== undefined && (s!.mode & 0o777) !== mode) chmodSync(file, mode);
}
function privateDir(path: string) { mkdirSync(path, { recursive: true, mode: 0o700 }); owned(path, true, 0o700); }
function privateFile(path: string) {
  if (!stat(path)) {
    try { closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  }
  owned(path, false, 0o600);
}
function sidecars(file: string) { for (const suffix of ['-wal','-shm','-journal']) if (stat(file + suffix)) owned(file + suffix, false, 0o600); }
function txn<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE'); try { const result = work(); db.exec('COMMIT'); return result; }
  catch (err) { if (db.isTransaction) db.exec('ROLLBACK'); throw err; }
}
const columns = 'id, project_id AS projectId, kind, role, revision AS expectedRevision, state, created AS createdAt, updated AS updatedAt, event_count AS eventCount';
type Row = Record<string, unknown>;
function metadata(r: Row): TheiaRunMetadata {
  return { id:r.id as string, kind:r.kind as string, state:r.state as TheiaRunState, createdAt:Number(r.createdAt), updatedAt:Number(r.updatedAt), eventCount:Number(r.eventCount),
    ...(r.projectId == null ? {} : { projectId:r.projectId as string }), ...(r.role == null ? {} : { role:r.role as string }), ...(r.expectedRevision == null ? {} : { expectedRevision:Number(r.expectedRevision) }) };
}
function expire(db: DatabaseSync, now: number) {
  db.prepare('DELETE FROM results WHERE expires <= ?').run(now);
  db.prepare('DELETE FROM results WHERE run_id IN (SELECT run_id FROM results ORDER BY saved DESC, rowid DESC LIMIT -1 OFFSET ?)').run(MAX_RESULTS);
}

// Work output, not agent memory. Only a validated, final Proposal or its existing Studio job envelope can enter
// this separate table. Never serialize requests, arbitrary tool results, errors or transcripts as run metadata.
// Copy JSON before validation, without invoking getters/toJSON, rejecting overly large/deep data before encoding it.
function boundedJSON(input: unknown): string | undefined {
  let bytes = 0, nodes = 0;
  const seen = new Set<object>();
  const charge = (n: number) => { bytes += n; if (bytes > MAX_BYTES) failure(); };
  function copy(v: unknown, depth: number): unknown {
    if (depth > 24 || ++nodes > 180_000) failure();
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) { charge(1); return v; }
    if (typeof v === 'string') {
      charge(Buffer.byteLength(v));
      if (/\0|data:(?:image|video|audio)\/|-----BEGIN .*PRIVATE KEY|\b(?:Bearer\s+[\w.-]+|(?:sk-|gh[pous]_|AIza)[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16})|(?:^|[\s"'=])(?:\/(?:Users|home|private|tmp|var|etc|Volumes|opt|mnt|proc)\/|[A-Za-z]:[\\/]|file:\/\/)|[A-Za-z0-9+/]{512,}={0,2}/i.test(v)) failure();
      return v;
    }
    if (typeof v !== 'object' || !v || seen.has(v) || (!Array.isArray(v) && !plain(v))) return failure();
    seen.add(v); let out: unknown;
    if (Array.isArray(v)) {
      if (v.length > 16_384) failure();
      const a: unknown[] = []; for (let i = 0; i < v.length; i++) { const d = Object.getOwnPropertyDescriptor(v, i); if (!d || !('value' in d)) failure(); a.push(copy(d!.value, depth + 1)); } out = a;
    } else {
      const o: Record<string, unknown> = Object.create(null);
      for (const k of Object.keys(v)) { if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k.length > 100) failure();
        const d = Object.getOwnPropertyDescriptor(v,k)!; if (!('value' in d)) failure(); if (d.value === undefined) continue;
        charge(Buffer.byteLength(k) + 3); o[k] = copy(d.value,depth+1); } out = o;
    }
    seen.delete(v); return out;
  }
  try { const s = JSON.stringify(copy(input,0)); return Buffer.byteLength(s) <= MAX_BYTES ? s : undefined; } catch { return undefined; }
}
const text = (v: unknown) => typeof v === 'string';
const arr = (v: unknown, check: (item: unknown) => boolean, limit = 16_384) => Array.isArray(v) && v.length <= limit && v.every(check);
const nums = (v: unknown) => arr(v, n => integer(n));
const call = (v: unknown) => fields(v,'role planned done') && oneOf(v.role,roles) && integer(v.done) && integer(v.planned);
const target = (v: unknown) => fields(v,'lane control clipId seqStartMs seqEndMs source musicId') && text(v.lane) && optional(v.control, text) && optional(v.clipId,token) && optional(v.musicId,token) && optional(v.seqStartMs,integer) && optional(v.seqEndMs,integer) && optional(v.source,s=>fields(s,'assetId clipId atMs endMs') && token(s.assetId) && token(s.clipId) && integer(s.atMs) && integer(s.endMs));
const receipt = (v: unknown) => fields(v,'kind role label seq at window target op') && oneOf(v.kind,eventTypes) && text(v.label) && integer(v.seq) && integer(v.at,Number.MAX_SAFE_INTEGER) && optional(v.role,r=>oneOf(r,roles)) && optional(v.op,text) && optional(v.target,target) && optional(v.window,w=>fields(w,'index of startMs endMs') && Object.values(w).every(n=>integer(n)));
const agent = (v: unknown) => fields(v,'role title provider model color state activity steps error calls failedWindows') && oneOf(v.role,roles) && [v.title,v.provider,v.model,v.color,v.activity].every(text) && ['done','failed','partial','waiting','thinking','acting'].includes(String(v.state)) && optional(v.error,text) && optional(v.failedWindows,nums) && fields(v.calls,'planned done') && integer(v.calls.planned) && integer(v.calls.done) && arr(v.steps,s=>fields(s,'op summary target') && text(s.op) && text(s.summary) && optional(s.target,target));
function proposal(v: unknown): boolean {
  if (!fields(v,'project summary details engine') || !text(v.summary) || !arr(v.details,text) || !text(v.engine)) return false;
  const p = v.project;
  // The normal project validator intentionally tolerates unknown fields on some historical records;
  // the private proposal boundary must not let an instruction/frame/etc. hitch a ride on one of them.
  return fields(p,'version title aspect muted clips captions graphics markers loudness music master overlays captionStyle translations captionLang style motion tracks') && validateEditorProjectShape(p) &&
    p.clips.every(c=>fields(c,'id assetId inMs outMs framing audio grade look videoFade')) && p.captions.every(c=>fields(c,'id clipId startMs endMs text words') && optional(c.words,w=>arr(w,x=>fields(x,'word startMs endMs')))) &&
    (!p.markers || p.markers.every(m=>fields(m,'id clipId atMs label'))) && (!p.graphics || p.graphics.every(g=>fields(g,'id clipId kind text startMs endMs style font def ko icon place display')));
}
function snapshotText(input: unknown, id: string, projectId: string, kind: string): string | undefined {
  if (!['director','role','crew'].includes(kind)) return;
  const json = boundedJSON(input); if (!json) return;
  const j: unknown = JSON.parse(json);
  if (proposal(j)) return json;
  if (!fields(j,'id projectId status message proposal calls partial events source agents') || j.id !== id || j.status !== 'ready' || !text(j.message) || !proposal(j.proposal) || (j.projectId !== undefined && j.projectId !== projectId)) return;
  if (!optional(j.source,s=>fields(s,'project_id revision sha256') && s.project_id === projectId && integer(s.revision) && typeof s.sha256==='string' && /^[a-f0-9]{64}$/.test(s.sha256)) ||
      !optional(j.calls,c=>Array.isArray(c) ? arr(c,call,16) : call(c)) || !optional(j.partial,p=>fields(p,'failedWindows of reason') && nums(p.failedWindows) && integer(p.of) && text(p.reason)) ||
      !optional(j.agents,a=>arr(a,agent,16)) || !optional(j.events,e=>arr(e,receipt,160))) return;
  return json;
}

/** The trusted server configuration supplies the editor root, never an HTTP path. No I/O until first operation.
 * Use one handle per service lifetime. `read(id)` is the existing *explicit by-id* local job capability;
 * on project routes pass both ids. Never forward snapshots to model-context builders or discovery/status routes. */
export function openTheiaStore(editorRoot: string): TheiaStore {
  let db: DatabaseSync | undefined, dir = '', closed = false, lease: DatabaseSync | undefined;
  const owner = randomUUID();
  function open(): DatabaseSync {
    if (closed) return failure('closed'); if (db) return db;
    let conn: DatabaseSync | undefined;
    try {
      if (typeof editorRoot !== 'string' || !isAbsolute(editorRoot) || editorRoot.split(/[\\/]/).includes('..') || resolve(editorRoot) === sep) failure();
      owned(resolve(editorRoot),true); dir = join(realpathSync(editorRoot),'agent'); privateDir(dir);
      const file = join(dir,'agent.db'); privateFile(file); sidecars(file);
      conn = new DatabaseSync(file,{ timeout: 3000, allowExtension: false }); const d = conn;
      d.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON');
      txn(d,()=>{
        const v = Number(d.prepare('PRAGMA user_version').get()?.user_version), a = Number(d.prepare('PRAGMA application_id').get()?.application_id);
        if (v === version && a === appId) return;
        if (v !== 0 || a !== 0 || d.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) failure('unrecognized database');
        d.exec(`CREATE TABLE installation (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL) STRICT;
          CREATE TABLE runs (id TEXT PRIMARY KEY, project_id TEXT, kind TEXT NOT NULL, role TEXT, revision INTEGER, fingerprint TEXT, state TEXT NOT NULL CHECK(state IN ('running','ready','failed','cancelled','interrupted')), owner TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL, event_count INTEGER NOT NULL DEFAULT 0) STRICT;
          CREATE INDEX project_runs ON runs(project_id,created DESC); CREATE INDEX active_runs ON runs(owner) WHERE state='running';
          CREATE TABLE journal (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL, name TEXT, count INTEGER, ok INTEGER, PRIMARY KEY(run_id,seq)) STRICT;
          CREATE TABLE results (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, format TEXT NOT NULL CHECK(format='studio-proposal/v1'), payload TEXT NOT NULL, saved INTEGER NOT NULL, expires INTEGER NOT NULL) STRICT;
          PRAGMA application_id=${appId}; PRAGMA user_version=${version}`);
        d.prepare('INSERT INTO installation VALUES(1,?)').run(randomUUID());
      });
      d.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL'); sidecars(file);
      txn(d,()=>expire(d,Date.now())); db=d; return d;
    } catch { conn?.close(); return failure('cannot open private local storage'); }
  }
  // A private SQLite RESERVED lock per live owner is released by the OS on process death. This is not a
  // wall-clock lease or a PID guess. Other handles, windows and processes cannot interrupt a live writer.
  const leasePath = (key: string) => join(dir,`owner-${key}.db`);
  function acquire() {
    if (lease) return; const f=leasePath(owner); privateFile(f); sidecars(f);
    const l=new DatabaseSync(f,{timeout:0}); try { l.exec('BEGIN IMMEDIATE'); lease=l; activeLeases.add(l); } catch(err) { l.close(); throw err; }
  }
  function release() { if (!lease) return; const l=lease; lease=undefined; activeLeases.delete(l); l.close(); try { unlinkSync(leasePath(owner)); } catch(err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; } }
  function abandoned(key:string) {
    if (!uuid.test(key) || (key === owner && lease)) return false;
    const f=leasePath(key); if (!stat(f)) return true; owned(f,false,0o600); sidecars(f);
    const l=new DatabaseSync(f,{timeout:0}); try { l.exec('BEGIN IMMEDIATE'); return true; } catch(err) {
      if ([5,6].includes(Number((err as {errcode?:number}).errcode) & 255)) return false; throw err;
    } finally { l.close(); }
  }
  return {
    identity() { return { id:String(open().prepare('SELECT id FROM installation WHERE slot=1').get()!.id), name:'Theia' }; },
    begin(input) {
      if (!fields(input,'id projectId kind role expectedRevision baseFingerprint') || !token(input.id) || !oneOf(input.kind,kinds) || !optional(input.projectId,token) || !optional(input.role,r=>oneOf(r,roles)) || !optional(input.expectedRevision,integer) || !optional(input.baseFingerprint,h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h))) failure();
      const {id,projectId,kind,role,expectedRevision,baseFingerprint}=input, d=open(); txn(d,()=>{
        const r=d.prepare(`SELECT ${columns},fingerprint FROM runs WHERE id=?`).get(id);
        if (r) { if (r.projectId !== (projectId??null) || r.kind !== kind || r.role !== (role??null) || r.expectedRevision !== (expectedRevision??null) || r.fingerprint !== (baseFingerprint??null)) failure('run id conflict'); return; }
        acquire(); const now=Date.now(); d.prepare("INSERT INTO runs(id,project_id,kind,role,revision,fingerprint,state,owner,created,updated) VALUES(?,?,?,?,?,?,'running',?,?,?)").run(id,projectId??null,kind,role??null,expectedRevision??null,baseFingerprint??null,owner,now,now);
      });
    },
    event(id,e) {
      if (!token(id) || !fields(e,'type name count ok') || !oneOf(e.type,eventTypes) || !optional(e.name,n=>oneOf(n,names)) || !optional(e.count,integer) || !optional(e.ok,v=>typeof v==='boolean')) failure();
      const d=open(), now=Date.now(); txn(d,()=>{
        const r=d.prepare("UPDATE runs SET updated=?,event_count=event_count+1 WHERE id=? AND state='running' AND owner=? RETURNING event_count").get(now,id,owner); if(!r) return;
        const seq=Number(r.event_count); d.prepare('INSERT INTO journal VALUES(?,?,?,?,?,?,?)').run(id,seq,now,e.type,e.name??null,e.count??null,e.ok===undefined?null:Number(e.ok));
        if(seq>JOURNAL_LIMIT) d.prepare('DELETE FROM journal WHERE run_id=? AND seq<=?').run(id,seq-JOURNAL_LIMIT);
      });
    },
    finish(id,f) {
      if (!token(id) || !fields(f,'state snapshot') || !['ready','failed','cancelled'].includes(f.state)) failure();
      const d=open(); txn(d,()=>{
        const r=d.prepare("SELECT kind,project_id FROM runs WHERE id=? AND owner=? AND state='running'").get(id,owner); if(!r) return; // first terminal commit wins
        const now=Date.now(), s=f.state==='ready' && typeof r.project_id==='string' && f.snapshot!==undefined ? snapshotText(f.snapshot,id,r.project_id,String(r.kind)) : undefined;
        if(s!==undefined) d.prepare("INSERT INTO results VALUES(?,'studio-proposal/v1',?,?,?)").run(id,s,now,now+TTL);
        d.prepare('UPDATE runs SET state=?,owner=NULL,updated=? WHERE id=?').run(f.state,now,id); expire(d,now);
        if(!d.prepare("SELECT 1 FROM runs WHERE owner=? AND state='running' LIMIT 1").get(owner)) release();
      });
    },
    read(id,projectId,reviewFingerprint) {
      if (!token(id) || !optional(projectId,token) || (reviewFingerprint!==undefined && (!projectId || !/^[a-f0-9]{64}$/.test(reviewFingerprint)))) return;
      const d=open(); // one read transaction: never mix a stale state with a newer result
      d.exec('BEGIN'); try {
        const r=projectId===undefined?d.prepare(`SELECT ${columns},fingerprint FROM runs WHERE id=?`).get(id):d.prepare(`SELECT ${columns},fingerprint FROM runs WHERE id=? AND project_id=?`).get(id,projectId);
        if(!r) return;
        // An explicit preview must prove its original *before* even querying the payload. Ordinary status uses metadata() instead.
        if(reviewFingerprint!==undefined && (r.fingerprint!==reviewFingerprint || r.state!=='ready'))return {...metadata(r),events:[]};
        const events=d.prepare('SELECT seq,at,type,name,count,ok FROM journal WHERE run_id=? ORDER BY seq').all(id).map(e=>({seq:Number(e.seq),at:Number(e.at),type:String(e.type),...(e.name===null?{}:{name:String(e.name)}),...(e.count===null?{}:{count:Number(e.count)}),...(e.ok===null?{}:{ok:!!e.ok})}));
        const s=r.state==='ready' && r.projectId!=null ? d.prepare('SELECT payload FROM results WHERE run_id=? AND expires>?').get(id,Date.now()) : undefined;
        return {...metadata(r),events,...(typeof r.fingerprint==='string'?{baseFingerprint:r.fingerprint}:{}),...(typeof s?.payload==='string'?{snapshot:JSON.parse(s.payload) as unknown}:{})};
      } finally { d.exec('COMMIT'); }
    },
    metadata(id,kind,projectId) {
      if(!token(id) || !oneOf(kind,kinds) || !optional(projectId,token)) return;
      // Status polling never reads a result payload, journal, or fingerprint, even for the correct run.
      const d=open(); const r=projectId===undefined?d.prepare(`SELECT ${columns} FROM runs WHERE id=? AND kind=?`).get(id,kind):d.prepare(`SELECT ${columns} FROM runs WHERE id=? AND kind=? AND project_id=?`).get(id,kind,projectId);
      return r ? metadata(r) : undefined;
    },
    list(projectId,limit=20,kind) {
      if(!token(projectId) || !integer(limit) || !limit || !optional(kind,k=>oneOf(k,kinds))) return [];
      const d=open(), n=Math.min(100,limit);
      const rows=kind===undefined?d.prepare(`SELECT ${columns} FROM runs WHERE project_id=? ORDER BY created DESC,rowid DESC LIMIT ?`).all(projectId,n):d.prepare(`SELECT ${columns} FROM runs WHERE project_id=? AND kind=? ORDER BY created DESC,rowid DESC LIMIT ?`).all(projectId,kind,n);
      return rows.map(metadata);
    },
    interruptRunning() {
      const d=open(); return txn(d,()=>{
        let n=0; const owners = new Set(d.prepare("SELECT DISTINCT owner FROM runs WHERE state='running'").all().map(r=>String(r.owner)));
        // Also reclaim an empty owner file if a process died between acquiring its lock and committing begin.
        for (const f of readdirSync(dir)) if(f.startsWith('owner-') && f.endsWith('.db') && uuid.test(f.slice(6,-3))) owners.add(f.slice(6,-3));
        for(const key of owners) if(abandoned(key)) {
          n+=Number(d.prepare("UPDATE runs SET state='interrupted',owner=NULL,updated=? WHERE state='running' AND owner=?").run(Date.now(),key).changes);
          const f=leasePath(key); if(stat(f)) { sidecars(f); for(const suffix of ['-wal','-shm','-journal','']) if(stat(f+suffix)) unlinkSync(f+suffix); }
        }
        return n;
      });
    },
    close() { if(closed) return; closed=true; if(!db) return;
      try { if(lease) db.prepare("UPDATE runs SET state='interrupted',owner=NULL,updated=? WHERE state='running' AND owner=?").run(Date.now(),owner); }
      finally { try { release(); } finally { db.close(); } }
    },
  };
}
