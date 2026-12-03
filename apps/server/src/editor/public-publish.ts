import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {HttpError,openDb,type Db} from '@studio/engine';
import {publicHistory,EditorPublicRefusal,type PublicView} from '@studio/publishing';
import type {FastifyInstance} from 'fastify';
import type {AppDeps} from '../runtime.ts';
import {safeId,mediaError} from './media-tools.ts';
import {editorSnapshotDigest,exportSha,uploadLock} from './publish-journal.ts';
import {resolveEditorRender} from './render.ts';
import {requireMode,requireSetup} from './publish.ts';
const messages = {owner:'이 Mac의 확인 창에서 공개를 승인하지 않았습니다. 영상은 비공개 그대로입니다.',not_owned:'이 편집기에서 비공개 업로드를 확인한 영상이 아닙니다.',changed:'검토한 영상, 채널 또는 내보내기 내용이 달라졌습니다. 다시 확인하세요.',review:'공개 동의가 없거나 검토가 만료됐습니다. 처음부터 다시 확인하세요.',not_private:'현재 비공개 영상이 아닙니다. YouTube Studio에서 상태를 확인하세요.',uncertain:'이전 공개 요청 결과를 확인할 수 없어 다시 보내지 않습니다. YouTube Studio에서 확인하세요.'};
const invalid=()=>mediaError(400,'invalid_public_request','공개 검토 요청 형식이 올바르지 않습니다.');
export function registerEditorPublicPublish(app:FastifyInstance,root:string,deps:AppDeps,present:()=>Promise<boolean>){
  for(const action of ['preview','confirm','receipt'] as const) app.post(`/editor/publish/public/${action}`,{bodyLimit:4*1024,errorHandler(e){
    if(e instanceof HttpError) throw e;
    const n=(e as {statusCode?:number}).statusCode;
    if(n===400||n===413||n===415) throw mediaError(n,'invalid_public_request','공개 검토 요청을 읽을 수 없습니다.');
    throw mediaError(502,'public_unconfirmed','공개 결과를 확인하지 못했습니다. 자동으로 다시 요청하지 않습니다.');
  }},async(req,reply)=>{
    reply.header('Cache-Control','no-store'); const expected=req.headers['x-editor-publish-mode']; const mode=requireMode(deps,expected);
    const b=req.body as Record<string,unknown>|undefined;
    const keys=action==='confirm'?['renderId','videoId','title','channelId','channelTitle','digest','nonce','confirmPublic']:['renderId','videoId'];
    if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!keys.includes(k))||!safeId(b.renderId)||typeof b.videoId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(b.videoId)) throw invalid();
    const target={renderId:b.renderId,videoId:b.videoId,mode}; let db:Db|undefined; let lock:ReturnType<typeof uploadLock>|undefined;
    try {
      let claim:ReturnType<typeof deps.publishing.claimEditorPublic>|undefined, view:PublicView|undefined, nonce='';
      if(action==='confirm') {
        if(typeof b.nonce!=='string'||!/^[-\w]{43}$/.test(b.nonce)||typeof b.title!=='string'||typeof b.channelId!=='string'||typeof b.channelTitle!=='string'||typeof b.digest!=='string') throw invalid();
        view={...target,title:b.title,channelId:b.channelId,channelTitle:b.channelTitle,digest:b.digest}; nonce=b.nonce;
        // Live only: the person at this Mac answers a native dialog. The reviewed title and channel shown are verified by the claim below.
        if(mode==='live'&&b.confirmPublic===true&&!(await deps.ownerConfirm?.({title:b.title,channelTitle:b.channelTitle}))) throw mediaError(409,'public_owner',messages.owner);
      }
      const dir=join(root,'publishing'); const file=join(dir,'ledger.sqlite');
      if(!existsSync(file)) throw new EditorPublicRefusal('not_owned');
      lock=uploadLock(dir); db=openDb(file);
      // The one-shot review is spent only once the upload lock is held, so a busy lock does not cost a new review.
      if(view) claim=deps.publishing.claimEditorPublic(view,nonce,b.confirmPublic===true);
      const receipt=publicHistory(db,target); // local identity and completed private readback before any provider call
      if(action==='receipt'||(action==='preview'&&receipt)) return {receipt};
      if(receipt) throw new EditorPublicRefusal('review');
      await requireSetup(deps,present);
      const render=resolveEditorRender(root,target.renderId); const snapshot={path:render.path,snapshotSha:editorSnapshotDigest(render.project,await exportSha(render.path))};
      requireMode(deps,expected);
      if(!claim) return {review:await deps.publishing.previewEditorPublic(db,target,snapshot)};
      await claim(db,snapshot,()=>{requireMode(deps,expected);});
      const completed=publicHistory(db,target); if(!completed) throw new EditorPublicRefusal('uncertain'); return {receipt:completed};
    } catch(e) {
      if(e instanceof HttpError) throw e;
      if(e instanceof EditorPublicRefusal) throw mediaError(e.reason==='not_owned'?404:409,`public_${e.reason}`,messages[e.reason]);
      throw mediaError(502,'public_unconfirmed',mode==='simulation'?'시뮬레이션 결과를 확인하지 못했습니다. 실제 채널에는 변경이 없습니다.':messages.uncertain);
    } finally {try{db?.close();}finally{lock?.close();}}
  });
}
