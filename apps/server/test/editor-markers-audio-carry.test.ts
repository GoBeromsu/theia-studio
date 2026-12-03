import { describe, expect, it } from "vitest";
import { sequenceMarkers, validateEditorProjectShape, type EditorProject } from "../../../contracts/editor.ts";
import { idsFor, keepRanges, proposeCommand } from "../src/editor/assist-edits.ts";
import { applyDirectorPlan } from "../src/editor/director-plan.ts";

// a: seq [0,3000)  b: seq [3000,5000)
const p: EditorProject = { version: 1, title: "원본", aspect: "16:9", muted: false,
  clips: [
    { id: "a", assetId: "aa", inMs: 1000, outMs: 4000, framing: { zoom: 1.5, x: 0.5, y: 0.5 }, audio: { gainDb: -3, fadeInMs: 500, fadeOutMs: 400 } },
    { id: "b", assetId: "bb", inMs: 7000, outMs: 9000, audio: { muted: true } },
  ],
  captions: [{ id: "cap", clipId: "a", startMs: 1500, endMs: 2000, text: "hi" }],
  markers: [{ id: "clip-1", clipId: "a", atMs: 1200, label: "early" }, { id: "m2", clipId: "a", atMs: 3500, label: "late" }, { id: "m3", clipId: "b", atMs: 8000, label: "" }],
  loudness: { targetLufs: -14 },
};
const marks = (x: EditorProject) => sequenceMarkers(x).map((m) => [m.id, m.clipId, m.atMs, m.seqMs]);
const seg = (clip: number, inMs: number, outMs: number) => ({ clip, inMs, outMs, reason: "keep" });
const plan = (...segments: ReturnType<typeof seg>[]) => ({ summary: "s", segments, graphics: [], captions: [] });

describe("assist edits carry markers and clip audio", () => {
  it("split: markers follow their piece, fade-in stays on the first piece and fade-out on the last", () => {
    const before = structuredClone(p), out = proposeCommand(p, "2초에서 분할").project;
    expect(validateEditorProjectShape(out)).toBe(true);
    expect(out.clips.map((c) => [c.id, c.inMs, c.outMs, c.audio, c.framing?.zoom])).toEqual([
      ["a", 1000, 3000, { gainDb: -3, fadeInMs: 500 }, 1.5], ["clip-2", 3000, 4000, { gainDb: -3, fadeOutMs: 400 }, 1.5], ["b", 7000, 9000, { muted: true }, undefined]]);
    expect(marks(out)).toEqual([["clip-1", "a", 1200, 200], ["m2", "clip-2", 3500, 2500], ["m3", "b", 8000, 4000]]);
    expect(out.loudness).toEqual({ targetLufs: -14 });
    expect(p).toEqual(before);
  });
  it("new ids never collide with marker ids", () => {
    expect(idsFor(p)("clip")).toBe("clip-2");
  });
  it("trims clamp fades and drop markers that were cut away; an untouched project is byte-identical", () => {
    const out = proposeCommand(p, "앞 2.8초 잘라줘").project;
    expect(out.clips[0]).toMatchObject({ id: "a", inMs: 3800, outMs: 4000, audio: { gainDb: -3, fadeInMs: 200 } });
    expect(marks(out)).toEqual([["m3", "b", 8000, 1200]]);
    expect(validateEditorProjectShape(out)).toBe(true);
    expect(JSON.stringify(keepRanges(p, new Map()))).toBe(JSON.stringify(p));
    const gone = keepRanges({ ...p, markers: [p.markers![2]!] }, new Map([["b", []]]));
    expect("markers" in gone).toBe(false);
    const { markers: _m, ...bare } = p;
    expect("markers" in keepRanges(bare, new Map([["b", []]]))).toBe(false);
  });
});

describe("director plan carries markers and clip audio", () => {
  it("an identity plan is a byte-identical no-op", () => {
    const out = applyDirectorPlan(p, plan(seg(0, 1000, 4000), seg(1, 7000, 9000)), "test");
    expect(JSON.stringify(out.project)).toBe(JSON.stringify(p));
    expect(out.details).toEqual(["변경 없음: 계획이 현재 편집과 같습니다"]);
  });
  it("fade-in stays on the earliest kept range and fade-out on the latest; markers follow or drop", () => {
    const out = applyDirectorPlan(p, plan(seg(0, 3000, 4000), seg(1, 7000, 7500), seg(0, 1000, 2000)), "test");
    expect(validateEditorProjectShape(out.project)).toBe(true);
    expect(out.project.clips.map((c) => [c.id, c.inMs, c.outMs, c.audio, c.framing?.zoom])).toEqual([
      ["a", 3000, 4000, { gainDb: -3, fadeOutMs: 400 }, 1.5], ["b", 7000, 7500, { muted: true }, undefined], ["clip-2", 1000, 2000, { gainDb: -3, fadeInMs: 500 }, 1.5]]);
    expect(marks(out.project)).toEqual([["m2", "a", 3500, 500], ["clip-1", "clip-2", 1200, 1700]]);
    expect(out.details).toContain("마커 2개 유지 · 1개는 잘린 구간에 있어 제외");
    expect(out.project.loudness).toEqual({ targetLufs: -14 });
  });
  it("a single shortened use keeps both fades clamped, and no markers left means no markers key", () => {
    const out = applyDirectorPlan(p, plan(seg(0, 2000, 2600)), "test").project;
    expect(out.clips).toEqual([{ ...p.clips[0], inMs: 2000, outMs: 2600, audio: { gainDb: -3, fadeInMs: 500, fadeOutMs: 100 } }]);
    expect("markers" in out).toBe(false);
  });
  it("a project without markers gets no marker line and no markers key", () => {
    const { markers: _m, ...bare } = p;
    const out = applyDirectorPlan(bare, plan(seg(0, 1000, 2000)), "test");
    expect("markers" in out.project).toBe(false);
    expect(out.details.some((d) => d.includes("마커"))).toBe(false);
  });
});
