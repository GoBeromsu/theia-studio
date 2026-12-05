// @vitest-environment jsdom
import './ui/test-dom.ts';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorAsset, EditorProject } from '../../../../contracts/editor.ts';
import { AgentSettingsProvider, assignedModel, subscriptionOf, viaOf, type AgentSettingsData } from './agentSettings.tsx';
import { ChatPanel } from './ChatPanel.tsx';
import { autoEditOn, setAutoEdit } from './chatThread.ts';
import { CommandPalette } from './CommandPalette.tsx';
import { CrewControllerProvider } from './CrewPanel.tsx';
import { SettingsDialog } from './Dialogs.tsx';
import { setLocale } from './theiaLocale.ts';
import { ACTIONS, typingTarget } from './keymap.ts';
import { childFolders, type Library } from './library.ts';
import { MediaBin } from './ToolsPanel.tsx';
import { UIProvider } from './ui/index.ts';

const video = (id: string, name: string, folder?: string): EditorAsset => ({ id, name, width: 1280, height: 720, durationMs: 4000, hasAudio: true, mediaUrl: `/${id}.mp4`, posterUrl: `/${id}.jpg`, ...(folder ? { folder } : {}) });
const sound: EditorAsset = { id: 's1', name: 'theme.mp3', width: 0, height: 0, durationMs: 9000, hasAudio: true, mediaUrl: '/s1.m4a', posterUrl: '', kind: 'audio' };
const project: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c1', assetId: 'v1', inMs: 0, outMs: 4000 }], captions: [] };
const folders = [{ path: '촬영', name: '촬영', depth: 1, count: 1, total: 1 }, { path: '촬영/둘째날', name: '둘째날', depth: 2, count: 0, total: 0 }];
const lib = (over: Partial<Library> = {}): Library => ({ ready: true, folders, job: null, reload: async () => {}, newFolder: vi.fn(async () => {}), renameFolder: vi.fn(async () => {}), deleteFolder: vi.fn(async () => {}), move: vi.fn(async () => {}), importFolder: vi.fn(), ...over });
const noop = () => {};
const wrap = (ui: React.ReactNode) => render(<div className="ed-app"><UIProvider>{ui}</UIProvider></div>);
const bin = (p: Partial<Parameters<typeof MediaBin>[0]> = {}) =>
  wrap(<MediaBin assets={[video('v1', 'a-roll.mp4'), video('v2', 'beach.mp4', '촬영'), sound]} project={project} busy="" onImport={noop} onAdd={noop} onLocate={noop} library={lib()} onAddMusic={noop} defaultScope="library" {...p} />);
const items = () => screen.queryAllByTestId('media-item').map((el) => el.getAttribute('data-asset-id'));

afterEach(() => { vi.unstubAllGlobals(); });

