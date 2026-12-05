/** The one client of the skills routes (GET /editor/skills, POST/GET/DELETE /editor/skills/runs). The chat panel codes
 * against these shapes only. Every read is defensive: an older server answers 404, and the chat then offers the short
 * built-in list (the two local quick edits the editor has always had) with a "restart the server" note. */
import { api } from '../lib/api.ts';

export type Bi = { ko: string; en: string };
export interface Skill {
  id: string;
  /** Slash names without the leading "/". The first is the canonical one the menu shows: the English name. */
  slash: string[];
  title: Bi;
  description: Bi;
  /** Runs on this Mac: no subscription call. */
  local: boolean;
  /** Built-in fallback only: the local quick edit that stands in for the skill. */
  builtin?: 'silence' | 'captions';
}
export type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';
export interface SkillStep { n: number; tool: string; title: Bi; args_summary: string; status: StepStatus; summary: Bi | null; error?: { code?: string; hint?: string }; ms: number | null }
export type RunStatus = 'running' | 'ready' | 'failed' | 'cancelled';
export interface SkillRun {
  id: string; skill: string; project_id: string; status: RunStatus; steps: SkillStep[]; draft_id?: string;
  result: { summary?: Bi; review?: { errors?: number; warnings?: number; notes?: number }; shorts?: { project_id: string; title: string }[] } | null;
}

/** Shown when the route is missing. They run through the existing local assist, so they work on any server. */
export const BUILTIN_SKILLS: Skill[] = [
  { id: 'silence', slash: ['silence', '무음'], title: { ko: '무음 줄이기', en: 'Trim silence' }, description: { ko: '말이 없는 구간을 찾아 줄입니다', en: 'Finds and shortens the silent parts' }, local: true, builtin: 'silence' },
  { id: 'captions', slash: ['captions', '자막'], title: { ko: '자동 자막', en: 'Auto captions' }, description: { ko: '음성을 받아써 자막을 만듭니다', en: 'Transcribes speech into captions' }, local: true, builtin: 'captions' },
];

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const bi = (v: unknown, fallback = ''): Bi => {
  if (typeof v === 'string') return { ko: v, en: v };
  const o = v as { ko?: unknown; en?: unknown } | null;
  const ko = str(o?.ko) || str(o?.en) || fallback, en = str(o?.en) || str(o?.ko) || fallback;
  return { ko, en };
};
const ASCII = /^[a-z0-9][a-z0-9-]*$/i;
/** Slash names in menu order: the id when it is an English name ("auto-edit"), then the other English aliases, then
 * the rest (Korean). Every name keeps working; only which one is shown first changes. The server list is not edited. */
export function slashNames(id: string, names: readonly string[]): string[] {
  const all = [...(ASCII.test(id) ? [id] : []), ...names.filter((n) => ASCII.test(n)), ...names.filter((n) => !ASCII.test(n))];
  const out = all.filter((n, i) => all.findIndex((x) => x.toLowerCase() === n.toLowerCase()) === i);
  return out.length ? out : [id];
}
export function parseSkills(v: unknown): Skill[] | null {
  const list = Array.isArray(v) ? v : (v as { skills?: unknown } | null)?.skills;
  if (!Array.isArray(list)) return null;
  return list.flatMap((x) => {
    const s = x as Record<string, unknown> | null;
    if (!s || typeof s.id !== 'string' || !s.id) return [];
    const names = (Array.isArray(s.slash) ? s.slash : [s.slash]).map((n) => str(n).replace(/^\/+/, '').trim()).filter(Boolean);
    return [{ id: s.id, slash: slashNames(s.id, names), title: bi(s.title, s.id), description: bi(s.description), local: s.local === true }];
  });
}
const STEP = new Set<StepStatus>(['pending', 'running', 'done', 'skipped', 'failed']);
const RUN = new Set<RunStatus>(['running', 'ready', 'failed', 'cancelled']);
/** A status this build does not know stays "running" (run) or "pending" (step): never shown as a failure. */
export function parseRun(v: unknown): SkillRun | null {
  const r = ((v as { run?: unknown } | null)?.run ?? v) as Record<string, unknown> | null;
  if (!r || typeof r.id !== 'string' || !r.id) return null;
  const steps = (Array.isArray(r.steps) ? r.steps : []).flatMap((x, i): SkillStep[] => {
    const s = x as Record<string, unknown> | null;
    if (!s) return [];
    const e = s.error as { code?: unknown; hint?: unknown } | string | null | undefined;
    return [{
      n: typeof s.n === 'number' ? s.n : i + 1, tool: str(s.tool), title: bi(s.title, str(s.tool)), args_summary: str(s.args_summary),
      status: STEP.has(s.status as StepStatus) ? (s.status as StepStatus) : 'pending', summary: s.summary ? bi(s.summary) : null,
      ...(e ? { error: typeof e === 'string' ? { hint: e } : { code: str(e.code), hint: str(e.hint) } } : {}), ms: typeof s.ms === 'number' ? s.ms : null,
    }];
  });
  const res = r.result as Record<string, unknown> | null | undefined;
  return {
    id: r.id, skill: str(r.skill), project_id: str(r.project_id), status: RUN.has(r.status as RunStatus) ? (r.status as RunStatus) : 'running', steps,
    ...(typeof r.draft_id === 'string' && r.draft_id ? { draft_id: r.draft_id } : {}),
    result: res && typeof res === 'object' ? { ...(res.summary ? { summary: bi(res.summary) } : {}), ...(res.review && typeof res.review === 'object' ? { review: res.review as never } : {}), ...(Array.isArray(res.shorts) ? { shorts: res.shorts as never } : {}) } : null,
  };
}

