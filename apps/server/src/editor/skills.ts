/** Skills: named recipes. A skill is ONLY a sequence of calls to registered tools (ctx.call -> toolset.call); it holds no
 * processing of its own, calls no model, uploads nothing and never changes publishing. Every editing skill starts with
 * create_draft and works on that draft, so the project it was started on is never touched.
 * To add one: append to SKILLS (id, slash names, both-language title/description, the steps it will show, an args schema,
 * and a run function that calls the steps by index). docs/skills.md has the full list. */
import type { JsonSchema } from '../../../../contracts/editor-commands.ts';

export interface Text { ko: string; en: string }
export type Result = Record<string, unknown>;
export interface SkillStep { tool: string; title: Text }
export interface SkillContext {
  projectId: string; args: Record<string, unknown>;
  /** Runs step `n` (0-based index into steps) through the tool registry. A step may be called more than once (command batches). */
  call: (n: number, args: Result, summarize?: (r: Result) => Text) => Promise<Result>;
  /** Like call, but a ToolError whose code is in `skipOn` marks the step skipped (with the tool's hint) and returns null. */
  attempt: (n: number, args: Result, skipOn: readonly string[], summarize?: (r: Result) => Text) => Promise<Result | null>;
  skip: (n: number, why: Text) => void;
  /** Tells the run which draft this skill works on (shown as draft_id). */
  draft: (id: string) => void;
}
export interface SkillOutcome { summary: Text; review?: { errors: number; warnings: number; notes: number }; [extra: string]: unknown }
export interface Skill {
  id: string; slash: string[]; title: Text; description: Text; local: true; readOnly: boolean;
  steps: SkillStep[]; args: JsonSchema; run: (ctx: SkillContext) => Promise<SkillOutcome>;
}

const t = (ko: string, en: string): Text => ({ ko, en });
const schema = (properties: Record<string, JsonSchema> = {}): JsonSchema => ({ type: 'object', properties, required: [], additionalProperties: false });
const text = (r: Result, fallback: Text): Text => { const s = r.summary as Partial<Text> | undefined; return s && typeof s.ko === 'string' && typeof s.en === 'string' ? { ko: s.ko, en: s.en } : fallback; };
const S = {
  draft: { tool: 'create_draft', title: t('초안 만들기', 'Make a draft') },
  quality: { tool: 'analyze_audio_quality', title: t('소리 품질 점검', 'Check audio quality') },
  silence: { tool: 'plan_silence_cut', title: t('무음 구간 찾기', 'Find long pauses') },
  applySilence: { tool: 'apply_commands', title: t('무음 줄이기', 'Cut the pauses') },
  captions: { tool: 'plan_captions', title: t('자막 만들기 (로컬 음성 인식)', 'Transcribe captions (local)') },
  applyCaptions: { tool: 'apply_commands', title: t('자막 넣기', 'Add the captions') },
  read: { tool: 'get_project', title: t('현재 설정 읽기', 'Read the current settings') },
  applyLoudness: { tool: 'apply_commands', title: t('음량 -14 LUFS · 리미터 -1 dB', 'Loudness -14 LUFS, limiter -1 dB') },
  glossary: { tool: 'plan_glossary_graphics', title: t('용어 카드 계획', 'Plan term cards') },
  applyGlossary: { tool: 'apply_commands', title: t('용어 카드 넣기', 'Add the term cards') },
  review: { tool: 'review_edit', title: t('마감 검수', 'Finishing review') },
  placement: { tool: 'plan_graphic_placement', title: t('얼굴 피해 그래픽 위치 잡기', 'Place graphics clear of the face') },
  applyPlacement: { tool: 'apply_commands', title: t('그래픽 위치 옮기기', 'Move the graphics') },
} satisfies Record<string, SkillStep>;
const silenceArgs = {
  min_silence_ms: { type: 'integer', minimum: 300, maximum: 60_000, description: 'Shortest pause to cut. Default 850.' },
  padding_ms: { type: 'integer', minimum: 0, maximum: 2000, description: 'Silence kept on each side of a cut. Default 120.' },
  threshold_db: { type: 'number', minimum: -70, maximum: -20, description: 'Level below which audio counts as a pause. Default: fitted to the measured noise floor in auto-edit, -48 otherwise.' },
} satisfies Record<string, JsonSchema>;
const languageArg = { language: { enum: ['ko', 'en'], description: 'Spoken language for captions. Default ko.' } } satisfies Record<string, JsonSchema>;
const pick = (a: Result, keys: string[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));

