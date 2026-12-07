// @vitest-environment jsdom
import React from 'react';
import source from '../../hosts/dsh/src/client.js?raw';
import { cleanup, render, screen, fireEvent, act, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

function components() {
  const entries: { factory: (require: (name: string) => object) => any }[] = [];
  Object.assign(window, { __ModuleLoader__: { load: (entry: typeof entries[number]) => entries.push(entry) } });
  new Function('window', source)(window);
  return entries[0].factory(name => { if (name === 'react') return React; throw Error(name); });
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); Reflect.deleteProperty(window, '__ModuleLoader__'); });

it('embeds the real shared page, retains its instance while opening handoff controls, and never imports/sends', async () => {
  const { KanbanPanel } = components();
  const call = vi.fn(async (method: string) => method === 'getKanban'
    ? { url: 'http://127.0.0.1:18990/mod-runtime/workflow-center/?host=dsh' }
    : method === 'getTransfers' ? [] : { lanes: {}, disposition: {} });
  render(<KanbanPanel call={call} ctx={{}} />);
  const iframe = await screen.findByTitle('newma看板');
  expect(iframe.getAttribute('src')).toContain('18990');
  expect(iframe.getAttribute('allow')).toBe("clipboard-write 'src'");
  expect(call).toHaveBeenCalledWith('getKanban', { parentOrigin: window.location.origin, tryDefault: true });
  fireEvent.click(screen.getByRole('button', { name: '接棒 / 交棒' }));
  expect(screen.getByTitle('newma看板')).toBe(iframe);
  expect(await screen.findByRole('heading', { name: '还没有接棒记录' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回 newma 看板' }));
  expect(screen.getByTitle('newma看板')).toBe(iframe);
  expect(screen.getByRole('button', { name: 'newma看板' }).getAttribute('aria-pressed')).toBe('true');
  expect(call.mock.calls.every(([method]) => ['getKanban', 'getTransfers'].includes(method))).toBe(true);
});

it('requires page-ready confirmation, reports timeout, and explicitly reloads without sending messages', async () => {
  vi.useFakeTimers();
  const { KanbanFrame } = components();
  render(<KanbanFrame url="http://127.0.0.1:18990/?host=dsh" />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const ready = (origin: string, host = 'dsh') => window.dispatchEvent(new MessageEvent('message', {
    origin, source: iframe.contentWindow, data: { protocol: 'kanban:host:v1', type: 'ready', host },
  }));
  act(() => ready('http://127.0.0.1:9999'));
  act(() => ready('http://127.0.0.1:18990', 'desk'));
  expect(screen.getByRole('status')).toBeTruthy();
  expect(iframe.hidden).toBe(true);
  act(() => vi.advanceTimersByTime(15000));
  expect(screen.getByRole('alert').textContent).toContain('尚未确认');
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
  const reloaded = screen.getByTitle('newma看板') as HTMLIFrameElement;
  expect(reloaded).not.toBe(iframe);
  act(() => window.dispatchEvent(new MessageEvent('message', { origin: 'http://127.0.0.1:18990', source: reloaded.contentWindow,
    data: { protocol: 'kanban:host:v1', type: 'ready', host: 'dsh' } })));
  expect(reloaded.hidden).toBe(false);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  act(() => vi.advanceTimersByTime(20000));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows configuration errors instead of silently falling back to another conversation', async () => {
  const { KanbanPanel } = components();
  const call = vi.fn(async () => { throw Error('地址配置不可用'); });
  render(<KanbanPanel call={call} ctx={{}} />);
  expect((await screen.findByRole('alert')).textContent).toContain('地址配置不可用');
  expect(screen.queryByTitle('newma看板')).toBeNull();
  expect(call).toHaveBeenCalledTimes(1);
});

it('offers address settings and the legacy view when the runtime does not confirm readiness', async () => {
  vi.useFakeTimers();
  const { KanbanPanel } = components();
  const url = 'http://127.0.0.1:18989/mod-runtime/workflow-center/?host=dsh';
  const call = vi.fn(async (method: string) => {
    if (method === 'getKanban') return { url };
    if (method === 'getSettings') return { kanbanUrl: '' };
    return method === 'list' ? { rows: [] } : { lanes: {}, disposition: {} };
  });
  render(<KanbanPanel call={call} ctx={{}} />);
  await act(async () => {});
  expect(screen.getByTitle('newma看板')).toHaveProperty('hidden', true);
  act(() => vi.advanceTimersByTime(15000));
  expect(screen.getByRole('alert').textContent).toContain('127.0.0.1:18989');
  fireEvent.click(screen.getByRole('button', { name: '看板设置' }));
  await act(async () => {});
  expect(screen.getByLabelText('统一看板地址')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '打开旧交接看板' }));
  await act(async () => {});
  expect(screen.queryByTitle('newma看板')).toBeNull();
  expect(screen.getByRole('heading', { name: /newma看板/ })).toBeTruthy();
  expect(call.mock.calls.every(([method]) => ['getKanban', 'getSettings', 'list', 'getBoard'].includes(method))).toBe(true);
});

it('keeps an older running DSH host usable until its backend is reloaded', async () => {
  const { KanbanPanel } = components();
  const call = vi.fn(async (method: string) => {
    if (method === 'getKanban') throw Object.assign(Error('未知端口方法'), { status: 404 });
    return method === 'list' ? { rows: [] } : { lanes: {}, disposition: {} };
  });
  render(<KanbanPanel call={call} ctx={{}} />);
  expect(await screen.findByRole('heading', { name: /newma看板/ })).toBeTruthy();
  expect(screen.getByText(/当前是旧交接看板/)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByTitle('newma看板')).toBeNull();
});

function handoff(iframe: HTMLIFrameElement, data: object, origin = 'http://127.0.0.1:18990', source = iframe.contentWindow) {
  act(() => window.dispatchEvent(new MessageEvent('message', { origin, source,
    data: { protocol: 'kanban:handoff:v1', ...data } })));
}
const importRequest = { type: 'import-request', requestId: 'one', source: 'codex', nativeId: 'original', title: '合成任务' };

it('does not disguise a host import as original-Agent continuation on the legacy board', async () => {
  const { SessionDialog } = components();
  const call = vi.fn(async (method: string) => method === 'resume' ? { command: 'codex resume synthetic-id' } : { digests: [] });
  const openSession = vi.fn();
  render(<SessionDialog s={{ source: 'codex', id: 'synthetic-id', title: '合成任务' }} board={{}} call={call}
    ctx={{ uiWorkspace: { openSession } }} onClose={vi.fn()} onBoard={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '原端续聊命令' }));
  expect(await screen.findByText(/本页没有启动 CLI/)).toBeTruthy();
  expect(call).toHaveBeenCalledWith('resume', { source: 'codex', id: 'synthetic-id' });
  expect(call.mock.calls.every(([method]) => ['read', 'resume'].includes(method))).toBe(true);
  expect(openSession).not.toHaveBeenCalled();
});

it('imports only after host confirmation and reports opened only after opening succeeds', async () => {
  const { KanbanFrame } = components();
  let finishOpen: () => void;
  const openSession = vi.fn(() => new Promise<void>(resolve => { finishOpen = resolve; }));
  const call = vi.fn(async () => ({ hostSessionId: 'host-1' }));
  render(<KanbanFrame url="http://127.0.0.1:18990/" ctx={{ uiWorkspace: { openSession } }} call={call} />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
  handoff(iframe, importRequest, 'http://127.0.0.1:9999');
  handoff(iframe, importRequest, undefined, window);
  expect(screen.queryByRole('group', { name: '确认宿主接棒' })).toBeNull();
  handoff(iframe, { ...importRequest, requestId: '' });
  expect(call).not.toHaveBeenCalled();
  handoff(iframe, importRequest);
  expect(screen.getByRole('group', { name: '确认宿主接棒' })).toBeTruthy();
  expect(call).not.toHaveBeenCalled();
  handoff(iframe, { ...importRequest, requestId: 'two' });
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'two', status: 'busy' }), 'http://127.0.0.1:18990');
  fireEvent.click(screen.getByRole('button', { name: '确认接棒到 DSH' }));
  await act(async () => {});
  expect(call).toHaveBeenCalledExactlyOnceWith('receiveTransfer', { source: 'codex', id: 'original', title: '合成任务' });
  expect(openSession).toHaveBeenCalledExactlyOnceWith('host-1');
  expect(post.mock.calls.some(([data]) => data.status === 'opened')).toBe(false);
  await act(async () => finishOpen!());
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'one', status: 'opened' }), 'http://127.0.0.1:18990');
});

