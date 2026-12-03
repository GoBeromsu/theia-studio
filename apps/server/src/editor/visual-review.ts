/** Manual multimodal review interchange. Nothing here talks to Google or any model: the person exports a local request
 * JSON plus a tiny silent sample of ONE selected clip, attaches both by hand in the official app of their choice, and
 * pastes the reply back. The reply is untrusted text. It becomes, at most, a role-limited command batch that is dry-run,
 * shown as a diff, and only after an explicit confirmation saved as a NEW draft (never over the source project).
 * Requests live in this server process (session binding); a restart expires them and a fresh export is needed. */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { applyCommands, type CommandOp } from '../../../../contracts/editor-commands.ts';
import { clipStart } from '../../../../contracts/editor-edit.ts';
import { validateEditorProjectShape, validMarkerLabel, type EditorProject, type ProjectFile } from '../../../../contracts/editor.ts';
import { saveNewEditorDraft } from './draft-store.ts';
import { ffBase, localInput, mediaTool } from './media-tools.ts';
import { mediaError } from './media-errors.ts';
import { editorProjectStore } from './projects.ts';
import { resolveEditorAsset } from './media.ts';
import { planDigest } from './standalone-plan.ts';

export type VisualReviewFocus = 'markers' | 'grade' | 'framing';
export const VISUAL_REVIEW_FOCI: readonly VisualReviewFocus[] = ['markers', 'grade', 'framing'];
/** Role-specific allow-list: the ONLY ops a reply can ever turn into. */
export const VISUAL_REVIEW_ALLOW: Readonly<Record<VisualReviewFocus, readonly CommandOp[]>> = {
  markers: ['set_marker'], grade: ['set_grade'], framing: ['set_transform'],
};
export const SAMPLE_MAX_MS = 8000;
export const MAX_REPLY_CHARS = 64_000;
export const MAX_MARKERS_PER_REPLY = 6;
export const MAX_MARKER_LABEL_CHARS = 40;
/** Narrower than the project's own ranges: a visual suggestion is a nudge, not a re-grade. Out-of-bounds is rejected, never clamped. */
export const GRADE_BOUNDS = { exposure: [-1, 1], contrast: [-25, 25], saturation: [-40, 40], temperature: [-40, 40], tint: [-30, 30], lift: [0, 20] } as const;
export const FRAMING_BOUNDS = { zoom: [1, 1.6], x: [0, 1], y: [0, 1] } as const;
const TTL_MS = 24 * 3600_000, MAX_PENDING = 32;

export interface VisualReviewRequest {
  schema: 'visual-review-request/v1';
  token: string; session: string; project: string; clip: string; revision: number; focus: VisualReviewFocus;
  window: { start_ms: 0; end_ms: number; duration_ms: number };
  sample: { filename: string; max_ms: number; silent: true };
  aspect: string;
  current: Record<string, number>;
  instructions: string[];
  allowed: { suggestions: unknown; limits: Record<string, unknown> };
  reply_format: unknown;
}
export type VisualSuggestion =
  | { kind: 'marker'; at_ms: number; label: string }
  | { kind: 'grade'; exposure?: number; contrast?: number; saturation?: number; temperature?: number; tint?: number; lift?: number }
  | { kind: 'framing'; zoom: number; x: number; y: number };
export interface VisualReviewDiff {
  focus: VisualReviewFocus;
  markers: { atMs: number; sequenceMs: number; label: string }[];
  grade?: { before: Record<string, number>; after: Record<string, number> };
  framing?: { before: { zoom: number; x: number; y: number } | null; after: { zoom: number; x: number; y: number } };
  lines: string[];
}
export interface VisualReviewPreview {
  token: string; origin: 'manual_paste_unverified'; focus: VisualReviewFocus;
  sourceRevision: number; resultSha256: string; draftTitle: string;
  suggestions: VisualSuggestion[]; note: string | null; commands: unknown[]; diff: VisualReviewDiff;
}
export interface VisualReviewSample { filename: string; bytes: Buffer; sha256: string; durationMs: number }

