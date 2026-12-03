import { durationOf, validateEditorProjectShape, type EditorProject } from "../../../../contracts/editor.ts";
import { applyCommand, AssistError, seconds, type Proposal } from "./assist-edits.ts";

const MAX_OPS = 5; // The existing preview displays six details: all five edits plus total duration.
const DAY = 86_400_000;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const invalid = () => new AssistError("로컬 모델의 편집 제안이 잘못되었거나 허용 범위를 벗어났습니다. 적용된 변경은 없습니다.", "invalid_edit_plan");
export const unsupported = () => new AssistError("이 요청은 지원하지 않거나 편집할 구간이 불분명합니다. 자를 구간, 이동할 클립 또는 따옴표 안의 자막을 지정해 주세요.", "unsupported_edit");
const fields = {
  trim_front: {durationMs:"pos"}, trim_back: {durationMs:"pos"}, delete_range: {startMs:"ms",endMs:"ms"},
  split: {atMs:"ms"}, add_caption: {atMs:"ms",durationMs:"pos",quote:"quote"}, move_clip: {clipId:"alias",beforeId:"aliasOrEnd"},
} as const;
type Operation = {op:"trim_front"|"trim_back";durationMs:number}|{op:"delete_range";startMs:number;endMs:number}|{op:"split";atMs:number}|{op:"add_caption";atMs:number;durationMs:number;quote:number}|{op:"move_clip";clipId:string;beforeId:string|null};
const alias = {type:"string",pattern:"^c[1-9][0-9]{0,2}$"};
const rules = {pos:{type:"integer",minimum:1,maximum:DAY},ms:{type:"integer",minimum:0,maximum:DAY},quote:{type:"integer",minimum:1,maximum:MAX_OPS},alias,aliasOrEnd:{anyOf:[alias,{type:"null"}]}};
const exact = (props: Record<string,unknown>) => ({type:"object",additionalProperties:false,properties:props,required:Object.keys(props)});
const variants = Object.entries(fields).map(([op, keys]) => exact({
  op: {type:"string",enum:[op]},
  ...Object.fromEntries(Object.entries(keys).map(([key, rule]) => [key, rules[rule]])),
}));
export const planSchema = exact({ops: {type:"array",maxItems:MAX_OPS,items:{anyOf:variants}}});

function operations(v:unknown): Operation[] {
  if (!object(v) || Object.keys(v).length !== 1 || !Array.isArray(v.ops) || v.ops.length>MAX_OPS) throw invalid();
  if (!v.ops.length) throw unsupported();
  for (const o of v.ops) {
    if (!object(o) || typeof o.op!=="string" || !Object.hasOwn(fields,o.op)) throw invalid();
    const spec=fields[o.op as keyof typeof fields];
    if (Object.keys(o).length!==1+Object.keys(spec).length) throw invalid();
    for (const [k,type] of Object.entries(spec)) {
      const val=o[k];
      if (type==="alias" || type==="aliasOrEnd") { if (!(type==="aliasOrEnd" && val===null) && (typeof val!=="string" || !/^c[1-9]\d{0,2}$/.test(val))) throw invalid(); }
      else if (typeof val!=="number" || !Number.isSafeInteger(val) || val<(type==="ms"?0:1) || val>(type==="quote"?MAX_OPS:DAY)) throw invalid();
    }
  }
  return v.ops as Operation[];
}