describe('MediaBin', () => {
  it('opens on 이 세션: only what the project uses, no folders; 라이브러리 is one click away and back', async () => {
    bin({ defaultScope: undefined });
    expect(items()).toEqual(['v1']); expect(screen.queryByTestId('folder-row')).toBeNull();
    const user = userEvent.setup(), scope = within(screen.getByTestId('media-scope'));
    await user.click(scope.getByRole('radio', { name: '전체' }));
    expect(items()).toEqual(['v1', 's1']); expect(screen.getByRole('button', { name: '촬영 폴더' })).toBeTruthy();
    await user.click(scope.getByRole('radio', { name: '세션' }));
    expect(items()).toEqual(['v1']);
  });
  it('includes an overlay-only source in the session list', () => {
    bin({ defaultScope: undefined, project: { ...project, overlays: [{ id: 'o', assetId: 'v2', lane: 2, startMs: 0, inMs: 0, outMs: 1000, x: 0.5, y: 0.5, scale: 1 }] } });
    expect(items()).toEqual(['v1', 'v2']);
  });
  it('library: an unused 소리 정리 copy waits behind 만든 파일; an empty session does not show unrelated imports before opening the library', async () => {
    bin({ defaultScope: undefined, project: { ...project, clips: [] }, assets: [video('v1', 'a-roll.mp4'), video('d1', 'a-roll.mp4 · 소리 정리')] });
    expect(items()).toEqual([]);
    await userEvent.setup().click(screen.getByTestId('media-open-library'));
    expect(items()).toEqual(['v1']);
    await userEvent.setup().click(screen.getByTestId('media-derived'));
    expect(items()).toEqual(['v1', 'd1']);
  });
  it('lists the current folder, shows child folders, and enters one through its row and back through the crumb', async () => {
    bin();
    expect(items()).toEqual(['v1', 's1']);
    const row = screen.getByRole('button', { name: '촬영 폴더' });
    await userEvent.setup().click(row);
    expect(items()).toEqual(['v2']);
    expect(screen.getByRole('button', { name: '둘째날 폴더' })).toBeTruthy();
    expect(within(screen.getByTestId('media-crumbs')).getByText('촬영')).toBeTruthy();
    fireEvent.click(screen.getByTestId('crumb-root'));
    expect(items()).toEqual(['v1', 's1']);
  });
  it('search filters by name across folders; no match is one short line', () => {
    bin();
    expect(screen.queryByTestId('media-search')).toBeNull();
    fireEvent.click(screen.getByTestId('media-search-toggle'));
    fireEvent.change(screen.getByTestId('media-search'), { target: { value: 'BEACH' } });
    expect(items()).toEqual(['v2']);
    expect(screen.queryByTestId('folder-row')).toBeNull();
    fireEvent.change(screen.getByTestId('media-search'), { target: { value: 'zzz' } });
    expect(items()).toEqual([]); expect(screen.getByText('결과 없음')).toBeTruthy();
  });
  it('an audio item is a waveform tile: no <img>, no 0×0, and its click adds music, never a clip', () => {
    const onAdd = vi.fn(), onAddMusic = vi.fn();
    bin({ onAdd, onAddMusic });
    const row = screen.getAllByTestId('media-item').find((el) => el.getAttribute('data-kind') === 'audio')!;
    expect(row.querySelector('img')).toBeNull(); expect(row.textContent).not.toContain('0×0');
    expect(within(row).getByTestId('audio-tile')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'theme.mp3 음악으로 추가' }));
    expect(onAddMusic).toHaveBeenCalledWith('s1'); expect(onAdd).not.toHaveBeenCalled();
  });
  it('dropping an item on a folder row moves it; the same folder is a no-op', () => {
    const library = lib();
    bin({ library });
    const data = { types: ['application/x-studio-asset'], getData: () => 'v1', dropEffect: '' };
    fireEvent.drop(screen.getByRole('button', { name: '촬영 폴더' }), { dataTransfer: data });
    expect(library.move).toHaveBeenCalledWith(['v1'], '촬영');
    fireEvent.drop(screen.getByTestId('crumb-root'), { dataTransfer: data });
    expect(library.move).toHaveBeenCalledTimes(1);
  });
  it('without folder routes the bin is flat and offers only file import; every icon button is named', () => {
    bin({ library: lib({ ready: false, folders: [] }) });
    expect(screen.queryByTestId('media-crumbs')).toBeNull();
    for (const b of screen.getAllByRole('button')) expect(b.getAttribute('aria-label') || b.textContent, b.outerHTML.slice(0, 80)).toBeTruthy();
    expect(document.querySelector('p')).toBeNull();
  });
  it('childFolders returns only direct children', () => {
    expect(childFolders(folders, '').map((f) => f.path)).toEqual(['촬영']);
    expect(childFolders(folders, '촬영').map((f) => f.path)).toEqual(['촬영/둘째날']);
  });
});

const data: AgentSettingsData = {
  settings: { roles: { cut: { provider: 'claude-code', model: 'opus' } }, showAgentsAtWork: true },
  providers: [
    { id: 'claude-code', label: 'Claude Code', available: true, detail: '', color: '#D97757', defaultModel: 'sonnet', efforts: ['low', 'high'], models: [{ id: 'sonnet', label: 'Sonnet', suggested: true }] },
    { id: 'gjc-openai-codex', label: 'ChatGPT', available: false, detail: '로그인 필요', color: '#0FA37F', defaultModel: 'gpt', efforts: [], models: [] },
  ],
  recommended: 'claude-code',
  roles: [{ id: 'cut', title: '컷', assigned: { provider: 'claude-code', model: 'opus' } }, { id: 'audio', title: '음성', assigned: { provider: 'claude-code' } }],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'], modelPattern: '^[A-Za-z0-9._:/-]{1,80}$',
};
function serveSettings(fail = false) {
  const puts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      puts.push(JSON.parse(String(init.body)));
      if (fail) return new Response(JSON.stringify({ error: { code: 'agent_settings_invalid', message: '모델 이름이 올바르지 않습니다' } }), { status: 400 });
      return new Response(JSON.stringify({ ...data, settings: puts.at(-1) }));
    }
    return new Response(JSON.stringify(data));
  }));
  return puts;
}
const settings = () => wrap(<AgentSettingsProvider><SettingsDialog tab="agents" onTab={noop} overrides={{}} onChange={noop} onClose={noop} /></AgentSettingsProvider>);

