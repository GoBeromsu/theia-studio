import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Boxes, CircleHelp, Ellipsis, ExternalLink, LoaderCircle, LogIn, Plus, RefreshCw, Unlink } from 'lucide-react';
import { ClaudeMark, OpenAIMark } from './BrandMarks.tsx';
import { isPlanModelName, PLAN_MODEL_LIMIT } from '../../../../contracts/plan-model-display.ts';
import { API_BASE, STUDIO_CLIENT_HEADERS } from '../lib/api.ts';
import { useTheiaLocale } from './theiaLocale.ts';
import {
  Button, cn, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
  IconButton, Popover, PopoverContent, PopoverTrigger,
} from './ui/index.ts';

const ids = ['claude', 'openai'] as const;
const states = ['unknown', 'signed_out', 'pending', 'signed_in', 'unavailable', 'error'] as const;
const reasons = ['not_installed', 'timed_out', 'failed', 'cancelled', 'unsupported', 'provider_setup', 'busy', 'different_auth', 'reauth_required', 'revocation_unconfirmed'] as const;
type Id = typeof ids[number];
type State = typeof states[number];
type Reason = typeof reasons[number];
type Action = 'login' | 'check' | 'cancel' | 'disconnect';
type Label = { email?: string; org?: string; plan?: string };
type Account = { id: Id; state: State; reason?: Reason; account?: Label };
type Accounts = Record<Id, Account>;
type Text = [ko: string, en: string];
const providers = {
  claude: { name: 'Claude Console', Mark: ClaudeMark, description: ['Claude.ai 구독과 별개인 API 과금용 개발자 계정입니다. 로그인만으로 요금이 발생하지 않습니다.', 'Developer account for API billing, separate from Claude.ai subscriptions. Signing in does not incur a model charge.'], login: ['Claude Console 로그인', 'Sign in to Claude Console'] },
  openai: { name: 'ChatGPT', Mark: OpenAIMark, description: ['이 편집기에서 ChatGPT 요금제를 쓰도록 허용할지는 OpenAI에서 선택합니다. Theia는 기존 대화를 읽을 수 없습니다.', 'On OpenAI’s page, choose whether to let this editor use your ChatGPT plan. Theia can’t read your past chats.'], login: ['ChatGPT로 계속', 'Continue with ChatGPT'] },
} satisfies Record<Id, { name: string; Mark: (p: { className?: string }) => ReactNode; description: Text; login: Text }>;
const labels: Record<State, Text> = {
  unknown: ['아직 확인하지 않음', 'Not checked'], signed_out: ['로그인 안 됨', 'Signed out'], pending: ['로그인 대기 중', 'Awaiting sign-in'],
  signed_in: ['로그인됨', 'Signed in'], unavailable: ['로그인 사용 불가', 'Sign-in unavailable'], error: ['로그인 오류', 'Sign-in issue'],
};
const details: Record<Reason, Text> = {
  not_installed: ['이 Mac에 공식 로그인 도구가 없습니다. 설치한 다음 상태를 다시 확인하세요.', 'The official sign-in tool is missing on this Mac. Install it, then check the status again.'],
  timed_out: ['로그인 시간이 지났습니다. 다시 로그인하세요.', 'The sign-in request expired. Start a new sign-in.'],
  failed: ['로그인을 확인하지 못했습니다. 상태를 다시 확인하거나 로그인을 다시 시도하세요.', 'Sign-in could not be confirmed. Check the status or try signing in again.'],
  cancelled: ['로그인 요청을 취소했습니다.', 'The sign-in request was cancelled.'],
  unsupported: ['현재 환경에서는 이 로그인 방식을 사용할 수 없습니다.', 'This sign-in method is not supported in the current environment.'],
  provider_setup: ['공식 계정의 설정을 마친 다음 다시 확인하세요.', 'Finish setting up the account with the provider, then check again.'],
  busy: ['다른 로그인 요청이 진행 중입니다. 마친 뒤 다시 시도하세요.', 'Another sign-in is in progress. Finish it, then try again.'],
  different_auth: ['다른 인증 방식이 감지됐습니다. 이 화면에서는 공식 계정 로그인만 확인합니다.', 'A different sign-in method was found. Only the official account sign-in is checked here.'],
  reauth_required: ['저장된 연결이 만료됐습니다. 다시 로그인하거나 이 Mac에서 연결을 해제하세요.', 'The saved connection expired. Sign in again or remove it from this Mac.'],
  revocation_unconfirmed: ['이 Mac에서는 연결을 해제했지만 OpenAI에서 권한을 철회했는지는 확인하지 못했습니다. ChatGPT 설정에서 앱 권한을 확인하세요.', 'The connection was removed from this Mac, but OpenAI’s revocation was not confirmed. Review the app’s access in ChatGPT settings.'],
};
const actionErrors: Record<Action, Text> = {
  login: ['로그인 시작 여부를 확인하지 못했습니다. 다시 시도하기 전에 상태를 확인하세요.', 'Could not confirm that sign-in started. Check the status before trying again.'],
  check: ['상태를 확인하지 못했습니다. 잠시 후 다시 확인하세요.', 'Could not check the status. Please try again.'],
  cancel: ['취소 여부를 확인하지 못했습니다. 상태를 확인하거나 취소를 다시 시도하세요.', 'Could not confirm cancellation. Check the status or try cancelling again.'],
  disconnect: ['연결 해제 여부를 확인하지 못했습니다. 상태를 다시 확인하세요.', 'Could not confirm disconnection. Check the status again.'],
};

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';
function allowed<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}
const PLANS = ['Free', 'Go', 'Plus', 'Pro', 'Team', 'Business', 'Enterprise', 'Edu'] as const;
/** Only the owner's own display label: a plausible email, a short organization name and a known plan tier. */
function label(v: unknown): Label | undefined {
  if (!isRecord(v)) return undefined;
  const out: Label = {};
  if (typeof v.email === 'string' && /^[^\s@<>"']{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/.test(v.email)) out.email = v.email;
  if (typeof v.org === 'string' && /^[^\p{C}<>]{1,80}$/u.test(v.org)) out.org = v.org;
  if (allowed(PLANS, v.plan)) out.plan = v.plan;
  return Object.keys(out).length ? out : undefined;
}
/** A new object, never the server's row: URLs, credentials and raw errors do not enter UI state. */
function account(v: unknown): Account | null {
  if (!isRecord(v) || !allowed(ids, v.id) || !allowed(states, v.state)) return null;
  const who = v.state === 'signed_in' ? label(v.account) : undefined;
  return { id: v.id, state: v.state, ...(allowed(reasons, v.reason) ? { reason: v.reason } : {}), ...(who ? { account: who } : {}) };
}
function accounts(v: unknown): Accounts | null {
  if (!isRecord(v) || !Array.isArray(v.providers)) return null;
  const result: Partial<Accounts> = {};
  for (const entry of v.providers) {
    const row = account(entry);
    if (!row || result[row.id]) return null;
    result[row.id] = row;
  }
  return result.claude && result.openai ? { claude: result.claude, openai: result.openai } : null;
}
const endpoint = `${API_BASE}/editor/accounts`;
const pollMs = 2500;
async function request(signal: AbortSignal, action?: { id: Id; verb: Action } | { id: 'openai'; verb: 'models' }): Promise<unknown> {
  const res = await fetch(action ? `${endpoint}/${action.id}/${action.verb}` : endpoint, {
    signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    ...(action ? { method: 'POST', headers: { ...STUDIO_CLIENT_HEADERS, 'content-type': 'application/json' }, body: '{}' } : { method: 'GET', headers: STUDIO_CLIENT_HEADERS }),
  });
  if (!action && (res.status === 404 || res.status === 405)) throw new AccountRoutesMissing();
  if (res.status === 409) throw new AccountBusy();
  if (!res.ok) throw new Error('account request failed');
  return res.json();
}

class AccountRoutesMissing extends Error {}
class AccountBusy extends Error {}
const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => { const t = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });

function useAccounts() {
  const [rows, setRows] = useState<Accounts | null>(null);
  const [readError, setReadError] = useState<false | 'restart' | 'failed'>(false);
  const [busy, setBusy] = useState<Partial<Record<Id, Action>>>({});
  const [errors, setErrors] = useState<Partial<Record<Id, Action>>>({});
  const reader = useRef<AbortController | null>(null);
  const writers = useRef(new Map<Id, AbortController>());
  const revision = useRef<Record<Id, number>>({ claude: 0, openai: 0 });
  const refresh = useCallback(async () => {
    if (reader.current) return;
    const ac = new AbortController(), before = { ...revision.current };
    reader.current = ac;
    try {
      const next = accounts(await request(ac.signal));
      if (ac.signal.aborted) return;
      if (!next) throw new Error('invalid account list');
      // A poll started before (or during) an action cannot roll its provider back.
      const fresh = ids.filter(id => before[id] === revision.current[id] && !writers.current.has(id));
      setRows(prev => {
        if (!prev) return next;
        const merged = { ...prev };
        for (const id of fresh) merged[id] = next[id];
        return merged;
      });
      setReadError(false);
    } catch (error) { if (!ac.signal.aborted) setReadError(error instanceof AccountRoutesMissing ? 'restart' : 'failed'); }
    finally { if (reader.current === ac) reader.current = null; }
  }, []);
  useEffect(() => {
    void refresh();
    const active = writers.current;
    return () => {
      reader.current?.abort(); reader.current = null;
      for (const ac of active.values()) ac.abort();
      active.clear(); // Closing Settings never cancels the provider's official sign-in.
    };
  }, [refresh]);
  const pending = !!rows && ids.some(id => rows[id].state === 'pending');
  useEffect(() => {
    if (!pending || readError) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => { timer = setTimeout(async () => { await refresh(); if (!stopped) schedule(); }, pollMs); };
    schedule();
    return () => { stopped = true; clearTimeout(timer); };
  }, [pending, readError, refresh]);
  const act = async (id: Id, verb: Action) => {
    if (writers.current.has(id)) return;
    const ac = new AbortController();
    writers.current.set(id, ac); revision.current[id]++;
    setBusy(prev => ({ ...prev, [id]: verb })); setErrors(prev => ({ ...prev, [id]: undefined }));
    try {
      // Another action on the same provider (a plan model read, a status check) briefly holds the slot; wait once.
      const body = await request(ac.signal, { id, verb }).catch(async (e) => {
        if (!(e instanceof AccountBusy) || verb === 'login' || ac.signal.aborted) throw e;
        await pause(1200, ac.signal);
        return request(ac.signal, { id, verb });
      });
      if (ac.signal.aborted) return;
      const row = account(isRecord(body) ? body.provider : null);
      if (!row || row.id !== id) throw new Error('invalid account state');
      setRows(prev => prev ? { ...prev, [id]: row } : null);
    } catch { if (!ac.signal.aborted) setErrors(prev => ({ ...prev, [id]: verb })); }
    finally {
      if (writers.current.get(id) === ac) {
        writers.current.delete(id); revision.current[id]++;
        setBusy(prev => ({ ...prev, [id]: undefined }));
      }
    }
  };
  // Like any account settings page, show where things stand on open: one local status read per provider that the
  // server has not checked yet. Local only (a sealed file on this Mac, the official CLI's own profile); never a sign-in.
  const checked = useRef(false);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!rows || checked.current) return;
    checked.current = true;
    const unchecked = ids.filter(id => rows[id].state === 'unknown' && !rows[id].reason);
    if (!unchecked.length) return;
    setChecking(true);
    void Promise.all(unchecked.map(id => act(id, 'check'))).finally(() => setChecking(false));
  }, [rows]);
  return { rows, readError, busy, errors, refresh, act, checking };
}

