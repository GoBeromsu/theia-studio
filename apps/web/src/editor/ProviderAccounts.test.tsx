// @vitest-environment jsdom
import './ui/test-dom.ts';
import { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsDialog, type SettingsTab } from './Dialogs.tsx';
import { ProviderAccounts } from './ProviderAccounts.tsx';
import { resetConnectionsForTest } from './connections.ts';
import { setLocale } from './theiaLocale.ts';
import { UIProvider } from './ui/index.ts';

const root = '/api/editor/accounts';
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const row = (id: string, state: string, reason?: string, account?: Record<string, unknown>) => ({ id, state, ...(reason && { reason }), ...(account && { account }) });
const list = (claude = 'signed_out', openai = 'signed_out') => ({ providers: [row('claude', claude), row('openai', openai)] });
type Reply = (path: string, init: RequestInit) => Response | Promise<Response>;
function mock(reply: Reply) {
  const calls: { path: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ path: url, init });
    return reply(url, init);
  }));
  return calls;
}
const claude = () => within(screen.getByRole('group', { name: 'Claude Console' }));
const openai = () => within(screen.getByRole('group', { name: 'ChatGPT' }));
const item = (id: 'claude' | 'openai') => within(screen.getByTestId(`account-${id}`));
const click = async (el: HTMLElement) => { await act(async () => { fireEvent.click(el); }); };
const mount = async () => { const view = render(<UIProvider><ProviderAccounts /></UIProvider>); await act(async () => {}); return view; };
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const posts = (calls: { path: string; init: RequestInit }[]) => calls.filter(c => c.init.method === 'POST').map(c => c.path.slice(root.length + 1));
beforeEach(() => { setLocale('en'); resetConnectionsForTest(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); setLocale('ko'); });

it('lists connected accounts with only a sanitized email and organization, reads unchecked status once on open, and never polls idle', async () => {
  vi.useFakeTimers();
  const calls = mock(path => path === root ? json({ providers: [
    { ...row('openai', 'unknown'), name: 'private-fixture', url: 'https://example.invalid/private-fixture' },
    { ...row('claude', 'signed_in', undefined, { email: 'me@example.com', org: 'Studio Org', token: 'private-fixture', plan: 'private-fixture' }), email: 'private-fixture' },
  ] }) : json({ provider: row('openai', 'signed_out') }));
  await mount();
  expect(claude().getByRole('status').textContent).toContain('me@example.com · Studio Org');
  expect(screen.queryByRole('group', { name: 'ChatGPT' })).toBeNull();
  expect(document.body.innerHTML).not.toContain('private-fixture');
  expect(screen.queryByRole('textbox')).toBeNull();
  await advance(12000);
  expect(calls.map(c => [c.init.method, c.path])).toEqual([['GET', root], ['POST', `${root}/openai/check`]]);
  expect(calls[0]!.init.headers).toEqual({ 'x-studio-client': 'web' });
});