it('cancels without import and preserves the import receipt if opening fails', async () => {
  const { KanbanFrame } = components();
  const call = vi.fn(async () => ({ hostSessionId: 'host-1' }));
  const openSession = vi.fn(async () => { throw Error('打开失败'); });
  render(<KanbanFrame url="http://127.0.0.1:18990/" ctx={{ uiWorkspace: { openSession } }} call={call} />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
  handoff(iframe, importRequest);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(call).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }), 'http://127.0.0.1:18990');
  handoff(iframe, { ...importRequest, requestId: 'again' });
  fireEvent.click(screen.getByRole('button', { name: '确认接棒到 DSH' }));
  expect((await screen.findByRole('alert')).textContent).toContain('已导入，但打开失败');
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'again', status: 'imported' }), 'http://127.0.0.1:18990');
  expect(post.mock.calls.some(([data]) => data.status === 'opened')).toBe(false);
});

it.each([
  ['handoff-source-read-failed', 'source-failed'],
  [undefined, 'unconfirmed'],
])('reports import failures with code %s after a fresh host confirmation', async (code, status) => {
  const { KanbanFrame, call } = components();
  const fetch = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    ok: false, error: '合成接棒失败', ...(code ? { code } : {}),
  }), { status: 400 }));
  const openSession = vi.fn();
  render(<KanbanFrame url="http://127.0.0.1:18990/" ctx={{ uiWorkspace: { openSession } }} call={call} />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
  handoff(iframe, importRequest);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认接棒到 DSH' }));
  expect((await screen.findByRole('alert')).textContent).toContain('合成接棒失败');
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'one', status }), 'http://127.0.0.1:18990');
  expect(openSession).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
  handoff(iframe, { ...importRequest, requestId: 'manual-retry' });
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('distinguishes source read failures from uncertain writes in the host transfer list', async () => {
  const { TransferList } = components();
  const call = vi.fn(async () => [
    { id: 'read', title: '来源未完成', source: 'codex', status: 'source-failed' },
    { id: 'write', title: '写入未知', source: 'codex', status: 'unconfirmed' },
  ]);
  render(<TransferList ctx={{}} call={call} />);
  expect(await screen.findByText(/读取来源未完成，尚未开始导入/)).toBeTruthy();
  expect(screen.getByText(/结果待核验，请检查宿主/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '打开 DSH 会话' })).toBeNull();
  expect(screen.queryByRole('button', { name: '交棒回填…' })).toBeNull();
  expect(call).toHaveBeenCalledExactlyOnceWith('getTransfers');
});

it('opens a linked host session without re-importing and requires confirmation before returning a new branch', async () => {
  const { TransferList } = components();
  const row = { id: 'transfer-1', title: '合成任务', source: 'qoder', hostSessionId: 'host-1', status: 'received' };
  let returned = false;
  const call = vi.fn(async (method: string) => {
    if (method === 'getTransfers') return [{ ...row, status: returned ? 'returned' : 'received', returned: returned ? { target: 'qoder', sessionId: 'new-branch' } : undefined }];
    returned = true; return { target: 'qoder', sessionId: 'new-branch' };
  });
  const openSession = vi.fn();
  render(<TransferList ctx={{ uiWorkspace: { openSession } }} call={call} />);
  fireEvent.click(await screen.findByRole('button', { name: '打开 DSH 会话' }));
  expect(openSession).toHaveBeenCalledExactlyOnceWith('host-1');
  fireEvent.click(screen.getByRole('button', { name: '交棒回填…' }));
  expect(call.mock.calls.every(([method]) => method === 'getTransfers')).toBe(true);
  const card = screen.getByRole('listitem');
  expect(within(card).getByText('将宿主历史写为新会话，不覆盖原端记录')).toBeTruthy();
  expect((within(card).getByLabelText('回填目标') as HTMLSelectElement).value).toBe('qoder');
  fireEvent.click(screen.getByRole('button', { name: '确认回填' }));
  expect(await screen.findByText('new-branch')).toBeTruthy();
  expect(screen.getByText('已回填到 Qoder 新会话：')).toBeTruthy();
  expect(call).toHaveBeenCalledWith('returnTransfer', { id: 'transfer-1', target: 'qoder' });
  expect(call.mock.calls.every(([method]) => ['getTransfers', 'returnTransfer'].includes(method))).toBe(true);
});

