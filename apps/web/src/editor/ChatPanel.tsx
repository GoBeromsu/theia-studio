import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowUp, AtSign, Check, ChevronRight, CircleAlert, Clock, Ellipsis, LoaderCircle, Minus, Plus, Sparkles, Square, X } from 'lucide-react';
import { durationOf, sequenceCaptions, sequenceMarkers, type CaptionLang, type EditorAsset, type EditorProject } from '../../../../contracts/editor.ts';
import { routeCrewPrompt } from '../../../../contracts/crew-command.ts';
import { errorText } from '../lib/api.ts';
import { clipStart, shortTime } from './model.ts';
import { ROLE_COPY, ROLE_IDS, type DirectorRoleId } from './DirectorPanel.tsx';
import { callProgress, pillLabel, useCrew, type CrewController, type CrewJob } from './CrewPanel.tsx';
import { assignedModel, subscriptionOf, type AgentRole } from './agentSettings.tsx';
import { useComposerConnections, type ConnectionView } from './composerConnections.ts';
import type { Proposal } from './Assistant.tsx';
import { AUTO_EDIT_KEY, autoEditOn, loadThread, saveThread, setAutoEdit, upsert, type ErrorAction, type Mention, type RunState, type StepState, type ThreadItem, type ThreadStep } from './chatThread.ts';
import { filterSkills, getRun, latestRun, listSkills, localSkillFor, skillBySlash, startRun, stopRun, type Bi, type Skill, type SkillRun } from './skillsClient.ts';
import { useTheiaLocale, type TheiaLocale } from './theiaLocale.ts';
import { Checkbox, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Tip } from './ui/index.ts';
import './chat.css';

/* The right-hand chat panel: a thread per project and one composer under it, the pattern of Claude, Codex, Cursor and
 * Grok. A slash command runs a skill (skillsClient.ts); free text goes down the crew path of the shared controller
 * (useCrew: the same routing, sharing opt-ins and per-run consent as the crew controls behind ⋯); a request that one
 * local skill covers runs that skill instead. Nothing is requested while typing: every request follows a send, a
 * pick or a button. */

const bi = (ko: string, en: string): Bi => ({ ko, en });
const same = (s: string): Bi => ({ ko: s, en: s });
let seq = 0;
const uid = (p: string) => `${p}:${Date.now().toString(36)}${(seq++).toString(36)}`;

export type ComposerNeed = { role: DirectorRoleId; providerId: string; label: string; subscription: string; connected: boolean; hint: string };
/** What each role would run on and whether that subscription can take a request now. A connections answer wins over
 * the settings snapshot; a role without any provider counts as not connected only when the server said so. */
export function composerNeeds(c: Pick<CrewController, 'data' | 'overrides'>, roles: readonly DirectorRoleId[], views: readonly ConnectionView[] | null): ComposerNeed[] {
  return roles.map((role) => {
    const mapped = assignedModel(c.data, role as AgentRole);
    const providerId = c.overrides[role]?.provider ?? mapped?.provider?.id ?? c.data?.recommended ?? '';
    const p = c.data?.providers.find((x) => x.id === providerId) ?? null, v = views?.find((x) => x.id === providerId) ?? null;
    const known = !!c.data || !!views;
    const connected = v ? v.connected && (p ? p.available : true) : p ? p.available : !known;
    return { role, providerId, label: v?.label || p?.label || providerId, subscription: v?.subscription || (p ? subscriptionOf(p) : ''), connected, hint: v?.loginHint || '' };
  });
}

export type MentionContext = { timeMs: number; range: { startMs: number; endMs: number } | null; selectedId: string | null };
/** Things in the project an "@" can point at: now, the In/Out range, clips by name and time, markers, and captions
 * that contain the typed words (captions only once something is typed: there can be hundreds). */
export function mentionOptions(project: EditorProject, assets: readonly EditorAsset[], ctx: MentionContext, query: string, locale: TheiaLocale): Mention[] {
  const en = locale === 'en', q = query.trim().toLowerCase();
  const span = (a: number, b: number) => `${shortTime(a)}–${shortTime(b)}`;
  const out: Mention[] = [{ kind: 'time', label: `${en ? 'Now' : '지금 위치'} ${shortTime(ctx.timeMs)}`, startMs: Math.round(ctx.timeMs) }];
  if (ctx.range) out.push({ kind: 'range', label: `In/Out ${span(ctx.range.startMs, ctx.range.endMs)}`, startMs: Math.round(ctx.range.startMs), endMs: Math.round(ctx.range.endMs) });
  for (const c of project.clips) {
    const at = clipStart(project, c.id), name = assets.find((a) => a.id === c.assetId)?.name || (en ? 'Clip' : '클립');
    out.push({ kind: 'clip', label: `${name} ${span(at, at + c.outMs - c.inMs)}`, clipId: c.id, startMs: at, endMs: at + c.outMs - c.inMs });
  }
  for (const m of sequenceMarkers(project)) out.push({ kind: 'marker', label: `${en ? 'Marker' : '마커'} ${m.label || ''} ${shortTime(m.seqMs)}`.replace(/\s+/g, ' '), startMs: m.seqMs });
  const hit = out.filter((m) => !q || m.label.toLowerCase().includes(q));
  if (!q) return hit.slice(0, 12);
  const said = sequenceCaptions(project).filter((c) => c.text.toLowerCase().includes(q)).slice(0, 6)
    .map((c): Mention => ({ kind: 'caption', label: `“${c.text.slice(0, 28)}” ${shortTime(c.seqStartMs)}`, clipId: c.clipId, startMs: c.seqStartMs, endMs: c.seqEndMs }));
  return [...hit, ...said].slice(0, 14);
}
/** Mentions as the structured context a run receives. */
export const mentionContext = (m: readonly Mention[]) => m.map((x) => ({ type: x.kind, label: x.label, ...(x.clipId ? { clip_id: x.clipId } : {}), ...(x.assetId ? { asset_id: x.assetId } : {}), ...(x.startMs !== undefined ? { start_ms: x.startMs } : {}), ...(x.endMs !== undefined ? { end_ms: x.endMs } : {}) }));
/** The crew request has one text field: the mentions ride in it as exact ids and sequence ms. */
export function withContext(text: string, m: readonly Mention[]): string {
  if (!m.length) return text;
  return `${text}\n[context] ${m.map((x) => [x.kind, x.clipId ? `clip_id=${x.clipId}` : '', x.assetId ? `asset_id=${x.assetId}` : '', x.startMs !== undefined ? `seq_ms=${x.startMs}${x.endMs !== undefined ? `-${x.endMs}` : ''}` : ''].filter(Boolean).join(' ')).join('; ')}`;
}

