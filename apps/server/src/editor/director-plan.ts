import { durationOf, validateEditorProjectShape, type EditorGraphic, type EditorGraphicKind, type EditorProject } from "../../../../contracts/editor.ts";
import { MOTION_ROLE_KINDS as GRAPHIC_KINDS, MAX_GRAPHICS, MAX_GRAPHIC_TEXT, validGraphicText } from "../../../../contracts/editor-motion.ts";
import { clipPiece } from "../../../../contracts/editor-audio.ts";
import { withMarkers } from "../../../../contracts/editor-edit.ts";
import { AssistError, idsFor, seconds, type Proposal } from "./assist-edits.ts";

/**
 * Deterministic director plan: a model proposes WHICH source footage to keep (as an ordered list of
 * segments cut from the ORIGINAL project's clips) plus new captions/graphics on the output segments.
 * This module never calls a provider. Error messages are authored text with numbers/indexes only:
 * they never echo generated text, ids, asset names or paths. It validates the whole plan or rejects it: no clamping, rounding,
 * dropping or partial application.
 *
 * Coordinates (all integers, milliseconds, all indexes ZERO based):
 *  - segments[i].clip     index into the ORIGINAL project.clips (not an id, not a sequence position)
 *  - segments[i].inMs/outMs  original MEDIA time, half-open, inside [clip.inMs, clip.outMs]
 *  - captions/graphics[j].segment  index into the OUTPUT segments array
 *  - captions/graphics[j].startMs/endMs  RELATIVE to that output segment's start (0 = first frame of the segment)
 * Output clips/captions/graphics are stored in source coordinates (Cutroom v1), like every other edit.
 */
export const DIRECTOR_LIMITS = {
  segments: 200, // renderer: at most 200 clips per export
  captions: 200, // new captions per plan
  graphics: MAX_GRAPHICS, // contract: at most 32 graphics in the whole project (existing + new)
  minSegmentMs: 100, // 3 frames at the renderer's 30 fps
  minCueMs: 300, // shorter overlays are unreadable (and may round to zero frames)
  captionChars: 200,
  graphicChars: MAX_GRAPHIC_TEXT, // code points, one line (contract validGraphicText)
  summaryChars: 300,
  reasonChars: 300,
  rawJsonChars: 200_000,
  renderCaptions: 600, // renderer export limit, applied to the whole output project
} as const;

type GraphicKind = EditorGraphicKind;
export type Graphic = EditorGraphic;
type Project = EditorProject;

const exact = (properties: Record<string, unknown>, description?: string) =>
  ({ type: "object", ...(description ? { description } : {}), additionalProperties: false, properties, required: Object.keys(properties) });
const int = (description: string) => ({ type: "integer", minimum: 0, description });
const text = (description: string) => ({ type: "string", description });

/** Strict OpenAI-compatible structured-output schema (every field required, no additional properties,
 * only keywords supported by strict mode / local grammar converters). Lengths and bounds are enforced in code. */
export const directorPlanSchema = exact({
  summary: text("One short sentence describing the edit."),
  segments: {
    type: "array", minItems: 1, maxItems: DIRECTOR_LIMITS.segments,
    description: "Output timeline in play order. Each item keeps part of one ORIGINAL clip.",
    items: exact({
      clip: int("Zero-based index of the original clip."),
      inMs: int("Start, original media milliseconds, within that clip's inMs..outMs."),
      outMs: int("End (exclusive), original media milliseconds, greater than inMs, within that clip."),
      reason: text("Why this footage is kept."),
    }),
  },
  graphics: {
    type: "array", maxItems: DIRECTOR_LIMITS.graphics,
    items: exact({
      segment: int("Zero-based index into the output segments array."),
      kind: { type: "string", enum: [...GRAPHIC_KINDS] },
      startMs: int("Milliseconds from the start of that output segment."),
      endMs: int("Milliseconds from the start of that output segment; greater than startMs, at most the segment length."),
      text: text("Literal on-screen text."),
    }),
  },
  captions: {
    type: "array", maxItems: DIRECTOR_LIMITS.captions,
    items: exact({
      segment: int("Zero-based index into the output segments array."),
      startMs: int("Milliseconds from the start of that output segment."),
      endMs: int("Milliseconds from the start of that output segment; greater than startMs, at most the segment length."),
      text: text("Literal caption text."),
    }),
  },
});

