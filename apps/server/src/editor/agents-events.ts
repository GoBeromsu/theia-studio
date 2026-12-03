import { applyCommands, MAX_COMMANDS, type CommandOp } from '../../../../contracts/editor-commands.ts';
import { sequenceGraphics } from '../../../../contracts/editor-motion.ts';
import { clipAt, sequenceCaptions, sequenceMarkers, type EditorProject } from '../../../../contracts/editor.ts';
import { anchorTarget, type ReceiptInput, type ReceiptLane as Lane, type ReceiptTarget as StepTarget } from '../../../../contracts/editor-presence.ts';
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Where a command lands, read from the project as it is BEFORE that command, so the UI can travel there.
 * Sequence times; undefined for sequence-wide changes or anything that cannot be placed. */
export function stepTarget(before: EditorProject, cmd: unknown): StepTarget | undefined {
  if (!plain(cmd) || typeof cmd.op !== 'string') return undefined;
  const spans = new Map<string, { start: number; end: number }>(); let offset = 0;
  for (const c of before.clips) { spans.set(c.id, { start: offset, end: offset + c.outMs - c.inMs }); offset += c.outMs - c.inMs; }
  const total = offset;
  const ofClips = (ids: string[], lane: Lane): StepTarget | undefined => {
    const hit = ids.filter((i) => spans.has(i)); if (!hit.length) return undefined;
    return { clipId: hit[0]!, seqStartMs: Math.min(...hit.map((i) => spans.get(i)!.start)), seqEndMs: Math.max(...hit.map((i) => spans.get(i)!.end)), lane };
  };
  const under = (at: number) => clipAt(before, at)?.clip.id;
  const range = (a: unknown, b: unknown, lane: Lane): StepTarget | undefined => {
    if (!int(a)) return undefined;
    const start = Math.max(0, Math.min(a, total)), end = Math.max(start, Math.min(int(b) ? b : a, total)), clipId = under(start);
    return { ...(clipId ? { clipId } : {}), seqStartMs: start, seqEndMs: end, lane };
  };
  const spanOf = (rows: { clipId: string; seqStartMs: number; seqEndMs: number }[], lane: Lane): StepTarget | undefined =>
    rows.length ? { clipId: rows[0]!.clipId, seqStartMs: Math.min(...rows.map((r) => r.seqStartMs)), seqEndMs: Math.max(...rows.map((r) => r.seqEndMs)), lane } : undefined;
  const one = typeof cmd.clip_id === 'string' ? [cmd.clip_id] : [];
  switch (cmd.op) {
    case 'split_clip': return range(cmd.at_ms, cmd.at_ms, 'video');
    case 'ripple_delete': return range(cmd.start_ms, cmd.end_ms, 'video');
    case 'ripple_trim': {
      if (!int(cmd.at_ms)) return undefined;
      const id = under(cmd.at_ms), s = id ? spans.get(id) : undefined; if (!id || !s) return undefined;
      const at = Math.max(s.start, Math.min(cmd.at_ms, s.end));
      return { clipId: id, seqStartMs: cmd.edge === 'end' ? at : s.start, seqEndMs: cmd.edge === 'end' ? s.end : at, lane: 'video' };
    }
    case 'trim_clip': case 'move_clip': case 'duplicate_clip': case 'set_transform': return ofClips(one, 'video');
    case 'delete_clips': return ofClips(strs(cmd.clip_ids), 'video');
    case 'add_clip': {
      const at = int(cmd.index) && before.clips[cmd.index] ? spans.get(before.clips[cmd.index]!.id)!.start : total;
      return { seqStartMs: at, seqEndMs: at, lane: 'video' };
    }
    case 'set_audio': case 'set_audio_fx': return ofClips(one, 'audio');
    case 'set_master': return { lane: 'audio' };
    case 'set_grade': case 'set_look': case 'set_video_fade': return ofClips(one, 'video');
    case 'set_translations': { const ids = Array.isArray(cmd.entries) ? cmd.entries.flatMap((e) => (plain(e) && typeof e.caption_id === 'string' ? [e.caption_id] : [])) : []; return spanOf(sequenceCaptions(before).filter((c) => ids.includes(c.id)), 'caption'); }
    case 'add_caption': return range(cmd.start_ms, cmd.end_ms, 'caption');
    case 'edit_caption': return spanOf(sequenceCaptions(before).filter((c) => c.id === cmd.caption_id), 'caption');
    case 'delete_captions': { const ids = strs(cmd.caption_ids); return spanOf(sequenceCaptions(before).filter((c) => ids.includes(c.id)), 'caption'); }
    case 'add_graphic': return range(cmd.start_ms, cmd.end_ms, 'graphic');
    case 'delete_graphics': { const ids = strs(cmd.graphic_ids); return spanOf(sequenceGraphics(before).filter((g) => ids.includes(g.id)), 'graphic'); }
    case 'set_marker': return range(cmd.at_ms, cmd.at_ms, 'marker');
    case 'delete_markers': {
      const ids = strs(cmd.marker_ids), rows = sequenceMarkers(before).filter((m) => ids.includes(m.id));
      return spanOf(rows.map((m) => ({ clipId: m.clipId, seqStartMs: m.seqMs, seqEndMs: m.seqMs })), 'marker');
    }
    case 'add_music': return int(cmd.start_ms) ? { seqStartMs: cmd.start_ms, seqEndMs: cmd.start_ms, lane: 'music' } : undefined;
    case 'set_music': case 'delete_music': {
      const ids = typeof cmd.music_id === 'string' ? [cmd.music_id] : strs(cmd.music_ids);
      const rows = ((before as { music?: { id: string; startMs: number; inMs: number; outMs: number }[] }).music ?? []).filter((x) => ids.includes(x.id));
      return rows.length ? { seqStartMs: Math.min(...rows.map((x) => x.startMs)), seqEndMs: Math.max(...rows.map((x) => x.startMs + x.outMs - x.inMs)), lane: 'music' } : { lane: 'music' };
    }
    default: return undefined;
  }
}