describe('SettingsDialog', () => {
  it('maps each role by subscription; an unlisted model id is typed, saved at once and keeps the provider', async () => {
    const puts = serveSettings();
    settings();
    // "opus" is not in the provider's list: the row opens in free-text mode with the saved id.
    const model = (await screen.findByTestId('agent-model-input-cut')) as HTMLInputElement;
    expect(model.value).toBe('opus');
    // A role on the default shows the model's human label, never the transport name.
    expect(screen.getByTestId('agent-model-audio').textContent).toContain('기본 · Sonnet');
    expect(screen.getByTestId('agent-provider-cut').textContent).toBe('Claude');
    expect(screen.getByTestId('agent-settings').textContent).not.toMatch(/Claude Code|GJC/);
    expect(screen.getByTestId('agent-status-cut').getAttribute('data-via')).toBe('Claude Code');
    fireEvent.change(model, { target: { value: 'my/model' } }); fireEvent.blur(model);
    await waitFor(() => expect(puts).toEqual([{ roles: { cut: { provider: 'claude-code', model: 'my/model' } }, showAgentsAtWork: true }]));
    fireEvent.click(screen.getByTestId('agents-at-work'));
    await waitFor(() => expect((puts.at(-1) as { showAgentsAtWork: boolean }).showAgentsAtWork).toBe(false));
  });
  it('an id outside the server pattern is marked and not sent; a refused save shows a toast', async () => {
    const puts = serveSettings(true);
    settings();
    const model = await screen.findByTestId('agent-model-input-cut');
    fireEvent.change(model, { target: { value: 'bad model' } }); fireEvent.blur(model);
    expect(model.getAttribute('aria-invalid')).toBe('true'); expect(puts).toEqual([]);
    fireEvent.change(model, { target: { value: 'fine' } }); fireEvent.blur(model);
    expect(await screen.findByText(/설정 저장 실패: 모델 이름이 올바르지 않습니다/)).toBeTruthy();
  });
  it('subscription comes from the server field, else from the provider id', () => {
    expect(subscriptionOf({ id: 'gjc-openai-codex', label: 'GJC' })).toBe('ChatGPT');
    expect(subscriptionOf({ id: 'claude-code', label: 'Claude Code' })).toBe('Claude');
    expect(subscriptionOf({ id: 'x', label: 'X', subscription: 'Claude' })).toBe('Claude');
    expect(viaOf({ id: 'gjc-openai-codex', label: 'ChatGPT' })).toBe('GJC');
    expect(viaOf({ id: 'x', label: 'X', via: 'Codex' })).toBe('Codex');
  });
  it('keeps browser workflow settings usable even without the agent settings route', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'not_found', message: 'x' } }), { status: 404 })));
    const view = settings();
    expect(await screen.findByText('에이전트 연결 없음')).toBeTruthy();
    expect(screen.getByRole('button', { name: '다시 확인' })).toBeTruthy();
    const findSwitch = () => within(screen.getByRole('region', { name: '편집 워크플로' })).getByRole('switch', {
      name: '가져온 영상 자동 편집', description: /빈 프로젝트.*기본값은 켜짐/,
    });
    expect(findSwitch().getAttribute('aria-checked')).toBe('true');
    findSwitch().focus();
    await userEvent.setup().keyboard('[Space]');
    expect(autoEditOn()).toBe(false);
    view.unmount();
    settings();
    expect(findSwitch().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByText('가져온 영상 자동 편집'));
    expect(autoEditOn()).toBe(true);
    expect(vi.mocked(fetch).mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
  });
  it('assignedModel falls back to the provider default', () => {
    expect(assignedModel(data, 'cut')?.model).toBe('opus');
    expect(assignedModel(data, 'audio')?.model).toBe('sonnet');
    expect(assignedModel(null, 'cut')).toBeNull();
  });
});