const AGENT_STATE: Record<string, StepState> = { waiting: 'pending', thinking: 'running', acting: 'running', done: 'done', partial: 'done', failed: 'failed' };
/** A crew job as run-card lines: each agent is a heading, its edits follow. Tool and model names sit behind the expander. */
export function crewSteps(job: Pick<CrewJob, 'agents'>): ThreadStep[] {
  return job.agents.flatMap((a) => [
    { key: a.role, head: true, title: same(a.title), status: AGENT_STATE[a.state] ?? 'pending', summary: same(a.state === 'failed' ? a.error || a.activity : a.activity), tool: [a.provider, a.model].filter(Boolean).join(' · '), args: callProgress(a) },
    ...a.steps.map((s, i): ThreadStep => ({ key: `${a.role}:${i}`, title: same(s.summary), status: 'done', summary: same(''), tool: s.op, args: s.target ? [s.target.lane, s.target.clipId, s.target.seqStartMs !== undefined ? `${s.target.seqStartMs}–${s.target.seqEndMs ?? ''}ms` : ''].filter(Boolean).join(' ') : '' })),
  ]);
}
export function skillSteps(run: Pick<SkillRun, 'steps'>): ThreadStep[] {
  return run.steps.map((s) => ({ key: String(s.n), title: s.title, status: s.status, summary: s.status === 'failed' && s.error?.hint ? same(s.error.hint) : s.summary ?? same(''), tool: s.tool, args: s.args_summary }));
}

const EXAMPLES: Bi[] = [bi('인트로를 더 짧게 잘라줘', 'Make the intro shorter'), bi('말이 없는 구간을 줄여줘', 'Cut the silent parts'), bi('자막 오타를 고쳐줘', 'Fix the caption typos')];
const TOP_SKILLS = ['auto-edit', 'silence', 'captions', 'shorts'];

export type ChatPanelProps = {
  project: EditorProject;
  projectId: string;
  assets: readonly EditorAsset[];
  /** Bumped by the keymap action (⌘K, /): focus the input. */
  focusRequest: number;
  timeMs: number;
  range: { startMs: number; endMs: number } | null;
  selectedId: string | null;
  /** The proposal under review in the editor (crew or local quick edit), with whether its preview is showing. */
  proposal: Proposal | null;
  preview: boolean;
  /** Local quick edit: busy text ('' = idle) and its last error. */
  localBusy: string;
  localError: string;
  /** A proposal is under review or media is importing: nothing may start. */
  blocked: boolean;
  saveState: string;
  /** Bumped when an import filled a project that had no clips. */
  importedRequest: number;
  /** The crew controls (roles, sharing, presets, call count, proposal review): closed by default. */
  details: boolean;
  onDetails: (open: boolean) => void;
  detailsSlot: ReactNode;
  onLocal: (kind: 'silence' | 'captions') => void;
  onOpenSettings: () => void;
  onOpenDraft: (projectId: string) => void;
  onCompare: () => void;
  onDiscard: () => void;
  onImport: () => void;
  onSeek: (ms: number) => void;
  onSelectClip: (id: string) => void;
  onSetRange: (startMs: number, endMs: number) => void;
  /** Tests: poll interval of a skill run. */
  pollMs?: number;
};

export function ChatPanel(p: ChatPanelProps) {
  const c = useCrew();
  return c ? <Chat {...p} c={c} /> : null;
}

type Menu = { kind: 'slash'; query: string } | { kind: 'mention'; query: string; from: number } | null;