it('sorts records by date and filters by title or source after recovering a failed read', async () => {
  const { TransferList } = components();
  const call = vi.fn()
    .mockRejectedValueOnce(Error('暂时断开'))
    .mockResolvedValue([
      { id: 'old', source: 'codex', title: '界面草稿', status: 'returned', createdAt: '2026-11-21T05:00:00Z', returned: { target: 'codex', sessionId: 'branch-1' } },
      { id: 'new', source: 'opencode', title: '联调记录', status: 'unconfirmed', createdAt: '2026-11-28T05:00:00Z' },
    ]);
  render(<TransferList ctx={{}} call={call} />);
  expect((await screen.findByRole('alert')).textContent).toContain('暂时断开');
  fireEvent.click(screen.getByRole('button', { name: '重新读取记录' }));
  const cards = await screen.findAllByRole('listitem');
  expect(within(cards[0]).getByRole('heading').textContent).toBe('联调记录');
  const search = screen.getByRole('searchbox', { name: '搜索交接记录' });
  fireEvent.change(search, { target: { value: 'CoDeX' } });
  expect(screen.getByRole('listitem').textContent).toContain('界面草稿');
  fireEvent.change(search, { target: { value: '联调' } });
  expect(screen.getByRole('listitem').textContent).toContain('联调记录');
  fireEvent.change(search, { target: { value: '无此记录' } });
  expect(screen.getByRole('heading', { name: '没有匹配的记录' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(call.mock.calls).toEqual([['getTransfers'], ['getTransfers']]);
});

it('refreshes an uncertain return once and withdraws the stale write action', async () => {
  const { TransferList } = components();
  const row = { id: 'transfer-1', title: '合成任务', source: 'codex', hostSessionId: 'host-1', status: 'received' };
  const call = vi.fn()
    .mockResolvedValueOnce([row])
    .mockRejectedValueOnce(Error('回执未送达'))
    .mockResolvedValueOnce([{ ...row, status: 'unconfirmed' }]);
  render(<TransferList ctx={{}} call={call} />);
  fireEvent.click(await screen.findByRole('button', { name: '交棒回填…' }));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(call).toHaveBeenCalledExactlyOnceWith('getTransfers');
  fireEvent.click(screen.getByRole('button', { name: '交棒回填…' }));
  fireEvent.click(screen.getByRole('button', { name: '确认回填' }));
  expect(await screen.findByText('待核验')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('回执未送达');
  expect(screen.queryByRole('button', { name: '交棒回填…' })).toBeNull();
  expect(call.mock.calls).toEqual([['getTransfers'], ['returnTransfer', { id: row.id, target: 'codex' }], ['getTransfers']]);
});

it('checks the existing result and exposes a copyable command for the verified new session', async () => {
  const { TransferList } = components();
  const row = { id: 'transfer-1', title: '合成任务', source: 'codex', hostSessionId: 'host-1', status: 'unconfirmed' };
  const command = 'cd /project && codex resume new-session';
  const call = vi.fn()
    .mockResolvedValueOnce([row])
    .mockResolvedValueOnce({ outcome: 'pending' })
    .mockResolvedValueOnce({ outcome: 'verified', status: 'returned' })
    .mockResolvedValueOnce([{ ...row, status: 'returned', returned: { target: 'codex', sessionId: 'new-session' } }])
    .mockResolvedValueOnce({ command });
  const writeText = vi.fn().mockResolvedValue(undefined);
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<TransferList ctx={{}} call={call} />);
    fireEvent.click(await screen.findByRole('button', { name: '检查结果' }));
    expect(await screen.findByText(/暂未找到可确认的会话/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '交棒回填…' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '检查结果' }));
    fireEvent.click(await screen.findByRole('button', { name: '新会话续聊命令' }));
    expect(await screen.findByText(command)).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '复制续聊命令' }));
    expect(await screen.findByText('已复制续聊命令')).toBeTruthy();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(command);
    expect(call.mock.calls).toEqual([
      ['getTransfers'], ['verifyTransfer', { id: row.id }], ['verifyTransfer', { id: row.id }],
      ['getTransfers'], ['resumeTransfer', { id: row.id, side: 'returned' }],
    ]);
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('updates an already mounted panel after saving a new address, without reloading on unrelated settings', async () => {
  const { KanbanPanel, SettingsTab } = components();
  let settings = { kanbanUrl: '', autoTargets: 'both', autoHandoff: false, scheduledHandoff: false, intervalMinutes: 30 };
  const call = vi.fn(async (method: string, args: object = {}) => {
    if (method === 'getSettings') return settings;
    if (method === 'setSettings') return settings = { ...settings, ...args };
    if (method === 'getKanban') return { url: settings.kanbanUrl };
    return method === 'list' ? { rows: [] } : { lanes: {}, disposition: {} };
  });
  render(<><KanbanPanel call={call} ctx={{}} /><SettingsTab call={call} /></>);
  const input = await screen.findByLabelText('统一看板地址');
  await screen.findByRole('heading', { name: /newma看板/ });
  fireEvent.change(input, { target: { value: 'http://127.0.0.1:18990/' } });
  fireEvent.blur(input);
  const iframe = await screen.findByTitle('newma看板');
  expect(iframe.getAttribute('src')).toBe('http://127.0.0.1:18990/');
  expect(call.mock.calls.filter(([method]) => method === 'getKanban')).toHaveLength(2);
  fireEvent.change(screen.getByLabelText('交棒目标'), { target: { value: 'claude' } });
  await act(async () => {});
  expect(screen.getByTitle('newma看板')).toBe(iframe);
  expect(call.mock.calls.filter(([method]) => method === 'getKanban')).toHaveLength(2);
  expect(call.mock.calls.every(([method]) => ['getSettings', 'setSettings', 'getKanban', 'list', 'getBoard'].includes(method))).toBe(true);
});

it('keeps the current board on a failed address save and ignores an obsolete connection result', async () => {
  const { KanbanPanel, SettingsTab } = components();
  let settings = { kanbanUrl: 'http://127.0.0.1:18990/', autoTargets: 'both', intervalMinutes: 30 };
  let first: (value: { url: string }) => void;
  let reads = 0;
  const call = vi.fn(async (method: string, args: { kanbanUrl?: string } = {}) => {
    if (method === 'getSettings') return settings;
    if (method === 'setSettings') {
      if (args.kanbanUrl === 'bad') throw Error('地址不可用');
      return settings = { ...settings, ...args };
    }
    if (method === 'getKanban') return ++reads === 1 ? new Promise(resolve => { first = resolve; }) : { url: settings.kanbanUrl };
    return { rows: [] };
  });
  render(<><KanbanPanel call={call} ctx={{}} /><SettingsTab call={call} /></>);
  const input = await screen.findByLabelText('统一看板地址');
  fireEvent.change(input, { target: { value: 'http://127.0.0.1:18991/' } }); fireEvent.blur(input);
  const iframe = await screen.findByTitle('newma看板');
  await act(async () => first!({ url: 'http://127.0.0.1:18990/' }));
  expect(iframe.getAttribute('src')).toBe('http://127.0.0.1:18991/');
  fireEvent.change(input, { target: { value: 'bad' } }); fireEvent.blur(input);
  expect(await screen.findByText('保存失败：地址不可用')).toBeTruthy();
  expect(screen.getByTitle('newma看板')).toBe(iframe);
  expect(reads).toBe(2);
});

it('waits for the first DSH archive baseline before advertising cards and approvals', async () => {
  const { apply } = components();
  const origin = 'http://127.0.0.1:18990';
  vi.spyOn(window, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { url: origin } })));
  const openSession = vi.fn();
  let renderSlot!: (props: object) => React.ReactNode;
  const dispose = apply({
    slots: {
      inject: (name: string, register: () => void) => { if (name === 'main') register(); },
      register: (_: object, slot: typeof renderSlot) => { renderSlot = slot; },
    },
    uiWorkspace: { openSession },
  });
  try {
    const active = { id: 'active', displayTitle: '当前会话' };
    const archived = { id: 'archived', displayTitle: '归档会话' };
    const list = { phase: 'ready', ids: [active.id, archived.id], byId: { active, archived } };
    const statuses = new Map(list.ids.map(id => [id, { pendingInteraction: { sessionId: id, kind: 'approval' } }]));
    let workspace = { phase: 'pending', archivedSessionIds: [] as string[] };
    const props = {
      useSessions: (select: (value: object) => unknown) => select(list),
      useWorkspaces: (select: (value: object) => unknown) => select(workspace),
      useSessionStatus: (select: (value: object) => unknown) => select(statuses),
    };
    const view = render(<>{renderSlot(props)}</>);
    const iframe = await screen.findByTitle('newma看板') as HTMLIFrameElement;
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin, source: iframe.contentWindow,
      data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'first-open', type: 'subscribe', history: true },
    })));
    expect(post.mock.calls.at(-1)?.[0].rows).toBeNull();

    workspace = { phase: 'ready', archivedSessionIds: [archived.id] };
    view.rerender(<>{renderSlot(props)}</>);
    expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ attentionAvailable: true, rows: [
      { id: active.id, archived: false, waitingFor: 'approval' }, { id: archived.id, archived: true },
    ] });
    expect(post.mock.calls.at(-1)?.[0].rows[1]).not.toHaveProperty('waitingFor');
    workspace = { phase: 'ready', archivedSessionIds: [] };
    view.rerender(<>{renderSlot(props)}</>);
    expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ attentionAvailable: true, rows: [
      { id: active.id, archived: false, waitingFor: 'approval' },
      { id: archived.id, archived: false, waitingFor: 'approval' },
    ] });
    expect(openSession).not.toHaveBeenCalled();
  } finally { dispose(); }
});