describe('chat import offer', () => {
  it('reads the current preference on import and offers only the immediate Auto edit action', async () => {
    const runs: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/editor/skills')) return Response.json({ skills: [{ id: 'auto-edit', title: '자동 편집', local: true }] });
      if (url.endsWith('/editor/skills/runs') && init?.method === 'POST') {
        runs.push(JSON.parse(String(init.body))); return Response.json({ id: 'r1' });
      }
      if (url.endsWith('/editor/skills/runs/r1')) return Response.json({ id: 'r1', skill: 'auto-edit', status: 'ready' });
      return Response.json({}, { status: 404 });
    }));
    const crew = { project, projectId: 'test', latest: () => project, blocked: false, onBusy: noop, onCrewChange: noop, onPreview: () => true };
    const chat = (importedRequest: number, saveState = 'saved') => <UIProvider><CrewControllerProvider {...crew}>
      <ChatPanel {...crew} assets={[]} focusRequest={0} timeMs={0} range={null} selectedId={null} proposal={null} preview={false}
        localBusy="" localError="" saveState={saveState} importedRequest={importedRequest} details={false} detailsSlot={null} onDetails={noop}
        onLocal={noop} onOpenSettings={noop} onOpenDraft={noop} onCompare={noop} onDiscard={noop} onImport={noop} onSeek={noop} onSelectClip={noop} onSetRange={noop} />
    </CrewControllerProvider></UIProvider>;
    const view = render(chat(0));
    await waitFor(() => expect(screen.getByTestId('chat').getAttribute('data-skills')).toBe('ready'));
    setAutoEdit(false); // Settings can change while this project and chat remain open.
    view.rerender(chat(1));
    const offer = (await screen.findByText('가져왔습니다. 자동 편집을 시작할까요?')).closest('article')!;
    expect(within(offer).queryByRole('switch')).toBeNull();
    expect(within(offer).queryByRole('checkbox')).toBeNull();
    expect(runs).toEqual([]);
    await userEvent.setup().click(within(offer).getByRole('button', { name: '자동 편집' }));
    expect(runs).toEqual([{ skill: 'auto-edit', project_id: 'test' }]);
    expect(autoEditOn()).toBe(false);
    await waitFor(() => expect(screen.getByTestId('chat-run-card').getAttribute('data-status')).toBe('ready'));
    setAutoEdit(true);
    view.rerender(chat(2, 'saving'));
    expect(screen.getByText('가져왔습니다. 자동 편집을 시작합니다.')).toBeTruthy();
    expect(runs).toHaveLength(1);
    view.rerender(chat(2, 'saved'));
    await waitFor(() => expect(runs).toHaveLength(2));
  });
});

describe('CommandPalette and overlays', () => {
  it('lists registry actions, filters with the keymap ranking, Enter runs the first match', async () => {
    const onRun = vi.fn(), onClose = vi.fn();
    wrap(<CommandPalette items={ACTIONS} onRun={onRun} onClose={onClose} />);
    const user = userEvent.setup();
    await user.type(screen.getByTestId('palette-input'), '분할');
    expect(screen.getAllByRole('option')[0]!.textContent).toContain('재생 헤드에서 분할');
    await user.keyboard('{Enter}');
    expect(onRun).toHaveBeenCalledWith('edit.split'); expect(onClose).toHaveBeenCalled();
  });
  it('browses by task without repeating the palette, then searches English action labels across groups', async () => {
    setLocale('en');
    try {
      const onRun = vi.fn(), user = userEvent.setup();
      wrap(<CommandPalette items={ACTIONS} onRun={onRun} onClose={noop} />);
      expect(within(screen.getByRole('group', { name: 'Project' })).getByText('Import media')).toBeTruthy();
      expect(screen.queryByTestId('palette-app.palette')).toBeNull();
      expect(screen.getAllByRole('option')).toHaveLength(ACTIONS.length - 1);
      await user.type(screen.getByRole('combobox', { name: 'Command palette' }), 'split');
      expect(screen.queryByRole('group')).toBeNull();
      expect(screen.getAllByRole('option')[0]!.textContent).toContain('Split at playhead');
      await user.keyboard('{Enter}'); expect(onRun).toHaveBeenCalledWith('edit.split');
    } finally { setLocale('ko'); }
  });
  it('keys pressed inside any kit overlay never reach editor shortcuts', () => {
    wrap(<CommandPalette items={ACTIONS} onRun={noop} onClose={noop} />);
    expect(typingTarget(screen.getByTestId('command-palette'))).toBe(true);
    expect(typingTarget(document.body)).toBe(false);
  });
});