interface Pending {
  token: string; session: string; projectAlias: string; clipAlias: string; projectId: string; clipId: string; revision: number; sourceSha: string;
  assetId: string; offsetMs: number; lenMs: number; focus: VisualReviewFocus; expires: number; saved: boolean;
  preview?: { commands: unknown[]; resultSha256: string };
}
export interface VisualReviewDeps {
  root: string; now?: () => number; random?: (n: number) => Buffer;
  /** Test seam; the default runs the local ffmpeg. */
  encode?: (input: string, startMs: number, lenMs: number, out: string) => Promise<void>;
}
const E = (s: number, c: string, m: string) => mediaError(s, c, m);
const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const hex = (b: Buffer) => b.toString('hex');
const b64u = (b: Buffer) => b.toString('base64url');
const round = (n: number) => Math.round(n * 1000) / 1000;

async function ffmpegSample(input: string, startMs: number, lenMs: number, out: string) {
  await mediaTool('ffmpeg', [
    ...ffBase, '-threads', '2', ...localInput, '-ss', (startMs / 1000).toFixed(3), '-t', (lenMs / 1000).toFixed(3), '-i', input,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact',
    '-vf', "scale=w='min(480,iw)':h=-2:flags=bilinear,fps=12,format=yuv420p",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '34', '-maxrate', '600k', '-bufsize', '1200k', '-movflags', '+faststart', '-t', (lenMs / 1000).toFixed(3), out,
  ], { timeoutMs: 60_000 });
}

function instructions(focus: VisualReviewFocus, lenMs: number): string[] {
  const common = [
    `Watch the attached silent sample (${(lenMs / 1000).toFixed(1)} s, low resolution) of ONE clip from a video edit. It has no sound and no surrounding footage; judge only what you can see, in the context of how the shot moves and changes over its length.`,
    'Evaluate the picture: subject and composition, how exposure and colour behave through the shot, and where something visually changes. Do not guess speech, topic or title.',
    'Answer with exactly one JSON object in the reply_format below and nothing else. Copy token, session, project, clip, revision, focus and window from this request unchanged. All times are milliseconds from the start of the sample.',
    'If nothing is worth changing, return an empty suggestions list. Do not ask for credentials, files or links.',
  ];
  const own = {
    markers: [`Suggest at most ${MAX_MARKERS_PER_REPLY} markers at moments with a clear visual change or a good cut/review point. Each label is one short line of at most ${MAX_MARKER_LABEL_CHARS} characters, Korean preferred.`],
    grade: ['Suggest at most one grade nudge. Use only the listed fields and stay inside the limits; omit a field to leave it alone. "current" shows the present values.'],
    framing: ['Suggest at most one static reframe: zoom (1 = untouched) and the anchor x,y (0..1, centre 0.5). "current" shows the present values.'],
  }[focus];
  return [...common, ...own];
}
const allowedFor = (focus: VisualReviewFocus, lenMs: number) => ({
  markers: { suggestions: [{ kind: 'marker', at_ms: `integer 0..${lenMs - 1}`, label: `text, 1..${MAX_MARKER_LABEL_CHARS} characters, one line, no links or paths` }], limits: { max_suggestions: MAX_MARKERS_PER_REPLY } },
  grade: { suggestions: [{ kind: 'grade', '<field>': 'number' }], limits: { max_suggestions: 1, fields: GRADE_BOUNDS } },
  framing: { suggestions: [{ kind: 'framing', zoom: 'number', x: 'number', y: 'number' }], limits: { max_suggestions: 1, ...FRAMING_BOUNDS } },
}[focus]);
const exampleFor = (focus: VisualReviewFocus): unknown => ({
  markers: { kind: 'marker', at_ms: 1500, label: '조명이 바뀌는 지점' },
  grade: { kind: 'grade', exposure: 0.2, temperature: -5 },
  framing: { kind: 'framing', zoom: 1.2, x: 0.5, y: 0.4 },
}[focus]);