const controls: Record<string,string> = { gain_db: 'audio-gain', muted: 'audio-mute', fade_in_ms: 'audio-fade-in', fade_out_ms: 'audio-fade-out', width_pct: 'master-width', limiter_db: 'master-limiter', loudness_lufs: 'master-loudness', preset: 'fx-preset', comp: 'fx-comp-on' };
export function commandControl(cmd: Record<string, unknown>): string {
  const fields = [...Object.keys(cmd), ...(Array.isArray(cmd.clear) ? cmd.clear.filter(k=>typeof k === 'string') : [])];
  const field = fields.find(k => k in controls || (cmd.op==='set_audio_fx' && /^(hpf_|low_shelf_|presence_|air_|de_ess|denoise|gate_|comp_)/.test(k)));
  return field ? controls[field] ?? 'fx-' + field.replaceAll('_','-') : String(cmd.op);
}
/** Called AFTER the entire window passed validation. Advance only once per command, not once per prefix. */
export function observedCommands(project:EditorProject, commands:readonly unknown[], ctx:{assets: Record<string,{durationMs:number}>;allow:readonly CommandOp[]}, visit:(before:EditorProject, cmd:Record<string,unknown>, t:StepTarget|undefined, i:number)=>void) {
  let before=project,base=project;for(const [i,cmd] of commands.entries()){if(!plain(cmd))break;const k=i%MAX_COMMANDS;if(k===0)base=before;
    // Id-minting commands use their index INSIDE the validated batch; replay that prefix for exact fresh ids.
    const mint=k>0&&['duplicate_clip','add_clip','add_music','add_caption','add_graphic','set_marker','add_overlay'].includes(String(cmd.op));
    const next=mint?applyCommands(base,commands.slice(i-k,i+1),ctx):applyCommands(before,[cmd],ctx);if(!next.ok)break;
    visit(before,cmd,stepTarget(before,cmd),i);before=next.project;}
}
export function receiptCommands(project:EditorProject, commands:readonly unknown[], lines:readonly string[], ctx:Parameters<typeof observedCommands>[2], send:(e:ReceiptInput)=>void) {
  observedCommands(project,commands,ctx,(before,cmd,t,i)=>{const control=commandControl(cmd); const target=t ? anchorTarget(before,{...t,control,...(typeof cmd.music_id==='string'?{musicId:cmd.music_id}:{})}):undefined;
    send({kind:'command.validated',op:String(cmd.op),label:lines[i]||'편집 명령 검증',...(target?{target}:{})});});
}
