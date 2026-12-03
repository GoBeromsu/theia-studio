/** Editor-only visibility gate. Never used by the engine, its recovery loop, or any agent port. */
import { createHash, randomBytes } from 'node:crypto';
import type { YouTubeRead, YtVideo } from '@studio/contracts';
import { row, type SqlDb } from './db.ts';

export type PublicTarget = { renderId: string; videoId: string; mode: 'simulation' | 'live' };
export type PublicView = PublicTarget & { title: string; channelId: string; channelTitle: string; digest: string };
export type PublicReview = PublicView & { nonce: string; expiresAt: number };
export type PublicReceipt = PublicView & { action: 'public_readback'; confirmedAt: string; simulated: boolean };
export type PublicSnapshot = { snapshotSha: string; path: string };
export class EditorPublicRefusal extends Error {
  readonly reason: 'not_owned' | 'changed' | 'review' | 'not_private' | 'uncertain';
  constructor(reason: EditorPublicRefusal['reason']) { super(reason); this.reason=reason; }
}
const refuse = (reason: EditorPublicRefusal['reason']): never => { throw new EditorPublicRefusal(reason); };
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const ttl = 120_000;
type Owner = { internal: string; title: string; description: string; mode: string; channel_id: string | null; snapshot_sha: string; source_path: string; marker: string; upload: string };
function owner(db: SqlDb, t: PublicTarget): Owner {
  let o: Owner | undefined;
  try {
    o = row<Owner>(db, `SELECT a.video_id internal,a.title,a.description,a.mode,a.channel_id,a.snapshot_sha,v.source_path,p.idempotency_marker marker,p.id upload
      FROM editor_upload_approvals a JOIN videos v ON v.id=a.video_id JOIN publish_actions p ON p.video_id=a.video_id
      WHERE a.render_id=? AND p.target_youtube_id=? AND p.kind='insert_video' AND p.card IS NULL AND p.status='done'
      AND json_extract(p.readback_json,'$.privacyStatus')='private' AND json_extract(p.readback_json,'$.marker')=1 AND json_extract(p.readback_json,'$.videoId')=?`,t.renderId,t.videoId,t.videoId);
  } catch { /* old or unrelated ledger never grants public permission */ }
  if (!o?.marker || o.marker !== `sx-${o.upload}`) return refuse('not_owned');
  if (o.mode !== t.mode || (t.mode === 'live' && !o.channel_id)) return refuse('changed');
  return o;
}
function historical(db: SqlDb, t: PublicTarget, o: Owner): PublicReceipt | null {
  const a = row<{status:string; request_json:string; readback_json:string|null; finished_at:string|null}>(db,
    "SELECT status,request_json,readback_json,finished_at FROM publish_actions WHERE kind='set_privacy' AND video_id=? AND target_youtube_id=? ORDER BY rowid DESC LIMIT 1",o.internal,t.videoId);
  if (!a) return null;
  const v = JSON.parse(a.request_json).editorPublic as PublicView | undefined;
  const rb = JSON.parse(a.readback_json ?? 'null');
  if (a.status !== 'done' || !a.finished_at || !v || v.renderId !== t.renderId || v.videoId !== t.videoId || v.mode !== t.mode ||
      v.title !== o.title || (o.channel_id && v.channelId !== o.channel_id) || rb?.videoId !== v.videoId || rb?.channelId !== v.channelId || rb?.title !== v.title || rb?.privacyStatus !== 'public') return refuse('uncertain');
  return {...v,action:'public_readback',confirmedAt:a.finished_at,simulated:t.mode==='simulation'};
}
export function publicHistory(db: SqlDb, t: PublicTarget): PublicReceipt | null { return historical(db,t,owner(db,t)); }
function matches(v: YtVideo | undefined, t: PublicTarget, c: string, o: Owner) {
  return !!v && v.id===t.videoId && v.channelId===c && v.title===o.title && v.description===o.description && v.tags.includes(o.marker);
}
async function inspect(db: SqlDb, read: YouTubeRead, t: PublicTarget, snapshot: PublicSnapshot): Promise<{view: PublicView; internal:string}> {
  const o = owner(db,t);
  if (snapshot.snapshotSha !== o.snapshot_sha || snapshot.path !== o.source_path) return refuse('changed');
  if (historical(db,t,o)) return refuse('review'); // a historical effect never authorizes another write
  const channel = await read.getChannel({mine:true});
  if (!channel?.title.trim() || !/^UC[A-Za-z0-9_-]{22}$/.test(channel.id) || (o.channel_id && channel.id !== o.channel_id)) return refuse('changed');
  const videos = await read.getVideos([t.videoId]); const v = videos[0];
  if (videos.length!==1 || !v || !matches(v,t,channel.id,o)) return refuse('changed');
  if (v.privacyStatus!=='private') return refuse('not_private');
  const digest = sha(['editor-public/1',t.renderId,t.videoId,t.mode,o.upload,o.snapshot_sha,channel.id,channel.title,v.title,v.description,[...v.tags].sort(),Object.entries(v.localizations).sort(),v.durationMs,v.thumbnailUrl,'private','public']);
  return {view:{renderId:t.renderId,videoId:t.videoId,mode:t.mode,title:v.title,channelId:channel.id,channelTitle:channel.title,digest},internal:o.internal};
}
const same = (a:PublicView,b:PublicView) => a.renderId===b.renderId && a.videoId===b.videoId && a.mode===b.mode && a.digest===b.digest && a.title===b.title && a.channelId===b.channelId && a.channelTitle===b.channelTitle;
// The WeakMap is the authority, not the TypeScript shape or the caller's DB argument. Never serializable.
export type EditorPublicGrant = Readonly<{view:PublicView; internal:string}>;
const grants = new WeakMap<EditorPublicGrant,{db:SqlDb; authority:object; expiresAt:number; now:()=>number}>();
export function consumeEditorGrant(db:SqlDb, grant:EditorPublicGrant, authority:object|undefined): boolean {
  const hit=grants.get(grant); grants.delete(grant);
  return !!hit && hit.authority===authority && hit.db===db && hit.expiresAt>hit.now();
}
export class EditorPublicReviews {
  readonly #pending = new Map<string,PublicReview>();
  readonly now:()=>number;
  readonly #authority:object;
  constructor(authority:object, now:()=>number=Date.now) {this.#authority=authority; this.now=now;}
  async preview(db:SqlDb,read:YouTubeRead,target:PublicTarget,snapshot:PublicSnapshot):Promise<PublicReview> {
    const {view}=await inspect(db,read,target,snapshot); const now=this.now();
    for (const [k,r] of this.#pending) if (r.expiresAt<=now || r.renderId===target.renderId) this.#pending.delete(k);
    if (this.#pending.size>=128) this.#pending.delete(this.#pending.keys().next().value!);
    const result=Object.freeze({...view, nonce:randomBytes(32).toString('base64url'), expiresAt:now+ttl});
    this.#pending.set(result.nonce,result); return result;
  }
  /** Take before asynchronous work. No approval or unspent nonce is ever stored on disk. */
  claim(view:PublicView, nonce:string, confirmPublic:boolean) {
    const hit=this.#pending.get(nonce); this.#pending.delete(nonce);
    if (confirmPublic!==true || !hit || hit.expiresAt<=this.now() || !same(hit,view)) return refuse('review');
    let spent=false;
    return async (db:SqlDb,read:YouTubeRead,snapshot:PublicSnapshot):Promise<EditorPublicGrant> => {
      if(spent) return refuse('review'); spent=true;
      const fresh=await inspect(db,read,view,snapshot);
      if(hit.expiresAt<=this.now() || !same(fresh.view,hit)) return refuse('changed');
      const g=Object.freeze({internal:fresh.internal,view:Object.freeze(fresh.view)});
      grants.set(g,{db,authority:this.#authority,expiresAt:hit.expiresAt,now:this.now}); return g;
    };
  }
}
