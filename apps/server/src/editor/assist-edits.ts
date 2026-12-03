import { clipAt, durationOf, type EditorProject } from "../../../../contracts/editor.ts";
import { MAX_GRAPHICS } from "../../../../contracts/editor-motion.ts";
import { clipPiece } from "../../../../contracts/editor-audio.ts";
import { withMarkers } from "../../../../contracts/editor-edit.ts";

export type Clip = EditorProject["clips"][number];
export type Caption = EditorProject["captions"][number];
/** Captions and graphics share anchoring: a clip instance id plus ORIGINAL source time. */
type Overlay = { id: string; clipId: string; startMs: number; endMs: number };
const graphicsOf = (p: EditorProject) => p.graphics;
export type Range = readonly [number, number]; // start inclusive, end exclusive, both in source milliseconds
export type Proposal = { project: EditorProject; summary: string; details: string[]; engine: string };
export class AssistError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = "invalid_edit", status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
export const seconds = (ms: number) => `${Number((ms / 1000).toFixed(3))}초`;
export function idsFor(project: EditorProject) {
  const used = new Set([...project.clips, ...project.captions, ...(graphicsOf(project) ?? []), ...(project.markers ?? [])].map((x) => x.id));
  let i = 1;
  return (kind: string) => {
    let id: string;
    do { id = `${kind}-${i++}`; } while (used.has(id));
    used.add(id);
    return id;
  };
}

/** Keep ranges in clip order. Captions belong to a clip instance, NOT its asset or the sequence clock.
 * Markers follow the piece that still contains their source time (others are dropped). Clip framing,
 * gain and mute go to every piece; the first piece keeps the fade-in and the last the fade-out. */
export function keepRanges(project: EditorProject, edits: Map<string, readonly Range[]>): EditorProject {
  const clips: Clip[] = [], captions: Caption[] = [];
  const newId = idsFor(project);
  const fragments = new Map<string, Clip[]>();
  for (const clip of project.clips) {
    const ranges = edits.get(clip.id) ?? [[clip.inMs, clip.outMs]];
    const pieces = ranges.map(([inMs, outMs], i) =>
      clipPiece(clip, i === 0 ? clip.id : newId("clip"), inMs, outMs, i === 0, i === ranges.length - 1));
    if (clips.length + pieces.length > 500) throw new AssistError("클립이 500개를 넘습니다. 더 짧은 범위를 선택해 주세요.", "proposal_limit");
    fragments.set(clip.id, pieces);
    clips.push(...pieces);
  }
  const follow = <T extends Overlay>(items: readonly T[], kind: string, out: T[]) => {
    for (const item of items) {
      let first = true;
      for (const piece of fragments.get(item.clipId) ?? []) {
        const startMs = Math.max(item.startMs, piece.inMs), endMs = Math.min(item.endMs, piece.outMs);
        if (startMs >= endMs) continue;
        out.push({ ...item, id: first ? item.id : newId(kind), clipId: piece.id, startMs, endMs });
        if (out.length > 5000) throw new AssistError("자막이나 그래픽이 5,000개를 넘습니다. 범위를 줄여 주세요.", "proposal_limit");
        first = false;
      }
    }
    return out;
  };
  follow(project.captions, "caption", captions);
  const graphics = project.graphics && follow(project.graphics, "graphic", []);
  if (graphics && graphics.length > MAX_GRAPHICS) throw new AssistError(`그래픽이 ${MAX_GRAPHICS}개를 넘습니다. 그래픽이 걸친 위치를 피해 편집해 주세요.`, "proposal_limit");
  const next = { ...project, clips, captions, ...(graphics ? { graphics } : {}) };
  if (!project.markers) return next;
  return withMarkers(next, project.markers.flatMap((m) => {
    const piece = fragments.get(m.clipId)?.find((x) => m.atMs >= x.inMs && m.atMs < x.outMs);
    return piece ? [piece.id === m.clipId ? m : { ...m, clipId: piece.id }] : [];
  }));
}

