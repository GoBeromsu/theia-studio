/** Tool handler for glossary / explainer cards. Read-only: it plans, it never writes. The plan's `commands` go to the existing
 * apply_commands tool (on a draft, with expected_revision = `revision` below), so a card is an ordinary add_graphic edit.
 * Registered by tools.ts: `...glossaryTools(root)` (same wrapper as searchTools / thumbnailTools). */
import { HttpError } from '@studio/engine';
import { EXPLAINER_ICON_IDS } from '../../../../contracts/editor-motion.ts';
import { editorProjectStore } from './projects.ts';
import { refineTermCommands, unmeasured } from './term-face-check.ts';
import { searchIcons } from './icon-catalog.ts';
import { EXPLAINER_CATALOG, planExplainers, type ExplainerOptions, type ExplainerTermInput } from './glossary-cards.ts';

const bad = (message: string) => new HttpError(400, 'invalid_arguments', message);
const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, path: string, lo: number, hi: number): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw bad(`${path} must be a number between ${lo} and ${hi}`);
  return v;
};
function parseTerms(v: unknown): ExplainerTermInput[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 12) throw bad('terms must be an array of at most 12 objects');
  return v.map((t, i) => {
    if (!plain(t) || typeof t.term !== 'string' || typeof t.def !== 'string') throw bad(`terms[${i}] needs string term and def`);
    for (const k of Object.keys(t)) if (!['id', 'term', 'aliases', 'def', 'ko', 'icon'].includes(k)) throw bad(`terms[${i}].${k} is not allowed; allowed: id, term, aliases, def, ko, icon`);
    if (t.icon !== undefined && !(EXPLAINER_ICON_IDS as readonly string[]).includes(String(t.icon))) throw bad(`terms[${i}].icon must be one of: ${EXPLAINER_ICON_IDS.join(', ')} (no other artwork exists)`);
    if (t.aliases !== undefined && (!Array.isArray(t.aliases) || t.aliases.length > 10 || t.aliases.some((a) => typeof a !== 'string' || a.length > 40))) throw bad(`terms[${i}].aliases must be at most 10 short strings`);
    return { term: t.term, def: t.def, ...(typeof t.id === 'string' ? { id: t.id } : {}), ...(typeof t.ko === 'string' ? { ko: t.ko } : {}), ...(t.icon ? { icon: t.icon as ExplainerTermInput['icon'] } : {}), ...(t.aliases ? { aliases: t.aliases as string[] } : {}) };
  });
}

