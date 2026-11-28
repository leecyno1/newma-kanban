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