export type Command = { op: "head" | "tail"; ms: number } | { op: "deleteRange"; startMs: number; endMs: number } | { op: "split"; ms?: number } | { op: "caption"; text: string; durationMs?: number };
const num = String.raw`(\d{1,6}(?:\.\d{1,3})?)`;
const unit = String.raw`\s*(?:seconds?|secs?|s)`;
const koEnd = String.raw`(?:\s*(?:해\s*)?(?:줘요?|주세요|하기|해주세요))?`;
const koCut = String.raw`(?:자르기|잘라|잘라내|잘라내기|자르|삭제|제거|컷|줄여|빼)`;
const koSplit = String.raw`(?:분할|나누기|나눠|쪼개|잘라)`;
const hereEn = String.raw`(?:here|at\s+(?:the\s+)?(?:current(?:\s+(?:position|time))?|playhead|cursor))`;
const hereKo = String.raw`(?:지금(?:\s*위치)?|현재(?:\s*(?:위치|재생\s*위치|시간))?|재생\s*헤드|여기)`;
const grammar = (s: string) => new RegExp(`^${s}$`, "iu");
const headEn = grammar(`(?:trim|cut|remove|delete)\\s+(?:off\\s+)?(?:the\\s+)?(?:first|opening|leading)\\s+${num}${unit}`);
const tailEn = grammar(`(?:trim|cut|remove|delete)\\s+(?:off\\s+)?(?:the\\s+)?(?:last|final|trailing)\\s+${num}${unit}`);
const headKo = grammar(`(?:처음|시작|앞(?:부분|쪽)?|맨\\s*앞)\\s*${num}\\s*초(?:를|만)?\\s*${koCut}${koEnd}`);
const tailKo = grammar(`(?:마지막|끝(?:부분|쪽)?|뒤(?:쪽|에|에서)?|맨\\s*뒤)\\s*${num}\\s*초(?:를|만)?\\s*${koCut}${koEnd}`);
const splitEn = grammar(`split(?:\\s+(?:the\\s+)?clip)?\\s+at\\s+${num}(?:${unit})?`);
const splitKo = grammar(`${num}\\s*초\\s*(?:에서|에|지점에서|위치에서)?\\s*${koSplit}${koEnd}`);
const deleteEn = grammar(`(?:delete|remove|cut)\\s+(?:the\\s+range\\s+)?(?:from\\s+)?${num}(?:${unit})?\\s*(?:to|through|–|-)\\s*${num}${unit}`);
const deleteKo = grammar(`${num}\\s*초\\s*(?:부터|에서|~)\\s*${num}\\s*초\\s*까지(?:를|의\\s*구간을)?\\s*${koCut}${koEnd}`);
const splitHere = grammar(`(?:split(?:\\s+(?:the\\s+)?clip)?\\s+${hereEn}|${hereKo}\\s*(?:에서|에|를)?\\s*${koSplit}${koEnd})`);
// Replace only the quoted literal with a sentinel before matching. Text inside a caption is data, not commands.
const captionGrammar = grammar(`(?:(?:add|insert)\\s+(?:a\\s+)?(?:caption|subtitle)\\s+§(?:\\s+${hereEn})?|(?:${hereKo}\\s*(?:에서|에)?\\s*)?(?:§\\s*(?:라는\\s*)?자막(?:을)?|자막(?:을)?\\s*§(?:로|을|를)?)\\s*(?:추가|넣어|달아)${koEnd})`);
const tip = '지원하는 명령 예: “앞 2초 잘라줘”, “마지막 1초 삭제”, “2초부터 4초까지 삭제”, “3초에서 분할”, “현재 위치에서 분할”, ‘현재 위치에 "안녕하세요" 자막 추가’.';
export function parseCommand(raw: string): Command {
  const s = raw.trim().replace(/[.!?。]+$/u, "").trim();
  if (!s || s.length > 1000) throw new AssistError(tip, "unknown_command");
  for (const [op, patterns] of [["head", [headKo, headEn]], ["tail", [tailKo, tailEn]], ["split", [splitKo, splitEn]]] as const) {
    for (const re of patterns) {
      const m = re.exec(s);
      if (m) return { op, ms: Math.round(Number(m[1]) * 1000) };
    }
  }
  const range = deleteKo.exec(s) ?? deleteEn.exec(s);
  if (range) return { op: "deleteRange", startMs: Math.round(Number(range[1]) * 1000), endMs: Math.round(Number(range[2]) * 1000) };
  if (splitHere.test(s)) return { op: "split" };
  const quoted = /"([^"\n]*)"|“([^”\n]*)”|'([^'\n]*)'|‘([^’\n]*)’/u.exec(s);
  if (quoted && captionGrammar.test(s.slice(0, quoted.index) + "§" + s.slice(quoted.index + quoted[0].length))) {
    const text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4] ?? "").trim();
    if (!text || text.length > 500) throw new AssistError("자막은 따옴표 안에 1~500자로 입력해 주세요.");
    return { op: "caption", text };
  }
  throw new AssistError(tip, "unknown_command");
}

export function proposeCommand(project: EditorProject, raw: string, timeMs?: number, clipId?: string): Proposal {
  return applyCommand(project, parseCommand(raw), timeMs, clipId);
}