function Chat({ c, project, projectId, assets, focusRequest, timeMs, range, selectedId, proposal, preview, localBusy, localError, blocked, saveState, importedRequest, details, onDetails, detailsSlot, onLocal, onOpenSettings, onOpenDraft, onCompare, onDiscard, onImport, onSeek, onSelectClip, onSetRange, pollMs = 700 }: ChatPanelProps & { c: CrewController }) {
  const { locale, t } = useTheiaLocale();
  const say = (v: Bi) => (locale === 'en' ? v.en : v.ko);
  const conn = useComposerConnections();
  const [items, setItems] = useState<ThreadItem[]>(() => loadThread(projectId));
  const [text, setText] = useState(''), [mentions, setMentions] = useState<Mention[]>([]);
  const [caret, setCaret] = useState(0), [index, setIndex] = useState(0), [closed, setClosed] = useState('');
  const [catalog, setCatalog] = useState<{ skills: Skill[]; fallback: boolean } | null>(null);
  const [active, setActive] = useState<{ id: string; item: string; skill: string } | null>(null);
  const [localRun, setLocalRun] = useState<string | null>(null);
  const [liveProposal, setLiveProposal] = useState<string | null>(null);
  const [auto, setAuto] = useState(autoEditOn), [pendingAuto, setPendingAuto] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null), log = useRef<HTMLDivElement>(null), atBottom = useRef(true);
  const push = useCallback((item: ThreadItem) => setItems((v) => upsert(v, item)), []);
  // Another project: its own thread. The panel stays mounted (the crew controls behind ⋯ keep their job), so the
  // thread state is swapped here, during render, before anything of the old project can be saved under the new id.
  const shown = useRef(projectId);
  if (shown.current !== projectId) {
    shown.current = projectId;
    setItems(loadThread(projectId)); setText(''); setMentions([]); setActive(null); setLocalRun(null); setLiveProposal(null); setPendingAuto(false);
  }
  const skills = catalog?.skills ?? [];

  useEffect(() => saveThread(projectId, items), [projectId, items]);

  // The skill list is read once when the panel opens (and again on ⌘K when it was missing): never while typing.
  const loadSkills = useCallback(() => listSkills().then(setCatalog).catch(() => setCatalog((v) => v ?? { skills: [], fallback: true })), []);
  useEffect(() => { void loadSkills(); }, [loadSkills]);
  // Reconnect to a skill run that was going when the page closed.
  useEffect(() => {
    let live = true;
    void latestRun(projectId).then((run) => {
      if (!live || !run || run.status !== 'running') return;
      setActive((a) => a ?? { id: run.id, item: 'skill:' + run.id, skill: run.skill });
    });
    return () => { live = false; };
  }, [projectId]);

  useEffect(() => {
    if (!focusRequest) return;
    if (catalog?.fallback) void loadSkills();
    conn.refresh();
    field.current?.focus({ preventScroll: true });
  }, [focusRequest]);
  // Grow with the text; the stylesheet caps it at about eight lines.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = el.scrollHeight + 'px';
  }, [text, details]);
  // Follow new items only when the reader is already at the bottom.
  useLayoutEffect(() => { const el = log.current; if (el && atBottom.current) el.scrollTop = el.scrollHeight; }, [items, details]);

  const running = c.running || !!active || !!localRun;
  const skillTitle = (id: string) => skills.find((s) => s.id === id)?.title ?? same(id);

  // ── Skill runs ───────────────────────────────────────────────────────────────────────────────────────────────
  const showRun = useCallback((item: string, run: SkillRun, title: Bi) => {
    push({ id: item, kind: 'run', source: 'skill', title, status: run.status, steps: skillSteps(run) });
    if (run.status === 'running') return;
    if (run.status === 'failed') {
      const bad = run.steps.find((s) => s.status === 'failed');
      push({ id: item + ':error', kind: 'error', text: bad?.error?.hint ? same(bad.error.hint) : bi('스킬이 끝나지 못했습니다. 원본은 그대로입니다.', 'The skill did not finish. The original is unchanged.'), action: { type: 'skill', skill: run.skill } });
    } else if (run.status === 'ready') {
      const r = run.result?.review, summary = run.result?.summary ?? bi('끝났습니다.', 'Done.');
      const counts = r ? [bi(`오류 ${r.errors ?? 0}`, `${r.errors ?? 0} errors`), bi(`주의 ${r.warnings ?? 0}`, `${r.warnings ?? 0} warnings`), bi(`참고 ${r.notes ?? 0}`, `${r.notes ?? 0} notes`)] : [];
      if (run.draft_id) push({ id: item + ':proposal', kind: 'proposal', summary, counts, draftId: run.draft_id });
      else push({ id: item + ':done', kind: 'assistant', text: summary });
    }
  }, [push]);
  useEffect(() => {
    if (!active?.id) return;
    let live = true, timer: ReturnType<typeof setTimeout>, misses = 0;
    const tick = async () => {
      try {
        const run = await getRun(active.id);
        if (!live) return;
        if (run) { misses = 0; showRun(active.item, run, skillTitle(active.skill || run.skill)); if (run.status !== 'running') return setActive(null); }
      } catch (e) {
        if (!live) return;
        // A lost connection is retried; a run the server no longer knows ends here.
        if ((e as { status?: number } | null)?.status === 404 || ++misses > 8) {
          setItems((v) => v.map((x) => (x.id === active.item && x.kind === 'run' ? { ...x, status: 'interrupted' } : x)));
          push({ id: active.item + ':error', kind: 'error', text: bi(`진행 상황을 읽지 못했습니다. ${errorText(e)}`, `Could not read the progress. ${errorText(e)}`), action: { type: 'recheck' } });
          return setActive(null);
        }
      }
      timer = setTimeout(tick, pollMs);
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  }, [active?.id]);

  function runSkill(skill: Skill, argText: string, ctx: readonly Mention[]) {
    if (running) return;
    if (skill.builtin) {
      if (!project.clips.length) return push({ id: uid('e'), kind: 'error', text: bi('클립이 없습니다. 먼저 영상을 가져오세요.', 'There are no clips yet. Import a video first.'), action: { type: 'import' } });
      if (blocked) return push({ id: uid('e'), kind: 'error', text: bi('검토 중인 편집안을 적용하거나 버린 뒤 다시 보내세요.', 'Apply or discard the edit under review, then send again.'), action: { type: 'details' } });
      const id = uid('local');
      push({ id, kind: 'run', source: 'local', title: skill.title, status: 'running', steps: [{ key: '1', title: skill.title, status: 'running', summary: bi('이 Mac에서 처리 중', 'Working on this Mac'), tool: 'assist.' + skill.builtin, args: '' }] });
      setLocalRun(id);
      onLocal(skill.builtin);
      return;
    }
    const item = uid('skill');
    push({ id: item, kind: 'run', source: 'skill', title: skill.title, status: 'running', steps: [] });
    setActive({ id: '', item, skill: skill.id });
    const args = { ...(argText ? { text: argText } : {}), ...(ctx.length ? { context: mentionContext(ctx) } : {}) };
    startRun(skill.id, projectId, args).then(
      (id) => setActive({ id, item, skill: skill.id }),
      (e) => {
        setActive(null);
        setItems((v) => v.filter((x) => x.id !== item));
        const gone = (e as { status?: number } | null)?.status === 404 && (e as { code?: string | null }).code !== 'unknown_skill' && (e as { code?: string | null }).code !== 'unknown_project';
        push({ id: item + ':error', kind: 'error', text: gone ? bi('편집 서버가 스킬을 아직 모릅니다. 서버를 다시 시작하세요.', 'The editor server does not know skills yet. Restart the server.') : same(errorText(e)), action: gone ? { type: 'recheck' } : { type: 'skill', skill: skill.id } });
      },
    );
  }
  // Local quick edit finished: its proposal (if any) arrives through `proposal`.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (localBusy) { wasBusy.current = true; return; }
    if (!localRun || !wasBusy.current) return;
    wasBusy.current = false;
    const failed = !!localError;
    setItems((v) => v.map((x) => (x.id === localRun && x.kind === 'run' ? { ...x, status: failed ? 'failed' : 'ready', steps: x.steps.map((s) => ({ ...s, status: failed ? 'failed' as const : 'done' as const, summary: failed ? same(localError) : bi('끝', 'Done') })) } : x)));
    if (failed) push({ id: localRun + ':error', kind: 'error', text: same(localError) });
    setLocalRun(null);
  }, [localBusy, localRun, localError]);
  // A local run that never became busy (refused by the editor) must not hold the composer.
  useEffect(() => {
    if (!localRun) return;
    const timer = setTimeout(() => { if (!wasBusy.current) { setItems((v) => v.map((x) => (x.id === localRun && x.kind === 'run' ? { ...x, status: 'cancelled' } : x))); setLocalRun(null); } }, 1500);
    return () => clearTimeout(timer);
  }, [localRun]);

  // ── Crew job, proposal and crew errors as thread items ───────────────────────────────────────────────────────
  const job = c.job;
  useEffect(() => {
    if (!job || !job.agents.length) return;
    const id = 'crew:' + job.id;
    setItems((v) => (job.status === 'running' || v.some((x) => x.id === id)
      ? upsert(v, { id, kind: 'run', source: 'crew', title: bi('크루 작업', 'Crew run'), status: job.status as RunState, steps: crewSteps(job) }) : v));
  }, [job]);
  const lastError = useRef<unknown>(null);
  useEffect(() => {
    if (!c.error || lastError.current === c.error) { lastError.current = c.error; return; }
    lastError.current = c.error;
    push({ id: uid('e'), kind: 'error', text: same(c.error.message) });
  }, [c.error]);
  const lastProposal = useRef<Proposal | null>(null);
  useEffect(() => {
    if (!proposal) { lastProposal.current = null; setLiveProposal(null); return; }
    if (lastProposal.current === proposal) return;
    lastProposal.current = proposal;
    const id = uid('proposal'), a = durationOf(proposal.base), b = durationOf(proposal.project);
    push({ id, kind: 'proposal', summary: same(proposal.summary), counts: [same(`${shortTime(a)} → ${shortTime(b)}`), bi(`클립 ${proposal.project.clips.length}`, `${proposal.project.clips.length} clips`), bi(`자막 ${proposal.project.captions.length}`, `${proposal.project.captions.length} captions`)] });
    setLiveProposal(id);
  }, [proposal]);

  // ── Import into an empty project: offer (or start) the auto edit ────────────────────────────────────────────
  const seenImport = useRef(importedRequest);
  useEffect(() => {
    if (importedRequest === seenImport.current) return;
    seenImport.current = importedRequest;
    const on = autoEditOn();
    push({ id: uid('offer'), kind: 'offer', auto: on });
    if (on) setPendingAuto(true);
  }, [importedRequest]);
  function autoEdit() {
    const skill = skills.find((s) => s.id === 'auto-edit');
    if (skill) return runSkill(skill, '', []);
    push({ id: uid('e'), kind: 'error', text: bi('자동 편집 스킬을 찾지 못했습니다. 편집 서버를 다시 시작하세요.', 'The auto edit skill was not found. Restart the editor server.'), action: { type: 'recheck' } });
  }
  useEffect(() => {
    // Starts by itself only after the imported clips are saved: the skill reads the saved project.
    if (!pendingAuto || !catalog || saveState !== 'saved' || running || blocked) return;
    setPendingAuto(false);
    autoEdit();
  }, [pendingAuto, catalog, saveState, running, blocked]);
  useEffect(() => {
    const on = (e: StorageEvent) => { if (e.key === AUTO_EDIT_KEY) setAuto(autoEditOn()); };
    window.addEventListener('storage', on);
    return () => window.removeEventListener('storage', on);
  }, []);

  // ── Menus ────────────────────────────────────────────────────────────────────────────────────────────────────
  const menu: Menu = useMemo(() => {
    if (/^\/\S*$/.test(text)) return { kind: 'slash', query: text.slice(1) };
    const m = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
    return m ? { kind: 'mention', query: m[2]!, from: m.index + m[1]!.length } : null;
  }, [text, caret]);
  const menuKey = menu ? menu.kind + ':' + (menu.kind === 'mention' ? menu.from : '') : '';
  const open = !!menu && closed !== menuKey;
  const slashList = open && menu!.kind === 'slash' ? filterSkills(skills, menu!.query) : [];
  const mentionList = open && menu!.kind === 'mention' ? mentionOptions(project, assets, { timeMs, range, selectedId }, menu!.query, locale) : [];
  const count = slashList.length + mentionList.length, at = count ? Math.min(index, count - 1) : 0;
  useEffect(() => setIndex(0), [menuKey, menu?.query]);
  useEffect(() => { if (!menu) setClosed(''); }, [menu]);

  const addMention = (m: Mention) => setMentions((v) => (v.some((x) => x.label === m.label) ? v : [...v, m].slice(-8)));
  function pickMention(m: Mention) {
    if (menu?.kind !== 'mention') return;
    const next = text.slice(0, menu.from) + text.slice(caret);
    setText(next); setCaret(menu.from); addMention(m);
    requestAnimationFrame(() => { field.current?.focus(); field.current?.setSelectionRange(menu.from, menu.from); });
  }
  const history = () => [...items].reverse().find((x) => x.kind === 'user') as Extract<ThreadItem, { kind: 'user' }> | undefined;

  // ── Send ─────────────────────────────────────────────────────────────────────────────────────────────────────
  function sendCrew(raw: string, ctx: Mention[]) {
    const fail = (text: Bi, action?: ErrorAction) => push({ id: uid('e'), kind: 'error', text, ...(action ? { action } : {}) });
    if (!project.clips.length) return fail(bi('클립이 없습니다. 먼저 영상을 가져오세요.', 'There are no clips yet. Import a video first.'), { type: 'import' });
    if (blocked) return fail(bi('검토 중인 편집안을 적용하거나 버린 뒤 다시 보내세요.', 'Apply or discard the edit under review, then send again.'), { type: 'details' });
    const route = routeCrewPrompt(raw);
    // Automatic routing unless the owner picked roles by hand behind ⋯. No match keeps the current roles.
    const routed = ROLE_IDS.filter((r) => (route.roles as string[]).includes(r));
    const roles = c.auto || c.all ? (routed.length ? routed : c.all ? (['cut'] as DirectorRoleId[]) : c.roles) : c.roles;
    const languages = (route.languages.length ? route.languages : c.languages) as CaptionLang[];
    if (!roles.length) return fail(bi('무엇을 바꿀지 알아듣지 못했습니다. 조금 더 풀어서 써 주세요.', 'I could not tell what to change. Say a little more.'));
    const missing = composerNeeds(c, roles, conn.views).find((n) => !n.connected);
    if (missing) return fail(bi(`${missing.subscription || '구독'} 연결이 없습니다.`, `${missing.subscription || 'Your plan'} is not connected.`), { type: 'settings' });
    if (roles.includes('translate') && !project.captions.length) return fail(bi('번역할 자막이 없습니다. 먼저 자막을 만드세요.', 'There are no captions to translate. Make captions first.'));
    if (roles.includes('translate') && !c.shareText) return fail(bi('번역하려면 자막 글자 보내기를 켜야 합니다.', 'Translation needs caption text sharing switched on.'), { type: 'details' });
    void c.start({ roles, brief: withContext(raw, ctx), text: c.shareText, frames: c.shareFrames, languages }).then((ok) => {
      if (!ok) fail(bi('지금은 시작할 수 없습니다. 진행 중인 작업이 끝난 뒤 다시 보내세요.', 'Cannot start now. Send again when the current job finishes.'));
    });
  }
  function send(override?: string) {
    const raw = (override ?? text).trim();
    if (running || (!raw && !mentions.length)) return;
    const ctx = mentions;
    atBottom.current = true;
    push({ id: uid('u'), kind: 'user', text: raw, mentions: ctx });
    setText(''); setMentions([]); setCaret(0);
    if (raw.startsWith('/')) {
      const [name = '', ...rest] = raw.split(/\s+/);
      const skill = skillBySlash(skills, name);
      if (!skill) return push({ id: uid('e'), kind: 'error', text: bi(`${name} 명령을 찾지 못했습니다.${catalog?.fallback ? ' 편집 서버를 다시 시작하면 스킬이 더 나옵니다.' : ''}`, `No command named ${name}.${catalog?.fallback ? ' Restart the editor server to get more skills.' : ''}`), action: { type: 'recheck' } });
      return runSkill(skill, rest.join(' '), ctx);
    }
    const local = localSkillFor(raw, skills);
    if (local) {
      push({ id: uid('a'), kind: 'assistant', text: bi(`「${local.title.ko}」 스킬로 이 Mac에서 실행합니다 · 구독 사용 없음`, `Running the “${local.title.en}” skill on this Mac · no plan used`) });
      return runSkill(local, raw, ctx);
    }
    sendCrew(raw, ctx);
  }
  function stop() {
    if (active?.id) void stopRun(active.id).then((run) => { if (run) showRun(active.item, run, skillTitle(active.skill)); setActive(null); }).catch(() => undefined);
    else if (c.running) c.cancel();
  }
  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    // A key that only confirms a Korean composition must not act.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (open && count) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setIndex((at + (e.key === 'ArrowDown' ? 1 : count - 1)) % count); return; }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        if (menu!.kind === 'mention') return pickMention(mentionList[at]!);
        const skill = slashList[at]!;
        // Tab completes the name (room for arguments); Enter runs it.
        if (e.key === 'Tab') { const v = `/${skill.slash[0]} `; setText(v); setCaret(v.length); return; }
        return send('/' + skill.slash[0]);
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (open) return setClosed(menuKey);
      field.current?.blur();
      return;
    }
    if (e.key === 'ArrowUp' && !text) { const last = history(); if (last) { e.preventDefault(); setText(last.text); setMentions(last.mentions); setCaret(last.text.length); } return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  }

  function act(a: ErrorAction) {
    if (a.type === 'settings') onOpenSettings();
    else if (a.type === 'details') onDetails(true);
    else if (a.type === 'import') onImport();
    else if (a.type === 'recheck') void loadSkills();
    else if (a.type === 'skill') { const s = skills.find((x) => x.id === a.skill); if (s) runSkill(s, '', []); }
  }
  const actionLabel = (a: ErrorAction) => a.type === 'settings' ? t('설정 > 에이전트 열기', 'Open Settings > Agents') : a.type === 'details' ? t('세부 열기', 'Open details') : a.type === 'import' ? t('영상 가져오기', 'Import video') : a.type === 'recheck' ? t('다시 확인', 'Check again') : t('다시 실행', 'Run again');
  function goTo(m: Mention) {
    if (m.kind === 'media') return;
    if (m.kind === 'clip' && m.clipId) { onSelectClip(m.clipId); if (m.startMs !== undefined) onSeek(m.startMs); return; }
    if (m.startMs !== undefined && m.endMs !== undefined && m.endMs > m.startMs) return onSetRange(m.startMs, m.endMs);
    if (m.startMs !== undefined) onSeek(m.startMs);
  }

  // The quiet line: what a request would run on, as one chip that opens Settings > Agents.
  const role = c.roles[0] ?? 'cut', mapped = assignedModel(c.data, role as AgentRole);
  const providerId = c.overrides[role]?.provider ?? mapped?.provider?.id ?? c.data?.recommended ?? '';
  const provider = c.data?.providers.find((x) => x.id === providerId) ?? null;
  const chip = provider ? pillLabel(provider, c.overrides[role]?.model ?? mapped?.model ?? provider.defaultModel) : t('구독 연결 없음', 'No plan connected');
  const typedLocal = text.trim() && (text.startsWith('/') ? skillBySlash(skills, text.trim().split(/\s+/)[0]!)?.local : !!localSkillFor(text, skills));
  const working = (job?.agents.filter((a) => a.state === 'thinking' || a.state === 'acting') ?? []).map((a) => a.title);
  const quiet = c.running ? (working.length ? t(`${working.join('·')} 작업 중…`, `${working.join(', ')} working…`) : t('편집안을 만드는 중…', 'Making the edit…'))
    : active ? t(`${say(skillTitle(active.skill))} 실행 중…`, `Running ${say(skillTitle(active.skill))}…`)
      : localRun ? localBusy || t('이 Mac에서 처리 중…', 'Working on this Mac…')
        : typedLocal ? t('이 Mac · 구독 사용 없음', 'This Mac · no plan used') : '';
  const placeholder = t('무엇을 바꿀까요?  / 명령 · @ 언급', 'What should change?  / commands · @ mentions');
  const top = TOP_SKILLS.map((id) => skills.find((s) => s.id === id)).filter((s): s is Skill => !!s);
  const quick = [...top, ...skills.filter((s) => !top.includes(s))].slice(0, 4);
  const fill = (v: string) => { setText(v); setCaret(v.length); field.current?.focus({ preventScroll: true }); };

  return (
    <section className="ch" data-testid="chat" data-running={running || undefined} aria-label={t('채팅', 'Chat')}>
      <div className="ch-details" data-testid="chat-details" hidden={!details}>
        <div className="ch-details-head">
          <span>{t('세부 · 담당, 공유, 프리셋, 호출 수', 'Details · roles, sharing, presets, call count')}</span>
          <IconButton label={t('세부 닫기', 'Close details')} tipSide="left" data-testid="chat-details-close" onClick={() => onDetails(false)}><X /></IconButton>
        </div>
        <div className="ch-details-body">{detailsSlot}</div>
      </div>
      <div ref={log} className="ch-log" role="log" aria-live="polite" aria-label={t('대화', 'Conversation')} data-testid="chat-log" hidden={details} tabIndex={0}
        onScroll={(e) => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
        {!items.length && (
          <div className="ch-empty" data-testid="chat-empty">
            {EXAMPLES.map((x) => <button key={x.en} type="button" className="ch-quiet" data-testid="chat-example" onClick={() => fill(say(x))}>{say(x)}</button>)}
            <div className="ch-empty-skills">
              {quick.map((s) => <button key={s.id} type="button" className="ch-quiet" data-testid={'chat-quick-' + s.id} title={say(s.description)} onClick={() => fill(`/${s.slash[0]} `)}>/{s.slash[0]}</button>)}
            </div>
          </div>
        )}
        {items.map((x) => (
          <article key={x.id} className="ch-item" data-kind={x.kind} data-testid={'chat-' + x.kind}>
            {x.kind === 'user' && (
              <div className="ch-bubble">
                {x.text && <span className="ch-text">{x.text}</span>}
                {x.mentions.length > 0 && <span className="ch-chips">{x.mentions.map((m) => (
                  <button key={m.label} type="button" className="ch-chip" data-testid="chat-mention" title={t('이 위치로 이동', 'Go to this position')} onClick={() => goTo(m)}><AtSign aria-hidden="true" />{m.label}</button>
                ))}</span>}
              </div>
            )}
            {x.kind === 'assistant' && <p className="ch-say">{say(x.text)}</p>}
            {x.kind === 'run' && <RunCard item={x} say={say} t={t} />}
            {x.kind === 'proposal' && (
              <div className="ch-card" data-live={x.draftId || liveProposal === x.id ? 'true' : 'false'}>
                <b className="ch-card-title" data-testid="chat-proposal-summary">{say(x.summary)}</b>
                {x.counts.length > 0 && <span className="ch-counts" data-testid="chat-proposal-counts">{x.counts.map((n) => <span key={n.en}>{say(n)}</span>)}</span>}
                {x.draftId ? (
                  <div className="ch-actions">
                    <button type="button" className="ch-btn" data-primary="true" data-testid="chat-open-draft" onClick={() => onOpenDraft(x.draftId!)}>{t('초안 열기', 'Open draft')}</button>
                    <Tip label={t('초안을 연 다음 기록에서 원본과 견줍니다', 'Open the draft, then compare with the original from History')} side="top"><span><button type="button" className="ch-btn" data-testid="chat-compare" disabled>{t('비교', 'Compare')}</button></span></Tip>
                    <button type="button" className="ch-btn" data-testid="chat-discard" onClick={() => setItems((v) => v.filter((y) => y.id !== x.id))}>{t('버리기', 'Discard')}</button>
                  </div>
                ) : liveProposal === x.id ? (
                  <div className="ch-actions">
                    <button type="button" className="ch-btn" data-primary="true" data-testid="chat-open-draft" onClick={() => onDetails(true)}>{t('초안 열기', 'Open draft')}</button>
                    <button type="button" className="ch-btn" data-testid="chat-compare" aria-pressed={preview} onClick={onCompare}>{t('비교', 'Compare')}</button>
                    <button type="button" className="ch-btn" data-testid="chat-discard" onClick={onDiscard}>{t('버리기', 'Discard')}</button>
                  </div>
                ) : <small className="ch-meta">{t('지난 편집안', 'Past proposal')}</small>}
              </div>
            )}
            {x.kind === 'error' && (
              <div className="ch-card" data-tone="error" role="alert">
                <span className="ch-error"><CircleAlert aria-hidden="true" /><span data-testid="chat-error-text">{say(x.text)}</span></span>
                {x.action && <div className="ch-actions"><button type="button" className="ch-btn" data-testid={'chat-error-' + x.action.type} disabled={x.action.type === 'skill' && running} onClick={() => act(x.action!)}>{actionLabel(x.action)}</button></div>}
              </div>
            )}
            {x.kind === 'offer' && (
              <div className="ch-card">
                <span className="ch-card-title" data-testid="chat-offer-text">{x.auto ? t('가져왔습니다. 자동 편집을 시작합니다.', 'Imported. Starting the auto edit.') : t('가져왔습니다. 자동 편집을 시작할까요?', 'Imported. Start the auto edit?')}</span>
                {catalog?.fallback && <small className="ch-meta">{t('자동 편집은 편집 서버를 다시 시작한 뒤 쓸 수 있습니다.', 'Auto edit is available after the editor server restarts.')}</small>}
                <div className="ch-actions">
                  <button type="button" className="ch-btn" data-primary="true" data-testid="chat-auto-edit" disabled={running || !!catalog?.fallback} onClick={autoEdit}><Sparkles aria-hidden="true" />{t('자동 편집', 'Auto edit')}</button>
                  <label className="ch-check"><Checkbox data-testid="chat-auto-edit-always" checked={auto} onCheckedChange={(on) => { setAuto(on === true); setAutoEdit(on === true); }} />{t('다음부터 가져오면 바로 시작', 'Start right after import next time')}</label>
                </div>
              </div>
            )}
          </article>
        ))}
      </div>
      <div className="ch-composer" data-testid="chat-composer">
        {open && (
          <div className="ch-menu" data-testid={menu!.kind === 'slash' ? 'chat-slash-menu' : 'chat-mention-menu'}>
            <ul id="ch-menu-list" role="listbox" aria-label={menu!.kind === 'slash' ? t('스킬', 'Skills') : t('언급할 대상', 'Things to mention')}>
              {slashList.map((s, i) => (
                <li key={s.id} id={'ch-opt-' + i} role="option" aria-selected={i === at} data-testid={'chat-skill-' + s.id} onMouseEnter={() => setIndex(i)} onMouseDown={(e) => { e.preventDefault(); send('/' + s.slash[0]); }}>
                  <span className="ch-opt-name">/{s.slash[0]}</span>
                  <span className="ch-opt-text"><b>{say(s.title)}</b>{say(s.description) && <span>{say(s.description)}</span>}</span>
                  {s.local && <span className="ch-opt-local">{t('이 Mac · 구독 사용 없음', 'This Mac · no plan used')}</span>}
                </li>
              ))}
              {mentionList.map((m, i) => (
                <li key={m.kind + m.label} id={'ch-opt-' + i} role="option" aria-selected={i === at} data-testid={'chat-mention-' + m.kind} onMouseEnter={() => setIndex(i)} onMouseDown={(e) => { e.preventDefault(); pickMention(m); }}>
                  <span className="ch-opt-text"><b>{m.label}</b></span>
                </li>
              ))}
              {!count && <li className="ch-opt-none" role="option" aria-selected="false" aria-disabled="true">{t('맞는 항목 없음', 'Nothing matches')}</li>}
            </ul>
            {menu!.kind === 'slash' && catalog?.fallback && <p className="ch-menu-note" data-testid="chat-skills-fallback">{t('기본 명령만 보입니다 · 편집 서버를 다시 시작하면 스킬이 모두 나옵니다', 'Built-in commands only · restart the editor server to get every skill')}</p>}
          </div>
        )}
        <div className="ch-box">
          {mentions.length > 0 && (
            <div className="ch-chips" data-testid="chat-input-mentions">
              {mentions.map((m) => (
                <span key={m.label} className="ch-chip" data-testid="chat-input-mention"><AtSign aria-hidden="true" />{m.label}
                  <button type="button" aria-label={t(`${m.label} 빼기`, `Remove ${m.label}`)} onClick={() => setMentions((v) => v.filter((x) => x !== m))}><X aria-hidden="true" /></button>
                </span>
              ))}
            </div>
          )}
          <textarea ref={field} className="ch-field" data-testid="chat-input" rows={1} maxLength={1000} aria-label={t('메시지', 'Message')} placeholder={placeholder}
            role="combobox" aria-expanded={open} aria-controls={open ? 'ch-menu-list' : undefined} aria-activedescendant={open && count ? 'ch-opt-' + at : undefined} aria-autocomplete="list"
            value={text} onChange={(e) => { setText(e.target.value); setCaret(e.target.selectionStart ?? e.target.value.length); }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)} onKeyDown={onKey} />
          <div className="ch-bar">
            <DropdownMenu>
              <Tip label={t('맥락 붙이기', 'Attach context')} side="top">
                <DropdownMenuTrigger asChild><button type="button" className="ch-round" data-testid="chat-attach" aria-label={t('맥락 붙이기', 'Attach context')}><Plus /></button></DropdownMenuTrigger>
              </Tip>
              <DropdownMenuContent align="start" side="top" data-testid="chat-attach-menu">
                {(() => {
                  const all = mentionOptions(project, assets, { timeMs, range, selectedId }, '', locale);
                  const sel = all.find((m) => m.kind === 'clip' && m.clipId === selectedId), io = all.find((m) => m.kind === 'range');
                  return (<>
                    <DropdownMenuItem data-testid="chat-attach-selection" disabled={!sel} onSelect={() => sel && addMention(sel)}>{t('지금 선택한 클립', 'Current selection')}</DropdownMenuItem>
                    <DropdownMenuItem data-testid="chat-attach-range" disabled={!io} onSelect={() => io && addMention(io)}>{t('In/Out 범위', 'In/Out range')}</DropdownMenuItem>
                    <DropdownMenuItem data-testid="chat-attach-now" onSelect={() => addMention(all[0]!)}>{t('지금 위치', 'Playhead position')}</DropdownMenuItem>
                    {assets.length > 0 && <><DropdownMenuSeparator /><DropdownMenuLabel>{t('미디어', 'Media')}</DropdownMenuLabel></>}
                    {assets.slice(0, 8).map((a) => <DropdownMenuItem key={a.id} data-testid={'chat-attach-media-' + a.id} onSelect={() => addMention({ kind: 'media', label: a.name, assetId: a.id })}>{a.name}</DropdownMenuItem>)}
                  </>);
                })()}
              </DropdownMenuContent>
            </DropdownMenu>
            <Tip label={t('세부: 담당, 공유, 프리셋, 호출 수', 'Details: roles, sharing, presets, call count')} side="top">
              <button type="button" className="ch-round" data-testid="chat-details-toggle" aria-label={t('세부', 'Details')} aria-pressed={details} aria-expanded={details} onClick={() => onDetails(!details)}><Ellipsis /></button>
            </Tip>
            <span className="ch-grow" />
            {running ? (
              <Tip label={active?.id || c.running ? t('중지', 'Stop') : t('이 Mac에서 처리 중', 'Working on this Mac')} side="top">
                <span><button type="button" className="ch-send" data-testid="chat-stop" aria-label={t('중지', 'Stop')} disabled={!(active?.id || c.running)} onClick={stop}><Square /></button></span>
              </Tip>
            ) : (
              <Tip label={t('보내기', 'Send')} keys="Enter" side="top">
                <span><button type="button" className="ch-send" data-testid="chat-send" aria-label={t('보내기', 'Send')} disabled={!text.trim() && !mentions.length} onClick={() => send()}><ArrowUp /></button></span>
              </Tip>
            )}
          </div>
        </div>
        <p className="ch-quietline">
          <Tip label={t('설정 > 에이전트에서 모델과 구독을 바꿉니다', 'Change the model and plan in Settings > Agents')} side="top">
            <button type="button" className="ch-model" data-testid="chat-model" onClick={onOpenSettings}>{chip}</button>
          </Tip>
          {quiet && <span data-testid="chat-quiet" role="status">{quiet}</span>}
        </p>
      </div>
    </section>
  );
}