it('bridges only the current native list from the DSH main slot and opens only advertised sessions', async () => {
  const { apply } = components();
  let finishOpen!: () => void;
  const openSession = vi.fn((id: string) => id === 'native'
    ? new Promise<void>(resolve => { finishOpen = resolve; }) : Promise.resolve());
  const origin = 'http://127.0.0.1:18990';
  const getKanban = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { url: origin } })));
  let renderSlot!: (props: object) => React.ReactNode;
  const dispose = apply({
    slots: {
      inject: (name: string, register: () => void) => { if (name === 'main') register(); },
      register: (_: object, slot: typeof renderSlot) => { renderSlot = slot; },
    },
    uiWorkspace: { openSession },
  });
  try {
    const current = { id: 'native', displayTitle: '合成 DSH 会话', cwd: '/synthetic/project', updatedAt: 10, running: true, transcript: 'private' };
    const old = { id: 'old', displayTitle: '旧归档', updatedAt: 1 };
    const child = { id: 'child', origin: 'subagent', parentId: 'native' };
    const blank = { id: 'blank', blank: true };
    const hidden = { id: 'outside-list' };
    let list = { phase: 'ready', ids: ['native', 'native', 'old', 'child', 'blank'],
      byId: { native: current, old, child, blank, 'outside-list': hidden } };
    let statuses = new Map<string, object>();
    const props = {
      useSessions: (select: (value: object) => unknown) => select(list),
      useWorkspaces: (select: (value: object) => unknown) => select({ archivedSessionIds: ['old'] }),
      useSessionStatus: (select: (value: object) => unknown) => select(statuses),
    };
    const view = render(<>{renderSlot(props)}</>);
    const iframe = await screen.findByTitle('newma看板') as HTMLIFrameElement;
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
    const send = (data: object, from = origin, source = iframe.contentWindow) => act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: from, source, data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'list-1', ...data },
    })));
    send({ type: 'subscribe' }, 'http://127.0.0.1:9999');
    send({ type: 'subscribe' }, origin, window);
    send({ type: 'open-request', requestId: 'before-subscribe', nativeId: 'native' });
    expect(openSession).not.toHaveBeenCalled();
    expect(post.mock.calls.filter(([data]) => data.protocol === 'kanban:dsh-sessions:v1')).toHaveLength(0);

    send({ type: 'subscribe' });
    expect(post).toHaveBeenCalledWith({
      protocol: 'kanban:dsh-sessions:v1', channelId: 'list-1', type: 'snapshot', hasMore: false, rows: [
        { id: 'native', title: '合成 DSH 会话', cwd: '/synthetic/project', updatedAt: 10, running: true, archived: false },
        { id: 'old', title: '旧归档', cwd: '', updatedAt: 1, running: false, archived: true },
      ],
    }, origin);
    send({ type: 'open-request', channelId: 'other', requestId: 'wrong-channel', nativeId: 'native' });
    send({ type: 'open-request', requestId: 'hidden', nativeId: hidden.id });
    expect(openSession).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'hidden', status: 'unavailable' }), origin);
    send({ type: 'open-request', requestId: 'native-open', nativeId: current.id });
    send({ type: 'open-request', requestId: 'native-open', nativeId: current.id });
    expect(openSession).toHaveBeenCalledExactlyOnceWith(current.id);

    list = { ...list, byId: { ...list.byId, native: { ...current, running: false } } };
    view.rerender(<>{renderSlot(props)}</>);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ rows: [
      expect.objectContaining({ id: 'native', running: false }), expect.objectContaining({ id: 'old' }),
    ] }), origin);
    post.mockClear();
    list = { ...list, byId: { ...list.byId, native: { ...current, running: false, transcript: 'changed private' } } };
    view.rerender(<>{renderSlot(props)}</>);
    expect(post.mock.calls.some(([data]) => data.type === 'snapshot')).toBe(false);

    statuses = new Map([
      ['native', { pendingInteraction: { sessionId: 'native', kind: 'approval', key: 'private-approval' } }],
      ['old', { pendingInteraction: { sessionId: 'old', kind: 'question' } }],
      ['outside-list', { pendingInteraction: { sessionId: 'outside-list', kind: 'approval' } }],
    ]);
    view.rerender(<>{renderSlot(props)}</>);
    expect(post.mock.calls.at(-1)?.[0].rows).toEqual([
      { id: 'native', title: '合成 DSH 会话', cwd: '/synthetic/project', updatedAt: 10, running: false, archived: false, waitingFor: 'approval' },
      { id: 'old', title: '旧归档', cwd: '', updatedAt: 1, running: false, archived: true },
    ]);
    statuses = new Map([['native', { pendingInteraction: { sessionId: 'native', kind: 'plan-review' } }]]);
    view.rerender(<>{renderSlot(props)}</>);
    expect(post.mock.calls.at(-1)?.[0].rows[0].waitingFor).toBe('input');
    statuses = new Map([['native', { pendingInteraction: { sessionId: 'other', kind: 'approval' } }]]);
    view.rerender(<>{renderSlot(props)}</>);
    expect(post.mock.calls.at(-1)?.[0].rows[0]).not.toHaveProperty('waitingFor');

    list = { ...list, phase: 'pending' };
    view.rerender(<>{renderSlot(props)}</>);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'list-1', type: 'snapshot', rows: null }), origin);
    const previous = list;
    const replacement = { id: 'replacement', displayTitle: '新连接会话', updatedAt: 11 };
    list = { phase: 'ready', ids: ['replacement'], byId: { ...previous.byId, replacement } };
    view.rerender(<>{renderSlot(props)}</>);
    expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ channelId: 'list-1', rows: [{ id: 'replacement' }] });
    send({ type: 'open-request', requestId: 'old-scope', nativeId: current.id });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'old-scope', status: 'unavailable' }), origin);
    send({ type: 'open-request', requestId: 'new-scope', nativeId: replacement.id });
    await act(async () => {});
    expect(openSession.mock.calls).toEqual([[current.id], [replacement.id]]);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'new-scope', status: 'accepted' }), origin);
    await act(async () => finishOpen());
    expect(post.mock.calls.some(([data]) => data.requestId === 'native-open')).toBe(false);
    send({ type: 'subscribe', channelId: 'new-page' });
    send({ type: 'open-request', channelId: 'new-page', requestId: 'removed', nativeId: current.id });
    expect(openSession).toHaveBeenCalledTimes(2);

    const extra = Array.from({ length: 500 }, (_, index) => ({ id: 'extra-' + index, updatedAt: index + 20 }));
    list = { phase: 'ready', ids: [...previous.ids, ...extra.map(row => row.id)],
      byId: { ...previous.byId, ...Object.fromEntries(extra.map(row => [row.id, row])) } };
    view.rerender(<>{renderSlot(props)}</>);
    const [latest] = post.mock.calls.at(-1)!;
    expect(latest).toMatchObject({ channelId: 'new-page', hasMore: true });
    expect(latest.rows).toHaveLength(500);
    expect(latest.rows[0].id).toBe('extra-499');
    expect(latest.rows.some((row: { id: string }) => row.id === current.id)).toBe(false);
    expect(getKanban).toHaveBeenCalledExactlyOnceWith('/handoff/api/getKanban', expect.anything());
  } finally { dispose(); }
});

