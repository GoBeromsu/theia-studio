import { describe, expect, it } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { durationOf, sequenceCaptions, sequenceMarkers, validateEditorProjectShape, type EditorProject } from '../editor.ts';
import { sequenceGraphics } from '../editor-motion.ts';
import {
  COMMANDS, COMMAND_DOMAINS, COMMAND_ERROR_CODES, MAX_COMMANDS, applyCommands, commandListSchema, commandsForDomain,
  type CommandContext, type CommandOp, type CommandResult, type EditorCommand,
} from '../editor-commands.ts';

const freeze = <T>(v: T): T => {
  if (v && typeof v === 'object') {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
};
// a: seq [0,3000)  b: seq [3000,5000)  c (same asset as a): seq [5000,7000)
const base = (): EditorProject => ({
  version: 1, title: 'film', aspect: '16:9', muted: false,
  clips: [
    { id: 'a', assetId: 'aa', inMs: 1000, outMs: 4000, framing: { zoom: 1.5, x: 0.5, y: 0.5 }, audio: { gainDb: -3, fadeInMs: 500, fadeOutMs: 400 } },
    { id: 'b', assetId: 'bb', inMs: 7000, outMs: 9000 },
    { id: 'c', assetId: 'aa', inMs: 1000, outMs: 3000 },
  ],
  captions: [
    { id: 'cap1', clipId: 'a', startMs: 1500, endMs: 3500, text: 'spans middle of a' }, // seq 500..2500
    { id: 'cap2', clipId: 'a', startMs: 3600, endMs: 4000, text: 'tail of a' }, // seq 2600..3000
    { id: 'cap3', clipId: 'b', startMs: 7000, endMs: 7400, text: 'head of b' }, // seq 3000..3400
  ],
  graphics: [{ id: 'g1', clipId: 'a', kind: 'lower-third', text: 'Name', startMs: 1200, endMs: 3900 }], // seq 200..2900
  markers: [
    { id: 'm1', clipId: 'a', atMs: 2000, label: 'one' }, // seq 1000
    { id: 'm2', clipId: 'b', atMs: 8000, label: 'two' }, // seq 4000
  ],
  music: [{ id: 'mu1', assetId: 'bb', startMs: 1000, inMs: 0, outMs: 3000, gainDb: -12, fadeInMs: 500 }], // seq 1000..4000
  overlays: [{ id: 'ov1', assetId: 'bb', lane: 2, startMs: 0, inMs: 0, outMs: 400, x: 0.5, y: 0.5, scale: 0.3 }], // seq 0..400 on V2
});
const ctx: CommandContext = freeze({ assets: { aa: { durationMs: 10_000 }, bb: { durationMs: 9000 } } });
const P = freeze(base());
const run = (commands: unknown[], project: EditorProject = P, context: CommandContext = ctx) => applyCommands(project, freeze(commands), context);
function ok(r: CommandResult) {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  expect(validateEditorProjectShape(r.project)).toBe(true);
  return r;
}
function err(r: CommandResult) {
  if (r.ok) throw new Error('expected an error');
  return r.error;
}
const clips = (p: EditorProject) => p.clips.map((c) => [c.id, c.inMs, c.outMs]);
const caps = (p: EditorProject) => sequenceCaptions(p).map((c) => [c.id, c.clipId, c.seqStartMs, c.seqEndMs]);
const marks = (p: EditorProject) => sequenceMarkers(p).map((m) => [m.id, m.clipId, m.seqMs, m.label]);
const OPS = Object.keys(COMMANDS) as CommandOp[];

describe('command registry', () => {
  const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
  it('lists the thirty-seven ops, each in exactly one domain', () => {
    expect(OPS).toEqual(['split_clip', 'ripple_delete', 'ripple_trim', 'trim_clip', 'delete_clips', 'move_clip', 'duplicate_clip', 'add_clip',
      'set_transform', 'set_audio', 'add_music', 'set_music', 'delete_music', 'add_caption', 'edit_caption', 'delete_captions', 'add_graphic', 'delete_graphics', 'set_graphic', 'set_marker', 'delete_markers',
      'set_audio_fx', 'set_master', 'set_grade', 'set_look', 'set_video_fade', 'add_overlay', 'set_overlay', 'delete_overlays', 'split_overlay', 'duplicate_overlay', 'set_track',
      'set_caption_style', 'set_translations', 'set_caption_lang', 'set_style', 'set_sequence']);
    expect(OPS).toHaveLength(37);
    expect(commandsForDomain('all')).toEqual(OPS);
    expect(commandsForDomain('cut')).toEqual(['split_clip', 'ripple_delete', 'ripple_trim', 'trim_clip', 'delete_clips', 'move_clip', 'duplicate_clip', 'add_clip', 'add_overlay', 'set_overlay', 'delete_overlays', 'split_overlay', 'duplicate_overlay']);
    expect(commandsForDomain('audio')).toEqual(['set_audio', 'add_music', 'set_music', 'delete_music', 'set_audio_fx', 'set_master']);
    expect(commandsForDomain('caption')).toEqual(['add_caption', 'edit_caption', 'delete_captions', 'set_caption_style', 'set_translations', 'set_caption_lang']);
    expect(commandsForDomain('motion')).toEqual(['set_transform', 'add_graphic', 'delete_graphics', 'set_graphic']);
    expect(commandsForDomain('color')).toEqual(['set_grade', 'set_look', 'set_video_fade']);
    expect(commandsForDomain('project')).toEqual(['set_marker', 'delete_markers', 'set_track', 'set_style', 'set_sequence']);
    expect(COMMAND_DOMAINS).toEqual(['cut', 'audio', 'caption', 'motion', 'color', 'project']);
    expect(COMMAND_DOMAINS.flatMap(commandsForDomain).sort()).toEqual([...OPS].sort());
    expect(OPS.filter((op) => COMMANDS[op].destructive)).toEqual(['ripple_delete', 'ripple_trim', 'trim_clip', 'delete_clips', 'delete_music', 'delete_captions', 'delete_graphics', 'delete_markers', 'delete_overlays']);
  });
  it.each(OPS)('%s: strict schema accepts its example, rejects an extra key, and the example applies', (op) => {
    const spec = COMMANDS[op];
    expect(spec.title.trim()).toBeTruthy();
    expect(/[가-힣]/.test(spec.title)).toBe(true);
    expect(spec.description).toMatch(/^[A-Z][^\n]*\.$/);
    expect(spec.schema.type).toBe('object');
    expect(spec.schema.additionalProperties).toBe(false);
    expect((spec.schema.properties as { op: unknown }).op).toEqual({ type: 'string', enum: [op] });
    const validate = ajv.compile(spec.schema);
    expect(spec.example.op).toBe(op);
    expect(validate(spec.example), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...spec.example, extra: 1 })).toBe(false);
    expect(validate({ ...spec.example, op: 'other' })).toBe(false);
    for (const key of spec.schema.required as string[]) {
      const { [key]: _gone, ...rest } = spec.example as Record<string, unknown>;
      expect(validate(rest), key).toBe(false);
      expect(err(run([rest])).code, key).toBe(key === 'op' ? 'unknown_op' : 'missing_key');
    }
    const applied = ok(run([spec.example]));
    expect(applied.summary).toHaveLength(1);
    expect(err(run([{ ...spec.example, extra: 1 }]))).toMatchObject({ index: 0, op, code: 'unknown_key', path: 'extra' });
  });
  it('commandListSchema limits a batch to the given ops', () => {
    const cut = commandListSchema(commandsForDomain('cut'));
    expect(cut.type).toBe('array');
    expect(cut.maxItems).toBe(MAX_COMMANDS);
    expect((cut.items as { anyOf: unknown[] }).anyOf).toHaveLength(13);
    const validate = ajv.compile(cut);
    expect(validate([COMMANDS.split_clip.example, COMMANDS.add_clip.example])).toBe(true);
    expect(validate([COMMANDS.set_audio.example])).toBe(false);
    expect(validate(Array.from({ length: 201 }, () => COMMANDS.split_clip.example))).toBe(false);
    expect(ajv.compile(commandListSchema(commandsForDomain('all')))(OPS.map((op) => COMMANDS[op].example))).toBe(true);
    expect(commandListSchema([])).toEqual({ type: 'array', maxItems: 0 });
    expect(JSON.stringify(commandListSchema(['set_audio', 'split_clip']))).toBe(JSON.stringify(commandListSchema(['split_clip', 'set_audio'])));
  });
  it('allRequired schemas make every key required and nullable; null optionals apply like omitted ones', () => {
    const all = commandListSchema(OPS, { allRequired: true });
    const validate = ajv.compile(all);
    for (const item of (all.items as { anyOf: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean }[] }).anyOf) {
      expect(item.required).toEqual(Object.keys(item.properties));
      expect(item.additionalProperties).toBe(false);
    }
    for (const op of OPS) {
      const spec = COMMANDS[op];
      const filled = Object.fromEntries(Object.keys(spec.schema.properties as object).map((k) => [k, (spec.example as Record<string, unknown>)[k] ?? null]));
      expect(validate([filled]), `${op} ${JSON.stringify(validate.errors)}`).toBe(true);
      expect(validate([spec.example]), op).toBe(Object.keys(filled).length === Object.keys(spec.example).length);
      if (op === 'set_sequence') continue; // null loudness_lufs means "off", not "omitted"
      expect(ok(run([filled])).project).toEqual(ok(run([spec.example])).project);
    }
  });
});