type Segment = { clip: number; inMs: number; outMs: number; reason: string };
type NewCue = { segment: number; startMs: number; endMs: number; text: string };
type NewGraphic = NewCue & { kind: GraphicKind };
type Plan = { summary: string; segments: Segment[]; graphics: NewGraphic[]; captions: NewCue[] };

const reject = (detail: string, code = "invalid_director_plan") =>
  new AssistError(`편집 계획을 적용할 수 없습니다: ${detail}. 적용된 변경은 없습니다.`, code);
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
function keys(v: unknown, expected: readonly string[], where: string): Record<string, unknown> {
  if (!object(v)) throw reject(`${where}는 객체여야 합니다`);
  const got = Object.keys(v);
  if (got.length !== expected.length || !expected.every((k) => Object.hasOwn(v, k))) throw reject(`${where}의 필드는 정확히 ${expected.join(", ")}여야 합니다`);
  return v;
}
function ms(v: unknown, where: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > 86_400_000) throw reject(`${where}는 0 이상의 정수 밀리초여야 합니다`);
  return v;
}
// Control characters (one newline allowed only in captions), bidi overrides/isolates and zero-width characters are rejected, not stripped.
const BAD = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;
function clean(v: unknown, where: string, max: number, newline: boolean): string {
  if (typeof v !== "string") throw reject(`${where}는 문자열이어야 합니다`);
  const s = v.trim();
  if (!s || Array.from(s).length > max || BAD.test(s) || /[\u2028\u2029]/u.test(s) || (s.split("\n").length > (newline ? 2 : 1)) || /\s\n|\n\s/u.test(s)) throw reject(`${where}는 1~${max}자의 일반 텍스트여야 합니다`);
  return s.normalize("NFC");
}

function graphicText(v: unknown, where: string) {
  const s = clean(v, where, DIRECTOR_LIMITS.graphicChars, false);
  if (!validGraphicText(s)) throw reject(`${where}는 1~${MAX_GRAPHIC_TEXT}자 한 줄이어야 합니다`);
  return s;
}

function parse(raw: unknown, clipCount: number): Plan {
  let value = raw;
  if (typeof raw === "string") {
    if (raw.length > DIRECTOR_LIMITS.rawJsonChars) throw reject("응답이 너무 깁니다");
    try { value = JSON.parse(raw); } catch { throw reject("응답이 JSON이 아닙니다"); }
  }
  const top = keys(value, ["summary", "segments", "graphics", "captions"], "계획");
  const list = (v: unknown, name: string, min: number, max: number) => {
    if (!Array.isArray(v) || v.length < min || v.length > max) throw reject(`${name}는 ${min}~${max}개의 배열이어야 합니다`);
    return v as unknown[];
  };
  const segments = list(top.segments, "segments", 1, DIRECTOR_LIMITS.segments).map((v, i): Segment => {
    const o = keys(v, ["clip", "inMs", "outMs", "reason"], `segments[${i}]`);
    const clip = ms(o.clip, `segments[${i}].clip`);
    if (clip >= clipCount) throw reject(`segments[${i}].clip ${clip}번 원본 클립이 없습니다 (0~${clipCount - 1})`);
    return { clip, inMs: ms(o.inMs, `segments[${i}].inMs`), outMs: ms(o.outMs, `segments[${i}].outMs`), reason: clean(o.reason, `segments[${i}].reason`, DIRECTOR_LIMITS.reasonChars, false) };
  });
  const cue = (v: unknown, where: string, extra: string[]) => {
    const o = keys(v, ["segment", "startMs", "endMs", "text", ...extra], where);
    const segment = ms(o.segment, `${where}.segment`);
    if (segment >= segments.length) throw reject(`${where}.segment ${segment}번 출력 구간이 없습니다 (0~${segments.length - 1})`);
    return { o, segment, startMs: ms(o.startMs, `${where}.startMs`), endMs: ms(o.endMs, `${where}.endMs`) };
  };
  const graphics = list(top.graphics, "graphics", 0, DIRECTOR_LIMITS.graphics).map((v, i): NewGraphic => {
    const { o, ...c } = cue(v, `graphics[${i}]`, ["kind"]);
    if (typeof o.kind !== "string" || !(GRAPHIC_KINDS as readonly string[]).includes(o.kind)) throw reject(`graphics[${i}].kind는 ${GRAPHIC_KINDS.join("/")} 중 하나여야 합니다`);
    return { ...c, kind: o.kind as GraphicKind, text: graphicText(o.text, `graphics[${i}].text`) };
  });
  const captions = list(top.captions, "captions", 0, DIRECTOR_LIMITS.captions).map((v, i): NewCue => {
    const { o, ...c } = cue(v, `captions[${i}]`, []);
    return { ...c, text: clean(o.text, `captions[${i}].text`, DIRECTOR_LIMITS.captionChars, true) };
  });
  return { summary: clean(top.summary, "summary", DIRECTOR_LIMITS.summaryChars, false), segments, graphics, captions };
}