export function applyCommand(project: EditorProject, cmd: Command, timeMs?: number, clipId?: string): Proposal {
  const done = (next: EditorProject, summary: string, details: string[]): Proposal => ({ project: next, summary, details, engine: "local-command" });
  if (cmd.op === "head" || cmd.op === "tail") {
    const scope = clipId === undefined ? project.clips : project.clips.filter((c) => c.id === clipId);
    const length = scope.reduce((n, c) => n + c.outMs - c.inMs, 0);
    if (cmd.ms <= 0 || cmd.ms >= length) throw new AssistError(`자를 길이는 0초보다 크고 ${seconds(length)}보다 짧아야 합니다.`);
    let remaining = cmd.ms;
    const delta = new Map<string, Range[]>();
    for (const clip of cmd.op === "head" ? scope : [...scope].reverse()) {
      const duration = clip.outMs - clip.inMs, take = Math.min(remaining, duration);
      delta.set(clip.id, take === duration ? [] : [cmd.op === "head" ? [clip.inMs + take, clip.outMs] : [clip.inMs, clip.outMs - take]]);
      remaining -= take;
      if (remaining === 0) break;
    }
    return done(keepRanges(project, delta), `${clipId === undefined ? "타임라인" : "선택한 클립"} ${cmd.op === "head" ? "앞" : "뒤"} ${seconds(cmd.ms)} 자르기`,
      [`전체 길이 ${seconds(durationOf(project))} → ${seconds(durationOf(project) - cmd.ms)}`]);
  }
  if (cmd.op === "deleteRange") {
    const { startMs, endMs } = cmd, total = durationOf(project);
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs > total || endMs <= startMs || endMs - startMs === total)
      throw new AssistError("삭제할 구간은 타임라인 안에 있어야 하며 전체를 삭제할 수 없습니다.");
    let offset = 0;
    const edits = new Map<string, Range[]>();
    for (const c of project.clips) {
      const stop = offset + c.outMs - c.inMs;
      const a = Math.max(offset, startMs), b = Math.min(stop, endMs);
      if (a < b) {
        if (clipId !== undefined && (c.id !== clipId || (a === offset && b === stop))) throw new AssistError("선택한 클립 안의 일부만 삭제할 수 있습니다.", "outside_selected_clip");
        const keep: Range[] = [];
        if (a > offset) keep.push([c.inMs, c.inMs + a - offset]);
        if (b < stop) keep.push([c.inMs + b - offset, c.outMs]);
        edits.set(c.id, keep);
      }
      offset = stop;
    }
    return done(keepRanges(project, edits), `타임라인 ${seconds(startMs)} ~ ${seconds(endMs)} 삭제`, [`${seconds(endMs-startMs)} 제거 · 전체 ${seconds(total)} → ${seconds(total-endMs+startMs)}`]);
  }
  const at = cmd.op === "split" ? cmd.ms ?? timeMs : timeMs;
  if (at === undefined) throw new AssistError("현재 위치를 쓰려면 타임라인에서 재생 헤드를 먼저 놓아 주세요.");
  const hit = clipAt(project, at);
  if (at < 0 || at >= durationOf(project) || !hit) throw new AssistError("재생 헤드를 타임라인 끝이 아닌 클립 안에 놓아 주세요.");
  const { clip, sourceMs } = hit;
  if (clipId !== undefined && clip.id !== clipId) throw new AssistError("지정한 위치가 선택한 클립 밖입니다. 선택한 클립 안에 재생 헤드를 놓거나 전체 시퀀스를 선택해 주세요.", "outside_selected_clip");
  if (cmd.op === "split") {
    if (sourceMs <= clip.inMs || sourceMs >= clip.outMs) throw new AssistError("이미 클립 경계입니다. 클립 안쪽을 선택해 주세요.");
    return done(keepRanges(project, new Map([[clip.id, [[clip.inMs, sourceMs], [sourceMs, clip.outMs]]]])),
      `${seconds(at)}에서 클립 분할`, [`클립 ${hit.index + 1} · 원본 ${seconds(sourceMs)} · 타임라인 길이 유지`]);
  }
  if (cmd.op !== "caption") throw new AssistError(tip);
  if (cmd.durationMs !== undefined && (!Number.isSafeInteger(cmd.durationMs) || cmd.durationMs <= 0 || sourceMs + cmd.durationMs > clip.outMs)) throw new AssistError("자막의 표시 시간이 클립 범위를 벗어납니다.");
  const endMs = Math.min(clip.outMs, sourceMs + (cmd.durationMs ?? 2000));
  const caption = { id: idsFor(project)("caption"), clipId: clip.id, startMs: sourceMs, endMs, text: cmd.text };
  return done({ ...project, captions: [...project.captions, caption] }, `${seconds(at)}에 자막 추가`,
    [cmd.text, `클립 ${hit.index + 1} · ${seconds(endMs - sourceMs)} 표시`]);
}