describe('applyCommands guarantees', () => {
  const batch: unknown[] = [
    { op: 'split_clip', at_ms: 2000 },
    { op: 'set_audio', clip_id: 'a', gain_db: 6 },
    { op: 'add_caption', start_ms: 100, end_ms: 400, text: ' 안녕 ' },
    { op: 'duplicate_clip', clip_id: 'b' },
    { op: 'set_marker', at_ms: 6000, label: 'outro' },
    { op: 'add_clip', asset_id: 'bb', in_ms: 0, out_ms: 500 },
    { op: 'ripple_delete', start_ms: 3100, end_ms: 3300 },
    { op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 1000, text: 'Hi' },
  ];
  it('an empty batch returns a version-1 project byte-identically, with or without the new fields', () => {
    const old: EditorProject = freeze({ version: 1, title: 'old', aspect: '9:16', muted: true, clips: [{ id: 'x', assetId: 'aa', inMs: 0, outMs: 900 }], captions: [{ id: 'y', clipId: 'x', startMs: 0, endMs: 900, text: 'hi' }] });
    for (const p of [old, P]) {
      expect(validateEditorProjectShape(p)).toBe(true);
      const r = ok(applyCommands(p, [], ctx));
      expect(JSON.stringify(r.project)).toBe(JSON.stringify(p));
      expect(r).toMatchObject({ created: [], summary: [] });
    }
    const untouched = ok(run([{ op: 'split_clip', at_ms: 400 }], old));
    expect(Object.keys(untouched.project)).toEqual(Object.keys(old));
    expect(untouched.project.clips.every((c) => Object.keys(c).join() === 'id,assetId,inMs,outMs')).toBe(true);
  });
  it('is deterministic, ids included, and never mutates frozen input', () => {
    const before = JSON.stringify(P);
    const one = ok(run(batch)), two = ok(applyCommands(structuredClone(P), structuredClone(batch), structuredClone(ctx)));
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
    expect(JSON.stringify(P)).toBe(before);
    expect(one.summary).toHaveLength(batch.length);
    expect(one.summary.every((s) => /[가-힣]/.test(s))).toBe(true);
    expect(one.created).toEqual([
      { index: 0, ids: ['a_c3000', 'cap1_c3000', 'g1_c3000'] },
      { index: 2, ids: ['caption_n2'] },
      { index: 3, ids: ['b_d3', 'cap3_d3', 'm2_d3'] },
      { index: 4, ids: ['marker_n4'] },
      { index: 5, ids: ['clip_n5'] },
      { index: 6, ids: ['b_c7300', 'cap3_c7300'] },
      { index: 7, ids: ['graphic_n7'] },
    ]);
    const ids = [...one.project.clips, ...one.project.captions, ...one.project.graphics!, ...one.project.markers!, ...one.project.music!].map((x) => x.id);
    expect(one.project.music).toEqual(P.music);
    expect(new Set(ids).size).toBe(ids.length);
    expect(one.project.captions.find((c) => c.id === 'caption_n2')!.text).toBe('안녕');
  });
  it('re-running a batch on its own result derives collision-free ids', () => {
    const first = ok(run([{ op: 'add_caption', start_ms: 100, end_ms: 200, text: 'x' }, { op: 'duplicate_clip', clip_id: 'c' }]));
    const second = ok(run([{ op: 'add_caption', start_ms: 300, end_ms: 400, text: 'y' }, { op: 'duplicate_clip', clip_id: 'c' }], first.project));
    expect(first.created).toEqual([{ index: 0, ids: ['caption_n0'] }, { index: 1, ids: ['c_d1'] }]);
    expect(second.created).toEqual([{ index: 0, ids: ['caption_n0_2'] }, { index: 1, ids: ['c_d1_2'] }]);
    const long = 'x'.repeat(96);
    const p: EditorProject = { ...base(), clips: [{ id: long, assetId: 'aa', inMs: 0, outMs: 1000 }], captions: [], graphics: [], markers: [] };
    const dup = ok(run([{ op: 'duplicate_clip', clip_id: long }, { op: 'split_clip', at_ms: 500 }], p));
    expect(dup.project.clips.map((c) => c.id.length)).toEqual([96, 96, 96]);
    expect(dup.project.clips[1]!.id.endsWith('_c500')).toBe(true);
  });
  it('is all-or-nothing: one bad command anywhere rejects the whole batch with its index', () => {
    for (let at = 0; at <= batch.length; at++) {
      const bad = [...batch.slice(0, at), { op: 'delete_clips', clip_ids: ['nope'] }, ...batch.slice(at)];
      const r = run(bad);
      expect(r.ok).toBe(false);
      expect(err(r)).toMatchObject({ index: at, op: 'delete_clips', code: 'unknown_clip', path: 'clip_ids[0]' });
      expect(Object.keys(r)).toEqual(['ok', 'error']);
    }
    expect(JSON.stringify(P)).toBe(JSON.stringify(base()));
  });
  it('later commands see the result of earlier ones', () => {
    const r = ok(run([{ op: 'split_clip', at_ms: 2000 }, { op: 'delete_clips', clip_ids: ['a_c3000'] }, { op: 'move_clip', clip_id: 'c', to_index: 0 }]));
    expect(clips(r.project)).toEqual([['c', 1000, 3000], ['a', 1000, 3000], ['b', 7000, 9000]]);
    expect(err(run([{ op: 'delete_clips', clip_ids: ['a'] }, { op: 'set_audio', clip_id: 'a', muted: true }]))).toMatchObject({ index: 1, code: 'unknown_clip', hint: 'clip_id must be one of: b, c' });
  });
  it('accepts exactly 200 commands', () => {
    const many = Array.from({ length: MAX_COMMANDS }, (_, i) => ({ op: 'set_sequence', title: `t${i}` }));
    expect(ok(run(many)).project.title).toBe('t199');
  });
});