/** Footage may appear in the output at most as many times as the original timeline showed it.
 * This rejects accidental duplicates from overlapping source clips while allowing an existing replay to stay. */
function assertNoExtraReuse(project: Project, segments: Segment[]) {
  const byAsset = new Map<string, { a: number; b: number; d: number }[]>();
  const add = (asset: string, a: number, b: number, d: number) => {
    const list = byAsset.get(asset) ?? [];
    list.push({ a, b, d }); byAsset.set(asset, list);
  };
  for (const c of project.clips) add(c.assetId, c.inMs, c.outMs, -1);
  for (const s of segments) add(project.clips[s.clip]!.assetId, s.inMs, s.outMs, +1);
  for (const spans of byAsset.values()) {
    const edges = [...new Set(spans.flatMap((s) => [s.a, s.b]))].sort((x, y) => x - y);
    for (let i = 0; i < edges.length - 1; i++) {
      const at = edges[i]!;
      const balance = spans.reduce((n, s) => n + (s.a <= at && at < s.b ? s.d : 0), 0);
      if (balance > 0) throw reject(`같은 원본 영상의 ${seconds(at)} 지점이 원래 편집보다 더 많이 반복됩니다. 겹치는 구간을 한 번만 사용하세요`, "duplicate_footage");
    }
  }
}

function assertNoCollisions(items: { a: number; b: number; key: string; label: string; fresh: boolean }[]) {
  const sorted = [...items].sort((x, y) => x.a - y.a || x.b - y.b);
  for (const [i, x] of sorted.entries()) {
    for (const y of sorted.slice(i + 1)) {
      if (y.a >= x.b) break;
      if (x.key === y.key && (x.fresh || y.fresh)) throw reject(`${x.label}, ${y.label}: 출력 ${seconds(y.a)}에서 겹칩니다`, "overlay_collision");
    }
  }
}

