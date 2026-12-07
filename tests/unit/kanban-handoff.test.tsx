// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { KanbanHandoff } from '../../modules/workflow-center/src/KanbanHandoff';
import type { BoardTask } from '../../modules/workflow-center/src/local-session-client';

const task = { id: 'synthetic', title: '合成任务', running: false,
  session: { id: 'codex:original', tool: 'codex', nativeId: 'original', toolName: 'Codex' } } as BoardTask;
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); window.history.replaceState({}, '', '/'); });
function host() {
  window.history.replaceState({}, '', '/?host=dsh&parentOrigin=http://127.0.0.1:5678');
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent as Window);
  const send = (data: object, origin = 'http://127.0.0.1:5678', source = parent) => act(() => window.dispatchEvent(new MessageEvent('message', {
    origin, source: source as Window, data: { protocol: 'kanban:handoff:v1', ...data },
  })));
  return { parent, send };
}
it('leaves independent/original-Agent conversations alone; host support must be explicitly advertised', () => {
  const view = render(<KanbanHandoff task={task} />);
  expect(screen.queryByRole('group')).toBeNull(); view.unmount();
  const { parent, send } = host();
  render(<KanbanHandoff task={task} />);
  expect(screen.getByText('原 Agent 续聊：Codex')).toBeTruthy();
  const button = screen.getByRole('button', { name: '导入 DSH 接棒' }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  send({ type: 'capabilities', import: true }, 'http://127.0.0.1:9999');
  send({ type: 'capabilities', import: true }, undefined, { postMessage: vi.fn() });
  expect(button.disabled).toBe(true);
  send({ type: 'capabilities', import: true });
  expect(button.disabled).toBe(false);
  expect(parent.postMessage).toHaveBeenCalledOnce();
  act(() => { button.click(); button.click(); });
  const request = parent.postMessage.mock.calls.at(-1)![0];
  expect(request).toMatchObject({ type: 'import-request', source: 'codex', nativeId: 'original', title: '合成任务' });
  send({ type: 'result', requestId: 'other', status: 'opened' });
  expect(button.disabled).toBe(true);
  send({ type: 'result', requestId: request.requestId, status: 'opened' });
  expect(screen.getByRole('status').textContent).toContain('原 Agent 会话保持不变');
  expect(button.disabled).toBe(false);
  expect(parent.postMessage).toHaveBeenCalledTimes(2); // Probe + explicit request, never prompt/run/import RPC.
});
it('reports missing receipts without automatically resending or claiming cancellation', () => {
  vi.useFakeTimers();
  const { parent, send } = host();
  render(<KanbanHandoff task={task} />);
  send({ type: 'capabilities', import: true });
  fireEvent.click(screen.getByRole('button', { name: '导入 DSH 接棒' }));
  act(() => vi.advanceTimersByTime(60000));
  expect(screen.getByRole('status').textContent).toContain('未自动重试');
  expect(parent.postMessage).toHaveBeenCalledTimes(2);
  expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
});
it.each([
  ['source-failed', '读取来源失败，尚未开始导入'],
  ['unconfirmed', '接棒结果待核验'],
])('shows the %s receipt without automatically importing again', (status, message) => {
  const { parent, send } = host();
  render(<KanbanHandoff task={task} />);
  send({ type: 'capabilities', import: true });
  fireEvent.click(screen.getByRole('button', { name: '导入 DSH 接棒' }));
  const request = parent.postMessage.mock.calls.at(-1)![0];
  send({ type: 'result', requestId: request.requestId, status });
  expect(screen.getByRole('status').textContent).toContain(message);
  expect(parent.postMessage).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '导入 DSH 接棒' }));
  expect(parent.postMessage).toHaveBeenCalledTimes(3);
  expect(parent.postMessage.mock.calls.at(-1)![0].requestId).not.toBe(request.requestId);
});
it('does not allow handoff while the original task is running', () => {
  const { send } = host(); render(<KanbanHandoff task={{ ...task, running: true }} />);
  send({ type: 'capabilities', import: true });
  expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
});

it.each([
  { id: 'codex:profile-123:original', tool: 'codex' },
  { id: 'opencode:original', tool: 'opencode', profileScoped: true },
])('blocks $tool handoff when the host cannot identify the selected source profile', detail => {
  const { parent, send } = host();
  render(<KanbanHandoff task={{ ...task, session: { ...task.session!, ...detail } }} />);
  send({ type: 'capabilities', import: true });
  const button = screen.getByRole('button', { name: '导入 DSH 接棒' }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(screen.getByText('宿主接棒仅支持默认数据目录。请在原工具继续此会话。')).toBeTruthy();
  fireEvent.click(button);
  expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith({ protocol: 'kanban:handoff:v1', type: 'probe' }, 'http://127.0.0.1:5678');
});

it('sends the selected scope only after a matching host capability and withdraws on close', () => {
  const { parent, send } = host();
  const scope = 'a'.repeat(64);
  const view = render(<KanbanHandoff task={{ ...task, session: { ...task.session!, profileScoped: true, handoffScope: scope } }} />);
  const button = screen.getByRole('button') as HTMLButtonElement;
  send({ type: 'capabilities', import: true, scopedStores: { codex: ['b'.repeat(64)] } });
  expect(button.disabled).toBe(true);
  send({ type: 'capabilities', import: true, scopedStores: { codex: [scope] } });
  fireEvent.click(button);
  const message = parent.postMessage.mock.calls.at(-1)![0];
  expect(message).toMatchObject({ type: 'scoped-import-request', scope, source: 'codex' });
  view.unmount();
  expect(parent.postMessage.mock.calls.at(-1)![0]).toMatchObject({ type: 'withdraw', requestId: message.requestId });
});