const missing = (e: unknown) => (e as { status?: number } | null)?.status === 404;
/** `fallback`: the route is not there (older server); `skills` is then the built-in list. Other failures throw. */
export async function listSkills(): Promise<{ skills: Skill[]; fallback: boolean }> {
  try {
    const skills = parseSkills(await api.get<unknown>('/editor/skills'));
    return skills ? { skills, fallback: false } : { skills: BUILTIN_SKILLS, fallback: true };
  } catch (e) {
    if (missing(e)) return { skills: BUILTIN_SKILLS, fallback: true };
    throw e;
  }
}
const one = (id: string) => '/editor/skills/runs/' + encodeURIComponent(id);
export async function startRun(skill: string, projectId: string, args: Record<string, unknown>): Promise<string> {
  const r = await api.post<{ id?: unknown }>('/editor/skills/runs', { skill, project_id: projectId, ...(Object.keys(args).length ? { args } : {}) });
  if (typeof r?.id !== 'string' || !r.id) throw new Error('run id missing');
  return r.id;
}
export const getRun = async (id: string) => parseRun(await api.get<unknown>(one(id)));
export const stopRun = async (id: string) => parseRun(await api.delete<unknown>(one(id)));
/** The newest run of this project (to reconnect after a reload), or null: also when the route is missing. */
export async function latestRun(projectId: string): Promise<SkillRun | null> {
  try { return parseRun(((await api.get<{ run?: unknown }>('/editor/skills/runs/latest?projectId=' + encodeURIComponent(projectId))) ?? {}).run); } catch { return null; }
}
/** The server's hint first (it says how to fix the call), else the message. */
export function runErrorText(e: unknown): string {
  const body = e as { message?: string } | null;
  return body?.message || String(e);
}

/** Subsequence match, case-insensitive; '' matches everything. Lower is better; -1 = no match. */
export function fuzzy(query: string, text: string): number {
  const q = query.toLowerCase(), s = text.toLowerCase();
  if (!q) return 0;
  const at = s.indexOf(q);
  if (at >= 0) return at;
  let i = 0, gaps = 0, last = -1;
  for (let j = 0; j < s.length && i < q.length; j++) if (s[j] === q[i]) { if (last >= 0) gaps += j - last - 1; last = j; i++; }
  return i === q.length ? 100 + gaps : -1;
}
export function filterSkills(skills: readonly Skill[], query: string): Skill[] {
  const q = query.replace(/^\/+/, '');
  return skills.map((s, i) => ({ s, i, score: Math.min(...[...s.slash, s.id, s.title.ko, s.title.en].map((x) => fuzzy(q, x)).filter((n) => n >= 0), Infinity) }))
    .filter((x) => x.score !== Infinity).sort((a, b) => a.score - b.score || a.i - b.i).map((x) => x.s);
}
export const skillBySlash = (skills: readonly Skill[], name: string) => {
  const n = name.replace(/^\/+/, '').toLowerCase();
  return skills.find((s) => s.slash.some((x) => x.toLowerCase() === n) || s.id.toLowerCase() === n) ?? null;
};