export function createVisualReviewService(deps: VisualReviewDeps) {
  const { root } = deps, now = deps.now ?? Date.now, random = deps.random ?? randomBytes, encode = deps.encode ?? ffmpegSample;
  const store = editorProjectStore(root), session = hex(random(8)), pending = new Map<string, Pending>();
  const sweep = () => {
    for (const [k, v] of pending) if (v.expires <= now()) pending.delete(k);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string);
  };
  const known = (token: unknown): Pending => {
    const p = typeof token === 'string' ? pending.get(token) : undefined;
    if (!p || p.expires <= now()) throw E(404, 'visual_review_unknown', '이 검토 요청은 이 서버 세션에서 만들어지지 않았거나 만료되었습니다. 요청을 다시 내보내 주세요.');
    return p;
  };
  const sourceNow = (p: Pending): ProjectFile => {
    let f: ProjectFile;
    try { f = store.read(p.projectId); } catch { throw E(409, 'visual_review_stale', '원본 프로젝트를 찾을 수 없습니다. 요청을 다시 내보내 주세요.'); }
    if (f.revision !== p.revision || planDigest(f.project) !== p.sourceSha) throw E(409, 'visual_review_stale', '원본 프로젝트가 요청 이후 바뀌었습니다. 요청을 다시 내보내 주세요.');
    return f;
  };

  function request(input: { projectId: string; clipId: string; revision: number; focus: VisualReviewFocus; windowStartMs?: number }) {
    if (!plain(input) || !VISUAL_REVIEW_FOCI.includes(input.focus)) throw E(400, 'visual_review_input', '검토 종류는 마커, 색 보정, 화면 구도 중 하나여야 합니다.');
    const f = store.read(input.projectId);
    if (f.revision !== input.revision) throw E(409, 'visual_review_stale', '저장된 프로젝트 버전이 화면과 다릅니다. 저장한 뒤 다시 시도해 주세요.');
    const clip = f.project.clips.find((c) => c.id === input.clipId);
    if (!clip) throw E(404, 'visual_review_clip', '선택한 클립을 찾을 수 없습니다.');
    const clipMs = clip.outMs - clip.inMs, offset = input.windowStartMs ?? 0;
    if (!Number.isInteger(offset) || offset < 0 || offset >= clipMs) throw E(400, 'visual_review_window', '구간 시작이 클립 안에 있어야 합니다.');
    const lenMs = Math.min(SAMPLE_MAX_MS, clipMs - offset);
    if (lenMs < 100) throw E(400, 'visual_review_window', '검토할 구간이 너무 짧습니다.');
    resolveEditorAsset(root, clip.assetId); // the media must exist now; the path itself never leaves the server
    sweep();
    const alias = `clip-${hex(random(4))}`, token = `vr_${b64u(random(24))}`;
    const rec: Pending = {
      token, session, projectAlias: `proj-${hex(random(4))}`, clipAlias: alias, projectId: input.projectId, clipId: clip.id, revision: f.revision, sourceSha: planDigest(f.project),
      assetId: clip.assetId, offsetMs: offset, lenMs, focus: input.focus, expires: now() + TTL_MS, saved: false,
    };
    pending.set(token, rec);
    const current: Record<string, number> = input.focus === 'grade' ? { ...(clip.grade ?? {}) } : input.focus === 'framing' ? { ...(clip.framing ?? { zoom: 1, x: 0.5, y: 0.5 }) } : {};
    const allowed = allowedFor(input.focus, lenMs);
    const packet: VisualReviewRequest = {
      schema: 'visual-review-request/v1', token, session, project: rec.projectAlias, clip: alias, revision: f.revision, focus: input.focus,
      window: { start_ms: 0, end_ms: lenMs, duration_ms: lenMs },
      sample: { filename: `visual-review-${alias}.mp4`, max_ms: SAMPLE_MAX_MS, silent: true },
      aspect: f.project.aspect, current, instructions: instructions(input.focus, lenMs), allowed,
      reply_format: {
        schema: 'visual-review-reply/v1', token, session, project: rec.projectAlias, clip: alias, revision: f.revision, focus: input.focus,
        window: { start_ms: 0, end_ms: lenMs }, summary: 'one or two sentences on what you saw', suggestions: [exampleFor(input.focus)],
      },
    };
    return { request: packet, filename: `visual-review-${alias}.json`, json: JSON.stringify(packet, null, 2) };
  }

  async function sample(token: unknown): Promise<VisualReviewSample> {
    const p = known(token);
    const { path } = resolveEditorAsset(root, p.assetId), src = store.read(p.projectId).project.clips.find((c) => c.id === p.clipId);
    if (!src) throw E(409, 'visual_review_stale', '선택한 클립이 더는 없습니다. 요청을 다시 내보내 주세요.');
    const dir = await mkdtemp(join(tmpdir(), 'cutroom-vr-'));
    try {
      const out = join(dir, 'sample.mp4');
      await encode(path, src.inMs + p.offsetMs, p.lenMs, out);
      const bytes = await readFile(out);
      return { filename: `visual-review-${p.clipAlias}.mp4`, bytes, sha256: createHash('sha256').update(bytes).digest('hex'), durationMs: p.lenMs };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  function parseReply(text: unknown): Record<string, unknown> {
    if (typeof text !== 'string' || !text.trim()) throw E(400, 'visual_review_reply', '붙여넣은 답변이 비어 있습니다.');
    if (text.length > MAX_REPLY_CHARS) throw E(413, 'visual_review_reply', '답변이 너무 깁니다.');
    const t = text.trim(), fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
    for (const cand of [t, fence?.[1]?.trim(), t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)]) {
      if (!cand) continue;
      try { const v = JSON.parse(cand); if (plain(v)) return v; } catch { /* try the next shape */ }
    }
    throw E(422, 'visual_review_reply', '답변에서 JSON을 읽지 못했습니다. 요청에 적힌 형식 그대로 다시 받아 주세요.');
  }
  const bad = (hint: string) => E(422, 'visual_review_reply', hint);
  const exactKeys = (o: Record<string, unknown>, keys: readonly string[], where: string) => { for (const k of Object.keys(o)) if (!keys.includes(k)) throw bad(`${where}에 허용되지 않은 항목이 있습니다: ${k.slice(0, 40)}`); };

  function validate(raw: Record<string, unknown>, p: Pending): { suggestions: VisualSuggestion[]; note: string | null } {
    exactKeys(raw, ['schema', 'token', 'session', 'project', 'clip', 'revision', 'focus', 'window', 'summary', 'suggestions'], '답변');
    if (raw.schema !== 'visual-review-reply/v1') throw bad('답변 형식(schema)이 올바르지 않습니다.');
    const bind: [string, unknown, unknown][] = [['token', raw.token, p.token], ['session', raw.session, p.session], ['project', raw.project, p.projectAlias], ['clip', raw.clip, p.clipAlias], ['revision', raw.revision, p.revision], ['focus', raw.focus, p.focus]];
    for (const [k, got, want] of bind) if (got !== want) throw E(409, 'visual_review_mismatch', `답변의 ${k} 값이 내보낸 요청과 다릅니다. 이 요청에 대한 답변인지 확인해 주세요.`);
    const w = raw.window;
    if (!plain(w) || Object.keys(w).some((k) => k !== 'start_ms' && k !== 'end_ms') || w.start_ms !== 0 || w.end_ms !== p.lenMs) throw E(409, 'visual_review_mismatch', '답변의 구간(window)이 내보낸 샘플과 다릅니다.');
    let note: string | null = null;
    if (raw.summary !== undefined) {
      if (typeof raw.summary !== 'string' || raw.summary.length > 600 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw.summary)) throw bad('summary는 600자 이하 텍스트여야 합니다.');
      note = raw.summary.trim() || null;
    }
    const list = raw.suggestions;
    if (!Array.isArray(list)) throw bad('suggestions는 목록이어야 합니다.');
    const cap = p.focus === 'markers' ? MAX_MARKERS_PER_REPLY : 1;
    if (list.length > cap) throw bad(`제안은 최대 ${cap}개입니다.`);
    const out: VisualSuggestion[] = [], seen = new Set<number>();
    for (const [i, s] of list.entries()) {
      const at = `suggestions[${i}]`;
      if (!plain(s)) throw bad(`${at}가 객체가 아닙니다.`);
      const want = p.focus === 'markers' ? 'marker' : p.focus;
      if (s.kind !== want) throw E(422, 'visual_review_not_allowed', `이 요청에서는 ${want} 제안만 받을 수 있습니다 (${at}).`);
      if (s.kind === 'marker') {
        exactKeys(s, ['kind', 'at_ms', 'label'], at);
        if (!Number.isInteger(s.at_ms) || (s.at_ms as number) < 0 || (s.at_ms as number) >= p.lenMs) throw bad(`${at}.at_ms는 0 이상 ${p.lenMs} 미만의 정수여야 합니다.`);
        const label = typeof s.label === 'string' ? s.label.trim() : '';
        if (!label || Array.from(label).length > MAX_MARKER_LABEL_CHARS || !validMarkerLabel(label) || /https?:|www\.|:\/\/|[\\/]/i.test(label)) throw bad(`${at}.label은 링크·경로가 없는 한 줄 ${MAX_MARKER_LABEL_CHARS}자 이하여야 합니다.`);
        if (seen.has(s.at_ms as number)) throw bad(`${at}의 시간이 다른 마커와 겹칩니다.`);
        seen.add(s.at_ms as number); out.push({ kind: 'marker', at_ms: s.at_ms as number, label });
      } else if (s.kind === 'grade') {
        exactKeys(s, ['kind', ...Object.keys(GRADE_BOUNDS)], at);
        const g: Record<string, number> = {};
        for (const [k, [lo, hi]] of Object.entries(GRADE_BOUNDS)) {
          if (s[k] === undefined) continue;
          if (!num(s[k]) || (s[k] as number) < lo || (s[k] as number) > hi) throw bad(`${at}.${k}는 ${lo}~${hi} 범위의 숫자여야 합니다.`);
          g[k] = s[k] as number;
        }
        if (!Object.keys(g).length) throw bad(`${at}에 바꿀 값이 없습니다.`);
        out.push({ kind: 'grade', ...g });
      } else {
        exactKeys(s, ['kind', 'zoom', 'x', 'y'], at);
        for (const [k, [lo, hi]] of Object.entries(FRAMING_BOUNDS)) if (!num(s[k]) || (s[k] as number) < lo || (s[k] as number) > hi) throw bad(`${at}.${k}는 ${lo}~${hi} 범위의 숫자여야 합니다.`);
        out.push({ kind: 'framing', zoom: s.zoom as number, x: s.x as number, y: s.y as number });
      }
    }
    return { suggestions: out, note };
  }

  /** Re-derivable from the pending record plus the CURRENT saved source: commands -> dry-run -> new-draft project. */
  function plan(p: Pending, source: ProjectFile, suggestions: VisualSuggestion[]) {
    const base = source.project, clip = base.clips.find((c) => c.id === p.clipId);
    if (!clip) throw E(409, 'visual_review_stale', '선택한 클립이 더는 없습니다. 요청을 다시 내보내 주세요.');
    const seqBase = clipStart(base, clip.id) + p.offsetMs;
    const commands: unknown[] = suggestions.map((s) => s.kind === 'marker' ? { op: 'set_marker', at_ms: seqBase + s.at_ms, label: s.label }
      : s.kind === 'grade' ? { op: 'set_grade', clip_id: clip.id, ...Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'kind')) }
        : { op: 'set_transform', clip_id: clip.id, zoom: s.zoom, x: s.x, y: s.y });
    if (!commands.length) throw E(422, 'visual_review_empty', '적용할 제안이 없습니다.');
    const ran = applyCommands(base, commands, { assets: {}, allow: VISUAL_REVIEW_ALLOW[p.focus] });
    if (!ran.ok) throw E(422, 'visual_review_rejected', `제안을 적용할 수 없습니다: ${ran.error.hint}`);
    // Defence in depth: besides the focus feature itself, the result must equal the source.
    const after = ran.project, ci = after.clips.find((c) => c.id === clip.id);
    const rest: EditorProject = p.focus === 'markers' ? { ...after, markers: base.markers }
      : { ...after, clips: after.clips.map((c) => c.id === clip.id ? { ...c, grade: clip.grade, framing: clip.framing } : c) };
    const keptMarkers = (base.markers ?? []).every((m) => after.markers?.some((n) => planDigest(n) === planDigest(m)));
    if (planDigest(rest) !== planDigest(base) || !keptMarkers || !ci || !validateEditorProjectShape(after)) throw E(422, 'visual_review_rejected', '제안이 허용된 범위를 벗어나는 변경을 만들었습니다.');
    const old = new Set((base.markers ?? []).map((m) => m.id));
    const diff: VisualReviewDiff = { focus: p.focus, lines: ran.summary, markers: (after.markers ?? []).filter((m) => !old.has(m.id)).map((m) => ({ atMs: m.atMs - clip.inMs - p.offsetMs, sequenceMs: seqBase + (m.atMs - clip.inMs - p.offsetMs), label: m.label })).sort((a, b) => a.atMs - b.atMs) };
    if (p.focus === 'grade') diff.grade = { before: { ...(clip.grade ?? {}) } as Record<string, number>, after: { ...(ci?.grade ?? {}) } as Record<string, number> };
    if (p.focus === 'framing' && ci?.framing) diff.framing = { before: clip.framing ?? null, after: ci.framing };
    const title = `${base.title}`.slice(0, 140) + ' · 시각 검토';
    const draft: EditorProject = { ...after, title };
    return { commands, draft, diff, title, sha: planDigest(draft) };
  }

  function preview(replyText: unknown): VisualReviewPreview {
    const raw = parseReply(replyText), p = known(raw.token);
    const { suggestions, note } = validate(raw, p);
    const f = sourceNow(p), r = plan(p, f, suggestions);
    p.preview = { commands: r.commands, resultSha256: r.sha };
    return { token: p.token, origin: 'manual_paste_unverified', focus: p.focus, sourceRevision: p.revision, resultSha256: r.sha, draftTitle: r.title, suggestions, note, commands: r.commands, diff: r.diff };
  }

  function confirm(input: { token: unknown; resultSha256: unknown; confirm: unknown }) {
    if (!plain(input) || input.confirm !== true) throw E(400, 'visual_review_confirm', '저장하려면 명시적으로 확인해야 합니다.');
    const p = known(input.token);
    if (p.saved) throw E(409, 'visual_review_saved', '이 요청의 제안은 이미 새 초안으로 저장했습니다.');
    if (!p.preview || p.preview.resultSha256 !== input.resultSha256) throw E(409, 'visual_review_changed', '확인한 미리보기와 저장할 내용이 다릅니다. 답변을 다시 검토해 주세요.');
    const f = sourceNow(p);
    const suggestions = rebuild(p);
    const r = plan(p, f, suggestions);
    if (r.sha !== p.preview.resultSha256) throw E(409, 'visual_review_changed', '확인한 미리보기와 저장할 내용이 다릅니다. 답변을 다시 검토해 주세요.');
    const made = saveNewEditorDraft(root, f, r.draft);
    p.saved = true;
    return { draftId: made.id, revision: made.revision, title: made.project.title, sourceId: f.id };
  }
  /** The confirmed commands are the single source of truth: map them back to bounded suggestions for the re-plan. */
  function rebuild(p: Pending): VisualSuggestion[] {
    const cmds = p.preview!.commands as Record<string, unknown>[], f = store.read(p.projectId).project;
    const seqBase = clipStart(f, p.clipId) + p.offsetMs;
    return cmds.map((c) => c.op === 'set_marker' ? { kind: 'marker' as const, at_ms: (c.at_ms as number) - seqBase, label: c.label as string }
      : c.op === 'set_grade' ? { kind: 'grade' as const, ...Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'op' && k !== 'clip_id')) }
        : { kind: 'framing' as const, zoom: c.zoom as number, x: c.x as number, y: c.y as number });
  }
  return { request, sample, preview, confirm, pendingCount: () => pending.size, sessionId: session };
}
export type VisualReviewService = ReturnType<typeof createVisualReviewService>;