export function glossaryTools(root: string) {
  return [{
    name: 'plan_glossary_graphics', title: '용어 카드 계획', readOnly: true, destructive: false,
    description: 'Plan icon + short-definition cards ("term" graphics) for unfamiliar terms (built in: Agent Skill, Obsidian, Embedding, QMD, RAG, MCP; add your own with terms). ' +
      'Each term gets ONE card, at its FIRST mention in the captions, in a visually free window (inside one clip, not in the intro, clear of every existing graphic; silence is not required) at a position that clears the speaker and the caption lane. ' +
      'Existing graphics are never changed. Nothing is saved: pass `commands` unchanged to apply_commands on a draft with expected_revision = `revision`. `skipped` says why a term got no card; `retained` lists existing graphics that already mention a term.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: {
      project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id.' },
      only: { type: 'array', maxItems: 100, description: 'Limit to these term ids or names, e.g. ["qmd","Obsidian"]. Default: all built-in terms that are on by default, plus terms.' },
      terms: { type: 'array', maxItems: 100, description: 'Own terms: {term (≤24 chars), def (≤90 chars English), ko? (≤48 chars), icon? one of ' + EXPLAINER_ICON_IDS.join('|') + ', aliases?, id?}. Text only; no images or SVG.' },
      max: { type: 'integer', minimum: 0, maximum: 32, description: 'Most cards to plan. Default 6.' },
      intro_ms: { type: 'integer', minimum: 0, maximum: 120000, description: 'Nothing is planned before this sequence time, in ms. Default 6000.' },
      gap_ms: { type: 'integer', minimum: 0, maximum: 10000, description: 'Clear time to other graphics, in ms. Default 700.' },
      slip_ms: { type: 'integer', minimum: 0, maximum: 30000, description: 'How long after the spoken moment (ms) a card may start if that moment is busy. Default 6000.' },
      style: { enum: ['clean', 'bold', 'box'], description: 'Card look. Default clean.' },
      refine_faces: { type: 'boolean', description: 'true = measure the speaker locally (3 clean frames per card, Apple Vision, nothing leaves this Mac) and move or drop cards that would cover a face; the result then carries `face_check` (certified / partial / moved / skipped / unknown / unchecked). Default false. Still read-only for the project.' },
      subject: { type: 'object', description: 'Speaker box as fractions of the frame {x,y,w,h}; cards keep clear of it. Default: typical selfie for the aspect.' },
    } } as Record<string, unknown>,
    handler: async (a: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const store = editorProjectStore(root);
      const file = store.read(String(a.project_id));
      const options: ExplainerOptions = {};
      const terms = parseTerms(a.terms); if (terms) options.terms = terms;
      if (a.only !== undefined) { if (!Array.isArray(a.only) || a.only.some((o) => typeof o !== 'string')) throw bad('only must be an array of strings'); options.only = a.only as string[]; }
      for (const [k, key, lo, hi] of [['max', 'max', 0, 32], ['intro_ms', 'introMs', 0, 120000], ['gap_ms', 'gapMs', 0, 10000], ['slip_ms', 'slipMs', 0, 30000]] as const) {
        const v = num(a[k], k, lo, hi); if (v !== undefined) (options as Record<string, unknown>)[key] = v;
      }
      if (a.style !== undefined) { if (a.style !== 'clean' && a.style !== 'bold' && a.style !== 'box') throw bad('style must be clean, bold or box'); options.style = a.style; }
      if (a.subject !== undefined) {
        const s = a.subject; if (!plain(s)) throw bad('subject must be {x,y,w,h}');
        const [x, y, w, h] = ['x', 'y', 'w', 'h'].map((k) => num(s[k], `subject.${k}`, 0, 1));
        if (x === undefined || y === undefined || w === undefined || h === undefined) throw bad('subject needs x, y, w and h');
        options.subject = { x, y, w, h };
      }
      if (a.refine_faces !== undefined && typeof a.refine_faces !== 'boolean') throw bad('refine_faces must be true or false');
      const plan = planExplainers(file.project, options);
      let faceCheck: Record<string, unknown> | undefined;
      if (a.refine_faces === true && plan.commands.length) {
        const r = await refineTermCommands(root, file.project, plan.commands).catch(() => unmeasured(plan.commands, 'the local face check failed; planned place kept, not certified safe'));
        plan.commands = r.commands;
        faceCheck = { checks: r.checks, skipped: r.skipped, cache: r.cache, note: 'sampled frames (3 per card, max 8 cards), not continuous; only certified means all 3 frames had a detection. busy = edge density under each clear place (calmest wins); full = no clear place, card turned into a full-frame explainer. cache.hits = frames reused without decoding' };
        const gone = new Set(r.skipped.map((s) => s.start_ms));
        plan.mentions = plan.mentions.filter((m) => !gone.has(m.startMs)).map((m) => ({ ...m, place: plan.commands.find((c) => c.start_ms === m.startMs)?.place ?? m.place }));
      }
      return { project_id: file.id, revision: file.revision, catalog: EXPLAINER_CATALOG.map((t) => ({ id: t.id, term: t.term, default_on: t.defaultOn })),
        commands: plan.commands, mentions: plan.mentions, ...(faceCheck ? { face_check: faceCheck } : {}), skipped: plan.skipped, retained: plan.retained, retained_count: plan.retainedCount,
        apply: { tool: 'apply_commands', arguments: { project_id: file.id, expected_revision: file.revision, commands: plan.commands }, note: 'apply to a draft (create_draft first); originals are protected' } };
    },
  }, {
    name: 'search_icons', title: '아이콘 찾기', readOnly: true, destructive: false,
    description: 'Search the reviewed, offline icon catalogue for a glossary card (e.g. "Obsidian", "MCP", "skill", "QMD", "embedding"). Returns entries with `icon` = the built-in glyph id to pass as add_graphic.icon, ' +
      '`kind` (semantic = a generic pictogram, NOT the product logo; say so if you mention it), provenance and licence, and `brand` evidence explaining why a real mark is not drawn. No network, no SVG, no other artwork.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string', minLength: 0, maxLength: 60, description: 'Term or idea to find an icon for.' } } } as Record<string, unknown>,
    handler: async (a: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (typeof a.query !== 'string' || a.query.length > 60) throw bad('query must be a string of at most 60 characters');
      const hits = searchIcons(a.query);
      return { query: a.query, results: hits.map((e) => ({ id: e.id, label: e.label, label_ko: e.labelKo, kind: e.kind, icon: e.glyph, source: e.source, licence: e.licence, ...(e.brand ? { brand: e.brand } : {}) })),
        note: hits.length ? 'Pass `icon` to add_graphic (kind term). Semantic icons are not logos.' : 'No catalogue entry; use icon "info" or a related semantic glyph. Do not supply your own artwork.' };
    },
  }];
}