/* Plain text is the main way in: "무음 구간을 잘라줘" runs the silence skill exactly as /silence would. The match is
 * keyword-only (no model call) and deliberately narrow, because a wrong guess edits the video:
 *   1. the text names exactly ONE skill (a second skill's noun anywhere means no match);
 *   2. it carries that skill's action ("무음" alone is a topic, "무음 잘라줘" is a request), or a phrase that is itself
 *      the action ("자동 편집", "auto captions", "transcribe");
 *   3. nothing else is left once the noun, the action and filler ("좀", "해줘", "please", "this video") are removed: a
 *      negation, a question, a condition or a second request ("…하고 인트로도 줄여줘") keeps it free text;
 *   4. the skill is in the list the server gave and runs on this computer. */
type Intent = { id: string; /** Self-sufficient request. */ full?: RegExp; noun?: RegExp; verb?: RegExp };
const INTENTS: Intent[] = [
  { id: 'auto-edit', full: /자동\s*편집|알아서\s*편집|\bauto[\s-]*edit\b/ },
  { id: 'silence', noun: /무음|침묵|말(?:이|을)?\s*(?:없는|안\s*하는)|\bdead\s*air\b|\bsilen(?:ces?|t)\b|\bpauses?\b/,
    verb: /잘라\s*내|잘라|자르기|줄여|줄이기|삭제|제거|없애|지워|쳐내|\b(?:cut|trim|remove|delete|shorten|strip|tighten)\b/ },
  { id: 'captions', full: /자동\s*자막|받아\s*쓰기|받아\s*써|\bauto[\s-]*(?:captions?|subtitles?)\b|\btranscribe\b/, noun: /자막|캡션|\b(?:captions?|subtitles?)\b/,
    verb: /만들어|만들기|생성|달아|넣어|입혀|추가|\b(?:make|generate|add|create)\b/ },
  { id: 'shorts', noun: /쇼츠|숏츠|숏폼|\bshorts\b/, verb: /만들어|만들기|뽑아|추천|찾아|골라|\b(?:make|create|find|pick|recommend|suggest)\b/ },
  { id: 'loudness', noun: /음량|볼륨|소리\s*크기|라우드니스|\b(?:loudness|volume)\b/, verb: /맞춰|맞추기|고르게|일정하게|\bnormali[sz]e\b/ },
];
/* Words that carry no instruction of their own. A leftover token must be made of these only. */
const FILLER = /^(?:(?:좀|해줘요?|해주세요|해줄래|해|하기|줘요?|주세요|줄래|주라|이|영상|비디오|전체|전부|모두|다|구간|부분|곳|들|한번|그냥|바로|지금|부탁해요?|부탁드려요|부탁드립니다)+(?:을|를|은|는|만|의|에서|에)?|을|를|은|는|만|의|please|pls|the|this|that|video|clip|all|whole|entire|in|from|of|out|my|can|could|you|for|me|now|parts?|sections?|gaps?|it|a|some|to|i|want|just)$/;
const MAX_INTENT_CHARS = 60;
/** The skill a plain-text request asks for, or null: see the four rules above. A slash command never comes here. */
export function skillForText(text: string, skills: readonly Skill[]): Skill | null {
  const s = text.trim().toLowerCase();
  if (!s || s.startsWith('/') || s.length > MAX_INTENT_CHARS) return null;
  const named = INTENTS.filter((x) => x.full?.test(s) || x.noun?.test(s));
  if (named.length !== 1) return null;
  const it = named[0]!, viaFull = !!it.full?.test(s);
  if (!viaFull && !(it.verb && it.verb.test(s))) return null;
  let rest = s;
  for (const re of viaFull ? [it.full!, it.noun, it.verb] : [it.noun!, it.verb!]) if (re) rest = rest.replace(new RegExp(re.source, 'g'), ' ');
  if (rest.split(/[\s.,!?~·…]+/).some((w) => w && !FILLER.test(w))) return null;
  return skills.find((x) => x.id === it.id && x.local) ?? null;
}
