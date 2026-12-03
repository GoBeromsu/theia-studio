/** Crew command: provider-neutral routing of ONE free-text prompt (Korean or English) to crew roles, plus the
 * prompt-preset record and the typed command a provider may PROPOSE. Pure: no I/O, no model, no provider.
 * Shared by the web composer (CrewPanel), the server tool module (crew-command-tools.ts), and the offline CLI
 * (scripts/crew-command.ts), so a route shown in the UI, returned over MCP, and printed by the CLI is the same.
 *
 * Boundaries (also returned by crewCapabilities()):
 * - Routing is deterministic keyword matching with the matched words returned as the explanation. No match = no
 *   role (never a silent default role), and a manual role choice always wins over the route.
 * - A preset stores a name, a prompt, an optional role choice and optional translation languages. It NEVER stores
 *   consent, sharing (caption text / frames), provider/model choices, or any publish setting; applying a preset
 *   turns none of those on.
 * - A provider may only propose a CrewCommand. Deterministic tools validate and execute it; running the crew
 *   (which spends subscription calls) still needs the owner's per-run consent in the existing crew job route. */

export const CREW_ROLES = ['cut', 'audio', 'caption', 'motion', 'color', 'translate'] as const;
export type CrewRole = (typeof CREW_ROLES)[number];
export const isCrewRole = (v: unknown): v is CrewRole => typeof v === 'string' && (CREW_ROLES as readonly string[]).includes(v);
export const CREW_LANGS = ['en', 'ko', 'ja', 'zh', 'es', 'de', 'fr', 'vi', 'id', 'pt'] as const;
export type CrewLang = (typeof CREW_LANGS)[number];
export const CREW_COMMAND_VERSION = 1;
export const CREW_PROMPT_MAX = 1600;
export const CREW_PRESET_LIMITS = { name: 60, presets: 50 } as const;