/** Explicit, owner-requested read of the plan's model names. No inference, and the editing model stays as it is. */
function PlanModels({ onClose }: { onClose: () => void }) {
  const { t } = useTheiaLocale();
  const [models, setModels] = useState<string[] | null>(null), [failed, setFailed] = useState(false);
  const reading = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    reading.current?.abort();
    const ac = new AbortController(); reading.current = ac;
    setFailed(false); setModels(null);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const body = await request(ac.signal, { id: 'openai', verb: 'models' });
        if (ac.signal.aborted) return;
        if (!isRecord(body) || !Array.isArray(body.models)) throw new Error('invalid catalog');
        setModels([...new Set(body.models.filter(isPlanModelName))].slice(0, PLAN_MODEL_LIMIT));
        return;
      } catch (e) {
        if (ac.signal.aborted) return;
        if (e instanceof AccountBusy && attempt === 0) { await pause(1200, ac.signal); continue; }
        setFailed(true); return;
      }
    }
  }, []);
  useEffect(() => { void load(); return () => reading.current?.abort(); }, [load]);
  return <div data-ui="plan-models-panel" className="flex flex-col items-start gap-2">
    <div className="flex w-full items-center justify-between gap-2">
      <span role="status" className="text-xs text-fg-2">{failed ? '' : models === null ? t('플랜 모델 확인 중', 'Checking plan models') : models.length ? t('이 플랜에서 쓸 수 있는 모델입니다. 편집 모델은 바뀌지 않습니다.', 'Models available on this plan. Your editing model is unchanged.') : t('표시할 모델이 없습니다.', 'No models to display.')}</span>
      <Button variant="ghost" onClick={onClose}>{t('닫기', 'Hide')}</Button>
    </div>
    {failed && <div className="flex items-center gap-2"><span role="alert" className="text-sm text-danger">{t('모델 목록을 불러오지 못했습니다.', 'Could not load plan models.')}</span><Button onClick={() => void load()}>{t('다시 불러오기', 'Retry loading')}</Button></div>}
    {!!models?.length && <ul data-ui="plan-models" aria-label={t('플랜 모델', 'Plan models')} className="m-0 flex list-none flex-wrap gap-1.5 p-0">{models.map(m => <li key={m} className="rounded-sm border border-line px-1.5 py-0.5 text-xs text-fg-2">{m}</li>)}</ul>}
  </div>;
}