/** Mount once from the shared route file: `registerVisualReview(app, root)`. Local web client only; nothing is sent anywhere. */
export function registerVisualReview(app: FastifyInstance, root: string, service: VisualReviewService = createVisualReviewService({ root })) {
  const guard = (req: { headers: Record<string, unknown> }) => { if (req.headers['x-studio-client'] !== 'web') throw E(403, 'client_required', '편집실에서 직접 실행해 주세요.'); };
  const body = (b: unknown) => { if (!plain(b)) throw E(400, 'visual_review_input', '요청 본문이 올바르지 않습니다.'); return b; };
  app.post('/editor/visual-review/request', { bodyLimit: 2048 }, async (req, reply) => {
    guard(req); const b = body(req.body);
    const out = service.request({ projectId: String(b.project_id ?? ''), clipId: String(b.clip_id ?? ''), revision: b.revision as number, focus: b.focus as VisualReviewFocus, windowStartMs: b.window_start_ms as number | undefined });
    return reply.header('Cache-Control', 'no-store').send({ request: out.request, filename: out.filename, json: out.json });
  });
  app.post('/editor/visual-review/sample', { bodyLimit: 512 }, async (req, reply) => {
    guard(req); const s = await service.sample(body(req.body).token);
    return reply.header('Cache-Control', 'no-store').header('Content-Type', 'video/mp4').header('Content-Disposition', `attachment; filename="${s.filename}"`).header('X-Sample-Sha256', s.sha256).send(s.bytes);
  });
  app.post('/editor/visual-review/preview', { bodyLimit: MAX_REPLY_CHARS * 4 + 1024 }, async (req, reply) => {
    guard(req); return reply.header('Cache-Control', 'no-store').send(service.preview(body(req.body).reply));
  });
  app.post('/editor/visual-review/confirm', { bodyLimit: 1024 }, async (req, reply) => {
    guard(req); const b = body(req.body);
    return reply.header('Cache-Control', 'no-store').send(service.confirm({ token: b.token, resultSha256: b.result_sha256, confirm: b.confirm }));
  });
}
