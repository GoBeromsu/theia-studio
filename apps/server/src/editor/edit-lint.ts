/** Finishing review: deterministic checks an editor, a sound mixer and a producer would not skip. Read-only, no model.
 * Every finding names the rule, where it is, and the basis of the limit, so an agent can fix it with ordinary commands
 * and a person can overrule it. Limits with a public basis say so; the rest are house rules and are labelled as such. */
import { durationOf, type EditorProject } from '../../../../contracts/editor.ts';
import { placementForReview, type PlacementDeps, type PlacementResult } from './graphic-placement.ts';

export type LintSeverity = 'error' | 'warning' | 'note';
export interface LintFinding { rule: string; severity: LintSeverity; at_ms?: number; id?: string; message: string; basis: string }
export interface LintOptions { thumbnailText?: string; videoTitle?: string }

const HANGUL = /[\uAC00-\uD7A3]/u;
/** Reading load of one caption line: letters, digits and Hangul syllables; a Latin letter inside a Korean line counts half. */
export function readingChars(text: string): { chars: number; korean: boolean } {
  const korean = HANGUL.test(text);
  let chars = 0;
  for (const ch of text) {
    if (HANGUL.test(ch) || /\p{Nd}/u.test(ch)) chars += 1;
    else if (/\p{L}/u.test(ch)) chars += korean ? 0.5 : 1;
  }
  return { chars, korean };
}
const words = (s: string) => s.trim().split(/\s+/u).filter(Boolean);
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{Nd}]+/gu, ' ').trim();

export const LINT_LIMITS = { koCps: 12, enCps: 17, captionMinMs: 1000, graphicMinMs: 1500, flashCutMs: 300, fullShare: 0.5, thumbWords: 6, denoiseStrong: 0.6, compRatio: 8, truePeakDb: -1 } as const;

