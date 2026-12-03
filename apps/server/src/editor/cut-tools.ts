/** Planning tools for cuts and captions. Read-only: each returns `commands` for apply_commands and a summary, saves nothing.
 *  - plan_silence_cut: the local silence measurement (analysis.ts, FFmpeg silencedetect at -48 dB) and the assist keep rule
 *    (assist-audio.ts conservativeKeeps: padding kept on both sides, an all-silent clip is left alone), then every removed
 *    range is checked against measured caption words (caption.words): a cut never overlaps a word that was heard.
 *  - plan_captions: the local ASR path behind POST /editor/assist (kind captions), unchanged; its new captions become add_caption.
 *  - plan_cuts_external: optional adapter for the `auto-editor` CLI when it is already installed (nothing is installed here).
 * Registered by tools.ts: `...cutTools({ root, open, assist, analyzeSilence, lengths })`. */
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { durationOf, type EditorProject, type ProjectFile } from '../../../../contracts/editor.ts';
import { MAX_COMMANDS, applyCommands, type CommandContext } from '../../../../contracts/editor-commands.ts';
import type { analyzeSilence } from './analysis.ts';
import { SILENCE_PAD, conservativeKeeps } from './assist-audio.ts';
import { resolveEditorAsset } from './media.ts';
import { ToolError, type EditorTool, type ToolContext } from './tools.ts';

export const CUT_DEFAULTS = { minSilenceMs: 850, paddingMs: 120, thresholdDb: -48, wordGuardMs: 60, minCutMs: 150 } as const;
type Clip = EditorProject['clips'][number];
type Span = [number, number];
export interface Removal { clip: Clip; startMs: number; endMs: number; reason: string } // ORIGINAL source ms inside the clip
export interface ProtectedWord { word: string; word_start_ms: number; word_end_ms: number; cut_start_ms: number; cut_end_ms: number; action: 'shrunk' | 'split' | 'dropped' }
export interface CutDeps {
  root: string; open: (id: unknown) => ProjectFile;
  assist: (body: unknown) => Promise<{ status: number; json: unknown }>;
  analyzeSilence: typeof analyzeSilence;
  lengths: (project: EditorProject) => CommandContext['assets'];
}
const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sec = (ms: number) => `${Number((ms / 1000).toFixed(2))}`;
const chunks = <T>(rows: T[], n: number) => Array.from({ length: Math.ceil(rows.length / n) }, (_x, i) => rows.slice(i * n, (i + 1) * n));

/** Removes every measured word (plus a guard on both sides) from a planned cut. Pieces shorter than `minCut` are not worth a cut. */
export function clearOfWords(cut: Span, words: readonly { startMs: number; endMs: number }[], guard: number, minCut: number): { pieces: Span[]; hit: number[] } {
  let pieces: Span[] = [cut]; const hit: number[] = [];
  words.forEach((w, i) => {
    if (w.startMs >= cut[1] || w.endMs <= cut[0]) return;
    hit.push(i);
    const lo = w.startMs - guard, hi = w.endMs + guard;
    pieces = pieces.flatMap(([a, b]): Span[] => (hi <= a || lo >= b ? [[a, b]] : [[a, Math.min(b, lo)], [Math.max(a, hi), b]]));
  });
  return { pieces: pieces.filter(([a, b]) => b - a >= minCut), hit };
}

