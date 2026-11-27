const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(resolve(__dirname, '../static/session_board.js'), 'utf8');

function setup() {
  const replies = [], calls = [];
  const state = { open: true, modOpenGeneration: 1,
    activeBinding: { modId: 'workflow-sessions', projectId: 'workflow-center-suite', workspaceId: 'test-workspace' },
    contextFrame: { contentWindow: { postMessage: (data, origin) => replies.push({ data, origin }) } },
    contextFrameOrigin: 'https://desk.example' };
  const context = vm.createContext({ URL, Date, setTimeout, clearTimeout,
    S: { activeProfile: 'default' }, location: new URL('https://newma.example/proxy/'),
    document: { baseURI: 'https://newma.example/proxy/' },
    NewmaDeskCollaboration: { _state: state },
    isPrivateSessionId: id => id === 'private',
    api: async path => { calls.push(path); return { sessions: [], projects: [], active_profile: 'default' }; },
    addEventListener: () => {},
  });
  vm.runInContext(source, context);
  const event = { source: state.contextFrame.contentWindow, origin: state.contextFrameOrigin,
    data: { type: 'newma:sessions-request', protocol: 'newma:mod-host:v1', requestId: 'test-1', ...state.activeBinding } };
  return { context, state, replies, calls, event, handle: context.NewmaSessionBoard.handleSessionBoardRequest };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('projects metadata only, keeps mount and distinguishes idle from completion', () => {
  const { context } = setup();
  const rows = [
    { session_id: 'approval', is_streaming: true, attention: { kind: 'approval' }, messages: ['private'], workspace: '/private' },
    { session_id: 'running', is_streaming: true }, { session_id: 'queued', has_pending_user_message: true },
    { session_id: 'idle', is_streaming: false, project_id: 'p' }, { session_id: 'unknown' },
    { session_id: 'private' }, { session_id: 'hidden', default_hidden: true }, { session_id: 'archive', archived: true },
    { session_id: 'cli', is_cli_session: true }, { session_id: 'mirror', federated: true }, { session_id: 'channel', is_messaging_session: true },
  ];
  const result = JSON.parse(JSON.stringify(context.NewmaSessionBoard.projectSessionBoard(
    { sessions: rows, active_profile: 'default' }, { projects: [{ id: 'p', name: 'Project' }] }, 'https://newma.example/proxy/')));
  assert.deepEqual(result.sessions.map(row => row.status), ['attention', 'running', 'queued', 'idle', 'unknown']);
  assert.equal(result.sessions[3].projectName, 'Project');
  assert.equal(result.sessions[0].url, 'https://newma.example/proxy/?session=approval');
  assert.ok(!('messages' in result.sessions[0]) && !('workspace' in result.sessions[0]));
  const many = context.NewmaSessionBoard.projectSessionBoard({ sessions: Array.from({ length: 501 }, (_, i) => ({ session_id: String(i) })) }, {}, 'https://newma.example/');
  assert.equal(many.sessions.length, 500);
  assert.equal(many.truncated, true);
});

test('checks frame, origin and binding before calling existing authenticated indexes', async () => {
  const { handle, event, calls, replies, state } = setup();
  handle({ ...event, origin: 'https://wrong.example' });
  handle({ ...event, source: {} });
  handle({ ...event, data: { ...event.data, workspaceId: 'other' } });
  assert.equal(calls.length, 0);
  handle(event);
  await settle();
  assert.deepEqual(calls, ['/api/sessions?newma_source=cloud&exclude_hidden=1', '/api/projects']);
  assert.equal(replies[0].data.ok, true);
  assert.equal(replies[0].origin, state.contextFrameOrigin);
});

test('drops late results and fails closed on Profile mismatch or request failure', async () => {
  const { handle, event, state, context, replies } = setup();
  const pending = [];
  context.api = () => new Promise(resolve => pending.push(resolve));
  handle(event);
  state.modOpenGeneration++;
  pending.forEach(resolve => resolve({ sessions: [], projects: [], active_profile: 'default' }));
  await settle();
  assert.equal(replies.length, 0);
  context.api = async () => ({ sessions: [], projects: [], active_profile: 'other' });
  handle(event);
  await settle();
  assert.equal(replies[0].data.ok, false);
  assert.ok(!('snapshot' in replies[0].data));
  context.api = async () => { throw new Error('not logged in'); };
  handle(event);
  await settle();
  assert.equal(replies[1].data.ok, false);
  context.api = () => new Promise(resolve => pending.push(resolve));
  handle(event);
  context.S.activeProfile = 'changed';
  pending.slice(2).forEach(resolve => resolve({ sessions: [], projects: [], active_profile: 'default' }));
  await settle();
  assert.equal(replies[2].data.ok, false);
});

test('old hosts without the required binding never read sessions', () => {
  const { context, handle, event, calls } = setup();
  context.NewmaDeskCollaboration._state = { open: true };
  handle(event);
  assert.equal(calls.length, 0);
});

test('local task navigation is separate from cloud sessions and validates the reviewed connector', async () => {
  const h=setup(), opened=[];
  h.context.NewmaLocalSessionPanel={activeOrigin:()=>h.state.contextFrameOrigin,open:async(id,opts)=>{opened.push({id,opts});return true;}};
  h.event.data.type='newma:local-board-capabilities-request';
  h.handle(h.event);assert.equal(h.replies[0].data.capabilities[0],'local.tasks.open');
  h.event.data.type='newma:local-task-open-request';
  for(const input of [{taskId:'codex:original'},{taskId:'task-first-123',url:'https://wrong.example'}])h.handle({...h.event,data:{...h.event.data,input}});
  assert.equal(opened.length,0);
  h.event.data.input={taskId:'task-first-123'};
  h.handle({...h.event,origin:'https://wrong.example'});assert.equal(opened.length,0);
  h.handle(h.event);await settle();
  assert.equal(opened.length,1);assert.equal(opened[0].id,'task-first-123');
  assert.equal(h.replies.at(-1).data.result.taskId,'task-first-123');
  assert.equal(h.calls.length,0);
  h.context.NewmaLocalSessionPanel.activeOrigin=()=>null;
  h.handle(h.event);assert.equal(h.replies.at(-1).data.error,'unavailable');assert.equal(opened.length,1);
});

test('optional local history navigation is capability-gated and cannot inject content or URLs',async()=>{
  const h=setup(),opened=[];
  h.context.NewmaLocalSessionPanel={activeOrigin:()=>h.state.contextFrameOrigin,
    validHistory:value=>value&&Object.keys(value).sort().join(',')==='anchor,runId'&&value.runId==='saved-run-123'&&value.anchor==='text:answer',
    open:async(id,options)=>{opened.push({id,options});return true;}};
  h.event.data.type='newma:local-board-capabilities-request';h.handle(h.event);
  assert.ok(h.replies.at(-1).data.capabilities.includes('local.history.open'));
  h.event.data.type='newma:local-task-open-request';
  const history={runId:'saved-run-123',anchor:'text:answer'};
  for(const value of [{...history,query:'private'},{...history,url:'https://other.test'},{runId:'native:thread',anchor:'text:answer'}]){
    h.handle({...h.event,data:{...h.event.data,input:{taskId:'task-first-123',history:value}}});
  }
  assert.equal(opened.length,0);
  h.handle({...h.event,data:{...h.event.data,input:{taskId:'task-first-123',history}}});await settle();
  assert.equal(opened.length,1);assert.equal(JSON.stringify(opened[0].options.history),JSON.stringify(history));
  assert.equal(h.calls.length,0);
});

function openingBoard() {
  const h = setup(), opened = [];
  h.context.NewmaDeskCollaboration.openBoardSession = async (id, options) => { opened.push({ id, options }); return true; };
  h.context.api = async path => {
    h.calls.push(path);
    return path.startsWith('/api/sessions?')
      ? { active_profile: 'default', sessions: [{ session_id: 'original' }] }
      : { session: { session_id: 'original' } };
  };
  h.event.data.type = 'newma:session-open-request';
  h.event.data.input = { sessionId: 'original', scope: 'default' };
  return { ...h, opened };
}

test('opens the original session through native chat, with no prompt or new-session request', async () => {
  const h = openingBoard();
  h.handle({ ...h.event, origin: 'https://wrong.example' });
  h.handle({ ...h.event, source: {} });
  assert.equal(h.calls.length, 0);
  h.handle(h.event); await settle();
  assert.deepEqual(h.opened.map(row => row.id), ['original']);
  assert.equal(h.opened[0].options.isCurrent(), true);
  assert.equal(h.replies[0].data.type, 'newma:session-open-result');
  assert.deepEqual(JSON.parse(JSON.stringify(h.replies[0].data.result)), { opened: true, sessionId: 'original', scope: 'default' });
  assert.ok(h.calls.every(path => path.startsWith('/api/session')));
  assert.equal(h.calls.length, 2);
});

test('rejects extra prompts, stale scopes, hidden or foreign-source sessions', async () => {
  const h = openingBoard();
  for (const input of [{ sessionId: 'original', scope: 'default', prompt: 'no' }, { sessionId: 'original', scope: 'other' }]) {
    h.handle({ ...h.event, data: { ...h.event.data, input } });
  }
  assert.equal(h.calls.length, 0);
  for (const flag of ['archived', 'default_hidden', 'federated', 'is_cli_session']) {
    h.context.api = async path => path.startsWith('/api/sessions?')
      ? { active_profile: 'default', sessions: [{ session_id: 'original', [flag]: true }] }
      : { session: { session_id: 'original' } };
    h.handle(h.event); await settle();
  }
  assert.equal(h.opened.length, 0);
  assert.ok(h.replies.every(reply => reply.data.ok === false));
});

test('page changes and newer card clicks prevent stale navigation', async () => {
  const h = openingBoard(), pending = [];
  h.context.api = () => new Promise(resolve => pending.push(resolve));
  h.handle(h.event);
  h.state.modOpenGeneration++;
  pending[0]({ active_profile: 'default', sessions: [{ session_id: 'original' }] });
  pending[1]({ session: { session_id: 'original' } });
  await settle();
  assert.equal(h.opened.length, 0);
  assert.equal(h.replies.length, 0);
  h.handle(h.event);
  h.handle({ ...h.event, data: { ...h.event.data, requestId: 'new-click' } });
  for (let i = 2; i < pending.length; i += 2) {
    pending[i]({ active_profile: 'default', sessions: [{ session_id: 'original' }] });
    pending[i + 1]({ session: { session_id: 'original' } });
  }
  await settle();
  assert.equal(h.opened.length, 1);
  assert.equal(h.replies.find(reply => reply.data.ok)?.data.requestId, 'new-click');
});

test('in-flight host result observation is not interrupted', async () => {
  const h = openingBoard();
  h.state.agentRequest = { requestId: 'active-model-result' };
  h.handle(h.event); await settle();
  assert.equal(h.calls.length, 0);
  assert.equal(h.opened.length, 0);
  assert.equal(h.replies[0].data.error, 'busy');
});

test('native loader drops a board navigation closed while the original draft is saving', async () => {
  const file = readFileSync(resolve(__dirname, '../static/sessions.js'), 'utf8');
  const loader = file.slice(file.indexOf('async function loadSession(sid){'), file.indexOf('// Atomic handoff prefetches resolved model metadata'));
  let current = true, finishSave;
  const context = vm.createContext({
    S: { session: { session_id: 'original' }, messages: ['keep transcript'], pendingFiles: [] },
    window: {},
    _loadingSessionId: null, _yoloEnabled: false,
    _rearmActiveSessionStream() {}, stopApprovalPolling() {}, hideApprovalCard() {}, _updateYoloPill() {},
    $: () => ({ value: 'keep draft' }),
    _saveComposerDraftNow: () => new Promise(resolve => { finishSave = resolve; }),
  });
  vm.runInContext(loader, context);
  const pending = context.loadSession('target', { skipLineageResolve: true, navigationGuard: () => current });
  current = false; finishSave();
  assert.equal(await pending, false);
  assert.equal(context.S.session.session_id, 'original');
  assert.deepEqual(context.S.messages, ['keep transcript']);
  assert.equal(context._loadingSessionId, null);
  assert.equal(await context.loadSession('another', { navigationGuard: () => false }), false);
});