function StepIcon({ status, label }: { status: StepState | RunState; label: string }) {
  if (status === 'running') return <LoaderCircle className="ch-spin" aria-label={label} />;
  if (status === 'done' || status === 'ready') return <Check className="ch-ok" aria-label={label} />;
  if (status === 'failed') return <CircleAlert className="ch-bad" aria-label={label} />;
  if (status === 'skipped' || status === 'cancelled' || status === 'interrupted') return <Minus aria-label={label} />;
  return <Clock aria-label={label} />;
}
function RunCard({ item, say, t }: { item: Extract<ThreadItem, { kind: 'run' }>; say: (v: Bi) => string; t: (ko: string, en: string) => string }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const state = (s: StepState | RunState) => ({ pending: t('대기', 'Waiting'), running: t('진행 중', 'Running'), done: t('완료', 'Done'), ready: t('완료', 'Done'), skipped: t('건너뜀', 'Skipped'), failed: t('실패', 'Failed'), cancelled: t('중지됨', 'Stopped'), interrupted: t('중단됨', 'Interrupted') })[s];
  return (
    <div className="ch-card" data-status={item.status} data-testid="chat-run-card">
      <span className="ch-run-head"><StepIcon status={item.status} label={state(item.status)} /><b className="ch-card-title">{say(item.title)}</b><small className="ch-meta" data-testid="chat-run-status">{state(item.status)}</small></span>
      {item.steps.length > 0 && (
        <ol className="ch-steps">
          {item.steps.map((s) => {
            const on = openKey === s.key, more = !!(s.tool || s.args);
            return (
              <li key={s.key} data-status={s.status} data-head={s.head || undefined} data-testid="chat-step">
                <button type="button" className="ch-step" aria-expanded={more ? on : undefined} disabled={!more} title={more ? t('도구와 인자 보기', 'Show the tool and arguments') : undefined} onClick={() => setOpenKey(on ? null : s.key)}>
                  <StepIcon status={s.status} label={state(s.status)} />
                  <span className="ch-step-title">{say(s.title)}</span>
                  {say(s.summary) && <span className="ch-step-sum">{say(s.summary)}</span>}
                  {more && <ChevronRight className="ch-chev" aria-hidden="true" />}
                </button>
                {on && <div className="ch-step-more" data-testid="chat-step-more"><span>{s.tool}</span>{s.args && <span>{s.args}</span>}</div>}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

/** The phone entry point: a button for the monitor bar (hidden on desktop by CSS). */
export function ChatPhoneButton({ onOpen }: { onOpen: () => void }) {
  const { t } = useTheiaLocale();
  return (
    <IconButton className="ch-phone" data-testid="chat-phone" label={t('무엇을 바꿀까요? 채팅 열기', 'What should change? Open the chat')} action="prompt.focus" tipSide="top" onClick={onOpen}>
      <Sparkles />
    </IconButton>
  );
}
