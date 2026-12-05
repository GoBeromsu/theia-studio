import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowDownLeft, ArrowUp, AtSign, Check, ChevronDown, ChevronRight, Circle, CircleAlert, Clapperboard, Columns2, Ellipsis, LoaderCircle, Minus, Plus, Sparkles, Square, X } from 'lucide-react';
import { durationOf, sequenceCaptions, sequenceMarkers, type CaptionLang, type EditorAsset, type EditorProject } from '../../../../contracts/editor.ts';
import { routeCrewPrompt } from '../../../../contracts/crew-command.ts';
import { api, errorText } from '../lib/api.ts';
import { clipStart, shortTime } from './model.ts';
import { ContextTurnConsent, useContextGrant, ROLE_COPY, ROLE_IDS, type DirectorRoleId } from './DirectorPanel.tsx';
import { crewRequest, parsePlan, callProgress, pillLabel, useCrew, type CrewController, type CrewJob } from './CrewPanel.tsx';
import { mappingHint, nativeVia, nativeCatalog, nativeIntro } from './nativeModels.ts';
import { assignedModel, modelUsable, modelsFor, subscriptionOf, type AgentRole } from './agentSettings.tsx';
import { useComposerConnections, type ConnectionView } from './composerConnections.ts';
import type { Proposal } from './Assistant.tsx';
import { autoEditOn, loadThread, saveThread, upsert, upsertRun, type ErrorAction, type Mention, type RunState, type StepState, type ThreadItem, type ThreadStep } from './chatThread.ts';
import { filterSkills, getRun, latestRun, listSkills, skillBySlash, skillForText, startRun, stopRun, type Bi, type Skill, type SkillRun } from './skillsClient.ts';
import { useTheiaLocale, type TheiaLocale } from './theiaLocale.ts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Popover, PopoverContent, PopoverTrigger, Select, Tip } from './ui/index.ts';
import { ChatAttachments, type ChatFileDrop, type ChatImportProps } from './ChatAttachments.tsx';
import './chat.css';

/* The chat panel: a thread per project and one composer under it, the pattern of Claude, Codex, Cursor and
 * Grok. It is a plain-language surface: a request that clearly names one built-in skill ("무음 잘라줘") runs that skill
 * (skillForText in skillsClient.ts: keywords only, no model call) and the run card says which tool ran; any other text
 * goes down the crew path of the shared controller (useCrew: the same routing, sharing opt-ins and per-run consent as
 * the crew controls behind ⋯). "/" and "@" still open their menus but are not advertised. Nothing is requested while
 * typing: every request follows a send, a pick or a button. */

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
    const providerId = c.overrides[role]?.provider ?? mapped?.providerId ?? c.data?.recommended ?? '';
    const p = c.data?.providers.find((x) => x.id === providerId) ?? null, v = views?.find((x) => x.id === providerId) ?? null;
    const known = !!c.data || !!views;
    const model = c.overrides[role]?.model ?? (providerId === mapped?.providerId ? mapped?.model : undefined);
    const usable = p ? modelUsable(p, model) : !c.data;
    const connected = v ? v.connected && usable : p ? usable : !known;
    return { role, providerId, label: v?.label || p?.label || providerId, subscription: nativeVia(providerId) ? '' : v?.subscription || (p ? subscriptionOf(p) : ''), connected, hint: v?.loginHint || '' };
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

/* The first two are requests a built-in skill covers (skillForText): they run on this computer, no model. The last
 * one is free text for the crew, which names its model and asks for consent in the composer before anything is sent. */
export const EXAMPLES: Bi[] = [bi('말이 없는 구간을 줄여줘', 'Cut the silent parts'), bi('자막 만들어줘', 'Add captions'), bi('인트로를 더 짧게 잘라줘', 'Make the intro shorter')];