// Building blocks: each one is a few tool calls on the draft, by step index.
async function makeDraft(ctx: SkillContext, n: number) {
  const d = await ctx.call(n, { project_id: ctx.projectId }, (r) => t(`초안 "${String(r.title)}"`, `draft "${String(r.title)}"`));
  ctx.draft(String(d.project_id));
  return String(d.project_id);
}
/** Applies a plan's command batches to the draft in order; skipped when the plan is empty. */
async function apply(ctx: SkillContext, n: number, draft: string, plan: Result, nothing: Text) {
  const batches = [plan.commands, ...(Array.isArray(plan.more_batches) ? plan.more_batches : [])].filter((b): b is unknown[] => Array.isArray(b) && b.length > 0);
  if (!batches.length) { ctx.skip(n, nothing); return 0; }
  let revision = plan.revision as number, count = 0;
  for (const commands of batches) {
    count += commands.length; const total = count;
    const r = await ctx.call(n, { project_id: draft, expected_revision: revision, commands }, () => t(`편집 ${total}개 적용`, `${total} edits applied`));
    revision = r.revision as number;
  }
  return count;
}
/** A pause threshold fitted to the recording: 6 dB above the measured noise floor, never closer than 10 dB to the speech level.
 *  Outdoors the floor sits far above the -48 dB default, and a fixed threshold finds no pause at all. */
