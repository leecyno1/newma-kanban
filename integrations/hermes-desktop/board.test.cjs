const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { JSDOM, VirtualConsole } = require('jsdom');

const core = createRequire(require.resolve('../../modules/workflow-center/package.json'));
const React = core('react');
let bundle, dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-desktop-test-'));
  execFileSync('npm', ['run', 'hermes-desktop:build', '--', '--outDir', dir], { cwd: join(__dirname, '../../modules/workflow-center'), stdio: 'pipe' });
  bundle = core('esbuild').transformSync(readFileSync(join(dir, 'plugin.js'), 'utf8'), { format: 'cjs' }).code;
});
after(() => rmSync(dir, { recursive: true, force: true }));

function atom(value) {
  const listeners = new Set();
  return { get: () => value, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { value = next; for (const fn of listeners) fn(); } };
}
async function mount(t, overrides = {}, sdkOverrides = {}) {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => {
    // jsdom's CSS parser predates @scope. The desktop renderer handles this stylesheet.
    if (error.type !== 'css parsing' || !error.detail?.startsWith('@scope (.newma-desktop-board)')) throw error;
  });
  const dom = new JSDOM('<div id="mount"></div>', { virtualConsole, pretendToBeVisual: true });
  global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
  const root = core('react-dom/client').createRoot(document.getElementById('mount'));
  const epoch = atom(1), visible = atom(true), gateway = atom('open'), profile = atom('default');
  const useValue = source => React.useSyncExternalStore(source.subscribe, source.get);
  const reads = [], opened = [], openOptions = [];
  const socket = {}, connectionId = atom('source-a');
  let onClose;
  const host = { state: { gateway, profile, connectionId }, getGateway: () => socket, paneVisibility: () => visible,
    request(method, params) { assert.equal(method, 'session.list'); assert.equal(params.scope, 'stored');
      return new Promise(resolve => reads.push({ params, resolve })); },
    connections: async () => ['source-a', 'source-b'].map(id => ({ id, kind: 'remote' })),
    ...overrides,
    openSession: async (id, options) => { opened.push(id); openOptions.push(options); },
    openWorkspace(id, opts) { root.render(opts.render()); return () => { root.render(null); opts.onClose(); onClose?.(); }; },
  };
  const exports = {};
  new Function('require', 'module', bundle)(name => {
    if (name === '@hermes/plugin-sdk') return { host, useValue, gatewayActivationEpoch: epoch.get,
      useGatewayActivationEpoch: () => useValue(epoch), ...sdkOverrides };
    assert.ok(['react', 'react/jsx-runtime'].includes(name)); return core(name);
  }, exports);
  const plugin = exports.exports.default;
  assert.equal(plugin.defaultEnabled, false);
  let dispose;
  await React.act(async () => plugin.register({ register: c => root.render(c.render()), onDispose: f => { dispose = f; } }));
  assert.equal(reads.length, 0);
  const click = async selector => React.act(async () => document.querySelector(selector).click());
  await click('button');
  t.after(async () => { await React.act(async () => { dispose(); root.unmount(); }); dom.window.close(); delete global.document; delete global.window; delete global.IS_REACT_ACT_ENVIRONMENT; });
  const reply = (i, title, cursor) => React.act(async () => reads[i].resolve({ scope: 'stored', sessions: [{ id: 'same', title }], next_cursor: cursor }));
  return { reads, opened, openOptions, epoch, visible, click, reply, connectionId, gateway, duringClose(fn) { onClose = fn; } };
}

test('an older plugin SDK shows an upgrade notice without reading sessions', async t => {
  const h = await mount(t, {}, { gatewayActivationEpoch: undefined, useGatewayActivationEpoch: undefined });
  assert.match(document.querySelector('[role=status]')?.textContent ?? '', /请升级 Hermes Desktop/);
  assert.equal(h.reads.length, 0);
  assert.deepEqual(h.opened, []);
});

test('a same-profile route change removes old cards and rejects a delayed open for the same stored id', async t => {
  const h = await mount(t);
  await h.reply(0, 'old');
  await h.click('[aria-label="打开原会话：old"]');
  await React.act(async () => h.epoch.set(2));
  assert.equal(document.querySelectorAll('.session-board-card').length, 0);
  await h.reply(2, 'new');
  await h.reply(1, 'old');
  assert.equal(document.querySelector('[aria-label="打开原会话：old"]'), null);
  assert.deepEqual(h.opened, []);
  await h.click('[aria-label="打开原会话：new"]');
  await h.reply(3, 'new');
  assert.deepEqual(h.opened, ['same']);
});

test('pagination is scoped to the visible workspace and a live-only response cannot populate history', async t => {
  const h = await mount(t);
  await h.reply(0, 'first', 'more');
  assert.deepEqual(h.reads[1].params, { scope: 'stored', limit: 200, cursor: 'more' });
  await React.act(async () => h.visible.set(false));
  await h.reply(1, 'late');
  assert.equal(document.querySelectorAll('.session-board-card').length, 0);
  await React.act(async () => h.visible.set(true));
  await React.act(async () => h.reads[2].resolve({ scope: 'live', sessions: [{ id: 'wrong' }] }));
  assert.ok(document.querySelector('[role=alert]'));
  assert.equal(document.querySelectorAll('.session-board-card').length, 0);
  assert.deepEqual(h.opened, []);
});

test('a published connection change clears the old cards before a same-profile reply arrives', async t => {
  const h = await mount(t);
  await h.reply(0, 'source A');
  await h.click('[aria-label="打开原会话：source A"]');
  await React.act(async () => h.connectionId.set('source-b'));
  assert.equal(document.querySelectorAll('.session-board-card').length, 0);
  await h.reply(1, 'source A');
  assert.deepEqual(h.opened, []);
  await h.reply(2, 'source B');
  assert.ok(document.querySelector('[aria-label="打开原会话：source B"]'));
});

