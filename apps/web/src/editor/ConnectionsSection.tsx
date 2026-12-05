import { useState } from 'react';
import { Copy, RotateCcw } from 'lucide-react';
import { INBOUND_ID, mcpConfig, stateOf, useConnections, type ConnectionRow, type ConnectionState } from './connections.ts';
import { useTheiaLocale } from './theiaLocale.ts';
import { nativeCatalog, nativeIntro, nativeSetup, nativeVia } from './nativeModels.ts';
import { useAgentSettings } from './agentSettings.tsx';
import { Teach } from './inspectKit.tsx';
import { Button, Switch, cn, toast } from './ui/index.ts';

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const STATE_LABEL: Record<ConnectionState, [string, string]> = {
  setup_needed: ['로컬 모델 준비 필요', 'Local model setup needed'], connected: ['연결됨', 'Connected'], login_needed: ['로그인 필요', 'Login needed'], not_installed: ['설치 안 됨', 'Not installed'],
  disconnected: ['연결 끊음', 'Disconnected'], blocked: ['차단됨', 'Blocked'],
};
const DOT: Record<ConnectionState, string> = { setup_needed:'bg-warn', connected: 'bg-ok', login_needed: 'bg-warn', not_installed: 'bg-fg-3', disconnected: 'bg-fg-3', blocked: 'bg-danger' };
const copy = async (value: string, done: string, failed: string) => {
  try { await navigator.clipboard.writeText(value); toast(done); } catch { toast.error(failed); }
};

function ProviderConnection({ row }: { row: ConnectionRow }) {
  const { t, intl } = useTheiaLocale();
  const { setEnabled, check } = useConnections();
  const [busy, setBusy] = useState(false);
  const {reload} = useAgentSettings();
  const native = nativeVia(row.id);
  const state = stateOf(row), name = row.subscription ? `${row.subscription} · ${row.via ?? row.label}` : row.via ?? row.label;
  const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString(intl) : t('아직 없음', 'Not yet'));
  const recheck = async () => {
    setBusy(true);
    try { await check(row.id); if (native) await reload(); } catch (e) { toast.error(t(`연결 확인 실패: ${text(e)}`, `Connection check failed: ${text(e)}`)); } finally { setBusy(false); }
  };
  const flip = (on: boolean) => { setEnabled(row.id, on).catch((e) => toast.error(t(`연결 변경 실패: ${text(e)}`, `Connection change failed: ${text(e)}`))); };
  return (
    <div role="listitem" data-testid={`connection-${row.id}`} data-state={state} className="flex min-w-0 flex-col gap-1 px-4 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', DOT[state])} />
        <span className="min-w-0 flex-1 truncate text-sm text-foreground">{name}</span>
        <span data-testid={`connection-state-${row.id}`} className={cn('shrink-0 text-xs', state === 'connected' ? 'text-ok' : (state === 'login_needed' || state === 'setup_needed') ? 'text-warn' : state === 'blocked' ? 'text-danger' : 'text-fg-2')}>{t(...STATE_LABEL[state])}</span>
        <span className="shrink-0 text-xs text-fg-3" data-testid={`connection-checked-${row.id}`}>{t('확인', 'Checked')} {time(row.checked_at)}</span>
        <Teach tip={native ? t('모델 호출 없이 로컬 서버와 모델 상태를 확인합니다.', 'Checks the local server and model without running inference.') : t('설치와 로그인 상태를 지금 다시 확인합니다. 모델은 호출하지 않습니다.', 'Checks install and login again now; no model is called.')}>
          <Button data-testid={`connection-check-${row.id}`} disabled={busy} onClick={() => void recheck()}><RotateCcw />{t('다시 확인', 'Check again')}</Button>
        </Teach>
        <Teach tip={row.enabled ? t('끄면 이 연결로 편집을 실행하지 않고 다른 연결로 넘어가지도 않습니다.', 'Off: nothing runs here and nothing falls back elsewhere.') : t('켜면 이 연결을 배정한 담당이 다시 실행할 수 있습니다.', 'On: roles assigned to this connection can run again.')}>
          {/* The span takes the tooltip's data-state, so the switch keeps its own checked state for styling. */}
          <span className="inline-flex"><Switch data-testid={`connection-switch-${row.id}`} aria-label={t(`${name} 연결`, `${name} connection`)} checked={row.enabled} onCheckedChange={flip} /></span>
        </Teach>
      </div>
      {row.detail && state !== 'connected' && <p className="pl-4 text-xs text-fg-2">{row.detail}</p>}
      {native && state === 'setup_needed' && <p className="pl-4 text-xs text-fg-2">{nativeSetup(row.id)}</p>}
      {!native && row.login_hint && (state === 'login_needed' || state === 'not_installed') && (
        <div className="flex min-w-0 items-center gap-1.5 pl-4 text-xs text-fg-2">
          <span className="shrink-0">{state === 'not_installed' ? t('터미널에서 설치', 'Install in a terminal') : t('터미널에서 로그인', 'Log in from a terminal')}</span>
          <code data-testid={`connection-hint-${row.id}`} className="min-w-0 truncate rounded bg-raise-2 px-1.5 py-0.5 font-mono text-foreground">{row.login_hint}</code>
          <Teach tip={t('명령을 복사합니다. 앱이 실행하지 않으니 터미널에 붙여 넣으세요.', 'Copies the command; paste it into your own terminal.')}>
            <Button variant="ghost" size="icon" data-testid={`connection-copy-${row.id}`} aria-label={t('명령 복사', 'Copy command')}
              onClick={() => void copy(row.login_hint!, t('명령을 복사했습니다', 'Command copied'), t('복사하지 못했습니다', 'Could not copy'))}><Copy /></Button>
          </Teach>
        </div>
      )}
    </div>
  );
}