it('shows an empty list, starts only the provider chosen from Connect, and returns focus to Connect after a cancelled sign-in', async () => {
  const user = userEvent.setup();
  const calls = mock(path => path === root ? json(list()) : json({ provider: path.endsWith('/cancel') ? row('claude', 'unknown', 'cancelled') : row('claude', 'pending') }));
  await mount();
  expect(screen.getByText('No accounts connected')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  const menu = within(screen.getByRole('menu'));
  expect(menu.getByRole('menuitem', { name: /ChatGPT/ })).toBeTruthy();
  await user.click(menu.getByRole('menuitem', { name: /Claude Console/ }));
  expect(claude().getByRole('status').textContent).toMatch(/Finish signing in in your browser/);
  await user.click(claude().getByRole('button', { name: 'Cancel sign-in · Claude Console' }));
  expect(screen.queryByRole('group', { name: 'Claude Console' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Connect' }));
  expect(posts(calls)).toEqual(['claude/login', 'claude/cancel']);
  for (const { init } of calls.slice(1)) expect(init).toMatchObject({ method: 'POST', body: '{}', headers: { 'x-studio-client': 'web', 'content-type': 'application/json' } });
});

it('polls only while a sign-in is pending, shows the account when it completes, and unmount never posts cancellation', async () => {
  vi.useFakeTimers();
  let done = false;
  const calls = mock(() => json({ providers: [row('claude', 'signed_out'), done ? row('openai', 'signed_in', undefined, { email: 'me@example.com' }) : row('openai', 'pending')] }));
  const view = await mount();
  expect(openai().getByText('Finish signing in in your browser')).toBeTruthy();
  done = true;
  await advance(3000);
  expect(openai().getByText('me@example.com')).toBeTruthy();
  await advance(10000);
  expect(calls.map(c => c.init.method)).toEqual(['GET', 'GET']);
  view.unmount(); done = false;
  const reopened = await mount(); reopened.unmount();
  await advance(10000);
  expect(calls.map(c => c.init.method)).toEqual(['GET', 'GET', 'GET']);
});

it('does not let an older poll bring back a cancelled sign-in', async () => {
  vi.useFakeTimers();
  let resolvePoll!: (v: Response) => void, reads = 0;
  mock(path => {
    if (path === root) return ++reads === 1 ? json(list('pending')) : new Promise(r => { resolvePoll = r; });
    return json({ provider: row('claude', 'unknown', 'cancelled') });
  });
  await mount();
  await advance(3000);
  await click(claude().getByRole('button', { name: 'Cancel sign-in · Claude Console' }));
  await act(async () => { resolvePoll(json(list('pending'))); });
  expect(screen.queryByRole('group', { name: 'Claude Console' })).toBeNull();
});

it('recovers from unreadable status, failed receipts and a briefly busy provider without revealing server details', async () => {
  const user = userEvent.setup();
  let reads = 0, checks = 0;
  const calls = mock(path => {
    if (path === root) return json(++reads === 1 ? { providers: [row('claude', 'signed_in')] } : list());
    if (path.endsWith('/login')) return json({ note: 'private-fixture' }, 503);
    checks++;
    if (checks === 1) return json({ error: { code: 'busy' } }, 409);
    if (checks === 2) return json({ provider: row('claude', 'signed_in') });
    return json({ provider: row('openai', 'signed_out') });
  });
  await mount();
  expect(screen.getByRole('alert').textContent).toBe('Could not load account status.');
  expect(screen.queryByRole('button', { name: 'Connect' })?.hasAttribute('disabled')).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Retry loading' }));
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /ChatGPT/ }));
  expect(item('openai').getByRole('alert').textContent).toMatch(/Could not confirm that sign-in started/);
  await user.click(openai().getByRole('button', { name: 'ChatGPT options' }));
  await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Check status' }));
  await act(async () => { await new Promise(r => setTimeout(r, 1400)); });
  expect(item('openai').getByRole('alert').textContent).toMatch(/Could not check/);
  await user.click(openai().getByRole('button', { name: 'ChatGPT options' }));
  await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Check status' }));
  expect(screen.queryByRole('group', { name: 'ChatGPT' })).toBeNull(); expect(screen.queryByRole('alert')).toBeNull();
  expect(document.body.textContent).not.toContain('private-fixture');
  expect(calls.filter(c => c.path === root)).toHaveLength(2);
});

it('explains unavailable and timed-out states and provides only the fixed official setup link', async () => {
  setLocale('ko');
  mock(() => json({ providers: [row('claude', 'unavailable', 'not_installed'), row('openai', 'error', 'timed_out')] }));
  await mount();
  expect(claude().getByText('로그인 사용 불가')).toBeTruthy();
  expect(item('claude').getByText('pnpm theia accounts setup-claude').tagName).toBe('CODE');
  expect(item('claude').getByText(/지정된 버전의 ant를 이 프로젝트에만 설치/)).toBeTruthy();
  expect(item('claude').getByRole('link', { name: '공식 설치 안내' }).getAttribute('href')).toBe('https://platform.claude.com/docs/en/manage-claude/authentication');
  expect(claude().queryByRole('button', { name: 'Claude Console 로그인' })).toBeNull();
  expect(openai().getByText('로그인 오류')).toBeTruthy();
  expect(item('openai').getByText(/로그인 시간이 지났습니다/)).toBeTruthy();
  expect(openai().getByRole('button', { name: 'ChatGPT로 계속' }).hasAttribute('data-oai-siwc-button')).toBe(true);
  expect(screen.getByRole('heading', { name: '외부 서비스 계정' })).toBeTruthy();
});

it('explains the provider-side ChatGPT plan permission and workspace requirement only when setup is needed', async () => {
  const calls = mock(path => path === root ? json({ providers: [row('claude', 'unknown'), row('openai', 'unavailable', 'provider_setup')] }) : json({ provider: row('claude', 'signed_out') }));
  await mount();
  expect(item('openai').getByText(/supported ChatGPT account or workspace and grant this editor access to your plan/)).toBeTruthy();
  expect(openai().getByRole('button', { name: 'Continue with ChatGPT' })).toBeTruthy();
  expect(screen.queryByRole('group', { name: 'Claude Console' })).toBeNull();
  expect(posts(calls)).toEqual(['claude/check']);
});

it('reads bounded plan names only on request, handles empty/error, and disconnects one provider at a time', async () => {
  const user = userEvent.setup();
  let reads = 0;
  const calls = mock(path => {
    if (path === root) return json({ providers: [row('claude', 'signed_in', undefined, { email: 'c@example.com' }), row('openai', 'signed_in', undefined, { email: 'o@example.com' })] });
    if (path.endsWith('/models')) {
      if (++reads === 1) return json({ error: 'private-fixture' }, 503);
      if (reads === 2) return json({ models: [] });
      return json({ models: ['gpt-5', 'gpt-5', 'GPT Demo (small)', 'sk-private-fixture', '<script>private-fixture</script>', 'https://example.invalid/private-fixture', ...Array.from({ length: 80 }, (_, i) => `gpt-${i}-test`)] });
    }
    return json({ provider: row(path.includes('/openai/') ? 'openai' : 'claude', 'signed_out') });
  });
  await mount();
  expect(calls).toHaveLength(1);
  await user.click(claude().getByRole('button', { name: 'Claude Console options' }));
  expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: 'View plan models' })).toBeNull();
  expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Disconnect' })).toBeTruthy();
  await user.keyboard('{Escape}');
  const openModels = async () => { await user.click(openai().getByRole('button', { name: 'ChatGPT options' })); await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'View plan models' })); };
  await openModels();
  expect(item('openai').getByRole('alert').textContent).toMatch(/Could not load plan models/);
  await user.click(item('openai').getByRole('button', { name: 'Retry loading' }));
  expect(item('openai').getByText('No models to display.')).toBeTruthy();
  await user.click(item('openai').getByRole('button', { name: 'Hide' }));
  expect(document.activeElement).toBe(openai().getByRole('button', { name: 'ChatGPT options' }));
  await openModels();
  expect(within(item('openai').getByRole('list', { name: 'Plan models' })).getAllByRole('listitem')).toHaveLength(64);
  expect(item('openai').getByText('GPT Demo (small)')).toBeTruthy();
  expect(document.body.innerHTML).not.toContain('private-fixture');
  await user.click(openai().getByRole('button', { name: 'ChatGPT options' }));
  await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Disconnect' }));
  expect(screen.queryByRole('group', { name: 'ChatGPT' })).toBeNull(); expect(claude().getByText('c@example.com')).toBeTruthy();
  expect(screen.queryByText('gpt-5')).toBeNull();
  expect(posts(calls)).toEqual(['openai/models', 'openai/models', 'openai/models', 'openai/disconnect']);
});

