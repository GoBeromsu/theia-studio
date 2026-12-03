/** plan_graphic_placement: read-only, local face-aware placement of motion graphics (graphic-placement.ts).
 * Its `commands` go unchanged to apply_commands on a draft with expected_revision = `revision`. */
import { HttpError } from '@studio/engine';
import { editorProjectStore } from './projects.ts';
import { planGraphicPlacement, type PlacementDeps } from './graphic-placement.ts';

export function placementTools(root: string, deps: PlacementDeps = {}) {
  return [{
    name: 'plan_graphic_placement', title: '그래픽 위치 계획', readOnly: true, destructive: false,
    description: 'Measure where the speaker\'s face is across each motion graphic\'s whole on-screen time (3-6 clean frames per graphic, local Apple Vision face detector, nothing leaves this Mac) and propose a place for every graphic ' +
      '(callout, quote, chapter, lower-third, hook, title, cta, term cards) that clears the face (+margin) on every sample, the caption band while captions show and the other graphics on screen. ' +
      'Returns per graphic: status ok | moved | no_clear_place | unmeasured, current_place, current_overlap (share of a face covered), best_place, and `commands` (set_graphic) for apply_commands; ' +
      'when no place is clear it names the least bad one and proposes a time shift inside the same clip or a shorter duration. Nothing is saved. Fails with face_detector_unavailable when there is no local detector (never guesses).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: {
      project_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Project id.' },
      ids: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 96 }, description: 'Only these graphic ids. Default: every graphic (full-frame explainers are skipped).' },
    } } as Record<string, unknown>,
    handler: async (a: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const file = editorProjectStore(root).read(String(a.project_id));
      if (a.ids !== undefined && (!Array.isArray(a.ids) || a.ids.some((x) => typeof x !== 'string'))) throw new HttpError(400, 'invalid_arguments', 'ids must be an array of graphic ids');
      const ids = a.ids as string[] | undefined, known = new Set((file.project.graphics ?? []).map((g) => g.id));
      const unknown = ids?.filter((x) => !known.has(x)) ?? [];
      if (unknown.length) throw new HttpError(400, 'unknown_graphic', `unknown graphic id(s): ${unknown.join(', ')}; ids must be among: ${[...known].slice(0, 32).join(', ') || '(no graphics)'}`);
      const r = await planGraphicPlacement(root, file.project, ids ? { ids } : {}, deps);
      const count = (s: string) => r.graphics.filter((g) => g.status === s).length;
      return { project_id: file.id, revision: file.revision, graphics: r.graphics, commands: r.commands,
        counts: { ok: count('ok'), moved: count('moved'), no_clear_place: count('no_clear_place'), unmeasured: count('unmeasured') }, cache: r.cache, note: r.note,
        apply: { tool: 'apply_commands', arguments: { project_id: file.id, expected_revision: file.revision, commands: r.commands }, note: 'apply to a draft (create_draft first); originals are protected' } };
    },
  }];
}