/** Source-time removals -> word check -> sequence-time ripple_delete commands, end first, each one proven with applyCommands. */
export function cutPlan(project: EditorProject, removals: readonly Removal[], assets: CommandContext['assets']) {
  const offsets = new Map<string, number>(); let at = 0;
  for (const c of project.clips) { offsets.set(c.id, at); at += c.outMs - c.inMs; }
  const protectedWords: ProtectedWord[] = [];
  const ranges: { start_ms: number; end_ms: number; clip_id: string; reason: string }[] = [];
  for (const r of removals) {
    const base = offsets.get(r.clip.id)! - r.clip.inMs;
    const words = project.captions.filter((c) => c.clipId === r.clip.id).flatMap((c) => c.words ?? []);
    const { pieces, hit } = clearOfWords([r.startMs, r.endMs], words, CUT_DEFAULTS.wordGuardMs, CUT_DEFAULTS.minCutMs);
    const action = !pieces.length ? 'dropped' : pieces.length > 1 ? 'split' : 'shrunk';
    for (const i of hit) protectedWords.push({ word: words[i]!.word, word_start_ms: base + words[i]!.startMs, word_end_ms: base + words[i]!.endMs, cut_start_ms: base + r.startMs, cut_end_ms: base + r.endMs, action });
    for (const [a, b] of pieces) ranges.push({ start_ms: base + a, end_ms: base + b, clip_id: r.clip.id, reason: hit.length ? `${r.reason}; shortened to stay ${CUT_DEFAULTS.wordGuardMs} ms clear of a measured word` : r.reason });
  }
  ranges.sort((x, y) => x.start_ms - y.start_ms);
  // End first: a ripple_delete shifts everything after it, so earlier positions stay valid.
  const kept: typeof ranges = [], rejected: { start_ms: number; end_ms: number; code: string; hint: string }[] = [];
  let state = project;
  for (const r of [...ranges].reverse()) {
    const done = applyCommands(state, [{ op: 'ripple_delete', start_ms: r.start_ms, end_ms: r.end_ms }], { assets });
    if (done.ok) { state = done.project; kept.push(r); } else rejected.push({ start_ms: r.start_ms, end_ms: r.end_ms, code: done.error.code, hint: done.error.hint });
  }
  const commands = kept.map((r) => ({ op: 'ripple_delete', start_ms: r.start_ms, end_ms: r.end_ms }));
  const [first = [], ...more] = chunks(commands, MAX_COMMANDS);
  return {
    commands: first, more_batches: more, ranges: kept.reverse(), rejected, protected_words: protectedWords,
    cuts: kept.length, removed_ms: kept.reduce((n, r) => n + r.end_ms - r.start_ms, 0), duration_ms_before: durationOf(project), duration_ms_after: durationOf(state),
  };
}
const applyNote = (file: ProjectFile, more: number) => ({ tool: 'apply_commands', project_id: file.id, expected_revision: file.revision,
  note: `apply \`commands\` to a draft (create_draft first; originals are protected)${more ? `, then each list in more_batches in order with the revision the previous call returned (${MAX_COMMANDS} commands per call; the batches are end-first, so they stay valid)` : ''}` });

// ---------------------------------------------------------------------------------------------
// auto-editor adapter. Formats recorded from auto-editor 31.11.0 (`--export v1` / `--export v3`); see test/fixtures.
export const AUTO_EDITOR_INSTALL = 'brew install auto-editor   (or: pip install auto-editor)';
const CUT_SPEED = 99999;
/** Keep ranges in SOURCE ms from an auto-editor timeline file (v1: chunks [start, end, speed] in timebase frames, speed 99999 = cut;
 * v3: audio/video clips with offset + dur in timebase frames). Throws ToolError on anything else. */