it('searches and pages the full DSH catalog while scoping visibility and cursors', async () => {
  const { KanbanFrame } = components();
  const url = 'http://127.0.0.1:18990/';
  const origin = new URL(url).origin;
  const rows = Array.from({ length: 1004 }, (_, index) => ({
    id: 'session-' + index, waitingFor: index === 500 ? 'approval' : undefined,
    title: index >= 1000 ? '更早的交付报告' : '普通会话',
    cwd: index === 1000 ? '/synthetic/alpha/demo' : index === 1001 ? '/synthetic/beta/demo/' : '/synthetic/other',
    updatedAt: 2000 - index, archived: index === 1003, running: false,
  }));
  const catalog = (items: typeof rows) => ({ rows: items, recent: { rows: items.slice(0, 500), hasMore: true } });
  const openSession = vi.fn(async () => {});
  const ctx = { uiWorkspace: { openSession } };
  let connection = 'ready';
  const listeners = new Set<() => void>();
  const boardConnection = {
    getSnapshot: () => connection,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const panel = (items: typeof rows) => <KanbanFrame url={url} sessions={catalog(items)} ctx={ctx} boardConnection={boardConnection} />;
  const view = render(panel(rows));
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
  const send = (data: object, eventOrigin = origin) => act(() => window.dispatchEvent(new MessageEvent('message', {
    source: iframe.contentWindow, origin: eventOrigin, data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'history', ...data },
  })));
  const last = () => post.mock.calls.at(-1)?.[0];
  send({ type: 'subscribe', history: true });
  const scope = last().historyScope;
  expect(last().rows).toHaveLength(500);
  const find = (requestId: string, filter: object, extra = {}) => ({
    type: 'history-request', scope, requestId, queryId: requestId, filter: { query: '', project: '', view: 'active', ...filter }, ...extra,
  });
  send(find('foreign', { query: '交付报告' }), 'http://127.0.0.1:9999');
  send(find('old-frame', { query: '交付报告' }, { channelId: 'old-frame' }));
  expect(post).toHaveBeenCalledTimes(1);
  send(find('overview', {}));
  expect(last().attentionCount).toBe(1);
  expect(last().rows.some((row: { id: string }) => row.id === 'session-500')).toBe(false);
  view.rerender(panel(rows.map(row => ({ ...row, waitingFor: undefined }))));
  expect(last()).toMatchObject({ type: 'history-attention', queryId: 'overview', scope, attentionCount: 0 });
  view.rerender(panel(rows));
  send(find('waiting', { view: 'attention' }));
  expect(last()).toMatchObject({ attentionCount: 1, rows: [rows[500]] });
  send({ type: 'open-request', scope, requestId: 'open-waiting', queryId: 'waiting', nativeId: rows[500].id });
  await act(async () => {});
  expect(openSession).toHaveBeenCalledExactlyOnceWith('session-500');
  openSession.mockClear();
  send(find('all', {}));
  expect(last().rows).toHaveLength(500);
  const more = (requestId: string, cursor: string, queryId = 'all') =>
    ({ type: 'history-request', scope, requestId, queryId, cursor });
  send(more('unissued', '1000'));
  expect(last().requestId).toBe('all');
  const openOlder = (requestId: string, queryId: string, nativeId = 'session-1000') =>
    send({ type: 'open-request', scope, requestId, queryId, nativeId });
  openOlder('hidden', 'all');
  expect(last().status).toBe('unavailable');
  send(more('second', '500'));
  expect(last().rows.map((row: { id: string }) => row.id)).toEqual(rows.slice(500, 1000).map(row => row.id));
  send(more('retry-second', '500'));
  expect(last()).toMatchObject({ requestId: 'retry-second', nextCursor: '1000', rows: rows.slice(500, 1000) });
  send(more('third', '1000'));
  expect(last()).toMatchObject({ rows: rows.slice(1000, 1003), nextCursor: undefined });
  openOlder('visible', 'all');
  await act(async () => {});
  expect(openSession).toHaveBeenCalledExactlyOnceWith('session-1000');

  send(find('filtered', { query: '  交付报告  ', project: '/synthetic/beta/demo' }));
  expect(last()).toMatchObject({ rows: [rows[1001]] });
  send(find('combined', { query: '  DSH   交付报告  BETA/demo  ' }));
  expect(last()).toMatchObject({ rows: [rows[1001]] });
  send(find('archive', { query: '交付报告', view: 'archive' }));
  expect(last()).toMatchObject({ rows: [rows[1003]] });
  send(find('project-only', { project: '/synthetic/alpha/demo' }));
  expect(last()).toMatchObject({ rows: [rows[1000]] });
  openOlder('old-query', 'all');
  expect(last().status).toBe('unavailable');
  send(more('old-cursor', '1000'));
  expect(last().requestId).toBe('old-query');
  send({ type: 'subscribe', history: true });
  expect(last().historyScope).toBe(scope);
  view.rerender(panel(rows.map(row => row.id === 'session-1000' ? { ...row, title: '修改较早标题' } : row)));
  expect(last()).toMatchObject({ type: 'history-invalidated', queryId: 'project-only', scope });
  openOlder('stale-query', 'project-only');
  expect(last().status).toBe('unavailable');

  send(find('before-disconnect', {}));
  expect(last().nextCursor).toBe('500');
  for (const state of ['disconnected', 'reload-required']) {
    act(() => { connection = state; listeners.forEach(listener => listener()); });
    expect(last()).toMatchObject({ type: 'snapshot', rows: null });
    send(more('after-invalidation', '500', 'before-disconnect'));
    openOlder('late-open', 'before-disconnect');
    expect(last().rows).toBeNull();
  }
  expect(openSession).toHaveBeenCalledTimes(1);
});