it('offers sign-in again or removal for an expired registration and explains unconfirmed revocation without claiming logout', async () => {
  const user = userEvent.setup();
  const calls = mock(path => path === root ? json({ providers: [row('claude', 'signed_out'), row('openai', 'signed_out', 'reauth_required')] }) : json({ provider: row('openai', 'signed_out', 'revocation_unconfirmed') }));
  await mount();
  expect(item('openai').getByText(/saved connection expired/)).toBeTruthy();
  expect(openai().getByRole('button', { name: 'Sign in again · ChatGPT' })).toBeTruthy();
  await user.click(openai().getByRole('button', { name: 'ChatGPT options' }));
  expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: 'View plan models' })).toBeNull();
  await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Disconnect' }));
  expect(item('openai').getByText(/revocation was not confirmed/)).toBeTruthy();
  expect(item('openai').getByRole('link', { name: 'ChatGPT settings' }).getAttribute('href')).toBe('https://chatgpt.com/settings/usage');
  expect(posts(calls)).toEqual(['openai/disconnect']);
});

it('explains that the server needs a restart on an old running instance, without offering a pretend sign-in', async () => {
  const calls = mock(() => json({ error: { code: 'not_found' } }, 404));
  await mount();
  expect(screen.getByRole('alert').textContent).toMatch(/Save your edits, then restart Theia/);
  expect(screen.getByRole('button', { name: 'Connect' }).hasAttribute('disabled')).toBe(true);
  expect(calls.map(c => c.init.method)).toEqual(['GET']);
});

it('opens from the Agents signpost by keyboard, focuses the Accounts tab and preserves Radix tab/escape behavior', async () => {
  const calls = mock(path => path === root ? json(list()) : json({ error: { code: 'missing', message: 'fixture' } }, 404));
  const close = vi.fn(), user = userEvent.setup();
  function Settings() {
    const [tab, setTab] = useState<SettingsTab>('agents');
    return <UIProvider><SettingsDialog tab={tab} onTab={setTab} onClose={close} overrides={{}} onChange={vi.fn()} /></UIProvider>;
  }
  render(<Settings />);
  expect(calls.filter(c => c.path === root)).toHaveLength(0);
  const signpost = screen.getByRole('button', { name: 'Claude and OpenAI sign-in' });
  act(() => signpost.focus()); await user.keyboard('{Enter}');
  expect(screen.getByRole('tab', { name: 'Accounts' }).getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Accounts' }));
  expect(screen.getByRole('tabpanel', { name: 'Accounts' })).toBeTruthy();
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('tab', { name: 'Agents' }).getAttribute('aria-selected')).toBe('true');
  await user.keyboard('{Escape}'); expect(close).toHaveBeenCalled();
  expect(calls.filter(c => c.init.method === 'POST')).toEqual([]);
});