export function lintProject(p: EditorProject, o: LintOptions = {}): LintFinding[] {
  const out: LintFinding[] = [];
  const add = (f: LintFinding) => out.push(f);
  const total = durationOf(p);
  const spans = new Map<string, { at: number; inMs: number; outMs: number }>();
  let offset = 0;
  for (const c of p.clips) { spans.set(c.id, { at: offset, inMs: c.inMs, outMs: c.outMs }); offset += c.outMs - c.inMs; }
  /** Items on the sequence timeline (trimmed to their clip's kept range), sorted by start; items outside it are dropped. */
  const placed = <T extends { clipId: string; startMs: number; endMs: number }>(items: readonly T[]) => items.flatMap((item) => {
    const s = spans.get(item.clipId);
    if (!s) return [];
    const a = Math.max(item.startMs, s.inMs), b = Math.min(item.endMs, s.outMs);
    return a < b ? [{ item, start: s.at + a - s.inMs, end: s.at + b - s.inMs }] : [];
  }).sort((a, b) => a.start - b.start);

  // Cuts
  for (const [i, c] of p.clips.entries()) {
    const len = c.outMs - c.inMs;
    if (len < LINT_LIMITS.flashCutMs && p.clips.length > 1)
      add({ rule: 'flash_cut', severity: 'warning', at_ms: spans.get(c.id)!.at, id: c.id, message: `clip ${i + 1} is ${len} ms long: it reads as a flash frame`, basis: 'house: a shot under 0.3 s is a glitch unless it is a deliberate effect' });
  }

  // Captions
  const caps = placed(p.captions);
  for (const [i, v] of caps.entries()) {
    const ms = v.end - v.start, lines: [string, string][] = [['', v.item.text]];
    const en = p.translations?.en?.[v.item.id];
    if (typeof en === 'string' && en.trim()) lines.push(['en: ', en]);
    for (const [label, text] of lines) {
      const r = readingChars(text), limit = r.korean ? LINT_LIMITS.koCps : LINT_LIMITS.enCps, cps = r.chars / (ms / 1000);
      if (cps > limit)
        add({ rule: 'caption_reading_speed', severity: 'warning', at_ms: v.start, id: v.item.id, message: `${label}${cps.toFixed(1)} characters per second (limit ${limit}): split or shorten "${text.slice(0, 40)}"`, basis: 'Netflix Korean Timed Text Style Guide (adult): Korean 12 CPS; English 17 CPS industry norm' });
    }
    if (ms < LINT_LIMITS.captionMinMs)
      add({ rule: 'caption_too_short', severity: 'note', at_ms: v.start, id: v.item.id, message: `on screen for ${ms} ms; under 1 s is hard to read`, basis: 'subtitle practice: at least 1.0 s on screen' });
    const next = caps[i + 1];
    if (next && next.start < v.end)
      add({ rule: 'caption_overlap', severity: 'error', at_ms: next.start, id: next.item.id, message: 'starts before the previous caption ends', basis: 'one caption event at a time' });
  }

  // Graphics
  const gs = placed(p.graphics ?? []);
  const title = norm(o.videoTitle ?? p.title);
  let fullMs = 0;
  for (const [i, v] of gs.entries()) {
    const g = v.item as typeof v.item & { display?: string; place?: string };
    if (v.end - v.start < LINT_LIMITS.graphicMinMs)
      add({ rule: 'graphic_too_short', severity: 'warning', at_ms: v.start, id: g.id, message: `"${g.text.slice(0, 30)}" shows for ${v.end - v.start} ms`, basis: 'house: a graphic needs about 1.5 s to be read' });
    if (g.display === 'full') fullMs += v.end - v.start;
    const text = norm(g.text);
    // An empty title is contained in every string, so it must not count as a repeat.
    if (v.start < 5000 && (g.kind === 'hook' || g.kind === 'title') && title && text.length >= 4 && (title.includes(text) || text.includes(title)))
      add({ rule: 'opening_repeats_title', severity: 'warning', at_ms: v.start, id: g.id, message: `the opening card "${g.text.slice(0, 40)}" repeats the video title; open on the strongest line of the footage instead`, basis: 'owner: a generic title card at the start reads as filler; the title is already under the player' });
    for (const w of gs.slice(i + 1)) {
      if (w.start >= v.end) break;
      const other = w.item as typeof w.item & { place?: string };
      if ((g.place ?? g.kind) === (other.place ?? other.kind) && g.kind === other.kind)
        add({ rule: 'graphics_collide', severity: 'error', at_ms: w.start, id: other.id, message: `"${other.text.slice(0, 24)}" overlaps "${g.text.slice(0, 24)}" in the same place`, basis: 'one focal point per scene' });
    }
  }
  if (total && fullMs / total > LINT_LIMITS.fullShare)
    add({ rule: 'explain_mode_share', severity: 'warning', message: `full-frame explainers cover ${Math.round(100 * fullMs / total)}% of the runtime`, basis: 'owner finish standard: explain mode takes at most about half of the runtime; more reads as a slideshow' });

  // Sound
  if (!p.muted) {
    if (!p.loudness) add({ rule: 'no_loudness_target', severity: 'warning', message: 'no export loudness target is set', basis: 'YouTube normalises to about -14 LUFS; an unnormalised mix plays at an unpredictable level' });
    const ceiling = (p.master as { limiterDb?: number } | undefined)?.limiterDb;
    if (ceiling !== undefined && ceiling > LINT_LIMITS.truePeakDb)
      add({ rule: 'limiter_ceiling_high', severity: 'warning', message: `the limiter ceiling is ${ceiling} dB; lossy encoding can overshoot above -1 dBTP`, basis: 'AES TD1004 / streaming practice: keep true peak at or below -1 dBTP' });
    for (const c of p.clips) {
      const fx = c.audio?.fx as { denoise?: number; comp?: { ratio: number } } | undefined, at = spans.get(c.id)!.at;
      if ((fx?.denoise ?? 0) > LINT_LIMITS.denoiseStrong)
        add({ rule: 'denoise_heavy', severity: 'note', at_ms: at, id: c.id, message: `noise reduction ${fx!.denoise} can make speech sound underwater; compare A/B`, basis: 'mixing practice: reduce noise only as far as speech stays natural' });
      if ((fx?.comp?.ratio ?? 0) > LINT_LIMITS.compRatio)
        add({ rule: 'compression_heavy', severity: 'note', at_ms: at, id: c.id, message: `compressor ratio ${fx!.comp!.ratio}:1 on dialogue pumps the room noise`, basis: 'mixing practice: dialogue usually sits at 2:1 to 4:1' });
    }
  }

  // Thumbnail wording
  if (o.thumbnailText !== undefined) {
    const n = words(o.thumbnailText).length;
    if (n > LINT_LIMITS.thumbWords) add({ rule: 'thumbnail_too_many_words', severity: 'warning', message: `${n} words on the thumbnail; keep it to ${LINT_LIMITS.thumbWords} or fewer`, basis: 'owner finish standard: 6 words or fewer; phone-size legibility' });
    const thumb = norm(o.thumbnailText);
    if (thumb && thumb === title) add({ rule: 'thumbnail_repeats_title', severity: 'warning', message: 'the thumbnail text repeats the title; use the two surfaces for two different things', basis: 'AgriciDaniel/claude-youtube thumbnail guide (MIT): never duplicate text between thumbnail and title' });
  }
  return out;
}