/** Pure and deterministic: the same project and plan always produce the same output, ids included. */
export function applyDirectorPlan(project: EditorProject, raw: unknown, engine: string): Proposal {
  const source = project as Project;
  if (!validateEditorProjectShape(project) || !project.clips.length) throw reject("현재 프로젝트에 편집할 클립이 없습니다", "empty_project");
  const plan = parse(raw, project.clips.length);

  // 1. Segments, validated against their ORIGINAL clip (no clamping).
  let total = 0;
  for (const [i, s] of plan.segments.entries()) {
    const c = project.clips[s.clip]!;
    if (s.inMs < c.inMs || s.outMs > c.outMs || s.outMs <= s.inMs)
      throw reject(`segments[${i}]는 원본 클립 ${s.clip}의 ${c.inMs}~${c.outMs}ms 안에 있어야 합니다 (받은 값 ${s.inMs}~${s.outMs})`, "outside_source_clip");
    if (s.outMs - s.inMs < DIRECTOR_LIMITS.minSegmentMs) throw reject(`segments[${i}]는 최소 ${DIRECTOR_LIMITS.minSegmentMs}ms여야 합니다`);
    total += s.outMs - s.inMs;
  }
  const before = durationOf(project);
  if (total > before) throw reject(`출력 길이 ${seconds(total)}가 원래 길이 ${seconds(before)}보다 깁니다`);
  assertNoExtraReuse(source, plan.segments);

  // 2. Output clips. The first output use of an original clip keeps its id; later uses get fresh deterministic ids.
  const newId = idsFor(project);
  const seen = new Set<number>();
  // Framing, gain and mute go to every use. A clip's fade-in stays on its earliest kept source range and
  // its fade-out on the latest one (first in play order on a tie), clamped to the new length.
  const edge = (clip: number, pick: (s: Segment, best: Segment) => boolean) =>
    plan.segments.reduce((best, s, i) => (s.clip === clip && (best < 0 || pick(s, plan.segments[best]!)) ? i : best), -1);
  const clips = plan.segments.map((s, i) => {
    const c = project.clips[s.clip]!;
    const id = seen.has(s.clip) ? newId("clip") : c.id;
    seen.add(s.clip);
    return clipPiece(c, id, s.inMs, s.outMs, edge(s.clip, (x, best) => x.inMs < best.inMs) === i, edge(s.clip, (x, best) => x.outMs > best.outMs) === i);
  });
  const starts: number[] = [];
  clips.reduce((t, c) => (starts.push(t), t + c.outMs - c.inMs), 0);

  // 3. Existing cues follow their footage: cropped to each kept range, copied once per reuse (first copy keeps its id).
  const remap = <T extends { id: string; clipId: string; startMs: number; endMs: number }>(items: readonly T[], kind: string) => {
    const out: { item: T; order: number }[] = [], used = new Set<string>();
    let cropped = 0, copies = 0;
    for (const [i, s] of plan.segments.entries()) {
      for (const [order, x] of items.entries()) {
        if (x.clipId !== project.clips[s.clip]!.id) continue;
        const startMs = Math.max(x.startMs, s.inMs), endMs = Math.min(x.endMs, s.outMs);
        if (startMs >= endMs) continue;
        const id = used.has(x.id) ? newId(kind) : x.id;
        if (used.has(x.id)) copies++;
        if (startMs !== x.startMs || endMs !== x.endMs) cropped++;
        used.add(x.id);
        out.push({ item: { ...x, id, clipId: clips[i]!.id, startMs, endMs }, order });
      }
    }
    // Keep the original array order (copies right after their source) so an identity plan is a no-op.
    return { out: out.sort((x, y) => x.order - y.order).map((x) => x.item), removed: new Set(items.map((x) => x.id)).size - used.size, cropped, copies };
  };
  const oldCaptions = remap(project.captions, "caption");
  const oldGraphics = remap(source.graphics ?? [], "graphic");

  // 4. New overlays: segment-relative -> source time of that output clip.
  const place = (x: NewCue, where: string) => {
    const s = plan.segments[x.segment]!, length = s.outMs - s.inMs;
    if (x.endMs <= x.startMs || x.endMs > length) throw reject(`${where}는 출력 구간 ${x.segment}의 0~${length}ms 안에 있어야 합니다 (받은 값 ${x.startMs}~${x.endMs})`, "outside_segment");
    if (x.endMs - x.startMs < DIRECTOR_LIMITS.minCueMs) throw reject(`${where}는 최소 ${DIRECTOR_LIMITS.minCueMs}ms 동안 보여야 합니다`);
    return { clipId: clips[x.segment]!.id, startMs: s.inMs + x.startMs, endMs: s.inMs + x.endMs };
  };
  const addedCaptions = plan.captions.map((x, i) => ({ id: newId("caption"), ...place(x, `captions[${i}]`), text: x.text }));
  const addedGraphics: Graphic[] = plan.graphics.map((x, i) => ({ id: newId("graphic"), ...place(x, `graphics[${i}]`), kind: x.kind, text: x.text }));

  // 5. Collisions on the OUTPUT clock. Existing cues may already overlap each other (the owner's choice);
  // a new caption may not overlap any caption, a new graphic may not overlap a graphic of the same kind.
  const clipIndex = new Map(clips.map((c, i) => [c.id, i]));
  const onClock = (x: { clipId: string; startMs: number; endMs: number }) => {
    const i = clipIndex.get(x.clipId)!;
    return { a: starts[i]! + x.startMs - clips[i]!.inMs, b: starts[i]! + x.endMs - clips[i]!.inMs };
  };
  assertNoCollisions([
    ...oldCaptions.out.map((x) => ({ ...onClock(x), key: "caption", label: "기존 자막", fresh: false })),
    ...addedCaptions.map((x, i) => ({ ...onClock(x), key: "caption", label: `captions[${i}]`, fresh: true })),
  ]);
  assertNoCollisions([
    ...oldGraphics.out.map((x) => ({ ...onClock(x), key: x.kind, label: `기존 ${x.kind} 그래픽`, fresh: false })),
    ...addedGraphics.map((x, i) => ({ ...onClock(x), key: x.kind, label: `graphics[${i}]`, fresh: true })),
  ]);

  const captions = [...oldCaptions.out, ...addedCaptions];
  const graphics = [...oldGraphics.out, ...addedGraphics];
  if (graphics.length > MAX_GRAPHICS) throw reject(`그래픽은 기존 포함 최대 ${MAX_GRAPHICS}개입니다 (결과 ${graphics.length}개)`, "proposal_limit");
  if (captions.length > DIRECTOR_LIMITS.renderCaptions) throw reject(`자막이 ${DIRECTOR_LIMITS.renderCaptions}개를 넘어 내보낼 수 없습니다`, "proposal_limit");
  // Existing markers follow the first output segment that still shows their source time; the rest are dropped.
  const markers = (source.markers ?? []).flatMap((m) => {
    const i = plan.segments.findIndex((s) => project.clips[s.clip]!.id === m.clipId && m.atMs >= s.inMs && m.atMs < s.outMs);
    return i < 0 ? [] : [{ ...m, clipId: clips[i]!.id }];
  });
  const withOverlays: Project = { ...source, clips, captions, ...(source.graphics !== undefined || graphics.length ? { graphics } : {}) };
  const next: Project = source.markers === undefined ? withOverlays : withMarkers(withOverlays, markers);
  if (!validateEditorProjectShape(next)) throw reject("결과 프로젝트가 유효하지 않습니다");

  // 6. Honest, computed change report (the model's summary is quoted, not trusted).
  const unchanged = JSON.stringify(next) === JSON.stringify(source);
  const reordered = plan.segments.some((s, i) => i > 0 && (s.clip < plan.segments[i - 1]!.clip || (s.clip === plan.segments[i - 1]!.clip && s.inMs < plan.segments[i - 1]!.inMs)));
  const details = unchanged ? ["변경 없음: 계획이 현재 편집과 같습니다"] : [
    `구간 ${project.clips.length}개 → ${clips.length}개${reordered ? " · 순서 변경" : ""}`,
    `전체 길이 ${seconds(before)} → ${seconds(total)}${before > total ? ` (${seconds(before - total)} 제거)` : ""}`,
    `기존 자막 ${oldCaptions.out.length}개 유지${oldCaptions.removed ? ` · ${oldCaptions.removed}개는 잘린 구간에 있어 제외` : ""}${oldCaptions.cropped ? ` · ${oldCaptions.cropped}개 길이 조정` : ""}${oldCaptions.copies ? ` · ${oldCaptions.copies}개 복제` : ""}`,
    ...(source.graphics?.length ? [`기존 그래픽 ${oldGraphics.out.length}개 유지${oldGraphics.removed ? ` · ${oldGraphics.removed}개 제외` : ""}${oldGraphics.cropped ? ` · ${oldGraphics.cropped}개 길이 조정` : ""}`] : []),
    ...(source.markers?.length ? [`마커 ${markers.length}개 유지${source.markers.length > markers.length ? ` · ${source.markers.length - markers.length}개는 잘린 구간에 있어 제외` : ""}`] : []),
    ...(addedCaptions.length ? [`새 자막 ${addedCaptions.length}개`] : []),
    ...(addedGraphics.length ? [`새 그래픽 ${addedGraphics.length}개 (${GRAPHIC_KINDS.map((k) => [k, addedGraphics.filter((g) => g.kind === k).length] as const).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ")})`] : []),
  ];
  return { project: next, summary: `편집 계획: ${plan.summary}`, details, engine };
}