it('clears pending navigation when the DSH workspace service is replaced with the same catalog', async () => {
  const { KanbanFrame } = components();
  const url = 'http://127.0.0.1:18990/';
  const origin = new URL(url).origin;
  const sessions = { rows: [{ id: 'shared-id' }], hasMore: false };
  let finishOpen!: () => void;
  const oldOpen = vi.fn(() => new Promise<void>(resolve => { finishOpen = resolve; }));
  const newOpen = vi.fn();
  const view = render(<KanbanFrame url={url} sessions={sessions} ctx={{ uiWorkspace: { openSession: oldOpen } }} />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
  const send = (data: object) => act(() => window.dispatchEvent(new MessageEvent('message', {
    source: iframe.contentWindow, origin, data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'current', ...data },
  })));
  const oldRequest = { type: 'open-request', requestId: 'old-open', nativeId: 'shared-id' };
  send({ type: 'subscribe' });
  send(oldRequest);
  expect(oldOpen).toHaveBeenCalledExactlyOnceWith('shared-id');

  view.rerender(<KanbanFrame url={url} sessions={sessions} ctx={{ uiWorkspace: { openSession: newOpen } }} />);
  expect(post.mock.calls.slice(-2).map(([data]) => data.rows)).toEqual([null, sessions.rows]);
  send(oldRequest);
  expect(newOpen).not.toHaveBeenCalled();
  send({ ...oldRequest, requestId: 'new-open' });
  await act(async () => finishOpen());
  expect(newOpen).toHaveBeenCalledExactlyOnceWith('shared-id');
  expect(post.mock.calls.some(([data]) => data.requestId === 'old-open')).toBe(false);
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'new-open', status: 'accepted' }), origin);
  send(oldRequest);
  await act(async () => {});
  expect(newOpen).toHaveBeenCalledTimes(1);
});

it.each([undefined, { id: 2, host: { home: '/synthetic' } }])(
  'requires a fresh baseline when a same-client DSH generation changes to %j',
  async nextGeneration => {
    const { apply } = components();
    const origin = 'http://127.0.0.1:18990';
    vi.spyOn(window, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ ok: true, result: { url: origin } })));
    let generation: typeof nextGeneration = { id: 1, host: { home: '/synthetic' } };
    const listeners = new Set<() => void>();
    let finishOpen!: () => void;
    const openSession = vi.fn(() => new Promise<void>(resolve => { finishOpen = resolve; }));
    let renderSlot!: (props: object) => React.ReactNode;
    const ctx = {
      get: (name: string) => name === 'connection' ? { generation: {
        getSnapshot: () => generation,
        subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      } } : undefined,
      get connection(): never { throw new Error('cannot get property "connection" without inject'); },
      slots: {
        inject: (name: string, register: () => void) => { if (name === 'main') register(); },
        register: (_: object, slot: typeof renderSlot) => { renderSlot = slot; },
      },
      uiWorkspace: { openSession },
    };
    const dispose = apply(ctx);
    try {
      const session = { id: 'shared-id', displayTitle: '旧连接会话', updatedAt: 1 };
      let list = { phase: 'ready', ids: [session.id], byId: { [session.id]: session } };
      let statuses = new Map([[session.id, { pendingInteraction: { sessionId: session.id, kind: 'approval' } }]]);
      const props = {
        useSessions: (select: (value: object) => unknown) => select(list),
        useSessionStatus: (select: (value: object) => unknown) => select(statuses),
      };
      const view = render(<>{renderSlot(props)}</>);
      const iframe = await screen.findByTitle('newma看板') as HTMLIFrameElement;
      const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
      const subscribe = () => window.dispatchEvent(new MessageEvent('message', {
        origin, source: iframe.contentWindow,
        data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'same-page', type: 'subscribe' },
      }));
      act(subscribe);
      expect(post.mock.calls.at(-1)?.[0].rows).toEqual([expect.objectContaining({ id: session.id, waitingFor: 'approval' })]);
      expect(listeners.size).toBe(1);
      post.mockClear();
      act(() => {
        generation = { id: 1, host: { home: '/synthetic' } };
        listeners.forEach(listener => listener());
      });
      expect(post).not.toHaveBeenCalled();
      act(() => window.dispatchEvent(new MessageEvent('message', {
        origin, source: iframe.contentWindow,
        data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'same-page', type: 'open-request',
          requestId: 'old-navigation', nativeId: session.id },
      })));
      expect(openSession).toHaveBeenCalledExactlyOnceWith(session.id);
      act(() => {
        generation = nextGeneration;
        listeners.forEach(listener => listener());
        expect(post.mock.calls.at(-1)?.[0].rows).toBeNull();
      });
      await act(async () => finishOpen());
      expect(post.mock.calls.some(([message]) => message.type === 'open-result' && message.requestId === 'old-navigation')).toBe(false);
      view.rerender(<>{renderSlot(props)}</>);
      act(subscribe);
      expect(post.mock.calls.at(-1)?.[0].rows).toBeNull();
      expect(screen.getByText(nextGeneration ? /会话列表等待新基线核验/ : /DSH 连接已断开/)).toBeTruthy();

      // List, approval and navigation replacements cannot establish a new baseline.
      list = { ...list, phase: 'pending' };
      view.rerender(<>{renderSlot(props)}</>);
      list = { phase: 'ready', ids: [session.id], byId: { [session.id]: { ...session, displayTitle: '新投影同一 ID' } } };
      statuses = new Map([[session.id, { pendingInteraction: { sessionId: session.id, kind: 'question' } }]]);
      const replacementOpen = vi.fn(() => Promise.resolve());
      ctx.uiWorkspace = { openSession: replacementOpen };
      view.rerender(<>{renderSlot(props)}</>);
      act(subscribe);
      expect(post.mock.calls.at(-1)?.[0].rows).toBeNull();
      act(() => window.dispatchEvent(new MessageEvent('message', {
        origin, source: iframe.contentWindow,
        data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'same-page', type: 'open-request',
          requestId: 'new-navigation', nativeId: session.id },
      })));
      expect(replacementOpen).not.toHaveBeenCalled();
      fireEvent.load(iframe);
      act(subscribe);
      expect(post.mock.calls.at(-1)?.[0].rows).toBeNull();
      expect(screen.getByTitle('newma看板')).toBe(iframe);

      view.unmount();
      expect(listeners.size).toBe(1);
      act(() => {
        generation = { id: 3, host: { home: '/synthetic' } };
        listeners.forEach(listener => listener());
      });
      const reopened = render(<>{renderSlot(props)}</>);
      const reopenedFrame = await screen.findByTitle('newma看板') as HTMLIFrameElement;
      const reopenedPost = vi.spyOn(reopenedFrame.contentWindow!, 'postMessage');
      act(() => window.dispatchEvent(new MessageEvent('message', {
        origin, source: reopenedFrame.contentWindow,
        data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'reopened-page', type: 'subscribe' },
      })));
      expect(reopenedPost.mock.calls.at(-1)?.[0].rows).toBeNull();
      expect(screen.getByRole('button', { name: '重载 DSH 界面' })).toBeTruthy();
      reopened.unmount();
    } finally { dispose(); }
    expect(listeners.size).toBe(0);
  },
);