export function autoEditorKeeps(doc: unknown): Span[] {
  const bad = (why: string) => new ToolError(502, 'engine_output_unreadable', '', `auto-editor wrote a timeline this adapter does not understand (${why}); it reads the v1 and v3 formats of auto-editor 31`);
  if (!plain(doc) || typeof doc.timebase !== 'string') throw bad('no timebase');
  const tb = /^(\d+)(?:\/(\d+))?$/.exec(doc.timebase), num = Number(tb?.[1]), den = Number(tb?.[2] ?? 1);
  if (!tb || !num || !den) throw bad('timebase is not a fraction');
  const toMs = (frames: number) => Math.round(frames * 1000 * den / num);
  const out: Span[] = [];
  if (String(doc.version) === '1' && Array.isArray(doc.chunks)) {
    for (const c of doc.chunks) {
      if (!Array.isArray(c) || c.length < 3 || !c.every((v) => typeof v === 'number' && Number.isFinite(v)) || c[1] <= c[0]) throw bad('a chunk is not [start, end, speed]');
      if (c[2] !== CUT_SPEED && c[2] > 0) out.push([toMs(c[0]), toMs(c[1])]);
    }
  } else if (String(doc.version) === '3' && (Array.isArray(doc.a) || Array.isArray(doc.v))) {
    const track = [...(Array.isArray(doc.a) ? doc.a : []), ...(Array.isArray(doc.v) ? doc.v : [])].find((t) => Array.isArray(t) && t.length);
    for (const c of (track ?? []) as unknown[]) {
      if (!plain(c) || typeof c.offset !== 'number' || typeof c.dur !== 'number' || c.dur <= 0) throw bad('a clip has no offset and dur');
      const speed = typeof c.speed === 'number' && c.speed > 0 ? c.speed : 1;
      out.push([toMs(c.offset), toMs(c.offset + c.dur * speed)]);
    }
  } else throw bad(`version ${String(doc.version)}`);
  out.sort((x, y) => x[0] - y[0]);
  const merged: Span[] = [];
  for (const s of out) { const last = merged.at(-1); if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]); else merged.push([...s]); }
  return merged;
}
/** The parts of each clip's source range that the engine did not keep. */
export function removalsFromKeeps(clip: Clip, keeps: readonly Span[], engine: string): Removal[] {
  const out: Removal[] = []; let cursor = clip.inMs;
  const cut = (a: number, b: number) => { if (b - a >= CUT_DEFAULTS.minCutMs) out.push({ clip, startMs: a, endMs: b, reason: `${engine} marked ${sec(b - a)} s as inactive` }); };
  for (const [a, b] of keeps) {
    if (b <= clip.inMs || a >= clip.outMs) continue;
    if (a > cursor) cut(cursor, Math.min(a, clip.outMs));
    cursor = Math.max(cursor, Math.min(b, clip.outMs));
  }
  if (cursor < clip.outMs) cut(cursor, clip.outMs);
  return out.length === 1 && out[0]!.startMs === clip.inMs && out[0]!.endMs === clip.outMs ? [] : out; // never plan away a whole clip
}
async function findBinary(name: string): Promise<string | null> {
  const fixed = process.env.THEIA_AUTO_EDITOR; // an explicit path (or a missing one, to switch the adapter off) wins over the search
  if (fixed) { try { await access(fixed, constants.X_OK); return fixed; } catch { return null; } }
  for (const dir of [...new Set([...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', join(homedir(), '.local/bin'), '/usr/local/bin'].filter(isAbsolute))]) {
    try { await access(join(dir, name), constants.X_OK); return join(dir, name); } catch { /* optional installation */ }
  }
  return null;
}
function runEngine(bin: string, args: string[], cwd: string, signal?: AbortSignal): Promise<number | null> {
  return new Promise((ok) => {
    const env: NodeJS.ProcessEnv = { HOME: homedir(), PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/bin:/bin`, TMPDIR: cwd, LC_ALL: 'C', NO_COLOR: '1' };
    const proc = spawn(bin, args, { cwd, env, stdio: 'ignore', signal });
    const timer = setTimeout(() => proc.kill('SIGKILL'), 20 * 60_000); timer.unref();
    proc.on('error', () => { clearTimeout(timer); ok(null); }); proc.on('close', (code) => { clearTimeout(timer); ok(code); });
  });
}

export function cutTools(deps: CutDeps): EditorTool[] {
  const projectId = { type: 'string', minLength: 1, maxLength: 64, description: 'Project id from list_projects or create_draft.' };
  return [{
    name: 'plan_silence_cut', title: '무음 컷 계획', readOnly: true, destructive: false,
    description: `Plan the removal of long pauses from MEASURED audio silence (local FFmpeg, ${CUT_DEFAULTS.thresholdDb} dB; no model, no transcript guessing). Each pause keeps padding_ms on both sides so word edges are not clipped; a clip that is silent from end to end is left alone. When captions carry measured word times (auto captions), every planned cut is also checked against them: a cut that would overlap a word is shortened to clear it or dropped, and listed in \`protected_words\`. Returns \`ranges\` (start_ms, end_ms, reason; sequence ms) to review, and \`commands\` (ripple_delete, end first) for apply_commands on a draft, with more_batches when there are more than ${MAX_COMMANDS}. Nothing is saved.`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: {
      project_id: projectId,
      min_silence_ms: { type: 'integer', minimum: 300, maximum: 60_000, description: `Shortest pause to cut. Default ${CUT_DEFAULTS.minSilenceMs}.` },
      padding_ms: { type: 'integer', minimum: 0, maximum: 2000, description: `Silence kept on each side of a cut. Default ${CUT_DEFAULTS.paddingMs}.` },
      threshold_db: { type: 'number', minimum: -70, maximum: -20, description: `Level below which audio counts as a pause. Default ${CUT_DEFAULTS.thresholdDb}. For a noisy recording (outdoors, wind) pass a value a few dB above the noise_floor_db that analyze_audio_quality measured, and well below its speech_level_db.` } } },
    handler: async (a, ctx?: ToolContext) => {
      const file = deps.open(a.project_id), p = file.project, thresholdDb = typeof a.threshold_db === 'number' ? Math.round(a.threshold_db * 10) / 10 : CUT_DEFAULTS.thresholdDb;
      const minMs = typeof a.min_silence_ms === 'number' ? a.min_silence_ms : CUT_DEFAULTS.minSilenceMs, pad = typeof a.padding_ms === 'number' ? a.padding_ms : CUT_DEFAULTS.paddingMs;
      const measured = await deps.analyzeSilence(deps.root, p, { minMs, thresholdDb }, ctx?.signal);
      const removals: Removal[] = []; let offset = 0, quietClips = 0;
      for (const clip of p.clips) {
        const length = clip.outMs - clip.inMs, rows = measured.find((m) => m.clipId === clip.id)?.ranges ?? [];
        const local = rows.map((r): Span => [r.startMs - offset, r.endMs - offset]);
        offset += length;
        if (!local.length) continue;
        // The assist rule keeps SILENCE_PAD on each side; moving the measured edges by the difference gives padding_ms with the same rule.
        const shift = pad - SILENCE_PAD, quiet = local.some(([s, e]) => s <= 10 && e >= length - 15);
        if (quiet) { quietClips++; continue; }
        const shifted = local.map(([s, e]): Span => [Math.max(shift < 0 && s > 10 ? 11 : -Infinity, s + shift), e - shift]).filter(([s, e]) => e > s);
        const keeps = conservativeKeeps(clip, shifted);
        for (let i = 1; i < keeps.length; i++) {
          const s = keeps[i - 1]![1], e = keeps[i]![0];
          if (e - s >= CUT_DEFAULTS.minCutMs) removals.push({ clip, startMs: s, endMs: e, reason: `measured silence of ${sec(e - s + 2 * pad)} s below ${thresholdDb} dB; ${pad} ms kept on each side` });
        }
      }
      const plan = cutPlan(p, removals, deps.lengths(p));
      const guarded = plan.protected_words.length;
      return {
        project_id: file.id, revision: file.revision, engine: 'ffmpeg/silencedetect', threshold_db: thresholdDb, min_silence_ms: minMs, padding_ms: pad, word_guard_ms: CUT_DEFAULTS.wordGuardMs,
        ...plan, silent_clips_kept: quietClips,
        summary: {
          ko: plan.cuts ? `무음 ${plan.cuts}곳 · ${sec(plan.removed_ms)}초 줄이기${guarded ? ` (단어 ${guarded}개 보호)` : ''}` : '줄일 긴 무음이 없습니다.',
          en: plan.cuts ? `${plan.cuts} pauses, ${sec(plan.removed_ms)} s shorter${guarded ? ` (${guarded} words protected)` : ''}` : 'no long pause to cut',
        },
        apply: applyNote(file, plan.more_batches.length),
      };
    },
  }, {
    name: 'plan_captions', title: '자동 자막 계획', readOnly: true, destructive: false,
    description: `Plan captions from the speech of a project with the LOCAL speech recogniser already wired into the editor (MLX Whisper or whisper-cli with a model that is already on this Mac; nothing is uploaded and no model is downloaded). Existing captions win: speech under a caption that is already there is left alone. Returns \`commands\` (add_caption, sequence ms) for apply_commands on a draft, with more_batches when there are more than ${MAX_COMMANDS}. Fails with asr_unavailable and what to install when no local model is present. Nothing is saved.`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: {
      project_id: projectId, language: { enum: ['ko', 'en'], description: 'Spoken language. Default ko.' } } },
    handler: async (a) => {
      const file = deps.open(a.project_id), p = file.project, language = a.language === 'en' ? 'en' : 'ko';
      const r = await deps.assist({ project: p, kind: 'captions', language });
      const err = plain(r.json) && plain(r.json.error) ? r.json.error : null;
      if (r.status !== 200 || !plain(r.json) || !plain(r.json.project)) {
        const code = typeof err?.code === 'string' ? err.code : r.status === 404 ? 'assist_unavailable' : 'route_failed';
        if (code === 'asr_unavailable') throw new ToolError(503, 'asr_unavailable', 'language', 'no local speech model on this Mac: install MLX Whisper (uv tool install mlx-whisper) with a cached mlx-community whisper model, or whisper-cli with a local GGML model in EDITOR_WHISPER_MODEL. The editor never downloads a model by itself', { message_ko: err?.message });
        throw new ToolError(r.status >= 400 ? r.status : 502, code, 'project_id', typeof err?.message === 'string' ? err.message : 'the local caption route could not complete the request');
      }
      const next = r.json.project as unknown as EditorProject, had = new Set(p.captions.map((c) => c.id));
      const offsets = new Map<string, { at: number; inMs: number }>(); let at = 0;
      for (const c of p.clips) { offsets.set(c.id, { at, inMs: c.inMs }); at += c.outMs - c.inMs; }
      const rows = next.captions.filter((c) => !had.has(c.id) && offsets.has(c.clipId)).map((c) => {
        const o = offsets.get(c.clipId)!;
        return { op: 'add_caption', start_ms: o.at + c.startMs - o.inMs, end_ms: o.at + c.endMs - o.inMs, text: c.text };
      }).sort((x, y) => x.start_ms - y.start_ms);
      const [first = [], ...more] = chunks(rows, MAX_COMMANDS);
      return {
        project_id: file.id, revision: file.revision, language, engine: r.json.engine, commands: first, more_batches: more, captions: rows.length,
        details: Array.isArray(r.json.details) ? r.json.details.slice(0, 30) : [],
        note: 'add_caption carries text and timing only; the per-word times the recogniser measured are not stored by this path',
        summary: { ko: typeof r.json.summary === 'string' ? r.json.summary : `자동 자막 ${rows.length}개`, en: rows.length ? `${rows.length} captions from local speech recognition` : 'no new caption (no speech found, or existing captions cover it)' },
        apply: applyNote(file, more.length),
      };
    },
  }, {
    name: 'plan_cuts_external', title: '외부 컷 엔진 계획', readOnly: true, destructive: false,
    description: 'Optional: plan cuts with an external open-source cutter that is ALREADY installed on this Mac (engine auto-editor; nothing is installed or downloaded here). It runs on the source file of each clip in its timeline-export mode (no media is written), its keep ranges become ripple_delete commands in sequence ms, end first, and the same measured-word check as plan_silence_cut applies. Fails with engine_missing and the install command when the CLI is not installed. Nothing is saved.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'engine'], properties: {
      project_id: projectId, engine: { enum: ['auto-editor'], description: 'Which external cutter to run.' },
      margin_ms: { type: 'integer', minimum: 0, maximum: 2000, description: "auto-editor --margin: audio kept around loud parts. Default: the engine's own (200 ms)." } } },
    handler: async (a, ctx?: ToolContext) => {
      const file = deps.open(a.project_id), p = file.project;
      const bin = await findBinary('auto-editor');
      if (!bin) throw new ToolError(503, 'engine_missing', 'engine', `auto-editor is not installed on this Mac. Install it yourself and call again: ${AUTO_EDITOR_INSTALL}`, { install: AUTO_EDITOR_INSTALL });
      const work = await mkdtemp(join(tmpdir(), 'theia-cuts-'));
      try {
        const keepsOf = new Map<string, Span[]>(), removals: Removal[] = [];
        for (const clip of p.clips) {
          ctx?.signal?.throwIfAborted();
          if (!keepsOf.has(clip.assetId)) {
            const { asset, path } = resolveEditorAsset(deps.root, clip.assetId);
            if (!asset.hasAudio) { keepsOf.set(clip.assetId, [[0, asset.durationMs]]); continue; }
            const out = join(work, `${keepsOf.size}.v1`);
            const code = await runEngine(bin, [path, '--export', 'v1', '--output', out, '--no-open', ...(typeof a.margin_ms === 'number' ? ['--margin', `${a.margin_ms / 1000}s`] : [])], work, ctx?.signal);
            if (ctx?.signal?.aborted) throw new ToolError(499, 'cancelled', '', 'plan_cuts_external was cancelled');
            let doc: unknown;
            try { doc = JSON.parse(await readFile(out, 'utf8')); } catch { throw new ToolError(502, 'engine_failed', 'engine', `auto-editor exited with ${String(code)} and wrote no timeline; run \`auto-editor <file> --export v1\` in a terminal to see why`); }
            keepsOf.set(clip.assetId, autoEditorKeeps(doc));
          }
          removals.push(...removalsFromKeeps(clip, keepsOf.get(clip.assetId)!, 'auto-editor'));
        }
        const plan = cutPlan(p, removals, deps.lengths(p));
        return {
          project_id: file.id, revision: file.revision, engine: 'auto-editor', ...plan,
          summary: { ko: plan.cuts ? `auto-editor 컷 ${plan.cuts}곳 · ${sec(plan.removed_ms)}초 줄이기` : 'auto-editor가 줄일 구간을 찾지 못했습니다.', en: plan.cuts ? `${plan.cuts} cuts from auto-editor, ${sec(plan.removed_ms)} s shorter` : 'auto-editor found nothing to cut' },
          apply: applyNote(file, plan.more_batches.length),
        };
      } finally { await rm(work, { recursive: true, force: true }); }
    },
  }];
}