describe('each command', () => {
  const one = (c: EditorCommand, p: EditorProject = P) => ok(run([c], p)).project;
  it('split_clip divides overlays, moves markers and splits fades between head and tail', () => {
    const p = one({ op: 'split_clip', at_ms: 2000 });
    expect(p.clips.slice(0, 2)).toEqual([
      { id: 'a', assetId: 'aa', inMs: 1000, outMs: 3000, framing: { zoom: 1.5, x: 0.5, y: 0.5 }, audio: { gainDb: -3, fadeInMs: 500 } },
      { id: 'a_c3000', assetId: 'aa', inMs: 3000, outMs: 4000, framing: { zoom: 1.5, x: 0.5, y: 0.5 }, audio: { gainDb: -3, fadeOutMs: 400 } },
    ]);
    expect(caps(p)).toEqual([['cap1', 'a', 500, 2000], ['cap1_c3000', 'a_c3000', 2000, 2500], ['cap2', 'a_c3000', 2600, 3000], ['cap3', 'b', 3000, 3400]]);
    expect(durationOf(p)).toBe(7000);
    expect(marks(one({ op: 'split_clip', at_ms: 1000 }))).toEqual([['m1', 'a_c2000', 1000, 'one'], ['m2', 'b', 4000, 'two']]);
  });
  it('ripple_delete closes the gap and follows the range-cut id rule', () => {
    const p = one({ op: 'ripple_delete', start_ms: 500, end_ms: 1500 });
    expect(durationOf(p)).toBe(6000);
    expect(clips(p)).toEqual([['a', 1000, 1500], ['a_c2500', 2500, 4000], ['b', 7000, 9000], ['c', 1000, 3000]]);
    expect(p.clips[0]!.audio).toEqual({ gainDb: -3, fadeInMs: 500 });
    expect(p.clips[1]!.audio).toEqual({ gainDb: -3, fadeOutMs: 400 });
    expect(marks(p)).toEqual([['m2', 'b', 3000, 'two']]);
  });
  it('ripple_trim removes clip start..at or at..clip end of the clip under the point', () => {
    const q = one({ op: 'ripple_trim', edge: 'start', at_ms: 3500 });
    expect(clips(q)).toEqual([['a', 1000, 4000], ['b', 7500, 9000], ['c', 1000, 3000]]);
    expect(caps(q).some((c) => c[0] === 'cap3')).toBe(false);
    expect(marks(q)).toEqual([['m1', 'a', 1000, 'one'], ['m2', 'b', 3500, 'two']]);
    const w = one({ op: 'ripple_trim', edge: 'end', at_ms: 3500 });
    expect(clips(w)).toEqual([['a', 1000, 4000], ['b', 7000, 7500], ['c', 1000, 3000]]);
    expect(marks(w)).toEqual([['m1', 'a', 1000, 'one']]);
    expect(one({ op: 'ripple_trim', edge: 'end', at_ms: 1500 }).clips[0]!.audio).toEqual({ gainDb: -3, fadeInMs: 500, fadeOutMs: 400 });
  });
  it('trim_clip sets source in/out, may lengthen up to the media length, crops what is attached', () => {
    const p = one({ op: 'trim_clip', clip_id: 'a', in_ms: 2500, out_ms: 10_000 });
    expect(clips(p)[0]).toEqual(['a', 2500, 10_000]);
    expect(caps(p).slice(0, 2)).toEqual([['cap1', 'a', 0, 1000], ['cap2', 'a', 1100, 1500]]);
    expect(marks(p)).toEqual([['m2', 'b', 8500, 'two']]);
    const same = ok(run([{ op: 'trim_clip', clip_id: 'a', in_ms: 1000, out_ms: 4000 }]));
    expect(same.project).toBe(P);
    expect(same.summary).toEqual(['클립 길이 변경 없음']);
    expect(clips(ok(run([{ op: 'trim_clip', clip_id: 'a', in_ms: 1500, out_ms: 3000 }], P, { assets: {} })).project)[0]).toEqual(['a', 1500, 3000]);
  });
  it('delete_clips removes clips with everything attached; move_clip reorders', () => {
    const p = one({ op: 'delete_clips', clip_ids: ['c', 'a'] });
    expect(clips(p)).toEqual([['b', 7000, 9000]]);
    expect(p.captions.map((c) => c.id)).toEqual(['cap3']);
    expect(p.graphics).toEqual([]);
    expect(marks(p)).toEqual([['m2', 'b', 1000, 'two']]);
    const empty = one({ op: 'delete_clips', clip_ids: ['a', 'b', 'c'] });
    expect(empty.clips).toEqual([]);
    expect('markers' in empty).toBe(false);
    const moved = one({ op: 'move_clip', clip_id: 'a', to_index: 2 });
    expect(moved.clips.map((c) => c.id)).toEqual(['b', 'c', 'a']);
    expect(marks(moved)).toEqual([['m2', 'b', 1000, 'two'], ['m1', 'a', 5000, 'one']]);
    expect(one({ op: 'move_clip', clip_id: 'a', to_index: 0 })).toBe(P);
  });
  it('duplicate_clip inserts a full copy right after the clip', () => {
    const p = one({ op: 'duplicate_clip', clip_id: 'a' });
    expect(p.clips.map((c) => c.id)).toEqual(['a', 'a_d0', 'b', 'c']);
    expect(p.clips[1]).toEqual({ ...P.clips[0], id: 'a_d0' });
    expect(p.captions.map((c) => [c.id, c.clipId])).toEqual([['cap1', 'a'], ['cap1_d0', 'a_d0'], ['cap2', 'a'], ['cap2_d0', 'a_d0'], ['cap3', 'b']]);
    expect(sequenceGraphics(p).map((g) => [g.id, g.seqStartMs])).toEqual([['g1', 200], ['g1_d0', 3200]]);
    expect(marks(p)).toEqual([['m1', 'a', 1000, 'one'], ['m1_d0', 'a_d0', 4000, 'one'], ['m2', 'b', 7000, 'two']]);
  });
  it('add_clip appends the whole asset by default or inserts a sub-range', () => {
    expect(one({ op: 'add_clip', asset_id: 'bb' }).clips.at(-1)).toEqual({ id: 'clip_n0', assetId: 'bb', inMs: 0, outMs: 9000 });
    expect(one({ op: 'add_clip', asset_id: 'aa', in_ms: 100, out_ms: 600, index: 0 }).clips[0]).toEqual({ id: 'clip_n0', assetId: 'aa', inMs: 100, outMs: 600 });
    expect(one({ op: 'add_clip', asset_id: 'aa', in_ms: 9000 }).clips.at(-1)).toMatchObject({ inMs: 9000, outMs: 10_000 });
    expect(one({ op: 'add_clip', asset_id: 'aa', index: 3 }).clips).toHaveLength(4);
  });
  it('set_transform sets framing and zoom 1 clears it', () => {
    expect(one({ op: 'set_transform', clip_id: 'b', zoom: 2.5, x: 0, y: 1 }).clips[1]!.framing).toEqual({ zoom: 2.5, x: 0, y: 1 });
    const cleared = one({ op: 'set_transform', clip_id: 'a', zoom: 1, x: 0.2, y: 0.2 }).clips[0]!;
    expect('framing' in cleared).toBe(false);
    expect(cleared.audio).toEqual(P.clips[0]!.audio);
  });
  it('set_audio merges onto existing audio and omits defaults', () => {
    expect(one({ op: 'set_audio', clip_id: 'a', muted: true }).clips[0]!.audio).toEqual({ gainDb: -3, muted: true, fadeInMs: 500, fadeOutMs: 400 });
    expect(one({ op: 'set_audio', clip_id: 'a', gain_db: 0, fade_in_ms: 0 }).clips[0]!.audio).toEqual({ fadeOutMs: 400 });
    expect('audio' in one({ op: 'set_audio', clip_id: 'a', gain_db: 0, fade_in_ms: 0, fade_out_ms: 0 }).clips[0]!).toBe(false);
    expect(one({ op: 'set_audio', clip_id: 'b', gain_db: 12, fade_in_ms: 1000, fade_out_ms: 1000 }).clips[1]!.audio).toEqual({ gainDb: 12, fadeInMs: 1000, fadeOutMs: 1000 });
    expect('audio' in one({ op: 'set_audio', clip_id: 'b', muted: false }).clips[1]!).toBe(false);
    expect(one({ op: 'set_audio', clip_id: 'a', muted: true }).clips[0]!.framing).toEqual(P.clips[0]!.framing);
  });
  it('add_caption / edit_caption / delete_captions work on sequence time inside one clip', () => {
    const added = one({ op: 'add_caption', start_ms: 3400, end_ms: 5000, text: 'line one\nline two' });
    expect(added.captions.at(-1)).toEqual({ id: 'caption_n0', clipId: 'b', startMs: 7400, endMs: 9000, text: 'line one\nline two' });
    expect(one({ op: 'edit_caption', caption_id: 'cap1', text: '고침' }).captions[0]).toEqual({ ...P.captions[0], text: '고침' });
    expect(caps(one({ op: 'edit_caption', caption_id: 'cap1', end_ms: 2600 }))[0]).toEqual(['cap1', 'a', 500, 2600]);
    expect(caps(one({ op: 'edit_caption', caption_id: 'cap1', start_ms: 0, end_ms: 100 }))[0]).toEqual(['cap1', 'a', 0, 100]);
    const moved = one({ op: 'edit_caption', caption_id: 'cap1', start_ms: 5200, end_ms: 5700, text: 'moved' });
    expect(moved.captions[0]).toEqual({ id: 'cap1', clipId: 'c', startMs: 1200, endMs: 1700, text: 'moved' });
    expect(one({ op: 'delete_captions', caption_ids: ['cap3', 'cap1'] }).captions.map((c) => c.id)).toEqual(['cap2']);
  });
  it('add_graphic / delete_graphics', () => {
    const p = one({ op: 'add_graphic', kind: 'callout', start_ms: 5000, end_ms: 6000, text: ' 여기 ' });
    expect(p.graphics!.at(-1)).toEqual({ id: 'graphic_n0', clipId: 'c', kind: 'callout', text: '여기', startMs: 1000, endMs: 2000 });
    expect(one({ op: 'add_graphic', kind: 'title', start_ms: 300, end_ms: 900, text: 'other kind may overlap' }).graphics).toHaveLength(2);
    const { graphics: _g, ...bare } = base();
    expect(one({ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 500, text: 'T' }, bare).graphics).toHaveLength(1);
    expect(one({ op: 'delete_graphics', graphic_ids: ['g1'] }).graphics).toEqual([]);
  });
  it('add_graphic passes an optional style through to the graphic; new kinds are accepted', () => {
    const styled = one({ op: 'add_graphic', kind: 'hook', start_ms: 5000, end_ms: 6000, text: '훅', style: 'bold' });
    expect(styled.graphics!.at(-1)).toEqual({ id: 'graphic_n0', clipId: 'c', kind: 'hook', text: '훅', startMs: 1000, endMs: 2000, style: 'bold' });
    expect(Object.keys(one({ op: 'add_graphic', kind: 'cta', start_ms: 5000, end_ms: 6000, text: '구독' }).graphics!.at(-1)!)).not.toContain('style');
    expect(ok(run([{ op: 'add_graphic', kind: 'quote', start_ms: 5000, end_ms: 6000, text: 'q', style: null }])).project.graphics!.at(-1)).not.toHaveProperty('style');
    expect(ok(run([{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 100, text: 'x', style: 'box' }])).summary).toEqual(['0초에 그래픽 추가 (title · box)']);
  });
  it('set_audio clean sets, keeps and removes voice clean-up', () => {
    const light = one({ op: 'set_audio', clip_id: 'b', clean: 'light' });
    expect(light.clips[1]!.audio).toEqual({ clean: 'light' });
    const strong = one({ op: 'set_audio', clip_id: 'a', clean: 'strong' });
    expect(strong.clips[0]!.audio).toEqual({ gainDb: -3, fadeInMs: 500, fadeOutMs: 400, clean: 'strong' });
    expect(one({ op: 'set_audio', clip_id: 'a', gain_db: 0 }, strong).clips[0]!.audio).toEqual({ fadeInMs: 500, fadeOutMs: 400, clean: 'strong' });
    expect(one({ op: 'set_audio', clip_id: 'b', clean: 'off' }, light).clips[1]).not.toHaveProperty('audio');
    expect(ok(run([{ op: 'set_audio', clip_id: 'b', clean: 'off' }])).summary).toEqual(['오디오: 음성 정리 끔']);
    // clean-up follows the clip through a split and a range cut
    const cut = ok(run([{ op: 'split_clip', at_ms: 1000 }, { op: 'ripple_delete', start_ms: 1500, end_ms: 1700 }], strong)).project;
    expect(cut.clips.slice(0, 3).map((c) => c.audio?.clean)).toEqual(['strong', 'strong', 'strong']);
  });
  it('set_marker creates, moves and relabels; delete_markers omits the key when none are left', () => {
    const made = one({ op: 'set_marker', at_ms: 6999, label: '  끝  ' });
    expect(made.markers!.at(-1)).toEqual({ id: 'marker_n0', clipId: 'c', atMs: 2999, label: '끝' });
    expect(marks(one({ op: 'set_marker', at_ms: 0, label: '', marker_id: 'm2' }))).toEqual([['m2', 'a', 0, ''], ['m1', 'a', 1000, 'one']]);
    const { markers: _m, ...bare } = base();
    expect(one({ op: 'set_marker', at_ms: 3000, label: 'first' }, bare).markers).toEqual([{ id: 'marker_n0', clipId: 'b', atMs: 7000, label: 'first' }]);
    expect(one({ op: 'delete_markers', marker_ids: ['m1'] }).markers!.map((m) => m.id)).toEqual(['m2']);
    expect('markers' in one({ op: 'delete_markers', marker_ids: ['m1', 'm2'] })).toBe(false);
  });
  it('stage-4 commands change only their own field and are one undo step each', () => {
    const batch = [
      { op: 'set_audio_fx', clip_id: 'b', preset: 'voice-room' }, { op: 'set_master', limiter_db: -1 }, { op: 'set_grade', clip_id: 'b', exposure: 0.5 }, { op: 'set_look', clip_id: 'b', look: 'punch' },
      { op: 'set_video_fade', clip_id: 'b', fade_out_ms: 300 }, { op: 'add_overlay', asset_id: 'aa', lane: 3, start_ms: 1000, out_ms: 500 }, { op: 'set_overlay', overlay_id: 'ov1', opacity: 0.5 },
      { op: 'set_caption_style', preset: 'documentary' }, { op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap3', text: 'Head of b' }] }, { op: 'set_caption_lang', lang: 'en' },
      { op: 'set_style', density: 'rich' },
    ];
    const r = ok(run(batch));
    expect(r.summary).toHaveLength(batch.length);
    expect(r.created).toEqual([{ index: 5, ids: ['overlay_n5'] }]);
    expect(r.project.clips[0]).toEqual(P.clips[0]);
    expect(r.project.clips[2]).toEqual(P.clips[2]);
    expect(Object.keys(r.project.clips[1]!)).toEqual(['id', 'assetId', 'inMs', 'outMs', 'audio', 'grade', 'look', 'videoFade']);
    expect([r.project.captions, r.project.graphics, r.project.markers, r.project.music]).toEqual([P.captions, P.graphics, P.markers, P.music]);
    expect(Object.keys(r.project)).toEqual([...Object.keys(P), 'master', 'captionStyle', 'translations', 'captionLang', 'style']);
    expect(JSON.stringify(ok(run(batch)).project)).toBe(JSON.stringify(r.project));
    const undone = ok(run([{ op: 'delete_overlays', overlay_ids: ['overlay_n5'] }, { op: 'set_overlay', overlay_id: 'ov1', opacity: 1 }], r.project));
    expect(undone.project.overlays).toEqual(P.overlays);
  });
  it('set_sequence patches title, aspect, mute and loudness; null loudness removes it', () => {
    const p = one({ op: 'set_sequence', title: '  새 제목 ', aspect: '9:16', muted: true, loudness_lufs: -16 });
    expect(p).toMatchObject({ title: '새 제목', aspect: '9:16', muted: true, loudness: { targetLufs: -16 } });
    expect(one({ op: 'set_sequence', loudness_lufs: -23 }, p).loudness).toEqual({ targetLufs: -23 });
    expect(Object.keys(one({ op: 'set_sequence', loudness_lufs: -23 }, p))).toEqual(Object.keys(p));
    const off = one({ op: 'set_sequence', loudness_lufs: null }, p);
    expect('loudness' in off).toBe(false);
    expect(off.title).toBe('새 제목');
    expect(one({ op: 'set_sequence', muted: true }, p).loudness).toEqual({ targetLufs: -16 });
    expect(JSON.stringify(one({ op: 'set_sequence', loudness_lufs: null }))).toBe(JSON.stringify(P));
  });
});

describe('errors: every code, with index, path and a fixing hint', () => {
  const many = (n: number, extra: Partial<EditorProject> = {}): EditorProject => ({
    ...base(), clips: Array.from({ length: n }, (_, i) => ({ id: `k${i}`, assetId: 'aa', inMs: 0, outMs: 100 })), captions: [], graphics: [], markers: [], ...extra,
  });
  const full = { ...base(), graphics: Array.from({ length: 32 }, (_, i) => ({ id: `g${i}`, clipId: 'b', kind: 'callout' as const, text: 'x', startMs: 7000 + i * 50, endMs: 7050 + i * 50 })) };
  const marked = { ...base(), markers: Array.from({ length: 200 }, (_, i) => ({ id: `k${i}`, clipId: 'a', atMs: 1000 + i, label: '' })) };
  const only = (allow: CommandOp[]): CommandContext => ({ ...ctx, allow });
  type Case = [code: string, path: string, commands: unknown, project?: EditorProject, context?: CommandContext];
  const cases: Case[] = [
    ['not_array', '', { op: 'split_clip', at_ms: 1 }],
    ['too_many_commands', '', Array.from({ length: 201 }, () => ({ op: 'split_clip', at_ms: 2000 }))],
    ['invalid_project', '', [], { ...base(), title: '' }],
    ['invalid_project', '', [], { ...base(), markers: [{ id: 'm', clipId: 'gone', atMs: 0, label: '' }] }],
    ['not_object', '', [null]],
    ['not_object', '', ['split_clip']],
    ['not_object', '', [[{ op: 'split_clip', at_ms: 2000 }]]],
    ['unknown_op', 'op', [{ op: 'explode' }]],
    ['unknown_op', 'op', [{ at_ms: 2000 }]],
    ['unknown_op', 'op', [{ op: 'toString' }]],
    ['op_not_allowed', 'op', [{ op: 'split_clip', at_ms: 2000 }], P, only(['set_audio'])],
    ['op_not_allowed', 'op', [{ op: 'set_sequence', title: 'x' }], P, only(commandsForDomain('cut'))],
    ['unknown_key', 'clip', [{ op: 'split_clip', at_ms: 2000, clip: 'a' }]],
    ['unknown_key', '__proto__', [JSON.parse('{"op":"split_clip","at_ms":2000,"__proto__":{}}')]],
    ['missing_key', 'at_ms', [{ op: 'split_clip' }]],
    ['missing_key', 'at_ms', [{ op: 'split_clip', at_ms: null }]],
    ['missing_key', 'text', [{ op: 'add_caption', start_ms: 0, end_ms: 100 }]],
    ['wrong_type', 'at_ms', [{ op: 'split_clip', at_ms: '2000' }]],
    ['wrong_type', 'at_ms', [{ op: 'split_clip', at_ms: 2000.5 }]],
    ['wrong_type', 'at_ms', [{ op: 'split_clip', at_ms: NaN }]],
    ['wrong_type', 'clip_id', [{ op: 'duplicate_clip', clip_id: 7 }]],
    ['wrong_type', 'clip_id', [{ op: 'duplicate_clip', clip_id: 'has space' }]],
    ['wrong_type', 'clip_ids', [{ op: 'delete_clips', clip_ids: 'a' }]],
    ['wrong_type', 'clip_ids[1]', [{ op: 'delete_clips', clip_ids: ['a', 5] }]],
    ['wrong_type', 'muted', [{ op: 'set_audio', clip_id: 'a', muted: 'yes' }]],
    ['wrong_type', 'text', [{ op: 'add_caption', start_ms: 0, end_ms: 100, text: 5 }]],
    ['wrong_type', 'zoom', [{ op: 'set_transform', clip_id: 'a', zoom: '2', x: 0, y: 0 }]],
    ['out_of_range', 'at_ms', [{ op: 'split_clip', at_ms: -1 }]],
    ['out_of_range', 'zoom', [{ op: 'set_transform', clip_id: 'a', zoom: 2.6, x: 0, y: 0 }]],
    ['out_of_range', 'x', [{ op: 'set_transform', clip_id: 'a', zoom: 2, x: 1.1, y: 0 }]],
    ['out_of_range', 'gain_db', [{ op: 'set_audio', clip_id: 'a', gain_db: 12.5 }]],
    ['out_of_range', 'gain_db', [{ op: 'set_audio', clip_id: 'a', gain_db: 0.3 }]],
    ['out_of_range', 'fade_in_ms', [{ op: 'set_audio', clip_id: 'a', fade_in_ms: 10_001 }]],
    ['out_of_range', 'edge', [{ op: 'ripple_trim', edge: 'middle', at_ms: 100 }]],
    ['out_of_range', 'kind', [{ op: 'add_graphic', kind: 'banner', start_ms: 0, end_ms: 100, text: 'x' }]],
    ['out_of_range', 'aspect', [{ op: 'set_sequence', aspect: '4:3' }]],
    ['out_of_range', 'loudness_lufs', [{ op: 'set_sequence', loudness_lufs: -15 }]],
    ['out_of_range', 'to_index', [{ op: 'move_clip', clip_id: 'a', to_index: 3 }]],
    ['out_of_range', 'index', [{ op: 'add_clip', asset_id: 'aa', index: 4 }]],
    ['out_of_range', 'clip_ids', [{ op: 'delete_clips', clip_ids: [] }]],
    ['invalid_text', 'text', [{ op: 'add_caption', start_ms: 0, end_ms: 100, text: '   ' }]],
    ['invalid_text', 'text', [{ op: 'add_caption', start_ms: 0, end_ms: 100, text: 'x'.repeat(2001) }]],
    ['invalid_text', 'text', [{ op: 'add_caption', start_ms: 0, end_ms: 100, text: 'a\u202eb' }]],
    ['invalid_text', 'text', [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 100, text: 'two\nlines' }]],
    ['invalid_text', 'text', [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 100, text: 'x'.repeat(61) }]],
    ['invalid_text', 'label', [{ op: 'set_marker', at_ms: 0, label: 'x'.repeat(81) }]],
    ['invalid_text', 'title', [{ op: 'set_sequence', title: ' ' }]],
    ['invalid_text', 'title', [{ op: 'set_sequence', title: 'x'.repeat(161) }]],
    ['duplicate_id', 'clip_ids[1]', [{ op: 'delete_clips', clip_ids: ['a', 'a'] }]],
    ['empty_patch', '', [{ op: 'set_audio', clip_id: 'a' }]],
    ['empty_patch', '', [{ op: 'set_audio', clip_id: 'a', gain_db: null, muted: null }]],
    ['empty_patch', '', [{ op: 'edit_caption', caption_id: 'cap1' }]],
    ['empty_patch', '', [{ op: 'set_sequence' }]],
    ['unknown_clip', 'clip_id', [{ op: 'trim_clip', clip_id: 'z', in_ms: 0, out_ms: 100 }]],
    ['unknown_clip', 'clip_ids[1]', [{ op: 'delete_clips', clip_ids: ['a', 'z'] }]],
    ['unknown_clip', 'clip_id', [{ op: 'move_clip', clip_id: 'z', to_index: 0 }]],
    ['unknown_clip', 'clip_id', [{ op: 'duplicate_clip', clip_id: 'cap1' }]],
    ['unknown_clip', 'clip_id', [{ op: 'set_transform', clip_id: 'z', zoom: 2, x: 0, y: 0 }]],
    ['unknown_clip', 'clip_id', [{ op: 'set_audio', clip_id: 'z', muted: true }]],
    ['unknown_caption', 'caption_id', [{ op: 'edit_caption', caption_id: 'a', text: 'x' }]],
    ['unknown_caption', 'caption_ids[0]', [{ op: 'delete_captions', caption_ids: ['g1'] }]],
    ['unknown_graphic', 'graphic_ids[0]', [{ op: 'delete_graphics', graphic_ids: ['cap1'] }]],
    ['unknown_marker', 'marker_id', [{ op: 'set_marker', at_ms: 0, label: 'x', marker_id: 'zz' }]],
    ['unknown_marker', 'marker_ids[1]', [{ op: 'delete_markers', marker_ids: ['m1', 'zz'] }]],
    ['unknown_asset', 'asset_id', [{ op: 'add_clip', asset_id: 'zz' }]],
    ['unknown_asset', 'asset_id', [{ op: 'add_clip', asset_id: 'hasOwnProperty' }]],
    ['unknown_asset', 'clip_id', [{ op: 'trim_clip', clip_id: 'a', in_ms: 500, out_ms: 4000 }], P, { assets: {} }],
    ['invalid_range', 'end_ms', [{ op: 'ripple_delete', start_ms: 2000, end_ms: 2000 }]],
    ['invalid_range', 'out_ms', [{ op: 'trim_clip', clip_id: 'a', in_ms: 3000, out_ms: 2000 }]],
    ['invalid_range', 'out_ms', [{ op: 'add_clip', asset_id: 'aa', in_ms: 500, out_ms: 500 }]],
    ['invalid_range', 'in_ms', [{ op: 'add_clip', asset_id: 'bb', in_ms: 9000 }]],
    ['invalid_range', 'end_ms', [{ op: 'add_caption', start_ms: 300, end_ms: 100, text: 'x' }]],
    ['invalid_range', 'end_ms', [{ op: 'edit_caption', caption_id: 'cap1', end_ms: 400 }]],
    ['outside_timeline', 'at_ms', [{ op: 'split_clip', at_ms: 7000 }]],
    ['outside_timeline', 'at_ms', [{ op: 'split_clip', at_ms: 10 }], { ...base(), clips: [], captions: [], graphics: [], markers: [] }],
    ['outside_timeline', 'end_ms', [{ op: 'ripple_delete', start_ms: 6000, end_ms: 7001 }]],
    ['outside_timeline', 'at_ms', [{ op: 'ripple_trim', edge: 'end', at_ms: 7000 }]],
    ['outside_timeline', 'end_ms', [{ op: 'add_caption', start_ms: 6900, end_ms: 7100, text: 'x' }]],
    ['outside_timeline', 'at_ms', [{ op: 'set_marker', at_ms: 7000, label: 'end' }]],
    ['whole_timeline', 'end_ms', [{ op: 'ripple_delete', start_ms: 0, end_ms: 7000 }]],
    ['too_close_to_edge', 'at_ms', [{ op: 'split_clip', at_ms: 3000 }]],
    ['too_close_to_edge', 'at_ms', [{ op: 'split_clip', at_ms: 3033 }]],
    ['too_close_to_edge', 'at_ms', [{ op: 'split_clip', at_ms: 4967 }]],
    ['too_close_to_edge', 'at_ms', [{ op: 'split_clip', at_ms: 0 }]],
    ['nothing_to_trim', 'at_ms', [{ op: 'ripple_trim', edge: 'start', at_ms: 3000 }]],
    ['nothing_to_trim', 'at_ms', [{ op: 'ripple_trim', edge: 'end', at_ms: 0 }]],
    ['outside_source', 'out_ms', [{ op: 'trim_clip', clip_id: 'a', in_ms: 0, out_ms: 10_001 }]],
    ['outside_source', 'out_ms', [{ op: 'add_clip', asset_id: 'bb', out_ms: 9001 }]],
    ['too_short', 'out_ms', [{ op: 'trim_clip', clip_id: 'a', in_ms: 1000, out_ms: 1033 }]],
    ['too_short', 'out_ms', [{ op: 'add_clip', asset_id: 'aa', in_ms: 0, out_ms: 33 }]],
    ['too_short', 'end_ms', [{ op: 'add_caption', start_ms: 100, end_ms: 133, text: 'x' }]],
    ['crosses_clips', 'end_ms', [{ op: 'add_caption', start_ms: 3400, end_ms: 5001, text: 'x' }]],
    ['crosses_clips', 'end_ms', [{ op: 'add_graphic', kind: 'title', start_ms: 2950, end_ms: 3100, text: 'x' }]],
    ['crosses_clips', 'end_ms', [{ op: 'edit_caption', caption_id: 'cap3', end_ms: 5200 }]],
    ['overlap', 'start_ms', [{ op: 'add_caption', start_ms: 400, end_ms: 600, text: 'x' }]],
    ['overlap', 'start_ms', [{ op: 'edit_caption', caption_id: 'cap2', start_ms: 2400 }]],
    ['overlap', 'start_ms', [{ op: 'add_graphic', kind: 'lower-third', start_ms: 0, end_ms: 300, text: 'x' }]],
    ['invalid_fades', 'fade_out_ms', [{ op: 'set_audio', clip_id: 'a', fade_out_ms: 2501 }]],
    ['invalid_fades', 'fade_in_ms', [{ op: 'set_audio', clip_id: 'b', fade_in_ms: 2001 }]],
    ['invalid_fades', 'fade_out_ms', [{ op: 'set_music', music_id: 'mu1', fade_in_ms: 2000, fade_out_ms: 1001 }]],
    ['invalid_fades', 'fade_in_ms', [{ op: 'set_music', music_id: 'mu1', out_ms: 400, fade_in_ms: 401 }]],
    ['unknown_music', 'music_id', [{ op: 'set_music', music_id: 'nope', duck: true }]],
    ['unknown_music', 'music_ids[1]', [{ op: 'delete_music', music_ids: ['mu1', 'a'] }]],
    ['unknown_asset', 'asset_id', [{ op: 'add_music', asset_id: 'zz', start_ms: 4000 }]],
    ['unknown_asset', 'music_id', [{ op: 'set_music', music_id: 'mu1', out_ms: 3001 }], P, { assets: {} }],
    ['outside_source', 'out_ms', [{ op: 'add_music', asset_id: 'bb', start_ms: 4000, out_ms: 9001 }]],
    ['outside_source', 'out_ms', [{ op: 'set_music', music_id: 'mu1', out_ms: 9001 }]],
    ['invalid_range', 'in_ms', [{ op: 'add_music', asset_id: 'bb', start_ms: 4000, in_ms: 9000 }]],
    ['invalid_range', 'out_ms', [{ op: 'set_music', music_id: 'mu1', in_ms: 500, out_ms: 500 }]],
    ['too_short', 'out_ms', [{ op: 'add_music', asset_id: 'bb', start_ms: 4000, in_ms: 0, out_ms: 33 }]],
    ['too_short', 'in_ms', [{ op: 'set_music', music_id: 'mu1', in_ms: 2990 }]],
    ['outside_timeline', 'start_ms', [{ op: 'add_music', asset_id: 'bb', start_ms: 7000, out_ms: 100 }]],
    ['outside_timeline', 'start_ms', [{ op: 'set_music', music_id: 'mu1', start_ms: 7000 }]],
    ['outside_timeline', 'start_ms', [{ op: 'add_music', asset_id: 'bb', start_ms: 0 }], { ...base(), clips: [], captions: [], graphics: [], markers: [], music: [] }],
    ['overlap', 'start_ms', [{ op: 'add_music', asset_id: 'bb', start_ms: 3999, out_ms: 100 }]],
    ['overlap', 'start_ms', [{ op: 'add_music', asset_id: 'bb', start_ms: 0, out_ms: 1001 }]],
    ['overlap', 'start_ms', [{ op: 'set_music', music_id: 'mu1', start_ms: 1001 }], { ...base(), music: [...base().music!, { id: 'mu2', assetId: 'aa', startMs: 4000, inMs: 0, outMs: 1000 }] }],
    ['out_of_range', 'gain_db', [{ op: 'add_music', asset_id: 'bb', start_ms: 4000, gain_db: -3.2 }]],
    ['out_of_range', 'start_ms', [{ op: 'add_music', asset_id: 'bb', start_ms: 86_400_001 }]],
    ['out_of_range', 'clean', [{ op: 'set_audio', clip_id: 'a', clean: 'max' }]],
    ['out_of_range', 'style', [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 100, text: 'x', style: 'Bold!' }]],
    ['wrong_type', 'style', [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 100, text: 'x', style: 3 }]],
    ['wrong_type', 'duck', [{ op: 'set_music', music_id: 'mu1', duck: 'yes' }]],
    ['duplicate_id', 'music_ids[1]', [{ op: 'delete_music', music_ids: ['mu1', 'mu1'] }]],
    ['empty_patch', '', [{ op: 'set_music', music_id: 'mu1' }]],
    ['invalid_style', 'style', [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 100, text: 'x', style: 'neon' }]],
    ['limit', '', [{ op: 'add_music', asset_id: 'bb', start_ms: 6000, out_ms: 100 }], { ...base(), music: Array.from({ length: 32 }, (_, i) => ({ id: `mu${i}`, assetId: 'bb', startMs: i * 100, inMs: 0, outMs: 100 })) }],
    ['limit', '', [{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 100, text: 'x' }], full],
    ['limit', '', [{ op: 'set_marker', at_ms: 0, label: 'x' }], marked],
    ['invalid_result', '', [{ op: 'split_clip', at_ms: 50 }], many(500)],
    ['track_locked', 'op', [{ op: 'split_clip', at_ms: 2000 }], { ...base(), tracks: { V1: { locked: true } } }],
    ['invalid_result', '', [{ op: 'ripple_delete', start_ms: 40, end_ms: 60 }], many(500)],
    ['invalid_result', '', [{ op: 'duplicate_clip', clip_id: 'k0' }], many(500)],
    ['invalid_result', '', [{ op: 'add_clip', asset_id: 'aa' }], many(500)],
    // Stage 4: overlays, fx, colour, caption style, translations, style profile.
    ['unknown_overlay', 'overlay_id', [{ op: 'set_overlay', overlay_id: 'nope', x: 0.5 }]],
    ['unknown_overlay', 'overlay_ids[0]', [{ op: 'delete_overlays', overlay_ids: ['mu1'] }]],
    ['conflicting_fields', 'clear[0]', [{ op: 'set_audio_fx', clip_id: 'a', hpf_hz: 80, clear: ['hpf_hz'] }]],
    ['conflicting_fields', 'comp_ratio', [{ op: 'set_audio_fx', clip_id: 'a', comp: false, comp_ratio: 3 }]],
    ['conflicting_fields', 'clear[1]', [{ op: 'set_caption_style', stroke: 2, clear: ['font', 'stroke'] }]],
    ['conflicting_fields', 'clear[0]', [{ op: 'set_style', density: 'rich', clear: ['density'] }]],
    ['conflicting_fields', 'clear[0]', [{ op: 'set_master', width_pct: 50, clear: ['width_pct'] }]],
    ['overlap', 'start_ms', [{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 300 }]],
    ['outside_timeline', 'start_ms', [{ op: 'add_overlay', asset_id: 'bb', lane: 3, start_ms: 7000 }]],
    ['unknown_asset', 'asset_id', [{ op: 'add_overlay', asset_id: 'zz', lane: 3, start_ms: 0 }]],
    ['unknown_asset', 'overlay_id', [{ op: 'set_overlay', overlay_id: 'ov1', out_ms: 500 }], P, { assets: {} }],
    ['invalid_fades', 'fade_in_ms', [{ op: 'set_overlay', overlay_id: 'ov1', fade_in_ms: 401 }]],
    ['invalid_fades', 'fade_out_ms', [{ op: 'set_video_fade', clip_id: 'b', fade_in_ms: 1500, fade_out_ms: 501 }]],
    ['out_of_range', 'look', [{ op: 'set_look', clip_id: 'a', look: 'sepia' }]],
    ['out_of_range', 'exposure', [{ op: 'set_grade', clip_id: 'a', exposure: 2.5 }]],
    ['out_of_range', 'color', [{ op: 'set_caption_style', color: '#12345' }]],
    ['wrong_type', 'clear', [{ op: 'set_master', clear: 'limiter_db' }]],
    ['wrong_type', 'clear[0]', [{ op: 'set_master', clear: [1] }]],
    ['wrong_type', 'entries[0]', [{ op: 'set_translations', lang: 'en', entries: [null] }]],
    ['unknown_key', 'entries[0].note', [{ op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1', text: 'x', note: 1 }] }]],
    ['missing_key', 'entries[0].text', [{ op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1' }] }]],
    ['duplicate_id', 'entries[1].caption_id', [{ op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1', text: 'x' }, { caption_id: 'cap1', text: 'y' }] }]],
    ['unknown_caption', 'entries[0].caption_id', [{ op: 'set_translations', lang: 'en', entries: [{ caption_id: 'gone', text: 'x' }] }]],
    ['invalid_text', 'entries[0].text', [{ op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1', text: 'a\u200bb' }] }]],
    ['empty_patch', '', [{ op: 'set_grade', clip_id: 'a' }]],
    ['empty_patch', '', [{ op: 'set_style', graphics: null, clear: null }]],
    ['op_not_allowed', 'op', [{ op: 'set_grade', clip_id: 'a', lift: 5 }], P, only(commandsForDomain('audio'))],
  ];
  it.each(cases)('%s at "%s" (case %#)', (code, path, commands, project = P, context = ctx) => {
    const before = JSON.stringify(project);
    const e = err(applyCommands(freeze(project), freeze(commands) as unknown[], context));
    const batchLevel = ['not_array', 'too_many_commands', 'invalid_project'].includes(code);
    expect(e).toMatchObject({ code, path, index: batchLevel ? -1 : 0 });
    expect(e.hint.length).toBeGreaterThan(10);
    expect(e.hint).not.toMatch(/undefined|NaN|\[object/);
    expect(Object.keys(e)).toEqual(['index', 'op', 'code', 'path', 'hint']);
    expect(JSON.stringify(project)).toBe(before);
  });
  it('covers every declared error code and nothing undeclared', () => {
    expect([...new Set(cases.map((c) => c[0]))].sort()).toEqual([...COMMAND_ERROR_CODES].sort());
  });
  it('hints say how to fix the command', () => {
    const hint = (c: unknown, p = P, context = ctx) => err(run([c], p, context)).hint;
    expect(hint({ op: 'set_audio', clip_id: 'z', muted: true })).toBe('clip_id must be one of: a, b, c');
    expect(hint({ op: 'split_clip', at_ms: 3010 })).toBe('at_ms must be between 3034 and 4966 to split clip b (it covers 3000..5000); both parts need 34 ms');
    expect(hint({ op: 'add_clip', asset_id: 'zz' })).toBe('asset_id must be one of: aa, bb');
    expect(hint({ op: 'explode' })).toContain('split_clip, ripple_delete');
    expect(hint({ op: 'split_clip', at_ms: 1 }, P, { ...ctx, allow: ['set_audio'] })).toBe('split_clip is not allowed here; use one of: set_audio');
    expect(hint({ op: 'split_clip', at: 5 })).toBe('split_clip does not take "at"; allowed keys: op, at_ms');
    expect(hint({ op: 'add_caption', start_ms: 400, end_ms: 600, text: 'x' })).toBe('the range overlaps caption cap1 at 500..2500; end before 500, start at or after 2500, or change that one first');
    expect(hint({ op: 'add_caption', start_ms: 2950, end_ms: 3100, text: 'x' })).toContain('clip a covers 0..3000, so use end_ms <= 3000');
    expect(hint({ op: 'set_audio', clip_id: 'a', fade_out_ms: 2600 })).toBe('fade-in (500) plus fade-out (2600) must fit the clip length 3000 ms; shorten one of them');
    expect(hint({ op: 'duplicate_clip', clip_id: 'k999' }, { ...base(), clips: Array.from({ length: 30 }, (_, i) => ({ id: `k${i}`, assetId: 'aa', inMs: 0, outMs: 100 })), captions: [], graphics: [], markers: [] })).toMatch(/k19, \.\.\. \(30 in total\)$/);
    expect(err(run([{ op: 'x'.repeat(500) }])).op).toHaveLength(40);
  });
  it('a missing or malformed context is treated as no assets, never a crash', () => {
    for (const bad of [undefined, null, {}, { assets: null }, { assets: { aa: { durationMs: -5 } } }, { assets: { aa: {} } }] as unknown as CommandContext[]) {
      expect(err(applyCommands(P, [{ op: 'add_clip', asset_id: 'aa' }], bad)).code).toBe('unknown_asset');
      expect(ok(applyCommands(P, [{ op: 'split_clip', at_ms: 2000 }], bad)).created).toHaveLength(1);
    }
  });
});