it.each([1, 2])('only accepts the first client connection when attaching while disconnected (generation %s)', async id => {
  const { apply } = components();
  const origin = 'http://127.0.0.1:18990';
  vi.spyOn(window, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ ok: true, result: { url: origin } })));
  let generation: { id: number } | undefined;
  const listeners = new Set<() => void>();
  let renderSlot!: (props: object) => React.ReactNode;
  const openSession = vi.fn();
  const ctx = {
    get: (name: string) => name === 'connection' ? { generation: {
      getSnapshot: () => generation,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    } } : undefined,
    slots: {
      inject: (name: string, register: () => void) => { if (name === 'main') register(); },
      register: (_: object, slot: typeof renderSlot) => { renderSlot = slot; },
    },
    uiWorkspace: { openSession },
  };
  const dispose = apply(ctx);
  try {
    const session = { id: 'synthetic', displayTitle: '合成会话', updatedAt: 1 };
    const readyList = { phase: 'ready', ids: [session.id], byId: { [session.id]: session } };
    let list = id === 1 ? { phase: 'pending', ids: [], byId: {} } : readyList;
    const props = { useSessions: (select: (value: object) => unknown) => select(list) };
    const view = render(<React.StrictMode>{renderSlot(props)}</React.StrictMode>);
    const iframe = await screen.findByTitle('newma看板') as HTMLIFrameElement;
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
    const subscribe = () => window.dispatchEvent(new MessageEvent('message', {
      origin, source: iframe.contentWindow,
      data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'initially-disconnected', type: 'subscribe' },
    }));
    act(subscribe);
    expect(post.mock.calls.at(-1)?.[0].rows).toBeNull();
    expect(screen.getByText(/DSH 连接已断开/)).toBeTruthy();
    act(() => {
      generation = { id };
      listeners.forEach(listener => listener());
    });
    act(subscribe);
    expect(post.mock.calls.at(-1)?.[0].rows).toBeNull();
    list = readyList;
    view.rerender(<React.StrictMode>{renderSlot(props)}</React.StrictMode>);
    act(subscribe);
    expect(post.mock.calls.at(-1)?.[0].rows).toEqual(id === 1 ? [expect.objectContaining({ id: session.id })] : null);
    expect(Boolean(screen.queryByRole('button', { name: '重载 DSH 界面' }))).toBe(id === 2);
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin, source: iframe.contentWindow,
      data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'initially-disconnected', type: 'open-request',
        requestId: 'synthetic-navigation', nativeId: session.id },
    })));
    expect(openSession).toHaveBeenCalledTimes(id === 1 ? 1 : 0);
  } finally { dispose(); }
  expect(listeners.size).toBe(0);
});

it('observes generation changes before the main panel is first opened', async () => {
  const { apply } = components();
  const origin = 'http://127.0.0.1:18990';
  vi.spyOn(window, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ ok: true, result: { url: origin } })));
  let generation = { id: 1 };
  const listeners = new Set<() => void>();
  let renderSlot!: (props: object) => React.ReactNode;
  const dispose = apply({
    get: (name: string) => name === 'connection' ? { generation: {
      getSnapshot: () => generation,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    } } : undefined,
    slots: {
      inject: (name: string, register: () => void) => { if (name === 'main') register(); },
      register: (_: object, slot: typeof renderSlot) => { renderSlot = slot; },
    },
    uiWorkspace: { openSession: vi.fn() },
  });
  try {
    generation = { id: 2 };
    listeners.forEach(listener => listener());
    const session = { id: 'stale', displayTitle: '旧 ready 投影', updatedAt: 1 };
    render(<>{renderSlot({ useSessions: (select: (value: object) => unknown) => select({ phase: 'ready', ids: ['stale'], byId: { stale: session } }) })}</>);
    const iframe = await screen.findByTitle('newma看板') as HTMLIFrameElement;
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin, source: iframe.contentWindow,
      data: { protocol: 'kanban:dsh-sessions:v1', channelId: 'opened-after-reconnect', type: 'subscribe' },
    })));
    expect(post.mock.calls.at(-1)?.[0].rows).toBeNull();
    expect(screen.getByRole('button', { name: '重载 DSH 界面' })).toBeTruthy();
  } finally { dispose(); }
  expect(listeners.size).toBe(0);
});

it('reopens the board once after a user-requested DSH reload', () => {
  const { apply } = components();
  const selectPanel = vi.fn();
  const ctx = {
    layout: { selectPanel },
    slots: {
      inject: (name: string, register: () => void) => { if (name === 'main') register(); },
      register: vi.fn(),
    },
  };
  const key = 'newma:dsh:reopen-after-reload';
  window.sessionStorage.setItem(key, String(Date.now()));
  try {
    apply(ctx)();
    expect(selectPanel).toHaveBeenCalledExactlyOnceWith('handoff');
    expect(ctx.slots.register.mock.invocationCallOrder[0]).toBeLessThan(selectPanel.mock.invocationCallOrder[0]);
    expect(window.sessionStorage.getItem(key)).toBeNull();
    apply(ctx)();
    window.sessionStorage.setItem(key, String(Date.now() - 121_000));
    apply(ctx)();
    expect(selectPanel).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(key)).toBeNull();
  } finally { window.sessionStorage.removeItem(key); }
});