/** True when a provider belongs in the connected list: signed in, signing in, or something needs the owner's attention. */
function listed(row: Account, busy?: Action, error?: Action) {
  if (busy === 'login' || busy === 'disconnect' || error) return true;
  if (row.state === 'signed_in' || row.state === 'pending' || row.state === 'error' || row.state === 'unavailable') return true;
  return row.reason === 'reauth_required' || row.reason === 'different_auth' || row.reason === 'revocation_unconfirmed';
}

function AccountRow({ row: { id, state, reason, account: who }, busy, error, act }: {
  row: Account; busy?: Action; error?: Action; act: (id: Id, verb: Action) => void;
}) {
  const { t } = useTheiaLocale();
  const titleId = useId(), detailId = useId(), meta = providers[id];
  const [models, setModels] = useState(false);
  const menu = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (state !== 'signed_in') setModels(false); }, [state]);
  const canLogin = state !== 'pending' && state !== 'signed_in' && (state !== 'unavailable' || (id === 'openai' && reason === 'provider_setup'));
  const connected = state === 'signed_in' || reason === 'reauth_required';
  const missingClaude = id === 'claude' && reason === 'not_installed';
  const progress = busy === 'login' ? t('로그인 창 여는 중', 'Opening sign-in') : busy === 'cancel' ? t('취소하는 중', 'Cancelling') : busy === 'disconnect' ? t('연결 해제 중', 'Disconnecting') : busy === 'check' ? t('확인하는 중', 'Checking') : null;
  const identity = [who?.email, who?.org].filter(Boolean).join(' · ');
  const subtitle = progress ?? (state === 'pending' ? t('브라우저에서 로그인을 마치세요', 'Finish signing in in your browser')
    : state === 'signed_in' ? identity || t('로그인됨', 'Signed in') : t(...labels[state]));
  const tone = progress || state === 'signed_in' ? 'text-fg-2' : state === 'error' || state === 'unavailable' ? 'text-danger' : state === 'pending' ? 'text-warn' : 'text-warn';
  const hint = missingClaude ? t('Theia 프로젝트 폴더에서 아래 명령을 실행한 뒤 상태를 다시 확인하세요. 지정된 버전의 ant를 이 프로젝트에만 설치합니다.', 'Run this command in the Theia project folder, then check again. It installs the pinned ant helper for this project only, not globally.')
    : id === 'openai' && reason === 'provider_setup' ? t('지원되는 ChatGPT 계정이나 워크스페이스로 로그인하고, OpenAI에서 이 편집기의 플랜 사용을 허용한 뒤 다시 확인하세요.', 'Use a supported ChatGPT account or workspace and grant this editor access to your plan on OpenAI’s page. Then check again.')
    : state === 'signed_in' || state === 'pending' || !reason ? (state === 'error' ? t(...details.failed) : '') : t(...details[reason]);
  return <li data-testid={`account-${id}`} className="min-w-0">
    <div role="group" aria-labelledby={titleId} aria-describedby={detailId} className="flex min-h-16 items-center gap-3 px-4 py-3">
      <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-raise text-foreground"><meta.Mark className="size-4.5" /></span>
      <div className="min-w-0 flex-1">
        <h4 data-ui="account-name" id={titleId} className="truncate text-sm font-medium text-foreground">{meta.name}{who?.plan ? ` ${who.plan}` : ''}</h4>
        <div role="status" aria-atomic="true" id={detailId} className={cn('mt-0.5 flex min-w-0 items-center gap-1.5 text-xs', tone)}>
          {(progress || state === 'pending') && <LoaderCircle aria-hidden="true" className="size-3 shrink-0 motion-safe:animate-spin" />}
          <span className="sr-only">{meta.name}: {state === 'signed_in' ? t('로그인됨', 'Signed in') : ''} </span><span className="truncate">{subtitle}</span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {state === 'pending' && <Button variant="ghost" aria-label={`${t('로그인 취소', 'Cancel sign-in')} · ${meta.name}`} onClick={() => { if (!busy) act(id, 'cancel'); }}>{t('취소', 'Cancel')}</Button>}
        {canLogin && <Button variant="secondary" aria-label={state === 'signed_out' && reason === 'reauth_required' ? `${t('다시 로그인', 'Sign in again')} · ${meta.name}` : t(...meta.login)}
          data-oai-siwc-button={id === 'openai' ? '' : undefined} onClick={() => { if (!busy) act(id, 'login'); }}>
          {reason === 'reauth_required' ? t('다시 로그인', 'Sign in again') : t('다시 시도', 'Try again')}
        </Button>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><IconButton ref={menu} label={`${meta.name} ${t('옵션', 'options')}`} data-testid={`account-menu-${id}`}><Ellipsis /></IconButton></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            <DropdownMenuItem icon={<RefreshCw />} disabled={!!busy || state === 'pending'} onSelect={() => act(id, 'check')}>{t('상태 확인', 'Check status')}</DropdownMenuItem>
            {id === 'openai' && state === 'signed_in' && <DropdownMenuItem icon={<Boxes />} onSelect={() => setModels(true)}>{t('플랜 모델 보기', 'View plan models')}</DropdownMenuItem>}
            {canLogin && <DropdownMenuItem icon={<LogIn />} disabled={!!busy} onSelect={() => act(id, 'login')}>{t('다시 로그인', 'Sign in again')}</DropdownMenuItem>}
            {(connected || state === 'error') && <>
              <DropdownMenuSeparator />
              <DropdownMenuItem icon={<Unlink />} danger disabled={!!busy || state === 'pending'} onSelect={() => act(id, 'disconnect')}>{t('연결 해제', 'Disconnect')}</DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
    {(hint || missingClaude || models || error || (id === 'openai' && reason === 'revocation_unconfirmed')) && <div className="flex flex-col items-start gap-2 pr-4 pb-3 pl-16">
      {hint && <p data-ui="account-detail" className="text-xs text-fg-2">{hint}</p>}
      {missingClaude && <div data-ui="account-setup" className="flex max-w-full flex-wrap items-center gap-1.5">
        <code data-ui="account-setup-command" className="max-w-full rounded-sm bg-field px-2 py-1 text-xs break-all text-foreground">pnpm theia accounts setup-claude</code>
        <Button asChild variant="ghost"><a href="https://platform.claude.com/docs/en/manage-claude/authentication" target="_blank" rel="noopener noreferrer">{t('공식 설치 안내', 'Official setup guide')}<ExternalLink aria-hidden="true" /></a></Button>
      </div>}
      {id === 'openai' && reason === 'revocation_unconfirmed' && <Button asChild variant="ghost"><a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">{t('ChatGPT 설정', 'ChatGPT settings')}<ExternalLink aria-hidden="true" /></a></Button>}
      {models && <PlanModels onClose={() => { setModels(false); menu.current?.focus(); }} />}
      {error && <p data-ui="account-error" role="alert" className="text-xs text-danger">{t(...actionErrors[error])}</p>}
    </div>}
  </li>;
}

/** Page title and purpose, shared by Settings → Accounts and the bookmarkable account page. */
export const accountsCopy = (t: (ko: string, en: string) => string) => ({
  title: t('계정 연결', 'Connected accounts'),
  intro: t('이 Mac에서 Claude와 ChatGPT 계정을 연결합니다. 로그인과 권한 승인은 각 서비스의 공식 화면에서 진행하고, Theia에는 암호나 코드를 입력하지 않습니다.', 'Connect Claude and ChatGPT accounts on this Mac. Sign-in and permissions happen on each provider’s official page; you never enter a password or code in Theia.'),
});

/** Like an app's model-provider settings: connected accounts in one list, "Connect" to add one, "…" per account.
 * This panel manages local official sign-in only. It has no access to the editor's model settings or project.
 * `embedded`: a settings page already shows the title and purpose. */
export function ProviderAccounts({ standalone = false, embedded = false }: { standalone?: boolean; embedded?: boolean } = {}) {
  const { t } = useTheiaLocale();
  const Heading = standalone ? 'h1' : 'h2';
  const { rows, readError, busy, errors, refresh, act, checking } = useAccounts();
  const heading = useId(), listTitle = useId(), copy = accountsCopy(t);
  const shown = rows ? ids.filter(id => listed(rows[id], busy[id], errors[id])) : [];
  const loading = (!rows && !readError) || (checking && !shown.length);
  const connect = (id: Id) => { if (!busy[id]) act(id, 'login'); };
  const connectButton = useRef<HTMLButtonElement>(null), listedKey = shown.join();
  // A cancelled or disconnected account leaves the list; keep keyboard focus on the page, at "Connect".
  const listedBefore = useRef(shown.length);
  useLayoutEffect(() => {
    const shrank = shown.length < listedBefore.current; listedBefore.current = shown.length;
    if (shrank && (document.activeElement === document.body || !document.activeElement)) connectButton.current?.focus({ preventScroll: true });
  }, [listedKey, shown.length]);
  const option = (id: Id, kind: Text) => {
    const row = rows?.[id], on = row?.state === 'signed_in', meta = providers[id];
    return <DropdownMenuItem icon={<meta.Mark />} disabled={!rows || on || row?.state === 'pending' || !!busy[id]} data-testid={`connect-${id}`} onSelect={() => connect(id)}>
      {meta.name}<span className="ml-2 text-xs text-fg-3">{on ? t('연결됨', 'Connected') : t(...kind)}</span>
    </DropdownMenuItem>;
  };
  return <section aria-labelledby={embedded ? listTitle : heading} className="flex w-full max-w-full flex-col gap-3">
    {!embedded && <div>
      <Heading data-ui="accounts-heading" id={heading} className={cn('font-semibold text-foreground', standalone ? 'text-page' : 'text-base')}>{standalone ? copy.title : t('외부 서비스 계정', 'Provider accounts')}</Heading>
      <p data-ui="accounts-intro" className="mt-1 text-sm text-fg-2">{copy.intro}</p>
    </div>}
    <h3 id={listTitle} className="text-sm font-medium text-foreground">{t('제공자', 'Providers')}</h3>
    {readError && <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-4 py-3">
      <p data-ui="accounts-error" role="alert" className="text-sm text-danger">{readError === 'restart' ? t('실행 중인 Theia 서버에는 이 로그인 기능이 없습니다. 편집 작업을 저장하고 Theia를 다시 시작하세요.', 'This running Theia server does not have account sign-in. Save your edits, then restart Theia.') : rows ? t('상태를 갱신하지 못했습니다. 마지막으로 확인한 상태입니다.', 'Could not refresh. Showing the last known status.') : t('계정 상태를 불러오지 못했습니다.', 'Could not load account status.')}</p>
      <Button onClick={() => void refresh()}>{t('다시 불러오기', 'Retry loading')}</Button>
    </div>}
    {!(readError && !rows) && <div data-ui="settings-card" className="rounded-lg border border-line">
      {loading ? <p data-ui="accounts-loading" role="status" className="flex min-h-16 items-center gap-2 px-4 text-sm text-fg-2"><LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />{t('계정 상태 확인 중', 'Checking accounts')}</p>
        : shown.length ? <ul data-ui="accounts-list" aria-label={t('연결된 계정', 'Connected accounts')} className="m-0 list-none divide-y divide-line p-0">
          {shown.map(id => <AccountRow key={id} row={rows![id]} busy={busy[id]} error={errors[id]} act={act} />)}
        </ul>
        : <div data-ui="accounts-empty" className="flex min-h-16 flex-col justify-center px-4 py-3">
          <p className="text-sm text-foreground">{t('연결된 계정이 없습니다', 'No accounts connected')}</p>
          <p className="mt-0.5 text-xs text-fg-2">{t('연결을 눌러 ChatGPT나 Claude Console 계정을 추가하세요.', 'Choose Connect to add a ChatGPT or Claude Console account.')}</p>
        </div>}
    </div>}
    <div className="flex items-center justify-between gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button ref={connectButton} variant="secondary" data-testid="accounts-connect" disabled={!rows}><Plus />{t('연결', 'Connect')}</Button></DropdownMenuTrigger>
        <DropdownMenuContent className="min-w-64">
          <DropdownMenuLabel>{t('구독', 'Subscription')}</DropdownMenuLabel>
          {option('openai', ['ChatGPT 요금제', 'ChatGPT plan'])}
          <DropdownMenuSeparator />
          <DropdownMenuLabel>API</DropdownMenuLabel>
          {option('claude', ['API 과금', 'API billing'])}
        </DropdownMenuContent>
      </DropdownMenu>
      <Popover>
        <PopoverTrigger asChild><IconButton label={t('계정 연결 안내', 'About connected accounts')}><CircleHelp /></IconButton></PopoverTrigger>
        <PopoverContent align="end" className="w-80 p-3">
          <p data-ui="accounts-boundary" className="text-sm font-medium text-foreground">{t('편집 모델은 바뀌지 않습니다', 'Your editing model stays the same')}</p>
          <p data-ui="accounts-privacy" className="mt-1 text-xs text-fg-2">{t('로그인해도 Theia 계정이 생기거나 프로젝트 자료가 전송되지 않습니다. 유료 모델이나 API 사용도 켜지지 않습니다.', 'Signing in does not create a Theia account, send project data, or enable paid model or API use.')}</p>
          <ul className="mt-2 flex list-none flex-col gap-1.5 p-0 text-xs text-fg-2">
            <li><span className="font-medium text-foreground">ChatGPT</span> · {t(...providers.openai.description)}</li>
            <li><span className="font-medium text-foreground">Claude Console</span> · {t(...providers.claude.description)}</li>
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  </section>;
}