export function fittedThreshold(q: Result | null): number | undefined {
  const floor = Number(q?.noise_floor_db), speech = Number(q?.speech_level_db);
  if (!Number.isFinite(floor) || !Number.isFinite(speech) || speech - floor < 12) return undefined;
  return Math.round(Math.max(-70, Math.min(-20, Math.min(floor + 6, speech - 10))) * 10) / 10;
}
async function silence(ctx: SkillContext, n: number, draft: string, fitted?: number) {
  const plan = await ctx.call(n, { project_id: draft, ...(fitted !== undefined ? { threshold_db: fitted } : {}), ...pick(ctx.args, ['min_silence_ms', 'padding_ms', 'threshold_db']) }, (r) => text(r, t('무음 계획', 'pause plan')));
  await apply(ctx, n + 1, draft, plan, t('줄일 무음이 없어 건너뜀', 'no pause to cut'));
  return plan;
}
/** `soft`: inside a longer recipe a caption failure (too long for one pass, recogniser error) skips the step instead of stopping the run. */
async function captions(ctx: SkillContext, n: number, draft: string, soft = false) {
  const plan = await ctx.attempt(n, { project_id: draft, ...pick(ctx.args, ['language']) }, soft ? ['asr_unavailable', 'no_audio', 'analysis_limit', 'analysis_busy', 'asr_failed', 'route_failed', 'assist_unavailable'] : ['asr_unavailable', 'no_audio'], (r) => text(r, t('자막 계획', 'caption plan')));
  if (!plan) { ctx.skip(n + 1, t('자막 계획이 없어 건너뜀', 'no caption plan to apply')); return null; }
  await apply(ctx, n + 1, draft, plan, t('추가할 자막이 없어 건너뜀', 'no new caption to add'));
  return plan;
}
async function loudness(ctx: SkillContext, n: number, draft: string, force: boolean) {
  const f = await ctx.call(n, { project_id: draft }, (r) => {
    const p = r.project as { loudness?: { targetLufs: number }; master?: { limiterDb?: number } };
    return t(`음량 목표 ${p.loudness ? `${p.loudness.targetLufs} LUFS` : '없음'} · 리미터 ${p.master?.limiterDb !== undefined ? `${p.master.limiterDb} dB` : '없음'}`, `loudness target ${p.loudness ? `${p.loudness.targetLufs} LUFS` : 'unset'}, limiter ${p.master?.limiterDb !== undefined ? `${p.master.limiterDb} dB` : 'unset'}`);
  });
  const p = f.project as { loudness?: { targetLufs: number }; master?: { limiterDb?: number } };
  const commands: Result[] = [];
  if (force ? p.loudness?.targetLufs !== -14 : !p.loudness) commands.push({ op: 'set_sequence', loudness_lufs: -14 });
  if (force ? p.master?.limiterDb !== -1 : p.master?.limiterDb === undefined) commands.push({ op: 'set_master', limiter_db: -1 });
  await apply(ctx, n + 1, draft, { commands, revision: f.revision }, t('이미 설정되어 있어 건너뜀', 'already set'));
  return commands.length;
}
async function glossary(ctx: SkillContext, n: number, draft: string) {
  const plan = await ctx.call(n, { project_id: draft, refine_faces: true }, (r) => { const k = Array.isArray(r.commands) ? r.commands.length : 0; return t(k ? `용어 카드 ${k}개 계획` : '자막에 나온 용어가 없습니다', k ? `${k} term cards planned` : 'no known term in the captions'); });
  return apply(ctx, n + 1, draft, plan, t('넣을 용어 카드가 없어 건너뜀', 'no term card to add'));
}
/** Face-aware placement of every graphic; skipped (with the tool's hint) when there is no local face detector. */
async function placement(ctx: SkillContext, n: number, draft: string) {
  const plan = await ctx.attempt(n, { project_id: draft }, ['face_detector_unavailable'], (r) => {
    const c = (r.counts ?? {}) as Record<string, number>, k = Array.isArray(r.commands) ? r.commands.length : 0;
    return t(`그래픽 ${Array.isArray(r.graphics) ? r.graphics.length : 0}개 측정 · 옮길 것 ${k}개 · 빈 자리 없음 ${c.no_clear_place ?? 0}개`, `${Array.isArray(r.graphics) ? r.graphics.length : 0} graphics measured, ${k} to move, ${c.no_clear_place ?? 0} without a clear place`);
  });
  if (!plan) { ctx.skip(n + 1, t('얼굴 측정 도구가 없어 건너뜀', 'no local face detector')); return null; }
  await apply(ctx, n + 1, draft, plan, t('옮길 그래픽이 없어 건너뜀', 'no graphic to move'));
  return plan;
}
/** `/배치` text: "A then B on V2 over C" (also "A, B on V3", "A 다음 B on V2 위에 C"). Names are media names (with or
 * without extension, case-insensitive, or a unique prefix) or asset ids. Left of "over" goes on the named track (V2 when
 * none is named but "over" is used), right of it on V1, each side end to end in order. Returns items or an error text. */