it('keeps a scoped import attached to its confirmation and withdraws a closed card', async () => {
  const { KanbanFrame } = components();
  const call = vi.fn(async () => ({ hostSessionId: 'host' }));
  const scope = 'a'.repeat(64);
  render(<KanbanFrame url="http://127.0.0.1:18990/" ctx={{ uiWorkspace: { openSession: vi.fn() } }} call={call} scopedStores={{ codex: [scope] }} />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const request = { ...importRequest, type: 'scoped-import-request', scope };
  handoff(iframe, { ...importRequest, scope });
  handoff(iframe, { ...request, scope: 'b'.repeat(64) });
  expect(screen.queryByRole('group', { name: '确认宿主接棒' })).toBeNull();
  handoff(iframe, request);
  handoff(iframe, { type: 'withdraw', requestId: request.requestId });
  expect(screen.queryByRole('group', { name: '确认宿主接棒' })).toBeNull();
  expect(call).not.toHaveBeenCalled();
  handoff(iframe, { ...request, requestId: 'two' });
  fireEvent.click(screen.getByRole('button', { name: '确认接棒到 DSH' }));
  await act(async () => {});
  expect(call).toHaveBeenCalledExactlyOnceWith('receiveScopedTransfer', { scope, title: request.title, source: 'codex', id: request.nativeId });
});

it('drops an outstanding handoff confirmation when the host connection changes', () => {
  const { KanbanFrame } = components();
  let phase = 'ready';
  const listeners = new Set<() => void>();
  const boardConnection = {
    getSnapshot: () => phase,
    subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
    filterScope: () => 'current',
  };
  const call = vi.fn();
  render(<KanbanFrame url="http://127.0.0.1:18990/" ctx={{ uiWorkspace: {} }} call={call} boardConnection={boardConnection} />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  handoff(iframe, importRequest);
  expect(screen.getByRole('button', { name: '确认接棒到 DSH' })).toBeTruthy();
  act(() => { phase = 'reload-required'; listeners.forEach(fn => fn()); });
  handoff(iframe, { ...importRequest, requestId: 'late' });
  expect(screen.queryByRole('button', { name: '确认接棒到 DSH' })).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

it('submits one host import when the confirmation is clicked twice in the same render', async () => {
  const { KanbanFrame } = components();
  const openSession = vi.fn();
  const call = vi.fn(async () => ({ hostSessionId: 'only' }));
  render(<KanbanFrame url="http://127.0.0.1:18990/" ctx={{ uiWorkspace: { openSession } }} call={call} />);
  handoff(screen.getByTitle('newma看板') as HTMLIFrameElement, importRequest);
  const confirm = screen.getByRole('button', { name: '确认接棒到 DSH' });
  await act(async () => { confirm.click(); confirm.click(); });
  expect(call).toHaveBeenCalledExactlyOnceWith('receiveTransfer', { source: 'codex', id: 'original', title: '合成任务' });
  expect(openSession).toHaveBeenCalledExactlyOnceWith('only');
});

it.each(['withdraw', 'reload'] as const)('isolates a pending import after %s, even when its reply arrives during the next import', async reason => {
  const { KanbanFrame } = components();
  const replies: ((result: { hostSessionId: string }) => void)[] = [];
  const call = vi.fn(() => new Promise(resolve => replies.push(resolve)));
  const openSession = vi.fn();
  render(<KanbanFrame url="http://127.0.0.1:18990/" ctx={{ uiWorkspace: { openSession } }} call={call} />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
  handoff(iframe, importRequest);
  fireEvent.click(screen.getByRole('button', { name: '确认接棒到 DSH' }));
  if (reason === 'reload') fireEvent.load(iframe);
  else handoff(iframe, { type: 'withdraw', requestId: importRequest.requestId });
  expect(screen.queryByRole('group', { name: '确认宿主接棒' })).toBeNull();
  handoff(iframe, { ...importRequest, requestId: 'two', nativeId: 'next' });
  fireEvent.click(screen.getByRole('button', { name: '确认接棒到 DSH' }));
  await act(async () => replies[0]({ hostSessionId: 'old' }));
  expect(openSession).not.toHaveBeenCalled();
  expect(post.mock.calls.some(([data]) => data.requestId === 'one' && data.type === 'result')).toBe(false);
  expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => replies[1]({ hostSessionId: 'new' }));
  expect(openSession).toHaveBeenCalledExactlyOnceWith('new');
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'two', status: 'opened' }), 'http://127.0.0.1:18990');
});

it.each(['hidden', 'workspace', 'unmounted'] as const)('drops late navigation after the handoff panel is %s', async reason => {
  const { KanbanFrame } = components();
  const openSession = vi.fn();
  const ctx = { uiWorkspace: { openSession } };
  let resolve!: (value: { hostSessionId: string }) => void;
  const call = vi.fn(() => new Promise(r => { resolve = r; }));
  const props = { url: 'http://127.0.0.1:18990/', ctx, call };
  const view = render(<KanbanFrame {...props} />);
  const iframe = screen.getByTitle('newma看板') as HTMLIFrameElement;
  const post = vi.spyOn(iframe.contentWindow!, 'postMessage');
  handoff(iframe, importRequest);
  fireEvent.click(screen.getByRole('button', { name: '确认接棒到 DSH' }));
  if (reason === 'unmounted') view.unmount();
  else {
    view.rerender(<KanbanFrame {...props} active={reason !== 'hidden'} ctx={reason === 'workspace' ? { uiWorkspace: { openSession } } : ctx} />);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'one', status: 'unconfirmed' }), 'http://127.0.0.1:18990');
  }
  await act(async () => resolve({ hostSessionId: 'stale' }));
  expect(openSession).not.toHaveBeenCalled();
  expect(post.mock.calls.some(([data]) => data.status === 'opened')).toBe(false);
});

it('preserves confirmation across renders when Cordis returns a fresh workspace service wrapper', async () => {
  const { KanbanFrame } = components();
  const openSession = vi.fn();
  const ctx = { get uiWorkspace() { return { openSession }; } };
  const call = vi.fn(async () => ({ hostSessionId: 'current' }));
  render(<KanbanFrame url="http://127.0.0.1:18990/" ctx={ctx} call={call} />);
  handoff(screen.getByTitle('newma看板') as HTMLIFrameElement, importRequest);
  fireEvent.click(screen.getByRole('button', { name: '确认接棒到 DSH' }));
  await act(async () => {});
  expect(openSession).toHaveBeenCalledExactlyOnceWith('current');
});