/** 설정 > 에이전트 > 연결: which CLIs Theia may call, and whether outside agents may call Theia. */
export function ConnectionsSection() {
  const { t, intl } = useTheiaLocale();
  const { data, setEnabled } = useConnections();
  if (!data) return null; // older server or still loading: the role table below works as before
  const inbound = data.inbound, native = nativeCatalog(data.providers);
  const flip = (on: boolean) => { setEnabled(INBOUND_ID, on).catch((e) => toast.error(t(`연결 변경 실패: ${text(e)}`, `Connection change failed: ${text(e)}`))); };
  return (
    <section data-testid="agent-connections" aria-label={t('연결', 'Connections')} className="flex flex-col gap-2">
      <h3 className="text-sm font-medium text-foreground">{t('연결', 'Connections')}</h3>
      <p className="-mt-1.5 text-xs text-fg-2">{native ? nativeIntro() : t('이 컴퓨터에 이미 설치하고 로그인한 CLI를 그대로 씁니다. Theia가 로그인하거나 계정을 바꾸지 않습니다.', 'Uses the CLIs already installed and logged in on this computer. Theia never logs in or changes an account.')}</p>
      <div data-ui="settings-card" className="divide-y divide-line rounded-lg border border-line">
      <div role="list" className="divide-y divide-line" aria-label={native ? t('로컬 모델 연결', 'Local model connections') : t('구독 연결', 'Subscription connections')}>
        {data.providers.map((p) => <ProviderConnection key={p.id} row={p} />)}
      </div>
      <div data-testid="connection-inbound" data-state={inbound.enabled ? 'on' : 'off'} className="flex min-w-0 flex-col gap-1 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', inbound.enabled ? 'bg-ok' : 'bg-fg-3')} />
          <span className="min-w-0 flex-1 truncate text-sm text-foreground">{t('외부 에이전트 (MCP · CLI)', 'External agents (MCP · CLI)')}</span>
          <span data-testid="connection-inbound-state" className="text-xs text-fg-2">{inbound.enabled ? t('허용', 'Allowed') : t(...STATE_LABEL.disconnected)}</span>
          <Teach tip={t('MCP 클라이언트 설정에 붙여 넣을 JSON을 복사합니다. 비밀 값은 없습니다.', 'Copies JSON for an MCP client config; it holds no secret.')}>
            <Button data-testid="connection-inbound-copy" disabled={!inbound.mcp_url}
              onClick={() => void copy(mcpConfig(inbound.mcp_url!), t('MCP 설정을 복사했습니다', 'MCP config copied'), t('복사하지 못했습니다', 'Could not copy'))}><Copy />{t('MCP 설정 복사', 'Copy MCP config')}</Button>
          </Teach>
          <Teach tip={inbound.enabled ? t('끄면 MCP와 CLI로 오는 외부 에이전트 요청을 읽기까지 거절합니다.', 'Off: outside agents are refused on MCP and CLI, reads too.') : t('켜면 외부 에이전트가 편집 도구를 다시 씁니다. 게시는 계속 막힙니다.', 'On: outside agents can edit again; publishing stays closed.')}>
            <span className="inline-flex"><Switch data-testid="connection-inbound-switch" aria-label={t('외부 에이전트 연결', 'External agent connection')} checked={inbound.enabled} onCheckedChange={flip} /></span>
          </Teach>
        </div>
        <p className="pl-4 text-xs text-fg-2" data-testid="connection-inbound-seen">
          {t('마지막 접속', 'Last seen')} {inbound.last_seen_at ? new Date(inbound.last_seen_at).toLocaleString(intl) : t('없음', 'never')} · {t(`도구 호출 ${inbound.calls}회`, `${inbound.calls} tool call${inbound.calls === 1 ? '' : 's'}`)}
          {inbound.mcp_url ? <> · <code className="font-mono">{inbound.mcp_url}</code></> : null}
        </p>
      </div>
      </div>
    </section>
  );
}