export function parseArrangement(order: string, media: readonly { asset_id: string; name: string }[]): { items: { asset_id: string; track: string }[] } | { error: string } {
  const lower = (x: string) => x.trim().toLowerCase(), bare = (x: string) => lower(x).replace(/\.[a-z0-9]{2,4}$/, '');
  const find = (name: string) => {
    const n = lower(name);
    const exact = media.filter((m) => m.asset_id === name.trim() || lower(m.name) === n || bare(m.name) === n);
    if (exact.length === 1) return exact[0]!;
    const pre = media.filter((m) => lower(m.name).startsWith(n));
    return pre.length === 1 ? pre[0]! : null;
  };
  const [top, under] = order.split(/\s+(?:over|위에)\s+/i, 2) as [string, string | undefined];
  const side = (text: string, fallback: string) => {
    const m = /^(.*?)(?:\s+(?:on|에)\s+|\s*:\s*)?\b(V[1-4]|A[23])\s*$/i.exec(text.trim());
    const track = m ? m[2]!.toUpperCase() : fallback, list = (m ? m[1]! : text).split(/\s*(?:,|\bthen\b|다음|→|->)\s*/i).map((x) => x.trim()).filter(Boolean);
    return list.map((name) => ({ name, track }));
  };
  const parts = [...side(top, under === undefined ? 'V1' : 'V2'), ...(under === undefined ? [] : side(under, 'V1'))];
  if (!parts.length) return { error: 'no media named' };
  const items: { asset_id: string; track: string }[] = [];
  for (const p of parts) {
    const hit = find(p.name);
    if (!hit) return { error: `no single media item is called "${p.name}"` };
    items.push({ asset_id: hit.asset_id, track: p.track });
  }
  return { items };
}
const reviewOf = (r: Result) => ({ errors: Number(r.errors) || 0, warnings: Number(r.warnings) || 0, notes: Number(r.notes) || 0 });
const reviewText = (r: Result) => { const v = reviewOf(r); return t(`오류 ${v.errors} · 경고 ${v.warnings} · 참고 ${v.notes}`, `${v.errors} errors, ${v.warnings} warnings, ${v.notes} notes`); };
const qualityText = (r: Result) => { const f = Array.isArray(r.findings) ? (r.findings as { code: string }[]) : []; return t(`${r.integrated_lufs ?? '?'} LUFS · 문제 ${f.length}건${f.length ? ` (${f.map((x) => x.code).join(', ')})` : ''}`, `${r.integrated_lufs ?? '?'} LUFS, ${f.length} finding${f.length === 1 ? '' : 's'}${f.length ? ` (${f.map((x) => x.code).join(', ')})` : ''}`); };