type Rule = { re: RegExp; word: string };
const w = (word: string, re?: RegExp): Rule => ({ word, re: re ?? new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') });
const en = (word: string) => w(word, new RegExp(`\\b${word}`, 'i'));
/** Keywords per role. Korean stems match inside words (자르/잘라 ...); English words match at a word start. */
const RULES: Record<CrewRole, Rule[]> = {
  cut: [w('컷'), w('자르'), w('잘라'), w('무음'), w('침묵'), w('늘어지'), w('머뭇'), w('반복'), w('줄여'), w('줄이'), w('군더더기'), w('편집점'), en('cut'), en('trim'), en('silen'), en('pause'), en('shorten'), en('tighten'), en('retake'), w('dead air', /\bdead air\b/i), en('jump cut')],
  audio: [w('음량'), w('소리'), w('볼륨'), w('오디오'), w('잡음'), w('노이즈'), w('배경음'), w('음악'), w('라우드니스'), en('audio'), en('volume'), en('loud'), en('sound'), en('noise'), en('music'), en('normaliz')],
  caption: [w('자막'), w('오탈자'), w('맞춤법'), w('띄어쓰기'), en('caption'), en('subtitle'), en('typo'), en('spelling')],
  motion: [w('모션'), w('그래픽'), w('제목'), w('타이틀'), w('확대'), w('줌'), w('강조'), w('애니메이션'), en('motion'), en('graphic'), en('title'), en('zoom'), en('callout'), en('animat'), en('lower third'), en('emphasi')],
  color: [w('색'), w('밝기'), w('밝게'), w('어둡'), w('노출'), w('채도'), w('룩'), w('화면 페이드'), en('colou?r'), en('grade'), en('grading'), en('exposure'), en('bright'), en('saturat'), en('lut'), w('look', /\b(?:a|the|calm|cinematic|warm|cool) look\b/i)],
  translate: [w('번역'), w('다국어'), en('translat'), en('localiz')],
};
/** Language names that, with the translate role, become target languages. */
const LANG_NAMES: Record<CrewLang, RegExp> = {
  en: /영어|영문|\benglish\b/i, ko: /한국어|한글로|\bkorean\b/i, ja: /일본어|일어|\bjapanese\b/i, zh: /중국어|\bchinese\b/i, es: /스페인어|\bspanish\b/i,
  de: /독일어|\bgerman\b/i, fr: /프랑스어|불어|\bfrench\b/i, vi: /베트남어|\bvietnamese\b/i, id: /인도네시아어|\bindonesian\b/i, pt: /포르투갈어|\bportuguese\b/i,
};
/** A clause with one of these asks NOT to touch what it names ("자막은 그대로", "don't touch the audio"). */
const NEGATION = /말고|빼고|그대로|건드리지|바꾸지|손대지|하지\s*마|제외|\bdon'?t\b|\bdo not\b|\bwithout\b|\bexcept\b|\bleave\b|\bno\b|\bnot\b/i;
const CLAUSE = /[.,;!?\n]+|\s그리고\s|\s하고\s|\band\b|\bbut\b|\bthen\b/i;

export interface RoleReason { role: CrewRole; matched: string[] }
export interface CrewRoute {
  version: typeof CREW_COMMAND_VERSION;
  /** Script of the prompt: decides nothing, shown so the explanation reads in the owner's language. */
  language: 'ko' | 'en' | 'mixed' | 'unknown';
  /** Routed roles in CREW_ROLES order. Empty when nothing matched: the caller must ask, never guess. */
  roles: CrewRole[];
  reasons: RoleReason[];
  /** Roles only mentioned in a "don't touch" clause. */
  excluded: RoleReason[];
  /** Target languages named in the prompt (only meaningful with translate). */
  languages: CrewLang[];
  /** What the routed roles would need the owner to share. Never switched on by routing. */
  needs: { captionText: boolean; frames: 'optional' | 'unused' };
}

export function promptLanguage(text: string): CrewRoute['language'] {
  const hangul = text.match(/[\uac00-\ud7a3]/g)?.length ?? 0, latin = text.match(/[A-Za-z]/g)?.length ?? 0;
  if (!hangul && !latin) return 'unknown';
  if (!latin) return 'ko';
  if (!hangul || hangul < latin * 0.5) return 'en';
  // Here hangul >= latin / 2, so 'mixed' is reached only at exactly two Latin letters per Hangul syllable.
  return latin >= hangul * 2 ? 'mixed' : 'ko';
}

/** Route one prompt. Deterministic and explainable: every routed role lists the words that chose it. */
export function routeCrewPrompt(prompt: string): CrewRoute {
  const text = String(prompt ?? '').slice(0, CREW_PROMPT_MAX);
  const pos = new Map<CrewRole, Set<string>>(), neg = new Map<CrewRole, Set<string>>();
  for (const clause of text.split(CLAUSE)) {
    if (!clause?.trim()) continue;
    const negated = NEGATION.test(clause);
    for (const r of CREW_ROLES) for (const rule of RULES[r]) if (rule.re.test(clause)) {
      const m = negated ? neg : pos; if (!m.has(r)) m.set(r, new Set()); m.get(r)!.add(rule.word);
    }
  }
  const languages = CREW_LANGS.filter((l) => LANG_NAMES[l].test(text));
  // "영어로 / into Japanese" alone is a translation ask when captions are the subject.
  if (!pos.has('translate') && languages.length && /(?:어로|문으로)|\binto\b|\bin (?:english|korean|japanese|chinese|spanish|german|french|vietnamese|indonesian|portuguese)\b/i.test(text) && (pos.has('caption') || /자막|caption|subtitle/i.test(text)))
    pos.set('translate', new Set(['→ ' + languages.join(',')]));
  // Translation only edits stored translations: a caption mention that only names the target is not a caption job.
  if (pos.has('translate') && pos.has('caption') && [...pos.get('caption')!].every((x) => ['자막', 'caption', 'subtitle'].includes(x))) pos.delete('caption');
  const roles = CREW_ROLES.filter((r) => pos.has(r));
  const reasons = roles.map((role) => ({ role, matched: [...pos.get(role)!] }));
  const excluded = CREW_ROLES.filter((r) => neg.has(r) && !pos.has(r)).map((role) => ({ role, matched: [...neg.get(role)!] }));
  return { version: CREW_COMMAND_VERSION, language: promptLanguage(text), roles, reasons, excluded, languages: roles.includes('translate') ? languages : [], needs: { captionText: roles.includes('caption') || roles.includes('translate'), frames: roles.includes('motion') ? 'optional' : 'unused' } };
}

/** Manual choice wins over the route; the difference is returned so the UI and CLI can say what was overridden. */
export function resolveCrewRoles(route: Pick<CrewRoute, 'roles'>, manual?: readonly CrewRole[] | null) {
  if (!manual?.length) return { roles: [...route.roles], source: 'route' as const, added: [] as CrewRole[], removed: [] as CrewRole[] };
  const roles = CREW_ROLES.filter((r) => manual.includes(r));
  return { roles, source: 'manual' as const, added: roles.filter((r) => !route.roles.includes(r)), removed: route.roles.filter((r) => !roles.includes(r)) };
}

const ROLE_LABEL: Record<CrewRole, { ko: string; en: string }> = {
  cut: { ko: '컷', en: 'Cut' }, audio: { ko: '음성', en: 'Audio' }, caption: { ko: '자막', en: 'Captions' }, motion: { ko: '모션', en: 'Motion' }, color: { ko: '색', en: 'Color' }, translate: { ko: '번역', en: 'Translate' },
};
export const crewRoleLabel = (r: CrewRole, lang: 'ko' | 'en' = 'ko') => ROLE_LABEL[r][lang];
/** One line per routed role: "컷: 무음, 잘라" / "Cut: silence, trim". */
export function explainCrewRoute(route: CrewRoute, lang: 'ko' | 'en' = 'ko'): string[] {
  if (!route.roles.length) return [lang === 'ko' ? '맞는 담당을 찾지 못했습니다. 담당을 직접 고르세요.' : 'No role matched. Pick the roles yourself.'];
  return [
    ...route.reasons.map((x) => `${crewRoleLabel(x.role, lang)}: ${x.matched.join(', ')}`),
    ...route.excluded.map((x) => `${crewRoleLabel(x.role, lang)}: ${lang === 'ko' ? '제외' : 'excluded'} (${x.matched.join(', ')})`),
  ];
}

/* ---------- presets ---------- */
export interface CrewPresetInput { name: string; prompt: string; /** null/absent = route the prompt when applied. */ roles?: CrewRole[] | null; languages?: CrewLang[] }
export interface CrewPreset extends CrewPresetInput { id: string; roles: CrewRole[] | null; createdAt: string; updatedAt: string }
/** Keys a preset may never carry: consent, sharing, provider/model, publishing. Rejected, not dropped. */
export const CREW_PRESET_FORBIDDEN = ['consent', 'shareText', 'shareFrames', 'share_text', 'share_frames', 'share', 'provider', 'model', 'effort', 'overrides', 'publish', 'visibility', 'privacy'] as const;
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** Validated preset input, or an English reason (tool hint). */
export function parseCrewPresetInput(v: unknown): CrewPresetInput | string {
  if (!plain(v)) return 'preset must be an object {name, prompt, roles?, languages?}';
  const bad = Object.keys(v).find((k) => (CREW_PRESET_FORBIDDEN as readonly string[]).includes(k));
  if (bad) return `${bad} cannot be saved in a preset: consent, sharing, provider and publishing are chosen per run`;
  const extra = Object.keys(v).find((k) => !['name', 'prompt', 'roles', 'languages', 'id'].includes(k));
  if (extra) return `${extra} is not a preset field; allowed: name, prompt, roles, languages`;
  const name = typeof v.name === 'string' ? v.name.trim() : '';
  if (!name || name.length > CREW_PRESET_LIMITS.name || /[\u0000-\u001f]/.test(name)) return `name must be 1-${CREW_PRESET_LIMITS.name} characters`;
  const prompt = typeof v.prompt === 'string' ? v.prompt.trim() : '';
  if (!prompt || prompt.length > CREW_PROMPT_MAX) return `prompt must be 1-${CREW_PROMPT_MAX} characters`;
  let roles: CrewRole[] | null = null;
  if (v.roles !== undefined && v.roles !== null) {
    if (!Array.isArray(v.roles) || !v.roles.length || !v.roles.every(isCrewRole) || new Set(v.roles).size !== v.roles.length) return `roles must be null or distinct values of: ${CREW_ROLES.join(', ')}`;
    roles = CREW_ROLES.filter((r) => (v.roles as string[]).includes(r));
  }
  let languages: CrewLang[] | undefined;
  if (v.languages !== undefined) {
    if (!Array.isArray(v.languages) || v.languages.length > CREW_LANGS.length || !v.languages.every((l) => (CREW_LANGS as readonly unknown[]).includes(l)) || new Set(v.languages).size !== v.languages.length) return `languages must be distinct values of: ${CREW_LANGS.join(', ')}`;
    languages = CREW_LANGS.filter((l) => (v.languages as string[]).includes(l));
  }
  return { name, prompt, roles, ...(languages?.length ? { languages } : {}) };
}
/** What applying a preset sets in a composer: prompt, roles (manual or routed), languages. Sharing stays off. */
export function applyCrewPreset(p: Pick<CrewPreset, 'prompt' | 'roles' | 'languages'>) {
  const route = routeCrewPrompt(p.prompt), resolved = resolveCrewRoles(route, p.roles);
  return { prompt: p.prompt, route, ...resolved, languages: p.languages?.length ? [...p.languages] : route.languages, shareText: false as const, shareFrames: false as const, consent: false as const };
}

/* ---------- typed commands a provider may propose ---------- */
export type CrewCommand =
  | { kind: 'route'; prompt: string; roles?: CrewRole[] }
  | { kind: 'list_presets' }
  | { kind: 'save_preset'; preset: CrewPresetInput; id?: string }
  | { kind: 'apply_preset'; id: string }
  | { kind: 'delete_preset'; id: string };
export const CREW_COMMAND_KINDS = ['route', 'list_presets', 'save_preset', 'apply_preset', 'delete_preset'] as const;
const ID_RE = /^[a-z0-9-]{1,64}$/;
export function parseCrewCommand(v: unknown): CrewCommand | string {
  if (!plain(v) || typeof v.kind !== 'string' || !(CREW_COMMAND_KINDS as readonly string[]).includes(v.kind)) return `command.kind must be one of: ${CREW_COMMAND_KINDS.join(', ')}`;
  const only = (keys: string[]) => Object.keys(v).find((k) => k !== 'kind' && !keys.includes(k));
  switch (v.kind) {
    case 'route': {
      if (only(['prompt', 'roles'])) return `route takes prompt and roles only`;
      if (typeof v.prompt !== 'string' || !v.prompt.trim() || v.prompt.length > CREW_PROMPT_MAX) return `prompt must be 1-${CREW_PROMPT_MAX} characters`;
      if (v.roles !== undefined && (!Array.isArray(v.roles) || !v.roles.every(isCrewRole))) return `roles must be values of: ${CREW_ROLES.join(', ')}`;
      return { kind: 'route', prompt: v.prompt, ...(v.roles ? { roles: v.roles as CrewRole[] } : {}) };
    }
    case 'list_presets': return only([]) ? 'list_presets takes no arguments' : { kind: 'list_presets' };
    case 'save_preset': {
      if (only(['preset', 'id'])) return 'save_preset takes preset and id only';
      if (v.id !== undefined && (typeof v.id !== 'string' || !ID_RE.test(v.id))) return 'id must be a preset id';
      const p = parseCrewPresetInput(v.preset); if (typeof p === 'string') return p;
      return { kind: 'save_preset', preset: p, ...(typeof v.id === 'string' ? { id: v.id } : {}) };
    }
    default: {
      if (only(['id'])) return `${v.kind} takes id only`;
      if (typeof v.id !== 'string' || !ID_RE.test(v.id)) return 'id must be a preset id';
      return { kind: v.kind as 'apply_preset' | 'delete_preset', id: v.id };
    }
  }
}

/** Machine-readable description of this surface for MCP/CLI clients and providers. */
export function crewCapabilities() {
  return {
    version: CREW_COMMAND_VERSION,
    roles: CREW_ROLES.map((r) => ({ id: r, label: ROLE_LABEL[r], keywords: RULES[r].map((x) => x.word) })),
    languages: CREW_LANGS,
    commandKinds: CREW_COMMAND_KINDS,
    boundaries: {
      provider: 'Neutral: routing, presets and commands never call a model or pick a provider. Provider/model come from agent settings or a per-run override in the crew job; an unavailable provider fails that run (no silent fallback).',
      proposals: 'A provider may only propose a CrewCommand. crew tools validate it (parseCrewCommand) and execute it deterministically; edit commands still go through applyCommands inside the existing crew job.',
      dryRun: 'save_preset and delete_preset accept dry_run: they validate and return what would change, writing nothing. route and apply_preset never write.',
      permission: 'Starting the crew is NOT a crew command: it needs POST /editor/crew/jobs with consent:true from the owner for that run. Presets cannot store consent.',
      paid: 'Only a crew job spends subscription calls. POST /editor/crew/plan reports planned calls per role at no cost.',
      evidence: 'Each crew job keeps receipts (events) and per-role steps; GET /editor/crew/jobs/:id. Preset writes return the stored record.',
      undo: 'A crew result is a proposal reviewed before it is applied (the editor undo stack covers it). delete_preset returns the deleted record; save_preset with that record restores it.',
      sharing: 'Text-only vs frames: caption text is sent only to caption/translate when the owner turns it on for the run; frames (scene stills) only to motion when turned on. Routing reports needs but never turns sharing on, and presets cannot store it. No publishing or public sharing exists here.',
    },
    schema: {
      command: { oneOf: [
        { type: 'object', required: ['kind', 'prompt'], additionalProperties: false, properties: { kind: { const: 'route' }, prompt: { type: 'string', maxLength: CREW_PROMPT_MAX }, roles: { type: 'array', items: { enum: [...CREW_ROLES] } } } },
        { type: 'object', required: ['kind'], additionalProperties: false, properties: { kind: { const: 'list_presets' } } },
        { type: 'object', required: ['kind', 'preset'], additionalProperties: false, properties: { kind: { const: 'save_preset' }, id: { type: 'string' }, preset: { $ref: '#/preset' } } },
        { type: 'object', required: ['kind', 'id'], additionalProperties: false, properties: { kind: { enum: ['apply_preset', 'delete_preset'] }, id: { type: 'string' } } },
      ] },
      preset: { type: 'object', required: ['name', 'prompt'], additionalProperties: false, properties: { name: { type: 'string', maxLength: CREW_PRESET_LIMITS.name }, prompt: { type: 'string', maxLength: CREW_PROMPT_MAX }, roles: { type: ['array', 'null'], items: { enum: [...CREW_ROLES] } }, languages: { type: 'array', items: { enum: [...CREW_LANGS] } } } },
    },
  };
}