export function plannerContext(project:EditorProject, raw:string, timeMs?:number, clipId?:string) {
  const quotes:string[]=[];
  const instruction=raw.trim().replace(/"([^"\n]*)"|“([^”\n]*)”|'([^'\n]*)'|‘([^’\n]*)’/gu,(_m,...captures:unknown[])=>{
    const q=captures.slice(0,4).find(x=>typeof x==="string") as string;
    if (!q.trim() || q.length>500 || /[\u0000-\u001f\u007f]/u.test(q) || quotes.length>=MAX_OPS) throw unsupported();
    quotes.push(q.trim()); return `[QUOTE_${quotes.length}]`;
  });
  // Don't send paths/URLs/files or treat general agent, media-analysis or publishing actions as timeline edits.
  if (!instruction || raw.length>1000 || /[\\/`\u0000-\u001f\u007f]|(?:[\p{L}\p{N}_-]+\.)+[a-z][a-z0-9]{1,15}\b/iu.test(instruction) ||
    /\b(?:do not|don[’']t|never)\s+(?:cut|trim|delete|split|move|remove|add)|(?:삭제|분할|잘라|자르|옮기|넣|추가)지\s*마/iu.test(instruction) ||
    /\b(?:upload|publish|post|export|render|shell|terminal|script|download|browse|file|files|email|youtube|music|rotate|zoom|transcribe|silence)\b|업로드|게시|발행|유튜브|내보내|렌더|다운로드|스크립트|터미널|파일|음악|무음|전사|색보정/iu.test(instruction) ||
    !/\b(?:trim|cut|shorten|remove|delete|drop|split|divide|caption|subtitle|move|reorder|swap|put|bring|start|end|take|shave|opening|ending|intro|outro)\b|잘라|자르|삭제|제거|줄|빼|덜어|분할|나누|나눠|자막|옮|이동|순서|앞|뒤|첫|마지막|도입|끝/iu.test(instruction)) throw unsupported();
  let offset=0;
  const aliases=new Map<string,string>(), clips:{id:string;startMs:number;endMs:number}[]=[];
  for (const [i,c] of project.clips.entries()) {
    const startMs=offset; offset+=c.outMs-c.inMs;
    if (clipId!==undefined && clipId!==c.id) continue;
    const id=`c${i+1}`; aliases.set(id,c.id); clips.push({id,startMs,endMs:offset});
  }
  if (!clips.length || clips.length>80) throw new AssistError("한 번에 80개 이하의 클립을 계획할 수 있습니다. 선택 클립으로 범위를 줄여 주세요.","planner_scope_limit");
  const start=clips[0]!.startMs,end=clips.at(-1)!.endMs;
  return {aliases,quotes,start,end,selected:clipId!==undefined,input:{instruction,scope:clipId===undefined?"sequence":"selected_clip",clips,
    playheadMs:timeMs!==undefined && timeMs>=start && timeMs<end ? timeMs : null}};
}

/** Pure and atomic: each op uses the sequence AFTER its predecessors. Scope remains a contiguous window after splits. */
export function applyPlan(project:EditorProject,ctx:ReturnType<typeof plannerContext>,raw:unknown,engine:string):Proposal {
  let next=project,end=ctx.end;
  const details:string[]=[],start=ctx.start;
  const liveAliases=new Map(ctx.aliases);
  const inside=(a:number,b:number)=>{if(a<start || b>end || a>=b) throw new AssistError("편집 위치가 현재 대상 범위를 벗어납니다. 전체 제안을 취소했습니다.","outside_edit_scope");};
  for (const op of operations(raw)) {
    let detail:string;
    if (op.op==="move_clip") {
      if(ctx.selected) throw new AssistError("클립 순서 변경은 전체 시퀀스에서만 가능합니다.","outside_edit_scope");
      const from=next.clips.findIndex(c=>c.id===liveAliases.get(op.clipId));
      const before=op.beforeId===null?next.clips.length:next.clips.findIndex(c=>c.id===liveAliases.get(op.beforeId!));
      if(from<0 || before<0 || before===from || before===from+1) throw invalid();
      const clips=[...next.clips], dest=before-(before>from?1:0); clips.splice(dest,0,clips.splice(from,1)[0]!);
      next={...next,clips}; detail=`클립 ${from+1} → ${dest+1}번째 위치로 이동`;
    } else if(op.op==="split" || op.op==="add_caption") {
      inside(op.atMs,op.atMs+(op.op==="split"?1:op.durationMs));
      if(op.op==="split") {next=applyCommand(next,{op:"split",ms:op.atMs}).project;detail=`${seconds(op.atMs)}에서 분할`;}
      else {
        const text=ctx.quotes[op.quote-1]; if(text===undefined) throw invalid();
        next=applyCommand(next,{op:"caption",text,durationMs:op.durationMs},op.atMs).project;
        detail=`${seconds(op.atMs)} ~ ${seconds(op.atMs+op.durationMs)} 자막: ${text}`;
      }
    } else {
      const a=op.op==="delete_range"?op.startMs:op.op==="trim_back"?end-op.durationMs:start;
      const b=op.op==="delete_range"?op.endMs:op.op==="trim_front"?start+op.durationMs:end;
      inside(a,b); if(a===start && b===end) throw new AssistError("편집 대상 전체를 삭제할 수 없습니다.","empty_edit_scope");
      next=applyCommand(next,{op:"deleteRange",startMs:a,endMs:b}).project; end-=b-a;
      detail=`${seconds(a)} ~ ${seconds(b)} 삭제 (${seconds(b-a)})`;
    }
    for (const [alias,id] of liveAliases) if (!next.clips.some(c=>c.id===id)) liveAliases.delete(alias);
    if(!validateEditorProjectShape(next)) throw invalid();
    details.push(`${details.length+1}. ${detail}`);
  }
  details.push(`전체 길이 ${seconds(durationOf(project))} → ${seconds(durationOf(next))}`);
  return {project:next,summary:`로컬 모델 편집 제안 ${details.length-1}단계`,details,engine};
}