/** `graphic_covers_face` findings from a placement measurement (graphic-placement.ts); null = the detector was missing (one note says the check was skipped). */
export function faceFindings(r: PlacementResult | null, p: EditorProject): LintFinding[] {
  if (!(p.graphics ?? []).length) return [];
  if (!r) return [{ rule: 'graphic_face_check_skipped', severity: 'note', message: 'the local face detector is not available, so graphics were not checked against the speaker\'s face', basis: 'house: graphics must not cover the face; measured locally with Apple Vision (needs Xcode Command Line Tools)' }];
  return r.graphics.filter((g) => g.current_overlap.frames > 0).map((g) => ({
    rule: 'graphic_covers_face', severity: 'warning' as const, at_ms: g.start_ms, id: g.id,
    message: `"${g.text.slice(0, 24)}" (${g.kind}, ${g.current_place}) covers up to ${Math.round(g.current_overlap.max * 100)}% of the speaker's face on ${g.current_overlap.frames} of ${g.measured} sampled frames; ` +
      (g.clear ? `${g.best_place} is clear` : `no place is clear over its whole time; least bad ${g.best_place}`) + ' (plan_graphic_placement gives the set_graphic commands)',
    basis: 'owner: a graphic never covers the speaker\'s face; sampled clean frames across the graphic\'s time, local face detector',
  }));
}

export function editLintTools(open: (id: unknown) => { id: string; revision: number; project: EditorProject }, root?: string, deps: PlacementDeps = {}) {
  return [{
    name: 'review_edit', title: '마감 검수', readOnly: true, destructive: false,
    description: 'Check a project for finishing anti-patterns before export: flash cuts, caption reading speed (Korean 12 / English 17 characters per second), captions under 1 s or overlapping, graphics too short or colliding, an opening card that repeats the title, too much full-frame explainer, a missing loudness target, a limiter ceiling above -1 dB, heavy noise reduction or compression, and thumbnail wording (pass thumbnail_text), and graphics that cover the speaker face (graphic_covers_face; measured locally once per revision, a note when the detector is missing). Returns findings with rule, severity, at_ms, id, message and the basis of each limit. Nothing is changed; fix with apply_commands. A finding is advice with its reason, not a block.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: {
      project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id.' },
      thumbnail_text: { type: 'string', maxLength: 200, description: 'Words planned for the thumbnail.' },
      video_title: { type: 'string', maxLength: 200, description: 'Title planned for YouTube; defaults to the project title.' } } },
    handler: async (a: Record<string, unknown>) => {
      const file = open(a.project_id);
      const opts: LintOptions = {};
      if (typeof a.thumbnail_text === 'string') opts.thumbnailText = a.thumbnail_text;
      if (typeof a.video_title === 'string') opts.videoTitle = a.video_title;
      const findings = lintProject(file.project, opts);
      // Face check of the graphics: one measurement per project revision (cached), skipped with a note when there is no detector.
      if (root !== undefined && (file.project.graphics ?? []).length) {
        try { findings.push(...faceFindings(await placementForReview(root, file, deps), file.project)); }
        catch { findings.push({ rule: 'graphic_face_check_skipped', severity: 'note', message: 'the graphic face check could not run (frame extraction failed); graphics were not checked against the face', basis: 'house: graphics must not cover the face' }); }
      }
      const count = (s: LintSeverity) => findings.filter((f) => f.severity === s).length;
      return { project_id: file.id, revision: file.revision, errors: count('error'), warnings: count('warning'), notes: count('note'), findings: findings.slice(0, 200), truncated: findings.length > 200, limits: LINT_LIMITS };
    },
  }];
}