export type ChatPanelProps = ChatImportProps & {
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

type ComposerDraft = { text: string; mentions: Mention[] };
export function ChatPanel(p: ChatPanelProps) {
  // Never persist unsent text or consent. A mounted editor remembers the input for each video.
  const drafts = useRef(new Map<string, ComposerDraft>());
  const c = useCrew();
  return c ? <Chat {...p} drafts={drafts.current} c={c} /> : null;
}

type Menu = { kind: 'slash'; query: string } | { kind: 'mention'; query: string; from: number } | null;

function Chat({ c, drafts, project, projectId, assets, focusRequest, timeMs, range, selectedId, proposal, preview, localBusy, localError, blocked, saveState, importedRequest, details, onDetails, detailsSlot, onLocal, onOpenSettings, onOpenDraft, onCompare, onDiscard, onImport, onImportChatMedia, onImportChatCaptions, onSeek, onSelectClip, onSetRange, pollMs = 700 }: ChatPanelProps & { c: CrewController; drafts: Map<string, ComposerDraft> }) {
  const { locale, t } = useTheiaLocale();
  const say = (v: Bi) => (locale === 'en' ? v.en : v.ko);
  const conn = useComposerConnections();
  const [items, setItems] = useState<ThreadItem[]>(() => loadThread(projectId));
  const [text, setText] = useState(() => drafts.get(projectId)?.text ?? ''), [mentions, setMentions] = useState<Mention[]>(() => drafts.get(projectId)?.mentions ?? []);
  const [caret, setCaret] = useState(0), [index, setIndex] = useState(0), [closed, setClosed] = useState('');
  const [catalog, setCatalog] = useState<{ skills: Skill[]; fallback: boolean } | null>(null);
  const [active, setActive] = useState<{ id: string; item: string; skill: string } | null>(null);
  const [localRun, setLocalRun] = useState<string | null>(null);
  const [liveProposal, setLiveProposal] = useState<string | null>(null);
  const [pendingAuto, setPendingAuto] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null), log = useRef<HTMLDivElement>(null), atBottom = useRef(true);
  const push = useCallback((item: ThreadItem) => setItems((v) => (item.kind === 'run' ? upsertRun(v, item) : upsert(v, item))), []);
  // The chat text that a crew job about to appear answers; a job started from the crew controls has none.
  const crewAsk = useRef<string | null>(null);
  // Another session: its own thread and its own unsent draft. The panel stays mounted (the crew controls behind ⋯ keep
  // their job), so the state is swapped here, during render: React drops this render and starts over with the new
  // state, so no effect ever sees the old thread or draft together with the new id.
  const fileDrop = useRef<ChatFileDrop>(null), [fileOver, setFileOver] = useState(false);
  const shown = useRef(projectId);
  if (shown.current !== projectId) {
    if (text || mentions.length) drafts.set(shown.current, { text, mentions });
    else drafts.delete(shown.current);
    shown.current = projectId; setFileOver(false);
    const draft = drafts.get(projectId);
    setItems(loadThread(projectId)); setText(draft?.text ?? ''); setMentions(draft?.mentions ?? []); setCaret(draft?.text.length ?? 0);
    setActive(null); setLocalRun(null); setLiveProposal(null); setPendingAuto(false);
    crewAsk.current = null;
  }
  useEffect(() => {
    if (text || mentions.length) drafts.set(projectId, { text, mentions });
    else drafts.delete(projectId);
  }, [drafts, projectId, text, mentions]);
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

  /** `request`: the text the owner sent for this run, kept on the card so it can be reused. Buttons pass none. */
  function runSkill(skill: Skill, argText: string, ctx: readonly Mention[], request?: string) {
    const asked = request ? { request } : {};
    if (running) return;
    if (skill.builtin) {
      if (!project.clips.length) return push({ id: uid('e'), kind: 'error', text: bi('클립이 없습니다. 먼저 영상을 가져오세요.', 'There are no clips yet. Import a video first.'), action: { type: 'import' } });
      if (blocked) return push({ id: uid('e'), kind: 'error', text: bi('검토 중인 편집안을 적용하거나 버린 뒤 다시 보내세요.', 'Apply or discard the edit under review, then send again.'), action: { type: 'details' } });
      const id = uid('local');
      push({ id, kind: 'run', source: 'local', title: skill.title, status: 'running', ...asked, steps: [{ key: '1', title: skill.title, status: 'running', summary: bi('이 Mac에서 처리 중', 'Working on this Mac'), tool: 'assist.' + skill.builtin, args: '' }] });
      setLocalRun(id);
      onLocal(skill.builtin);
      return;
    }
    const item = uid('skill');
    push({ id: item, kind: 'run', source: 'skill', title: skill.title, status: 'running', steps: [], ...asked });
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
    const id = 'crew:' + job.id, ask = crewAsk.current;
    setItems((v) => (job.status === 'running' || v.some((x) => x.id === id)
      ? upsertRun(v, { id, kind: 'run', source: 'crew', title: bi('크루 작업', 'Crew run'), status: job.status as RunState, steps: crewSteps(job), ...(ask && !v.some((x) => x.id === id) ? { request: ask } : {}) }) : v));
    if (job.status === 'running') crewAsk.current = null;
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
  function routeFor(raw:string) {
    const route = routeCrewPrompt(raw), routed = ROLE_IDS.filter(r => (route.roles as string[]).includes(r));
    return {roles:c.auto || c.all ? (routed.length ? routed : c.all ? ['cut'] as DirectorRoleId[] : c.roles) : c.roles,
      languages:(route.languages.length ? route.languages : c.languages) as CaptionLang[]};
  }
  const typedSkill = !text.trim() ? null : text.startsWith('/') ? skillBySlash(skills, text.trim().split(/\s+/)[0]!) : skillForText(text, skills);
  const native = nativeCatalog(c.data?.providers), target = routeFor(text), typedLocal = !!typedSkill?.local;
  const modelJob = native && !!text.trim() && !typedLocal && !text.trim().startsWith('/');
  const needs = composerNeeds(c,target.roles,conn.views), choicesReady = needs.length > 0 && needs.every(n => n.connected);
  const planKey = modelJob && choicesReady && !blocked && !running && project.clips.length ? JSON.stringify([projectId,target.roles,target.languages,c.shareFrames,c.shareText]) : '';
  const [quote,setQuote] = useState<{key:string; base:EditorProject; total:number}|null>(null);
  // A chat prompt may route to different roles than the dock. Never borrow its call estimate or grant.
  useEffect(() => {
    if (!planKey) return;
    const {consent:_consent,instruction:_instruction,...body} = crewRequest(project,target.roles,'',{text:c.shareText,frames:c.shareFrames},{},target.languages);
    let live = true;
    const timer = setTimeout(() => { void api.post<unknown>('/editor/crew/plan',body).then(v => {
      const plan = parsePlan(v,target.roles); if(live && plan) setQuote({key:planKey,base:project,total:plan.total});
    }).catch(() => {}); },200);
    return () => { live=false; clearTimeout(timer); };
  },[planKey,project]);
  const limit = quote?.key === planKey && quote?.base === project ? quote.total : null;
  const grant = useContextGrant(project, JSON.stringify([projectId,text,mentions,planKey,limit,c.overrides,needs.map(n => [n.providerId,n.connected]),c.data?.settings.roles]));
  function sendCrew(raw: string, ctx: Mention[]) {
    const fail = (text: Bi, action?: ErrorAction) => push({ id: uid('e'), kind: 'error', text, ...(action ? { action } : {}) });
    if (!project.clips.length) return fail(bi('클립이 없습니다. 먼저 영상을 가져오세요.', 'There are no clips yet. Import a video first.'), { type: 'import' });
    if (blocked) return fail(bi('검토 중인 편집안을 적용하거나 버린 뒤 다시 보내세요.', 'Apply or discard the edit under review, then send again.'), { type: 'details' });
    const {roles,languages} = routeFor(raw);
    if (!roles.length) return fail(bi('무엇을 바꿀지 알아듣지 못했습니다. 조금 더 풀어서 써 주세요.', 'I could not tell what to change. Say a little more.'));
    const missing = composerNeeds(c, roles, conn.views).find((n) => !n.connected);
    if (missing?.subscription && !native) return fail(bi(`${missing.subscription} 연결이 없습니다.`,`${missing.subscription} is not connected.`), {type:'settings'});
    if (missing) return fail(bi(`${missing.label || '모델'} 연결을 사용할 수 없습니다. 설정에서 연결을 확인하거나 다른 모델을 선택하세요.`, `${missing.label || 'Model'} is unavailable. Check the connection or select another model.`), { type:'settings' });
    if (roles.includes('translate') && !project.captions.length) return fail(bi('번역할 자막이 없습니다. 먼저 자막을 만드세요.', 'There are no captions to translate. Make captions first.'));
    if (roles.includes('translate') && !c.shareText) return fail(bi('번역하려면 자막 글자 보내기를 켜야 합니다.', 'Translation needs caption text sharing switched on.'), { type: 'details' });
    const contextTurns = modelJob && grant.allowed && limit !== null && raw === text.trim() ? 2 as const : undefined;
    grant.set(false);
    crewAsk.current = raw;
    void c.start({ roles, brief: withContext(raw, ctx), text: c.shareText, frames: c.shareFrames, languages, contextTurns }).then((ok) => {
      if (!ok) crewAsk.current = null;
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
      return runSkill(skill, rest.join(' '), ctx, raw);
    }
    // Plain text that clearly asks for one built-in skill runs it exactly as its slash command would; the run card names it.
    const named = skillForText(raw, skills);
    if (named) return runSkill(named, '', ctx, raw);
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
        // An alias typed in full ("/무음") is sent as typed; a partial query sends the canonical name.
        return send(skillBySlash(skills, text.trim()) === skill ? text.trim() : '/' + skill.slash[0]);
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
  const role = target.roles[0] ?? 'cut', mapped = assignedModel(c.data, role as AgentRole);
  const providerId = c.overrides[role]?.provider ?? mapped?.providerId ?? c.data?.recommended ?? '';
  const provider = c.data?.providers.find((x) => x.id === providerId) ?? null;
  const chip = provider ? pillLabel(provider, c.overrides[role]?.model ?? (providerId === mapped?.providerId ? mapped?.model : undefined) ?? provider.defaultModel) : providerId || t('모델 연결 선택', 'Choose model connection');
  const working = (job?.agents.filter((a) => a.state === 'thinking' || a.state === 'acting') ?? []).map((a) => a.title);
  const quiet = c.running ? (working.length ? t(`${working.join('·')} 작업 중…`, `${working.join(', ')} working…`) : t('편집안을 만드는 중…', 'Making the edit…'))
    : active ? t(`${say(skillTitle(active.skill))} 실행 중…`, `Running ${say(skillTitle(active.skill))}…`)
      : localRun ? localBusy || t('이 Mac에서 처리 중…', 'Working on this Mac…')
        : typedLocal ? `${say(typedSkill!.title)} · ${t('이 컴퓨터에서 실행', 'runs on this computer')}` : '';
  const placeholder = t('무엇을 바꿀까요?', 'What should change?');
  const localNote = !native && c.data?.providers.some(p => p.subscription) ? t('이 Mac · 구독 사용 없음', 'This Mac · no plan used') : t('이 컴퓨터에서 실행', 'Runs on this computer');
  const fill = (v: string) => { setText(v); setCaret(v.length); field.current?.focus({ preventScroll: true }); };
  // One role line per agent turn: the first item that answers a request (or opens the thread) names who is speaking.
  const leads = (i: number) => items[i]!.kind !== 'user' && (i === 0 || items[i - 1]!.kind === 'user');

  const modelChip = native && c.data ? (
    <Popover>
      <PopoverTrigger asChild><button type="button" className="ch-model" data-testid="chat-model" disabled={running} aria-label={t('이번 요청의 모델 선택', 'Select model for this request')}><span>{chip}</span><ChevronDown aria-hidden="true" /></button></PopoverTrigger>
      <PopoverContent side="top" align="start" className="grid gap-2" data-testid="chat-native-models"><p className="text-xs text-fg-2">{nativeIntro()}</p>
        {target.roles.map(r => {
          const mapped = assignedModel(c.data,r), over = c.overrides[r], id = over?.provider ?? mapped?.providerId;
          const p = c.data!.providers.find(x => x.id === id), model = over?.model ?? (id === mapped?.providerId ? mapped?.model : undefined) ?? p?.defaultModel;
          const key = (id:string, model?:string) => JSON.stringify([id,model || '']);
          const value = id ? key(id,model) : undefined;
          const options = c.data!.providers.filter(x => nativeVia(x.id)).flatMap(x => {
            const rows = modelsFor(x), view = conn.views?.find(v => v.id === x.id);
            return (rows.length ? rows : [{id:x.defaultModel,label:x.defaultModel}]).map(m => ({value:key(x.id,m.id),label:[nativeVia(x.id),m.label].filter(Boolean).join(' · '),disabled:!modelUsable(x,m.id) || view?.connected === false}));
          });
          if(value && !options.some(x => x.value === value)) options.push({value,label:[id,model].filter(Boolean).join(' · '),disabled:true});
          return <div key={r} className="grid gap-1"><span className="text-xs text-fg-2">{ROLE_COPY[r].label}</span><Select aria-label={t(`${ROLE_COPY[r].label} 로컬 모델`,`${ROLE_COPY[r].label} local model`)} data-testid={'chat-provider-'+r} value={value} placeholder={t('모델 선택','Select model')} options={options} onValueChange={v => {const [provider,model] = JSON.parse(v) as [string,string]; c.setOverrides(o => ({...o,[r]:{provider,...(model ? {model} : {})}}));}} />
            {id && !needs.find(n => n.role === r)?.connected && <span className="text-xs text-warn">{mappingHint(id)}</span>}</div>;
        })}<button type="button" className="ch-model" onClick={onOpenSettings}>{t('설정 > 에이전트', 'Settings > Agents')}</button></PopoverContent>
    </Popover>
  ) : (
    <Tip label={t('설정 > 에이전트에서 모델 연결을 바꿉니다', 'Change the model connection in Settings > Agents')} side="top">
      <button type="button" className="ch-model" data-testid="chat-model" onClick={onOpenSettings}><span>{chip}</span><ChevronDown aria-hidden="true" /></button>
    </Tip>
  );

  return (
    <section className="ch" data-testid="chat" data-running={running || undefined} data-skills={catalog ? 'ready' : undefined} aria-label={t('채팅', 'Chat')} data-file-over={fileOver || undefined}
      onDragOver={e => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = fileDrop.current?.disabled ? 'none' : 'copy'; setFileOver(true);
      }}
      onDragLeave={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setFileOver(false); }}
      onDrop={e => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault(); e.stopPropagation(); setFileOver(false); fileDrop.current?.drop(Array.from(e.dataTransfer.files));
      }}>
      <div className="ch-details" data-testid="chat-details" hidden={!details}>
        <div className="ch-details-head">
          <Tip label={t('담당 · 공유 · 프리셋 · 호출 수', 'Roles · sharing · presets · call count')} side="bottom" align="start"><b className="ch-details-title">{t('세부', 'Details')}</b></Tip>
          <IconButton label={t('세부 닫기', 'Close details')} tipSide="left" data-testid="chat-details-close" onClick={() => onDetails(false)}><X /></IconButton>
        </div>
        <div className="ch-details-body">{detailsSlot}</div>
      </div>
      <div ref={log} className="ch-log" role="log" aria-live="polite" aria-label={t('대화', 'Conversation')} data-testid="chat-log" data-empty={!items.length || undefined} hidden={details} tabIndex={0}
        onScroll={(e) => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
        {!items.length && (
          <div className="ch-empty" data-testid="chat-empty">
            <span className="ch-empty-mark" aria-hidden="true"><Sparkles /></span>
            <h3 className="ch-empty-heading">{t('이 영상에서 무엇을 바꿀까요?', 'What should change in this video?')}</h3>
            {(onImportChatMedia || onImportChatCaptions) && <p className="ch-file-hint" data-testid="chat-file-hint">{t('영상·오디오·자막을 여기에 놓거나 +로 추가하세요.', 'Drop video, audio or subtitles here, or use + to add files.')}</p>}
            <div className="ch-examples">
              {EXAMPLES.map((x) => (
                <button key={x.en} type="button" className="ch-example" data-testid="chat-example" title={say(x)} onClick={() => fill(say(x))}>
                  <span>{say(x)}</span><ArrowDownLeft aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        )}
        {items.map((x, i) => (
          <article key={x.id} className="ch-item" data-kind={x.kind} data-lead={leads(i) || undefined} data-testid={'chat-' + x.kind}>
            {leads(i) && <span className="ch-role" aria-hidden="true"><Sparkles />Theia</span>}
            {x.kind === 'user' && (
              <div className="ch-bubble">
                {x.text && <span className="ch-text">{x.text}</span>}
                {x.mentions.length > 0 && <span className="ch-chips">{x.mentions.map((m) => (
                  <button key={m.label} type="button" className="ch-chip" data-testid="chat-mention" title={t('이 위치로 이동', 'Go to this position')} onClick={() => goTo(m)}><AtSign aria-hidden="true" />{m.label}</button>
                ))}</span>}
              </div>
            )}
            {x.kind === 'assistant' && <p className="ch-say">{say(x.text)}</p>}
            {x.kind === 'run' && <RunCard item={x} say={say} t={t} onReuse={!text && !mentions.length ? fill : undefined} />}
            {x.kind === 'proposal' && (() => {
              const live = !!x.draftId || liveProposal === x.id;
              return (
                <div className="ch-card" data-live={live ? 'true' : 'false'}>
                  <span className="ch-card-kicker"><Clapperboard aria-hidden="true" />{x.draftId ? t('초안 준비됨', 'Draft ready') : live ? t('편집안 · 검토 중', 'Proposed edit · in review') : t('지난 편집안', 'Past proposal')}</span>
                  <b className="ch-card-title" data-testid="chat-proposal-summary">{say(x.summary)}</b>
                  {x.counts.length > 0 && <span className="ch-counts" data-testid="chat-proposal-counts">{x.counts.map((n) => <span key={n.en}>{say(n)}</span>)}</span>}
                  {x.draftId ? (
                    <div className="ch-actions">
                      <button type="button" className="ch-btn" data-primary="true" data-testid="chat-open-draft" onClick={() => onOpenDraft(x.draftId!)}>{t('초안 열기', 'Open draft')}</button>
                      <Tip label={t('초안을 연 다음 기록에서 원본과 견줍니다', 'Open the draft, then compare with the original from History')} side="top"><span><button type="button" className="ch-btn" data-testid="chat-compare" disabled><Columns2 aria-hidden="true" />{t('비교', 'Compare')}</button></span></Tip>
                      <span className="ch-grow" />
                      <button type="button" className="ch-btn" data-quiet="true" data-testid="chat-discard" onClick={() => setItems((v) => v.filter((y) => y.id !== x.id))}>{t('버리기', 'Discard')}</button>
                    </div>
                  ) : liveProposal === x.id ? (
                    <div className="ch-actions">
                      <button type="button" className="ch-btn" data-primary="true" data-testid="chat-open-draft" onClick={() => onDetails(true)}>{t('초안 열기', 'Open draft')}</button>
                      <button type="button" className="ch-btn" data-testid="chat-compare" aria-pressed={preview} onClick={onCompare}><Columns2 aria-hidden="true" />{t('비교', 'Compare')}</button>
                      <span className="ch-grow" />
                      <button type="button" className="ch-btn" data-quiet="true" data-testid="chat-discard" onClick={onDiscard}>{t('버리기', 'Discard')}</button>
                    </div>
                  ) : null}
                </div>
              );
            })()}
            {x.kind === 'error' && (
              <div className="ch-error" role="alert">
                <CircleAlert aria-hidden="true" />
                <span className="ch-error-body">
                  <span data-testid="chat-error-text">{say(x.text)}</span>
                  {x.action && <button type="button" className="ch-link" data-testid={'chat-error-' + x.action.type} disabled={x.action.type === 'skill' && running} onClick={() => act(x.action!)}>{actionLabel(x.action)}<ChevronRight aria-hidden="true" /></button>}
                </span>
              </div>
            )}
            {x.kind === 'offer' && (
              <div className="ch-card">
                <span className="ch-card-title" data-testid="chat-offer-text">{x.auto ? t('가져왔습니다. 자동 편집을 시작합니다.', 'Imported. Starting the auto edit.') : t('가져왔습니다. 자동 편집을 시작할까요?', 'Imported. Start the auto edit?')}</span>
                {catalog?.fallback && <small className="ch-meta">{t('자동 편집은 편집 서버를 다시 시작한 뒤 쓸 수 있습니다.', 'Auto edit is available after the editor server restarts.')}</small>}
                <div className="ch-actions">
                  <button type="button" className="ch-btn" data-primary="true" data-testid="chat-auto-edit" disabled={running || !!catalog?.fallback} onClick={autoEdit}><Sparkles aria-hidden="true" />{t('자동 편집', 'Auto edit')}</button>
                </div>
              </div>
            )}
          </article>
        ))}
      </div>
      <ChatAttachments key={projectId} dropRef={fileDrop} project={project} projectId={projectId} disabled={!!(blocked || running || localBusy)} onImportChatMedia={onImportChatMedia} onImportChatCaptions={onImportChatCaptions}>
        {(pickFiles, filesDisabled) => <>
        {open && (
          <div className="ch-menu" data-testid={menu!.kind === 'slash' ? 'chat-slash-menu' : 'chat-mention-menu'}>
            <ul id="ch-menu-list" role="listbox" aria-label={menu!.kind === 'slash' ? t('스킬', 'Skills') : t('언급할 대상', 'Things to mention')}>
              {slashList.map((s, i) => (
                <li key={s.id} id={'ch-opt-' + i} role="option" aria-selected={i === at} data-testid={'chat-skill-' + s.id} data-local={s.local || undefined}
                  title={[say(s.description), s.local ? localNote : '', s.slash.slice(1).map((n) => '/' + n).join(' ')].filter(Boolean).join('\n')} onMouseEnter={() => setIndex(i)} onMouseDown={(e) => { e.preventDefault(); send('/' + s.slash[0]); }}>
                  <span className="ch-opt-name">/{s.slash[0]}</span>
                  <span className="ch-opt-text"><b>{say(s.title)}</b></span>
                </li>
              ))}
              {mentionList.map((m, i) => (
                <li key={m.kind + m.label} id={'ch-opt-' + i} role="option" aria-selected={i === at} data-testid={'chat-mention-' + m.kind} onMouseEnter={() => setIndex(i)} onMouseDown={(e) => { e.preventDefault(); pickMention(m); }}>
                  <span className="ch-opt-text"><b>{m.label}</b></span>
                </li>
              ))}
              {!count && <li className="ch-opt-none" role="option" aria-selected="false" aria-disabled="true">{t('맞는 항목 없음', 'Nothing matches')}</li>}
            </ul>
            {menu!.kind === 'slash' && catalog?.fallback && <p className="ch-menu-note" data-testid="chat-skills-fallback">{t('편집 서버를 다시 시작하면 스킬이 모두 나옵니다', 'Restart the editor server to get every skill')}</p>}
          </div>
        )}
        <div className="ch-box">
          {mentions.length > 0 && (
            <div className="ch-chips ch-box-chips" data-testid="chat-input-mentions">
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
              <DropdownMenuContent align="start" side="top" data-testid="chat-attach-menu" onKeyDownCapture={undefined} onKeyDown={e => e.stopPropagation()}>
                {(onImportChatMedia || onImportChatCaptions) && <><DropdownMenuItem disabled={filesDisabled} data-testid="chat-attach-files" onSelect={pickFiles}>{t('파일 가져오기…', 'Import files…')}</DropdownMenuItem><DropdownMenuSeparator /></>}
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
            <Tip label={t('세부 설정', 'Crew details')} side="top">
              <button type="button" className="ch-round" data-testid="chat-details-toggle" aria-label={t('세부', 'Details')} aria-pressed={details} aria-expanded={details} onClick={() => onDetails(!details)}><Ellipsis /></button>
            </Tip>
            {modelChip}
            <span className="ch-grow" />
            {running ? (
              <Tip label={active?.id || c.running ? t('중지', 'Stop') : t('이 Mac에서 처리 중', 'Working on this Mac')} side="top">
                <span><button type="button" className="ch-send" data-stop="true" data-testid="chat-stop" aria-label={t('중지', 'Stop')} disabled={!(active?.id || c.running)} onClick={stop}><Square /></button></span>
              </Tip>
            ) : (
              <Tip label={t('보내기', 'Send')} keys="Enter" side="top">
                <span><button type="button" className="ch-send" data-testid="chat-send" aria-label={t('보내기', 'Send')} disabled={!text.trim() && !mentions.length} onClick={() => send()}><ArrowUp /></button></span>
              </Tip>
            )}
          </div>
        </div>
        {modelJob && <div className="ch-consent"><ContextTurnConsent testId="chat-context-grant" windowed needsPlan={limit === null} allowed={grant.allowed} set={grant.set} disabled={blocked || running || limit === null} />
          {limit !== null && <span className="ch-consent-count">{t(`이번 요청: 최대 ${limit * (grant.allowed ? 2 : 1)}회`, `This request: up to ${limit * (grant.allowed ? 2 : 1)} model calls`)}</span>}</div>}
        {quiet && (
          <p className="ch-quietline">
            {running && <LoaderCircle className="ch-spin" aria-hidden="true" />}
            <span data-testid="chat-quiet" role="status">{quiet}</span>
          </p>
        )}
        </>}
      </ChatAttachments>
    </section>
  );
}

function StepIcon({ status, label }: { status: StepState | RunState; label: string }) {
  if (status === 'running') return <LoaderCircle className="ch-spin" aria-label={label} />;
  if (status === 'done' || status === 'ready') return <Check className="ch-ok" aria-label={label} />;
  if (status === 'failed') return <CircleAlert className="ch-bad" aria-label={label} />;
  if (status === 'skipped' || status === 'cancelled' || status === 'interrupted') return <Minus aria-label={label} />;
  return <Circle className="ch-wait" aria-label={label} />;
}

/* How long a run and its steps took, as observed by this page: a step seen start and finish shows its duration, a
 * running one counts up. Nothing is stored: a thread restored after a reload shows no times. */
const TIMES = new Map<string, { start: number; end?: number }>();
function observe(key: string, running: boolean, now: number) {
  let v = TIMES.get(key);
  if (running && !v) TIMES.set(key, (v = { start: now }));
  else if (!running && v && v.end === undefined) v.end = now;
  return v && (v.end ?? now) - v.start;
}
function duration(ms: number | undefined, en: boolean) {
  if (ms === undefined) return '';
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)}${en ? 's' : '초'}`;
  if (s < 60) return `${Math.round(s)}${en ? 's' : '초'}`;
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return en ? `${m}m ${r}s` : `${m}분 ${r}초`;
}

/* A run that finished well can be asked for again: the reuse button (shown on hover or focus) puts the text that
 * started it back in the composer, to edit and send by hand. Text only, this session's thread only: no mentions, no
 * request is made, nothing is stored beyond the thread. It is not a saved style or a cross-project memory. */
function RunCard({ item, say, t, onReuse }: { item: Extract<ThreadItem, { kind: 'run' }>; say: (v: Bi) => string; t: (ko: string, en: string) => string; onReuse?: (text: string) => void }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [, tick] = useState(0);
  const live = item.status === 'running';
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const en = t('ko', 'en') === 'en', now = Date.now();
  const state = (s: StepState | RunState) => ({ pending: t('대기', 'Waiting'), running: t('진행 중', 'Running'), done: t('완료', 'Done'), ready: t('완료', 'Done'), skipped: t('건너뜀', 'Skipped'), failed: t('실패', 'Failed'), cancelled: t('중지됨', 'Stopped'), interrupted: t('중단됨', 'Interrupted') })[s];
  const total = duration(observe(item.id, live, now), en);
  return (
    <div className="ch-run" data-status={item.status} data-testid="chat-run-card">
      <span className="ch-run-head">
        <StepIcon status={item.status} label={state(item.status)} />
        <b className="ch-run-title">{say(item.title)}</b>
        <small className="ch-meta" data-testid="chat-run-status">{state(item.status)}</small>
        {total && <small className="ch-meta ch-time">{total}</small>}
        {item.status === 'ready' && item.request && onReuse && (
          <Tip label={t('이 요청을 입력창에 다시 넣기', 'Put this request back in the input')} side="top">
            <button type="button" className="ch-run-reuse" data-testid="chat-run-reuse" aria-label={t('이 요청 다시 쓰기', 'Reuse this request')} onClick={() => onReuse(item.request!)}><ArrowDownLeft aria-hidden="true" /></button>
          </Tip>
        )}
      </span>
      {item.steps.length > 0 && (
        <ol className="ch-steps">
          {item.steps.map((s) => {
            const on = openKey === s.key, more = !!(s.tool || s.args);
            const took = duration(observe(item.id + '|' + s.key, s.status === 'running' && live, now), en);
            return (
              <li key={s.key} data-status={s.status} data-head={s.head || undefined} data-testid="chat-step">
                <button type="button" className="ch-step" aria-expanded={more ? on : undefined} disabled={!more} title={more ? t('도구와 인자 보기', 'Show the tool and arguments') : undefined} onClick={() => setOpenKey(on ? null : s.key)}>
                  <StepIcon status={s.status} label={state(s.status)} />
                  <span className="ch-step-text">
                    <span className="ch-step-title">{say(s.title)}</span>
                    {say(s.summary) && <span className="ch-step-sum">{say(s.summary)}</span>}
                  </span>
                  {took && <small className="ch-time">{took}</small>}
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