const placeItem = { type: 'object', additionalProperties: false, required: ['asset_id', 'track'], properties: {
  asset_id: { type: 'string', minLength: 1, maxLength: 96, description: 'Asset id from list_media.' },
  track: { enum: ['V1', 'V2', 'V3', 'V4', 'A2', 'A3'], description: 'Target track.' },
  start_ms: { type: 'integer', minimum: 0, maximum: 86_400_000, description: 'Sequence ms (not for V1). Default right after the previous item.' },
} } satisfies JsonSchema;
export const SKILLS: Skill[] = [
  {
    id: 'auto-edit', slash: ['/자동편집', '/auto'], local: true, readOnly: false,
    title: t('자동 편집', 'Auto edit'),
    description: t('초안을 만들어 소리 점검, 무음 줄이기, 자막, 음량 맞춤, 용어 카드, 얼굴 피해 그래픽 위치 잡기, 마감 검수까지 차례로 합니다. 원본 프로젝트는 그대로입니다.', 'Makes a draft and runs the audio check, pause removal, captions, loudness, term cards, face-aware graphic placement and the finishing review in order. The original project is not touched.'),
    steps: [S.draft, S.quality, S.silence, S.applySilence, S.captions, S.applyCaptions, S.read, S.applyLoudness, S.glossary, S.applyGlossary, S.placement, S.applyPlacement, S.review],
    args: schema({ ...silenceArgs, ...languageArg }),
    run: async (ctx) => {
      const draft = await makeDraft(ctx, 0);
      const quality = await ctx.attempt(1, { project_id: draft }, ['no_audio'], qualityText);
      const cut = await silence(ctx, 2, draft, fittedThreshold(quality));
      const caps = await captions(ctx, 4, draft, true);
      await loudness(ctx, 6, draft, false);
      const cards = await glossary(ctx, 8, draft);
      await placement(ctx, 10, draft);
      const r = await ctx.call(12, { project_id: draft }, reviewText), review = reviewOf(r);
      const n = Number(cut.cuts) || 0, c = caps ? Number(caps.captions) || 0 : null;
      return { review, summary: t(`초안 완성: 무음 ${n}곳, 자막 ${c === null ? '건너뜀' : `${c}개`}, 용어 카드 ${cards}개 · 검수 오류 ${review.errors} 경고 ${review.warnings}`, `Draft ready: ${n} pauses cut, captions ${c === null ? 'skipped' : c}, ${cards} term cards; review ${review.errors} errors, ${review.warnings} warnings`) };
    },
  },
  {
    id: 'silence', slash: ['/무음', '/silence'], local: true, readOnly: false, title: t('무음 줄이기', 'Cut pauses'),
    description: t('측정한 무음만 양쪽 여백을 남기고 줄인 초안을 만듭니다. 단어가 잘리는 컷은 피합니다.', 'Makes a draft with measured pauses removed, padding kept on both sides; cuts that would clip a word are avoided.'),
    steps: [S.draft, S.silence, S.applySilence], args: schema(silenceArgs),
    run: async (ctx) => { const draft = await makeDraft(ctx, 0); const plan = await silence(ctx, 1, draft); return { summary: text(plan, t('무음 줄이기 완료', 'pauses cut')) }; },
  },
  {
    id: 'captions', slash: ['/자막', '/captions'], local: true, readOnly: false, title: t('자동 자막', 'Auto captions'),
    description: t('이 Mac의 음성 인식 모델로 자막을 만든 초안을 만듭니다. 모델이 없으면 건너뛰고 이유를 알려 줍니다.', 'Makes a draft with captions from the speech model on this Mac. Skipped with the reason when no local model is installed.'),
    steps: [S.draft, S.captions, S.applyCaptions], args: schema(languageArg),
    run: async (ctx) => { const draft = await makeDraft(ctx, 0); const plan = await captions(ctx, 1, draft); return { summary: plan ? text(plan, t('자막 완료', 'captions added')) : t('로컬 음성 모델이 없어 자막을 만들지 못했습니다.', 'no local speech model: captions were not made') }; },
  },
  {
    id: 'loudness', slash: ['/음량', '/loudness'], local: true, readOnly: false, title: t('음량 맞춤', 'Loudness'),
    description: t('내보내기 음량 목표를 -14 LUFS, 리미터를 -1 dB로 맞춘 초안을 만듭니다.', 'Makes a draft with the export loudness target at -14 LUFS and the limiter at -1 dB.'),
    steps: [S.draft, S.read, S.applyLoudness], args: schema(),
    run: async (ctx) => { const draft = await makeDraft(ctx, 0); const n = await loudness(ctx, 1, draft, true); return { summary: n ? t('음량 -14 LUFS · 리미터 -1 dB로 맞췄습니다.', 'loudness -14 LUFS and limiter -1 dB set') : t('이미 -14 LUFS · -1 dB입니다.', 'already at -14 LUFS and -1 dB') }; },
  },
  {
    id: 'glossary', slash: ['/용어', '/glossary'], local: true, readOnly: false, title: t('용어 카드', 'Term cards'),
    description: t('자막에 처음 나오는 용어에 설명 카드를 넣은 초안을 만듭니다. 얼굴을 가리지 않는 자리를 로컬에서 확인합니다.', 'Makes a draft with a short explainer card at the first mention of each known term, placed clear of the speaker (checked locally).'),
    steps: [S.draft, S.glossary, S.applyGlossary], args: schema(),
    run: async (ctx) => { const draft = await makeDraft(ctx, 0); const n = await glossary(ctx, 1, draft); return { summary: n ? t(`용어 카드 ${n}개를 넣었습니다.`, `${n} term cards added`) : t('넣을 용어 카드가 없습니다.', 'no term card to add') }; },
  },
  {
    id: 'motion', slash: ['/모션', '/motion'], local: true, readOnly: false, title: t('그래픽 위치', 'Graphic placement'),
    description: t('그래픽이 화면에 있는 동안 얼굴 위치를 로컬에서 여러 장 측정해, 얼굴·자막·다른 그래픽을 가리지 않는 자리로 옮긴 초안을 만들고 검수합니다.', 'Makes a draft where every graphic is moved to a place clear of the face (measured locally over its whole time), the captions and other graphics, then reviews it.'),
    steps: [S.draft, S.placement, S.applyPlacement, S.review], args: schema(),
    run: async (ctx) => {
      const draft = await makeDraft(ctx, 0);
      const plan = await placement(ctx, 1, draft);
      const r = await ctx.call(3, { project_id: draft }, reviewText), review = reviewOf(r);
      const moved = plan && Array.isArray(plan.commands) ? plan.commands.length : 0, stuck = plan ? Number((plan.counts as Record<string, number> | undefined)?.no_clear_place) || 0 : 0;
      return { review, summary: plan ? t(`그래픽 ${moved}개 위치 조정 · 빈 자리 없음 ${stuck}개 · 검수 경고 ${review.warnings}`, `${moved} graphics adjusted, ${stuck} without a clear place; review ${review.warnings} warnings`) : t('얼굴 측정 도구가 없어 위치를 바꾸지 않았습니다.', 'no local face detector: nothing was moved') };
    },
  },
  {
    id: 'review', slash: ['/검수', '/review'], local: true, readOnly: true, title: t('마감 검수', 'Finishing review'),
    description: t('컷, 자막 읽기 속도, 그래픽 겹침, 음량 설정을 검사합니다. 아무것도 바꾸지 않습니다.', 'Checks cuts, caption reading speed, colliding graphics and loudness settings. Changes nothing.'),
    steps: [S.review], args: schema(),
    run: async (ctx) => { const r = await ctx.call(0, { project_id: ctx.projectId }, reviewText); return { review: reviewOf(r), findings: r.findings, summary: reviewText(r) }; },
  },
  {
    id: 'shorts', slash: ['/쇼츠', '/shorts'], local: true, readOnly: false, title: t('쇼츠 추천', 'Recommended shorts'),
    description: t('쇼츠로 쓸 만한 구간을 점수와 이유와 함께 추천하고 쇼츠 탭에 보여 줍니다. 아무것도 만들지 않습니다. pick 번호를 주면 그 구간 하나만 세로 초안으로 만듭니다.', 'Recommends segments that work as shorts, with score parts and reasons, and points at the Shorts tab. Creates nothing; pass pick to make that one row into a vertical draft.'),
    steps: [{ tool: 'recommend_shorts', title: t('쇼츠 구간 추천', 'Recommend segments') }, { tool: 'create_short', title: t('고른 구간 하나를 초안으로', 'Make the picked one a draft') }],
    args: schema({ pick: { type: 'integer', minimum: 1, maximum: 5, description: 'Row number from the recommendations to make into ONE vertical draft. Omit to only recommend.' } }),
    run: async (ctx) => {
      const found = await ctx.call(0, { project_id: ctx.projectId }, (r) => { const k = Array.isArray(r.rows) ? r.rows.length : 0; return t(`추천 ${k}개`, `${k} recommended`); });
      const rows = (Array.isArray(found.rows) ? found.rows as Result[] : []).map((r) => ({ n: r.n, start_ms: r.start_ms, end_ms: r.end_ms, score: r.score, hook_line: r.hook_line, why: r.why, warnings: r.warnings }));
      const pick = typeof ctx.args.pick === 'number' ? rows.find((r) => r.n === ctx.args.pick) : undefined;
      if (!pick) {
        ctx.skip(1, typeof ctx.args.pick === 'number' ? t('그 번호의 추천이 없어 건너뜀', 'no recommendation with that number') : t('추천만 보여 줌 · 쇼츠 탭에서 고르세요', 'recommend only; pick one in the Shorts tab'));
        return { recommendations: rows, summary: rows.length ? t(`쇼츠 추천 ${rows.length}개입니다. 오른쪽 쇼츠 탭에서 미리 보고 하나를 골라 만드세요.`, `${rows.length} recommended shorts. Preview them in the Shorts tab and make the one you want.`) : t('쇼츠로 만들 구간을 찾지 못했습니다.', 'no range that stands alone as a short') };
      }
      const made = await ctx.call(1, { project_id: ctx.projectId, start_ms: pick.start_ms, end_ms: pick.end_ms, template: 'clean' }, (r) => t(`초안 "${String(r.title)}"`, `draft "${String(r.title)}"`));
      return { recommendations: rows, short: { project_id: made.project_id, title: made.title, start_ms: pick.start_ms, end_ms: pick.end_ms }, summary: t(`${String(pick.n)}번 추천을 쇼츠 초안 하나로 만들었습니다.`, `Made recommendation ${String(pick.n)} into one shorts draft.`) };
    },
  },
  {
    id: 'thumbnails', slash: ['/썸네일', '/thumbnails'], local: true, readOnly: false, title: t('썸네일 추천', 'Thumbnail recommendations'),
    description: t('얼굴 클로즈업, 질문형, 키워드 카드 세 가지 썸네일을 측정값과 함께 추천하고 썸네일 탭에 보여 줍니다. 올리지는 않습니다.', 'Recommends three thumbnails (face close-up, question hook, keyword card) with measured signals and points at the Thumbnails tab. Nothing is uploaded.'),
    steps: [{ tool: 'recommend_thumbnails', title: t('썸네일 세 가지 추천', 'Recommend three thumbnails') }],
    args: schema(),
    run: async (ctx) => {
      const r = await ctx.call(0, { project_id: ctx.projectId }, (x) => { const k = Array.isArray(x.cards) ? x.cards.filter((c) => (c as Result).status === 'ok').length : 0; return t(`추천 ${k}개`, `${k} recommended`); });
      const thumbnails = (Array.isArray(r.cards) ? r.cards as Result[] : []).map((c) => ({ concept: c.concept, label: c.label, text: c.text, reason: c.reason, thumbnail_id: c.thumbnail_id, image_url: c.image_url, time_ms: c.time_ms, warnings: c.warnings }));
      return { thumbnails, summary: t(`썸네일 추천 ${thumbnails.length}개입니다. 오른쪽 썸네일 탭에서 문구를 고치고 "이걸로 정하기"를 누르세요.`, `${thumbnails.length} thumbnail recommendations. Edit the text in the Thumbnails tab and press "Use this".`) };
    },
  },
  {
    id: 'audio-check', slash: ['/소리점검', '/audio'], local: true, readOnly: true, title: t('소리 점검', 'Audio check'),
    description: t('클리핑, 잡음, 넓은 스테레오, 음량을 측정하고, 이전 내보내기가 있으면 원본과 비교합니다. 아무것도 바꾸지 않습니다.', 'Measures clipping, noise, stereo width and loudness, and compares the source with the previous export when there is one. Changes nothing.'),
    steps: [S.quality, { tool: 'compare_audio', title: t('이전 내보내기와 비교', 'Compare with the previous export') }], args: schema(),
    run: async (ctx) => {
      const q = await ctx.call(0, { project_id: ctx.projectId }, qualityText);
      const prev = q.previous_render as { render_id: string } | null | undefined;
      if (!prev) { ctx.skip(1, t('이전 내보내기가 없어 건너뜀', 'no previous export of this project')); return { quality: q, summary: qualityText(q) }; }
      const cmp = await ctx.call(1, { a: { project_id: ctx.projectId }, b: { render_id: prev.render_id } }, (r) => { const k = Array.isArray(r.flags) ? r.flags.length : 0; return t(k ? `차이 ${k}건` : '원본과 큰 차이 없음', k ? `${k} flag${k === 1 ? '' : 's'}` : 'no notable difference from the source'); });
      const flags = Array.isArray(cmp.flags) ? cmp.flags.length : 0, s = qualityText(q);
      return { quality: q, comparison: cmp, summary: t(`${s.ko} · 이전 내보내기와 차이 ${flags}건`, `${s.en}; ${flags} difference flags against the previous export`) };
    },
  },
  {
    id: 'arrange', slash: ['/배치', '/arrange'], local: true, readOnly: false, title: t('트랙에 배치', 'Arrange on tracks'),
    description: t('고른 미디어(또는 "A then B on V2 over C")를 순서대로 트랙에 놓은 초안을 만듭니다. V1은 이어 붙이고, 위 트랙은 전체 화면으로 덮습니다.', 'Makes a draft with the chosen media laid on tracks in order ("A then B on V2 over C"): V1 is appended end to end, an upper track covers the picture full frame.'),
    steps: [{ tool: 'list_media', title: t('미디어 찾기', 'Find the media') }, S.draft, { tool: 'place_clips', title: t('배치 계획', 'Plan the placement') }, { tool: 'apply_commands', title: t('트랙에 놓기', 'Place on the tracks') }],
    args: schema({
      items: { type: 'array', minItems: 1, maxItems: 64, items: placeItem, description: 'Media in order with their tracks.' },
      asset_ids: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string', minLength: 1, maxLength: 96 }, description: 'Selected media in order, all on `track`.' },
      track: { enum: ['V1', 'V2', 'V3', 'V4', 'A2', 'A3'], description: 'Track for asset_ids. Default V1.' },
      order: { type: 'string', minLength: 1, maxLength: 500, description: 'Plain order, e.g. "intro then demo on V2 over talk": names left of "over" go on the named track (V2 by default), names right of it on V1.' },
      fit: { enum: ['contain', 'cover', 'pip'], description: 'Upper video tracks: contain (default), cover or pip (30 % bottom-right).' },
    }),
    run: async (ctx) => {
      const lib = await ctx.call(0, {}, (r) => t(`미디어 ${Array.isArray(r.media) ? r.media.length : 0}개`, `${Array.isArray(r.media) ? r.media.length : 0} media items`));
      let items: Result[] | null = Array.isArray(ctx.args.items) ? ctx.args.items as Result[] : Array.isArray(ctx.args.asset_ids) ? (ctx.args.asset_ids as string[]).map((asset_id) => ({ asset_id, track: (ctx.args.track as string | undefined) ?? 'V1' })) : null;
      if (!items && typeof ctx.args.order === 'string') {
        const parsed = parseArrangement(ctx.args.order, (Array.isArray(lib.media) ? lib.media : []) as { asset_id: string; name: string }[]);
        if ('error' in parsed) { [1, 2, 3].forEach((n) => ctx.skip(n, t(`순서를 읽지 못함: ${parsed.error}`, `could not read the order: ${parsed.error}`))); return { summary: t(`배치하지 않았습니다: ${parsed.error}`, `nothing placed: ${parsed.error}`) }; }
        items = parsed.items;
      }
      if (!items?.length) { [1, 2, 3].forEach((n) => ctx.skip(n, t('배치할 미디어가 없음', 'no media to place'))); return { summary: t('items, asset_ids 또는 order로 미디어를 고르세요.', 'choose media with items, asset_ids or order') }; }
      const draft = await makeDraft(ctx, 1);
      const plan = await ctx.call(2, { project_id: draft, items, ...pick(ctx.args, ['fit']) }, (r) => text(r, t('배치 계획', 'placement plan')));
      await apply(ctx, 3, draft, plan, t('놓을 것이 없어 건너뜀', 'nothing to place'));
      return { placements: plan.placements, summary: text(plan, t('배치 완료', 'placed')) };
    },
  },
];
export const skillById = (id: unknown) => SKILLS.find((s) => s.id === id || (typeof id === 'string' && s.slash.includes(id)));
/** Public listing (GET /editor/skills, list_skills). */
export const listSkills = () => SKILLS.map((s) => ({ id: s.id, slash: s.slash, title: s.title, description: s.description, local: s.local, read_only: s.readOnly, steps: s.steps.map((x) => x.tool), args: s.args }));
