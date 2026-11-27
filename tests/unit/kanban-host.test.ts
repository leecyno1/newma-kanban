// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { kanbanHost, connectKanbanAppearance } from '../../modules/workflow-center/src/kanban-host';

afterEach(() => {
  vi.restoreAllMocks(); window.history.replaceState({}, '', '/');
  document.documentElement.removeAttribute('data-kanban-host');
  document.documentElement.removeAttribute('data-theme');
});

it.each(['desk', 'dsh', 'hermes-webui', 'hermes-desktop', 'codex', 'claude'])('recognizes %s without granting execution', host => {
  expect(kanbanHost(`http://127.0.0.1:18989/?host=${host}&parentOrigin=http://127.0.0.1:5678`)?.host).toBe(host);
});

it('leaves independent/newma views unchanged and refuses unreviewed origins', () => {
  for (const href of ['http://127.0.0.1:18989/', 'http://127.0.0.1:18989/?host=newma',
    'http://127.0.0.1:18989/?host=dsh&parentOrigin=https://remote.example',
    'http://127.0.0.1:18989/?host=dsh&parentOrigin=http://127.0.0.1:18989']) expect(kanbanHost(href)).toBeUndefined();
  expect(connectKanbanAppearance()).toBeUndefined();
});

it('accepts only the exact DSH desktop parent, not opaque null or other custom schemes', () => {
  const url = (host: string, origin: string) => `http://127.0.0.1:18989/?host=${host}&parentOrigin=${encodeURIComponent(origin)}`;
  expect(kanbanHost(url('dsh', 'dsh-app://app'))?.parentOrigin).toBe('dsh-app://app');
  for (const origin of ['null', 'dsh-app://other', 'dsh-app://app/', 'file://app']) expect(kanbanHost(url('dsh', origin))).toBeUndefined();
  expect(kanbanHost(url('hermes-desktop', 'dsh-app://app'))).toBeUndefined();
});

it('accepts theme/probe from the bound parent, never messages or execution commands; cleans up', () => {
  window.history.replaceState({}, '', '/?host=dsh&parentOrigin=http://127.0.0.1:5678');
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent as Window);
  const close = connectKanbanAppearance()!;
  const send = (data: object, origin = 'http://127.0.0.1:5678', source = parent) => window.dispatchEvent(new MessageEvent('message', {
    origin, source: source as Window, data: { protocol: 'kanban:host:v1', ...data },
  }));
  expect(document.documentElement.dataset.kanbanHost).toBe('dsh');
  expect(parent.postMessage).toHaveBeenCalledOnce();
  send({ type: 'appearance', theme: 'dark' }, 'http://127.0.0.1:9999');
  send({ type: 'appearance', theme: 'dark' }, undefined, { postMessage: vi.fn() });
  expect(document.documentElement.dataset.theme).toBeUndefined();
  send({ type: 'appearance', theme: 'dark' });
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(parent.postMessage).toHaveBeenCalledOnce(); // No appearance/ready loop.
  send({ type: 'run', text: 'do not execute' });
  expect(parent.postMessage).toHaveBeenCalledOnce();
  send({ type: 'probe' }); expect(parent.postMessage).toHaveBeenCalledTimes(2);
  close(); send({ type: 'appearance', theme: 'dark' });
  expect(document.documentElement.dataset.theme).toBeUndefined();
  expect(document.documentElement.dataset.kanbanHost).toBeUndefined();
});