test('losing the gateway as the workspace closes prevents dispatch of native navigation', async t => {
  const h = await mount(t);
  await h.reply(0, 'before disconnect');
  h.duringClose(() => h.gateway.set('closed'));
  await h.click('[aria-label="打开原会话：before disconnect"]');
  await h.reply(1, 'before disconnect');
  assert.deepEqual(h.opened, []);
});

function sshDirectory() {
  const pages = [];
  return { pages, sdk: {
    request: () => assert.fail('SSH must never read from the ambient socket'),
    connections: async () => ['source-a', 'source-b'].map(id => ({ id, kind: 'ssh' })),
    profileRoutes: async () => ['source-a', 'source-b'].map(connectionId => ({
      connectionId, mode: 'remote', profile: 'default', targetProfile: 'default'
    })),
    listPersistedSessions(route, options) {
      assert.deepEqual(route, { connectionId: route.connectionId, mode: 'remote', profile: 'default', targetProfile: 'default' });
      assert.equal(options.profile, 'default');
      assert.ok([1, 500].includes(options.limit));
      return new Promise((resolve, reject) => pages.push({ id: route.connectionId, limit: options.limit, resolve, reject }));
    },
  } };
}

function storedPage(page, title, extra = {}) {
  return React.act(async () => page.resolve({ offset: 0, limit: 500, total: 1,
    sessions: [{ id: 'same', title, profile: 'default', connection_id: page.id, message_count: 2, hidden: 0, archived: false }],
    errors: [], storage: {}, ...extra }));
}

test('SSH stored history binds the page and delayed open to their owning connection', async t => {
  const { pages, sdk } = sshDirectory();
  const h = await mount(t, sdk);
  assert.equal(pages[0]?.id, 'source-a');
  await storedPage(pages[0], 'red');
  await h.click('[aria-label="打开原会话：red"]');
  await React.act(async () => h.connectionId.set('source-b'));
  assert.equal(pages[2]?.id, 'source-b');
  await storedPage(pages[2], 'blue');
  await storedPage(pages[1], 'red');
  assert.deepEqual(h.opened, []);
  assert.ok(document.querySelector('[aria-label="打开原会话：blue"]'));
  await h.click('[aria-label="打开原会话：blue"]');
  await storedPage(pages[3], 'blue');
  assert.deepEqual(h.opened, ['same']);
  assert.deepEqual(h.openOptions, [{ route: { connectionId: 'source-b', mode: 'remote', profile: 'default', targetProfile: 'default' }, intent: 'main', awaitHydration: true, forceResume: true, expectHistory: true }]);
});

test('SSH rejects foreign ownership, partial reads and hidden or archived cards', async t => {
  const { pages, sdk } = sshDirectory();
  const h = await mount(t, sdk);
  for (const extra of [
    { sessions: [{ id: 'same', title: 'foreign', profile: 'default', connection_id: 'source-b' }] },
    { sessions: [{ id: 'same', title: 'foreign', profile: 'work', connection_id: 'source-a' }] },
    { errors: [{ profile: 'default', error: 'read failed' }] },
    { storage: { default: 'corrupt' } },
  ]) {
    await storedPage(pages.at(-1), 'red', extra);
    assert.ok(document.querySelector('[role=alert]'));
    assert.equal(document.querySelectorAll('.session-board-card').length, 0);
    await h.click('.session-board-toolbar button');
  }
  await storedPage(pages.at(-1), '', { sessions: [
    { id: '1', connection_id: 'source-a', profile: 'default', hidden: 1 },
    { id: '2', connection_id: 'source-a', profile: 'default', archived: true },
  ], total: 2 });
  assert.equal(document.querySelector('[role=alert]'), null);
  assert.equal(document.querySelectorAll('.session-board-card').length, 0);
});

test('a refused SSH history read cannot fall back to a different gateway', async t => {
  const { sdk, pages } = sshDirectory();
  await mount(t, sdk);
  await React.act(async () => pages[0].reject(new Error('denied')));
  assert.ok(document.querySelector('[role=alert]'));
  assert.equal(document.querySelectorAll('.session-board-card').length, 0);
});

test('a failed source probe withdraws cards and invalidates a delayed identical-id open', async t => {
  const { pages, sdk } = sshDirectory();
  const h = await mount(t, sdk);
  let probe;
  const setTimeout = window.setTimeout.bind(window);
  window.setTimeout = (fn, ms, ...args) => {
    if (ms === 15000) { probe = fn; return 0; }
    return setTimeout(fn, ms, ...args);
  };
  await storedPage(pages[0], 'red');
  await h.click('[aria-label="打开原会话：red"]');
  await React.act(async () => { void probe(); });
  assert.equal(pages[2].limit, 1);
  await React.act(async () => pages[2].reject(new Error('source offline')));
  assert.equal(document.querySelectorAll('.session-board-card').length, 0);
  await storedPage(pages[1], 'red');
  assert.deepEqual(h.opened, []);
  assert.ok(document.querySelector('[role=alert]'));
  await h.click('.session-board-toolbar button');
  await storedPage(pages[3], 'restored');
  assert.ok(document.querySelector('[aria-label="打开原会话：restored"]'));
});

test('a missing registered source cannot pick up the ambient history', async t => {
  const h = await mount(t, { connections: async () => [] });
  assert.equal(h.reads.length, 0);
  assert.ok(document.querySelector('[role=alert]'));
});
