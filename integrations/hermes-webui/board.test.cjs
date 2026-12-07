const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const { JSDOM } = require('jsdom');

let directory, bundle;
before(() => {
  directory = mkdtempSync(join(tmpdir(), 'newma-hermes-test-'));
  execFileSync('npm', ['run', 'hermes:build', '--', '--outDir', directory], {
    cwd: resolve(__dirname, '../../modules/workflow-center'), stdio: 'pipe',
  });
  bundle = readFileSync(join(directory, 'board.js'), 'utf8');
});
after(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(check());
}

function mount(t) {
  const dom = new JSDOM('<div id="panelChat"><div class="panel-head-actions"></div></div><button id="profileChip"></button>', {
    url: 'https://hermes.example/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const w = dom.window, doc = w.document, reads = [], opens = [];
  w.HTMLDialogElement.prototype.showModal = function() { this.open = true; };
  w.HTMLDialogElement.prototype.close = function() { this.open = false; };
  Object.assign(w, { S: { activeProfile: 'blue' }, _profileSwitchGeneration: 0,
    _profileSwitchListEmbargo: false, _profileSwitchInFlight: 0,
    _profileMatchesActiveProfile: (name, active) => name === active,
    api: async path => {
      reads.push(path);
      return { active_profile: w.S.activeProfile, all_profiles: false, projects: [],
        sessions: [{ session_id: 'same', title: w.S.activeProfile, is_streaming: false }] };
    },
    loadSession: async (id, options) => {
      opens.push({ id, options }); w.S.session = { session_id: id, profile: w.S.activeProfile };
    },
  });
  w.eval(bundle);
  doc.dispatchEvent(new w.Event('DOMContentLoaded'));
  return { w, doc, reads, opens, menu: () => doc.querySelector('#newma-hermes-open').click(),
    card: () => doc.querySelector('.session-board-card-open'), board: () => doc.querySelector('dialog') };
}

test('the host menu reads on click, rechecks the card, and opens the exact native session', async t => {
  const h = mount(t);
  assert.equal(h.reads.length, 0);
  h.menu(); await waitFor(h.card);
  assert.equal(h.doc.querySelectorAll('.session-board-lane').length, 5);
  h.card().click(); await waitFor(() => !h.board());
  assert.deepEqual(h.reads, Array(2).fill(['/api/sessions?sidebar_source=webui&exclude_hidden=1', '/api/projects']).flat());
  assert.equal(h.opens[0].id, 'same');
  assert.deepEqual({ ...h.opens[0].options }, { skipProfileResolve: true, skipLineageResolve: true, skipContinuationResolve: true });
});

test('aggregate reads withdraw visible cards before native navigation', async t => {
  const h = mount(t);
  h.menu(); await waitFor(h.card);
  const read = h.w.api;
  h.w.api = async path => ({ ...await read(path), all_profiles: true });
  h.card().click(); await waitFor(() => h.doc.querySelector('[role=alert]'));
  assert.equal(h.card(), null);
  assert.equal(h.opens.length, 0);
});

test('a late open cannot replace the same ID in a newly opened profile', async t => {
  const h = mount(t);
  h.menu(); await waitFor(h.card);
  let release;
  const read = h.w.api;
  h.w.api = async path => {
    const result = await read(path);
    if (path.startsWith('/api/sessions?')) await new Promise(resolve => { release = resolve; });
    return result;
  };
  h.card().click(); await waitFor(() => release);
  h.w._profileSwitchInFlight++;
  h.w._profileSwitchGeneration++;
  h.doc.querySelector('#profileChip').disabled = true;
  await waitFor(() => !h.board());
  h.w.S.activeProfile = 'red'; h.w._profileSwitchInFlight--; h.w.api = read;
  h.menu(); await waitFor(h.card);
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(h.card().getAttribute('aria-label'), '打开原会话：red');
  assert.equal(h.opens.length, 0);
});
