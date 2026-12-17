import test from 'node:test';
import assert from 'node:assert/strict';
import {createAgentController} from '../src/agents/controller.js';
import {createUsageController} from '../src/usage/controller.js';

import { createApplication } from '../src/app/bootstrap.js';

const REQUIRED_IDS = [
  'terminal', 'status-bar', 'status-message', 'project-bar', 'btn-add-project', 'session-list', 'hidden-panel', 'hidden-count', 'provider-filters',
  'btn-hidden', 'btn-eye', 'btn-settings', 'update-notice', 'settings-menu', 'settings-dialog',
  'settings-close', 'settings-nav', 'settings-tab-appearance',
  'settings-tab-terminal', 'settings-tab-notifications', 'settings-tab-update', 'settings-content',
  'settings-panel-appearance', 'settings-panel-terminal', 'settings-panel-notifications', 'settings-panel-update',
  'settings-version',
  'app', 'sidebar', 'sidebar-divider', 'workspace-toolbar', 'workspace-project',
  'workspace-directory', 'workspace-summary', 'btn-sidebar-toggle', 'account-quota',
  'window-controls', 'btn-window-minimize', 'btn-window-maximize', 'btn-window-close',
  'session-search', 'btn-opened-only', 'archive-overlay', 'archive-dialog', 'archive-search', 'btn-close-archive',
];

class FakeNode {
  constructor(id = '') {
    this.id = id;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.listeners = new Map();
    this.style = {};
    this.classList = {
      values: new Set(),
      add: (...names) => names.forEach((name) => this.classList.values.add(name)),
      remove: (...names) => names.forEach((name) => this.classList.values.delete(name)),
      toggle: (name, force) => {
        const next = force === undefined ? !this.classList.values.has(name) : force;
        if (next) this.classList.values.add(name);
        else this.classList.values.delete(name);
        return next;
      },
      forEach: (callback) => this.classList.values.forEach(callback),
    };
    this.className = '';
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.attributes = new Map();
  }
  append(...children) { children.forEach((child) => this.appendChild(child)); }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  replaceChildren(...children) { this.children = children; children.forEach((child) => { child.parentNode = this; }); }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  removeEventListener(name, callback) {
    if (this.listeners.get(name) === callback) this.listeners.delete(name);
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
}

function makeDocument(missing) {
  const elements = new Map(REQUIRED_IDS
    .filter((id) => id !== missing)
    .map((id) => [id, new FakeNode(id)]));
  const documentRef = {
    body: new FakeNode('body'),
    documentElement: new FakeNode('html'),
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: text }),
  };
  return { documentRef, elements };
}

function makeFixture(options = {}) {
  const { documentRef, elements } = makeDocument(options.missing);
  const windowListeners = new Map();
  const animationFrames = [];
  const windowRef = {
    addEventListener: (name, callback) => windowListeners.set(name, callback),
    removeEventListener: (name, callback) => {
      if (windowListeners.get(name) === callback) windowListeners.delete(name);
    },
    requestAnimationFrame: (callback) => {
      animationFrames.push(callback);
      return animationFrames.length;
    },
  };
  if (options.storageError) {
    Object.defineProperty(windowRef, 'localStorage', {
      get() { throw new Error('storage unavailable'); },
    });
  }

  const runtimeListeners = new Map();
  const eventsOff = [];
  const runtime = {
    EventsOn: (name, callback) => {
      runtimeListeners.set(name, callback);
      if (options.cancelEvents) {
        return () => runtimeListeners.delete(name);
      }
      return undefined;
    },
    EventsOff: (name) => {
      eventsOff.push(name);
      runtimeListeners.delete(name);
    },
    ClipboardSetText: async (text) => { calls.clipboardWrites.push(text); },
    ClipboardGetText: async () => {
      calls.clipboardReads += 1;
      return 'runtime clipboard';
    },
  };
  const calls = {
    factories: {}, starts: {}, stops: {}, initializes: {}, routed: [],
    resize: 0, cancels: 0, clipboardReads: 0, clipboardWrites: [], dailyStarts: 0, dailyStops: 0,
  };
  const makeController = (name, extra = {}) => {
    calls.starts[name] = 0;
    calls.stops[name] = 0;
    calls.initializes[name] = 0;
    return {
      start: () => { calls.starts[name] += 1; },
      stop: () => { calls.stops[name] += 1; },
      initialize: () => {
        calls.initializes[name] += 1;
        options.onInitialize?.(name, calls);
        if (options.rejectInitialize === name) return Promise.reject(new Error(name + ' failed'));
        return Promise.resolve();
      },
      ...extra,
    };
  };
  const factories = {
    agent: (deps) => {
      calls.factories.agent = deps;
      return makeController('agent', {
        applyAgents: (value) => calls.routed.push(['agents', value]),
        renderUnreadMarks: () => {},
        hasTaskbarAttention: () => options.hasTaskbarAttention?.(deps.state) ?? false,
        showToast: (value) => calls.routed.push(['toast', value]),
      });
    },
    terminal: (deps) => {
      calls.factories.terminal = deps;
      return makeController('terminal', {
        handleData: (...value) => calls.routed.push(['data', value]),
        handleExit: (...value) => calls.routed.push(['exit', value]),
        resizeActive: () => { calls.resize += 1; },
        resizeVisible: () => { calls.resize += 1; },
      });
    },
    session: (deps) => {
      calls.factories.session = deps;
      return makeController('session', {
        refreshFoldState: () => calls.routed.push(['fold']),
        syncActiveHighlight: () => calls.routed.push(['active']),
        handleTerminalExit: (...value) => calls.routed.push(['session-exit', value]),
        requestHistoryRefresh: async (ids) => { calls.routed.push(['history-refresh', ids]); },
      });
    },
    settings: (deps) => {
      calls.factories.settings = deps;
      return makeController('settings');
    },
    update: (deps) => {
      calls.factories.update = deps;
      return {
        start: () => { calls.dailyStarts += 1; },
        stop: () => { calls.dailyStops += 1; },
        handleState: (value) => calls.routed.push(['update-state', value]),
        handleProgress: (value) => calls.routed.push(['update-progress', value]),
      };
    },
    usage: (deps) => {
      calls.factories.usage = deps;
      return makeController('usage', {
        onActivate: (token) => calls.routed.push(['usage-activate', token]),
        refreshActive: () => calls.routed.push(['usage-refresh']),
        refreshVisible: (options) => calls.routed.push([
          'usage-visible',
          options,
          deps.getVisibleAssignments?.(),
        ]),
        refreshToken: (token, options) => calls.routed.push(['usage-token', token, options]),
        removeToken: (token) => calls.routed.push(['usage-remove', token]),
        observeUsageChanged: (events) => calls.routed.push(['usage-events', events]),
      });
    },
  };
  const backend = new Proxy({}, { get: (_, key) => key === 'LoadPreferences' ? (options.LoadPreferences || (async () => ({})))
    : key === 'SetPreference' ? options.SetPreference || (() => {})
    : key === 'SetTaskbarStatus' ? options.SetTaskbarStatus || (() => {})
    : key === 'GetCodexResetCredits' ? options.GetCodexResetCredits || (async () => ({ snapshot: options.GetAccountQuota ? await options.GetAccountQuota('codex', false) : { provider: 'codex', status: 'unsupported', windows: [] }, offerToken: '' }))
    : key === 'ConsumeCodexResetCredit' ? options.ConsumeCodexResetCredit || (() => {})
    : key === 'GetAccountQuota' ? options.GetAccountQuota || (() => {}) : () => {} });
  const app = createApplication({
    documentRef,
    windowRef,
    runtime,
    backend,
    TerminalCtor: class {},
    FitAddonCtor: class {},
    controllerFactories: {...factories, ...options.controllerFactories},
    onError: options.onError,
  });
  return {
    app,
    backend,
    calls,
    documentRef,
    elements,
    windowRef,
    windowListeners,
    runtimeListeners,
    eventsOff,
    animationFrames,
  };
}

test('bootstrap creates controllers around one shared state and wires callbacks', async () => {
  const fixture = makeFixture();
  assert.equal(Object.keys(fixture.calls.factories).length, 6);
  assert.equal(fixture.calls.factories.agent.state, fixture.app.state);
  assert.equal(fixture.calls.factories.session.state, fixture.app.state);
  assert.equal(fixture.calls.factories.usage.state, fixture.app.state);
  assert.deepEqual(fixture.app.state.projects, []);
  assert.equal(typeof fixture.calls.factories.usage.GetUsageSummary, 'function');
  assert.equal(fixture.calls.factories.update.noticeNode, fixture.elements.get('update-notice'));
  assert.equal(Array.isArray(fixture.calls.factories.usage.surfaces), true);
  assert.equal(typeof fixture.calls.factories.session.onPair, 'function');
  fixture.calls.factories.agent.setStatus('临时消息', 'ok');
  assert.equal(fixture.elements.get('status-message').textContent, '临时消息');
  fixture.calls.factories.agent.refreshFoldState();
  fixture.calls.factories.terminal.onActivate();
  await fixture.calls.factories.terminal.writeClipboard('复制内容');
  assert.equal(await fixture.calls.factories.terminal.readClipboard(), 'runtime clipboard');
  fixture.calls.factories.terminal.requestFrame(() => fixture.calls.routed.push(['frame']));
  fixture.animationFrames.shift()();
  fixture.calls.factories.update.showToast('hello');
  assert.deepEqual(fixture.calls.routed, [['fold'], ['usage-activate', null], ['active'], ['frame'], ['toast', 'hello']]);
  assert.deepEqual(fixture.calls.clipboardWrites, ['复制内容']);
  assert.equal(fixture.calls.clipboardReads, 1);
});

test('bootstrap passes project APIs and the top project add button to the session controller', () => {
  const fixture = makeFixture();
  const sessionDeps = fixture.calls.factories.session;

  assert.ok(fixture.elements.get('project-bar'));
  assert.equal(fixture.calls.factories.session.projectRoot, undefined);
  assert.equal(sessionDeps.addProjectButton, fixture.elements.get('btn-add-project'));
  for (const name of [
    'ListProjects', 'ChooseProjectDir', 'AddProject', 'DeleteProject', 'AdoptSession', 'OpenFolder',
    'ListProjectFavorites', 'SetProjectFavorite',
  ]) {
    assert.equal(typeof sessionDeps.backend[name], 'function', name);
  }
});

test('bootstrap refreshes visible usage after pane initialization and routes pairing/dispose', async () => {
  const fixture = makeFixture();
  fixture.app.state.panes[0].token = 'new-1';
  await fixture.app.start();

  assert.deepEqual(fixture.calls.routed.find(([name]) => name === 'usage-visible'), [
    'usage-visible',
    { force: false },
    [{ id: 'pane-0', token: 'new-1' }],
  ]);
  fixture.calls.factories.session.onPair({ token: 'new-1' });
  fixture.calls.factories.terminal.onDispose('new-1');
  assert.deepEqual(fixture.calls.routed.find(([name]) => name === 'usage-token'), [
    'usage-token', 'new-1', { force: true },
  ]);
  assert.deepEqual(fixture.calls.routed.slice(-2), [
    ['usage-visible', { force: false }, []],
    ['usage-remove', 'new-1'],
  ]);
});

test('start is idempotent and initializes session/settings once', async () => {
  const fixture = makeFixture();
  const first = fixture.app.start();
  const second = fixture.app.start();
  assert.equal(first, second);
  assert.equal(fixture.runtimeListeners.size, 11);
  assert.equal(fixture.windowListeners.size, 1);
  assert.deepEqual(fixture.calls.starts, { agent: 0, terminal: 0, session: 0, settings: 0, usage: 0 });
  await first;
  assert.deepEqual(fixture.calls.starts, { agent: 1, terminal: 0, session: 1, settings: 1, usage: 1 });
  assert.deepEqual(fixture.calls.initializes, { agent: 0, terminal: 0, session: 1, settings: 1, usage: 0 });
});

test('passes native restoration bindings through to the session controller', () => {
  const fixture = makeFixture();
  const backend = fixture.calls.factories.session.backend;
  for (const name of ['BeginSessionRestore', 'RestoreSession', 'EndSessionRestore']) {
    assert.equal(typeof backend[name], 'function', name);
  }
});

test('terminal becomes interactive after local setup while background restoration is pending', async () => {
  const fixture = makeFixture();
  let enteredRestore, finishRestore;
  const entered = new Promise(resolve => { enteredRestore = resolve; });
  const pending = new Promise(resolve => { finishRestore = resolve; });
  fixture.app.controllers.session.initialize = async () => { enteredRestore(); await pending; };
  let completed = false;
  const ready = fixture.app.start().then(() => { completed = true; });
  await entered;
  const interactive = !fixture.elements.get('terminal').inert;
  const stillRestoring = !completed;
  finishRestore();
  await ready;
  assert.equal(interactive, true, 'slow history must not disable the terminal workspace');
  assert.equal(stillRestoring, true, 'ready still tracks completion for lifecycle callers');
  fixture.app.stop();
});

test('runtime and resize events route to the matching controllers', async () => {
  const fixture = makeFixture();
  await fixture.app.start();
  fixture.runtimeListeners.get('agents:update')(['agent']);
  fixture.runtimeListeners.get('term:data')('token', 'b64');
  fixture.runtimeListeners.get('term:exit')('token');
  fixture.calls.factories.terminal.onExit('token');
  fixture.runtimeListeners.get('update:state')('下载中');
  fixture.runtimeListeners.get('update:progress')(42);
  fixture.windowListeners.get('resize')();
  assert.deepEqual(fixture.calls.routed, [
    ['usage-visible', { force: false }, []],
    ['agents', ['agent']], ['data', ['token', 'b64']], ['exit', ['token']],
    ['session-exit', ['token']],
    ['usage-visible', { force: false }, []],
    ['update-state', '下载中'], ['update-progress', 42],
  ]);
  assert.equal(fixture.calls.resize, 1);
});

test('backend history notifications refresh only their reported sources', async () => {
  const fixture = makeFixture();
  await fixture.app.start();
  const event = fixture.runtimeListeners.get('sessions:history-changed');
  assert.equal(typeof event, 'function');
  await event(['codex']);
  assert.deepEqual(fixture.calls.routed.at(-1), ['history-refresh', ['codex']]);
  fixture.app.stop();
  await event(['codex']);
  assert.deepEqual(fixture.calls.routed.filter(([type]) => type === 'history-refresh'), [['history-refresh', ['codex']]]);
});

test('independent usage event arrays route once and old lifecycle handlers stay inactive', async () => {
  const f = makeFixture();await f.app.start();
  const emit = f.runtimeListeners.get('usage:changed');assert.equal(typeof emit, 'function');
  const changes = [{provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:one'}];
  await emit(changes);assert.deepEqual(f.calls.routed.at(-1), ['usage-events', changes]);
  await emit({provider: 'codex'});assert.equal(f.calls.routed.filter(([name]) => name === 'usage-events').length, 1);
  f.app.stop();await emit(changes);await f.app.start();await emit(changes);
  assert.equal(f.calls.routed.filter(([name]) => name === 'usage-events').length, 1);
  await f.runtimeListeners.get('usage:changed')(changes);
  assert.equal(f.calls.routed.filter(([name]) => name === 'usage-events').length, 2);f.app.stop();
});

test('delivery object events route to both panels and reject stopped lifecycle handlers', async () => {
  const f = makeFixture();await f.app.start();const seen = [];
  f.app.controllers.reviewFeedback.observeDeliveryChanged = event => seen.push(['feedback', event]);
  f.app.controllers.fileInstruction.observeDeliveryChanged = event => seen.push(['file', event]);
  const emit = f.runtimeListeners.get('delivery:changed');assert.equal(typeof emit, 'function');
  const event = {kind: 'file_instruction', targetId: 'antigravity:parent', reviewId: 'review'};
  await emit(event);assert.deepEqual(seen, [['feedback', event], ['file', event]]);
  await emit([event]);assert.equal(seen.length, 2);f.app.stop();await emit(event);
  await f.app.start();await emit(event);assert.equal(seen.length, 2);
  await f.runtimeListeners.get('delivery:changed')(event);assert.equal(seen.length, 4);f.app.stop();
});

test('new report receipts refresh review state through the delivery bus, not agents:update', async () => {
  const f = makeFixture();await f.app.start();let reloads = 0;
  f.app.controllers.review.load = async () => {reloads++;};
  const emit = f.runtimeListeners.get('delivery:changed');
  const receipt = {kind: 'review_report', reviewId: 'review', reportId: 'report-one'};
  await emit({kind: 'review_feedback', reviewId: 'review'});
  await emit({kind: 'review_report', reviewId: 'review'});
  assert.equal(reloads, 0);
  await emit(receipt);await emit(receipt);
  assert.equal(reloads, 1);
  await emit({...receipt, reportId: 'report-two'});
  assert.equal(reloads, 2);
  f.app.stop();await emit({...receipt, reportId: 'retired'});
  assert.equal(reloads, 2);
});

test('stop is idempotent and uses returned event cancellation functions', async () => {
  const fixture = makeFixture({ cancelEvents: true });
  fixture.app.start();
  fixture.app.stop();
  fixture.app.stop();
  assert.deepEqual(fixture.calls.stops, { agent: 1, terminal: 0, session: 1, settings: 1, usage: 1 });
  assert.equal(fixture.windowListeners.size, 0);
  assert.equal(fixture.runtimeListeners.size, 0);
  assert.deepEqual(fixture.eventsOff, []);
  assert.equal(fixture.calls.dailyStarts, 0);
  assert.equal(fixture.calls.dailyStops, 1);
});

test('stop falls back to EventsOff when EventsOn returns no cancel function', () => {
  const fixture = makeFixture();
  fixture.app.start();
  fixture.app.stop();
  assert.deepEqual(fixture.eventsOff, [
    'dev:reload', 'dev:css-updated', 'update:progress', 'update:state', 'term:exit', 'term:data', 'sessions:history-changed', 'delivery:changed', 'usage:changed', 'quota:changed', 'agents:update',
  ]);
});

test('stop permits a clean second start and fresh initialization', async () => {
  const fixture = makeFixture();
  await fixture.app.start();
  fixture.app.stop();
  const ready = fixture.app.start();
  await ready;
  assert.deepEqual(fixture.calls.starts, { agent: 2, terminal: 0, session: 2, settings: 2, usage: 2 });
  assert.deepEqual(fixture.calls.initializes, { agent: 0, terminal: 0, session: 2, settings: 2, usage: 0 });
  assert.equal(fixture.runtimeListeners.size, 11);
});

test('initializer failure is contained while the other initializer still runs', async () => {
  const fixture = makeFixture({ rejectInitialize: 'session' });
  await assert.doesNotReject(fixture.app.start());
  assert.deepEqual(fixture.calls.initializes, { agent: 0, terminal: 0, session: 1, settings: 1, usage: 0 });
});

test('missing required DOM ids fail fast with the missing id', () => {
  for (const id of REQUIRED_IDS) {
    assert.throws(() => makeFixture({ missing: id }), new RegExp('#' + id));
  }
});

test('status messages are inserted as text, not HTML', async () => {
  const fixture = makeFixture({ rejectInitialize: 'session' });
  await fixture.app.start();
  const status = fixture.elements.get('status-message');
  assert.equal(status.innerHTML, '');
  assert.match(status.textContent, /初始化失败/);
});

test('storage access errors do not prevent settings construction', async () => {
  const fixture = makeFixture({ storageError: true });
  await assert.doesNotReject(fixture.app.start());
  assert.equal(fixture.calls.initializes.settings, 1);
});

test('loads JSON settings before restoring layout, themes and sessions', async () => {
  let finishLoad;
  const loading = new Promise((resolve) => { finishLoad = resolve; });
  const order = [];
  const fixture = makeFixture({ LoadPreferences: () => loading,
    onInitialize: (name, calls) => {
      order.push(name);
      assert.equal(calls.factories.settings.storage.getItem('ui-theme'), 'dark');
      assert.equal(calls.factories.terminal.storageRef.getItem('term-theme'), 'nord');
    },
  });
  const ready = fixture.app.start();
  assert.equal(fixture.calls.initializes.session, 0);
  assert.equal(fixture.calls.starts.settings, 0);
  finishLoad({ 'ui-theme': 'dark', 'term-theme': 'nord', 'terminal-layout-mode': 'grid-2x2' });
  await ready;
  assert.equal(fixture.app.state.layoutMode, 'grid-2x2');
  assert.deepEqual(order, ['settings', 'session']);
});

test('a stopped startup cannot initialize controllers after a later restart', async () => {
  let finishLoad;
  const fixture = makeFixture({ LoadPreferences: () => new Promise((resolve) => { finishLoad = resolve; }) });
  const first = fixture.app.start();
  fixture.app.stop();
  const second = fixture.app.start();
  finishLoad({});
  await Promise.all([first, second]);
  assert.equal(fixture.calls.starts.settings, 1);
  assert.equal(fixture.calls.initializes.settings, 1);
  assert.equal(fixture.calls.initializes.session, 1);
});

test('bootstrap quota follows actual terminal activation and clears on an empty focused pane', async () => {
  const queries = [];
  const f = makeFixture({ GetAccountQuota: async (provider) => {
    queries.push(provider); return { provider, status: 'available', windows: [] };
  } });
  await f.app.start();
  f.app.state.terminals.set('new-codex-1', { provider: 'codex' });
  f.app.state.terminals.set('claude-1', { provider: 'claude' });
  f.app.state.activeToken = 'new-codex-1';
  f.calls.factories.terminal.onActivate('new-codex-1');
  await Promise.resolve();
  assert.equal(f.elements.get('account-quota').children[0].children[0].textContent, 'Codex · 订阅额度');
  f.app.state.activeToken = 'claude-1';
  f.calls.factories.terminal.onActivate('claude-1');
  await Promise.resolve();
  assert.deepEqual(queries, ['codex', 'claude']);
  assert.equal(f.elements.get('account-quota').children[0].children[0].textContent, 'Claude · 订阅额度');
  f.app.state.activeToken = null;
  f.calls.factories.terminal.onActivate(null);
  assert.equal(f.elements.get('account-quota').hidden, false);
  assert.equal(f.elements.get('account-quota').children[0].children[0].textContent, '订阅额度 · 跟随会话');
  f.app.stop();
});

test('bootstrap keeps status updates separate from Antigravity quota revisions', async () => {
  const queries = [];
  const f = makeFixture({
    LoadPreferences: async () => ({ 'quota-source': 'antigravity' }),
    GetAccountQuota: async provider => {
      queries.push(provider);
      return { provider, status: 'available', windows: [] };
    },
  });
  try {
    await f.app.start();
    assert.deepEqual(queries, ['antigravity']);
    const emitAgents = f.runtimeListeners.get('agents:update');
    emitAgents([{ provider: 'antigravity' }]);
    assert.equal(queries.length, 1);
    const emitQuota = f.runtimeListeners.get('quota:changed');
    emitQuota({provider: 'antigravity', revision: 1});
    await Promise.resolve();
    assert.deepEqual(queries, ['antigravity', 'antigravity']);
    emitAgents([]);emitQuota({provider: 'antigravity', revision: 1});
    assert.equal(queries.length, 2);
    emitQuota({provider: 'antigravity', revision: 2});
    assert.equal(queries.length, 3);
  } finally {
    f.app.stop();
  }
});

test('independent quota events refresh without an agent update and reject old lifecycle handlers', async () => {
  const queries = [];
  const f = makeFixture({LoadPreferences: async () => ({'quota-source': 'antigravity'}),
    GetAccountQuota: async provider => {queries.push(provider);return {provider, status: 'available', windows: []};}});
  try {
    await f.app.start();
    const quotaEvent = f.runtimeListeners.get('quota:changed');
    const agentsEvent = f.runtimeListeners.get('agents:update');
    assert.equal(typeof quotaEvent, 'function');
    quotaEvent({provider: 'antigravity', revision: 1});await Promise.resolve();
    assert.deepEqual(queries, ['antigravity', 'antigravity']);
    assert.equal(f.calls.routed.filter(([type]) => type === 'agents').length, 0);
    quotaEvent({provider: 'antigravity', revision: 1});assert.equal(queries.length, 2);
    f.runtimeListeners.get('agents:update')([{provider: 'antigravity'}]);
    assert.equal(queries.length, 2, 'pure status must not carry a quota revision');
    f.app.stop();quotaEvent({provider: 'antigravity', revision: 2});assert.equal(queries.length, 2);
    await f.app.start();const afterRestart = queries.length;
    const statusCount = f.calls.routed.filter(([type]) => type === 'agents').length;
    agentsEvent([{provider: 'codex'}]);
    assert.equal(f.calls.routed.filter(([type]) => type === 'agents').length, statusCount, 'retired status listener must not apply');
    quotaEvent({provider: 'antigravity', revision: 99});assert.equal(queries.length, afterRestart);
    f.runtimeListeners.get('quota:changed')({provider: 'antigravity', revision: 1});
    assert.equal(queries.length, afterRestart + 1);
  } finally {f.app.stop();}
});

test('pairing acknowledges completed canonical identity only when its original runtime is currently viewed', async () => {
  const f = makeFixture();
  await f.app.start();
  const completion = f.app.controllers.completion;
  f.app.state.activeToken = 'new-claude-one';
  f.calls.factories.agent.onTaskCompleted('claude-id');
  assert.equal(completion.count(), 1);
  completion.activate('new-claude-one');
  assert.equal(completion.count(), 1);
  f.app.state.newToReal.set('new-claude-one', 'claude-id');
  f.app.state.realToNew.set('claude-id', 'new-claude-one');
  f.calls.factories.session.onPair({ token: 'new-claude-one' });
  assert.equal(completion.count(), 0);
  f.app.state.activeToken = 'other';
  f.calls.factories.agent.onTaskCompleted('claude-id');
  f.calls.factories.session.onPair({ token: 'new-claude-one' });
  assert.equal(completion.count(), 1);
  f.app.stop();
});

test('bootstrap sends waiting snapshots through the combined binding and resyncs terminal exits', async () => {
  let waiting = false;
  const writes = [];
  const f = makeFixture({ hasTaskbarAttention: () => waiting, SetTaskbarStatus: async (...args) => { writes.push(args); } });
  await f.app.start();
  assert.deepEqual(writes[0], [0, false, true]);
  waiting = true;
  f.calls.factories.agent.onUnreadChange();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(writes.at(-1).slice(0, 2), [0, true]);
  waiting = false;
  f.calls.factories.terminal.onExit('session');
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(writes.at(-1).slice(0, 2), [0, false]);
  f.app.stop();
});


test('quota popup selection is wired through application persistence and a fresh startup', async () => {
  const saved = {};
  const queries = [];
  const options = {
    LoadPreferences: async () => ({ ...saved }),
    SetPreference: async (key, value) => { saved[key] = value; },
    GetAccountQuota: async provider => { queries.push(provider); return { provider, status: 'available', windows: [] }; },
  };
  const first = makeFixture(options);
  try {
    await first.app.start();
    first.app.state.terminals.set('claude-1', { provider: 'claude' });
    first.app.state.activeToken = 'claude-1';
    first.calls.factories.terminal.onActivate('claude-1');
    const root = first.elements.get('account-quota');
    const [button, panel] = root.children;
    button.listeners.get('click')();
    const field = panel.children.find(node => node.className === 'quota-source-field');
    const select = field.children.find(node => node.className === 'quota-source-select');
    select.value = 'codex'; select.listeners.get('change')();
    assert.equal(panel.hidden, false, 'selection must keep the popup open');
    assert.equal(button.children[0].textContent, 'Codex · 订阅额度');
    first.app.state.activeToken = null;
    first.calls.factories.terminal.onActivate(null);
    assert.equal(root.hidden, false);
  } finally { first.app.stop(); }
  await first.app.flushPreferences();
  assert.equal(saved['quota-source'], 'codex');
  assert.deepEqual(queries, ['claude', 'codex']);
  const restarted = makeFixture(options);
  try {
    await restarted.app.start();
    const root = restarted.elements.get('account-quota');
    assert.equal(restarted.app.state.activeToken, null);
    assert.equal(root.hidden, false);
    assert.equal(root.children[0].children[0].textContent, 'Codex · 订阅额度');
    assert.equal(queries.at(-1), 'codex');
    const select = root.children[1].children.find(node => node.className === 'quota-source-field').children[1];
    assert.equal(select.value, 'codex');
    select.value = 'auto'; select.listeners.get('change')();
    assert.equal(root.hidden, false);
    assert.equal(root.children[0].children[0].textContent, '订阅额度 · 跟随会话');
  } finally { restarted.app.stop(); }
  await restarted.app.flushPreferences();
  assert.equal(saved['quota-source'], 'auto');
});


test('Codex reset card popup confirms once and applies the returned account quota', async () => {
 let uses = 0;
 const quota = { provider: 'codex', status: 'available', windows: [{ usedPercent: 90, windowMinutes: 300 }], resetCredits: { availableCount: 1, credits: [{ id: 'fixture-card', title: 'Fixture card', resetType: 'codexRateLimits', status: 'available', expiresAt: null }] } };
 const f = makeFixture({ LoadPreferences: async () => ({ 'quota-source': 'codex' }), GetAccountQuota: async () => quota,
  GetCodexResetCredits: async () => ({ snapshot: quota, offerToken: 'fixture-offer' }),
  ConsumeCodexResetCredit: async (token, id) => { assert.equal(token, 'fixture-offer'); assert.equal(id, 'fixture-card'); uses++;
   return { outcome: 'reset', message: 'fixture success', snapshot: { ...quota, windows: [{ usedPercent: 0, windowMinutes: 300 }], resetCredits: { availableCount: 0, credits: [] } } };
  },
 });
 const find = (node, name) => node.className === name ? node : node.children.map(child => find(child, name)).find(Boolean);
 try {
  await f.app.start();
  const root = f.elements.get('account-quota'); root.children[0].listeners.get('click')();
  await Promise.resolve(); await Promise.resolve();
  find(root, 'quota-credit-view').listeners.get('click')();
  await Promise.resolve(); await Promise.resolve();
  find(root, 'quota-credit-use').listeners.get('click')(); assert.equal(uses, 0);
  find(root, 'quota-credit-confirm').listeners.get('click')();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(uses, 1); assert.equal(find(root, 'quota-credit-count').textContent, '可用 0 张');
  assert.equal(find(root, 'quota-credit-use'), undefined);
 } finally { f.app.stop(); }
});


test('opening quota popup and changing sources never reads reset cards until View is clicked', async () => {
 let reads = 0;
 const f = makeFixture({ LoadPreferences: async () => ({ 'quota-source': 'codex' }),
  GetAccountQuota: async provider => ({ provider, status: 'available', windows: [] }),
  GetCodexResetCredits: async () => { reads++; return { snapshot: { provider: 'codex', status: 'available', windows: [], resetCredits: { availableCount: 0, credits: [] } }, offerToken: '' }; },
 });
 const find = (node, name) => node.className === name ? node : node.children.map(child => find(child, name)).find(Boolean);
 try {
  await f.app.start(); const root = f.elements.get('account-quota');
  root.children[0].listeners.get('click')(); await Promise.resolve(); await Promise.resolve();
  assert.equal(reads, 0);
  const select = find(root, 'quota-source-select');
  select.value = 'claude'; select.listeners.get('change')();
  select.value = 'codex'; select.listeners.get('change')();
  await Promise.resolve(); await Promise.resolve(); assert.equal(reads, 0);
  find(root, 'quota-credit-view').listeners.get('click')();
  await Promise.resolve(); await Promise.resolve(); assert.equal(reads, 1);
  await f.app.controllers.quota.refresh(true); assert.equal(reads, 1);
  root.children[0].listeners.get('click')(); root.children[0].listeners.get('click')();
  await Promise.resolve(); assert.equal(reads, 1);
 } finally { f.app.stop(); }
});


test('all retired Wails handlers stay inactive after stop and restart', async () => {
  const f = makeFixture();await f.app.start();const retired = new Map(f.runtimeListeners);
  const payloads = new Map([
    ['agents:update', [[]]], ['quota:changed', [{provider: 'codex', revision: 9}]],
    ['usage:changed', [[{provider: 'claude'}]]], ['delivery:changed', [{kind: 'file_instruction', targetId: 'one'}]],
    ['sessions:history-changed', [['claude']]], ['term:data', ['one', 'data']], ['term:exit', ['one']],
    ['update:state', ['late']], ['update:progress', [77]], ['dev:css-updated', [{file: 'main.css', updatedAt: 1}]], ['dev:reload', [{files: ['main.js'], updatedAt: 1}]],
  ]);
  f.app.stop();const stopped = f.calls.routed.length;
  for (const [name, handler] of retired) await handler(...payloads.get(name));
  assert.equal(f.calls.routed.length, stopped);
  await f.app.start();const restarted = f.calls.routed.length;
  for (const [name, handler] of retired) await handler(...payloads.get(name));
  assert.equal(f.calls.routed.length, restarted);
  await f.runtimeListeners.get('term:data')('fresh', 'data');
  assert.deepEqual(f.calls.routed.at(-1), ['data', ['fresh', 'data']]);f.app.stop();
});

test('delivery fanout isolates a synchronous exception and awaits the remaining panel', async () => {
  const errors = [], seen = [];const f = makeFixture({onError: error => errors.push(error.message)});await f.app.start();
  f.app.controllers.reviewFeedback.observeDeliveryChanged = () => {throw Error('feedback failed');};
  let finish;f.app.controllers.fileInstruction.observeDeliveryChanged = () => new Promise(resolve => {
    seen.push('file');finish = () => {seen.push('finished');resolve();};
  });
  let pending;
  assert.doesNotThrow(() => {pending = f.runtimeListeners.get('delivery:changed')({kind: 'file_instruction', targetId: 'one'});});
  assert.deepEqual(seen, ['file']);finish();await pending;
  assert.deepEqual(seen, ['file', 'finished']);assert.deepEqual(errors, ['feedback failed']);f.app.stop();
});

test('an old async domain error cannot report into the restarted application', async () => {
  const errors = [];const f = makeFixture({onError: error => errors.push(error.message)});await f.app.start();
  let rejectOld;f.app.controllers.usage.observeUsageChanged = () => new Promise((resolve, reject) => {rejectOld = reject;});
  const pending = f.runtimeListeners.get('usage:changed')([{provider: 'claude'}]);
  f.app.stop();await f.app.start();rejectOld(Error('old usage'));await pending;assert.deepEqual(errors, []);
  f.app.controllers.usage.observeUsageChanged = async () => {throw Error('current usage');};
  await f.runtimeListeners.get('usage:changed')([{provider: 'claude'}]);assert.deepEqual(errors, ['current usage']);f.app.stop();
});

test('AG usage delivered before status is read after confirmation and cleared on identity loss', async () => {
  const reads = [];
  const f = makeFixture({controllerFactories: {
    agent: deps => createAgentController({...deps, listRoot: null, documentRef: null,
      setIntervalFn: () => 1, clearIntervalFn() {}, setTimeoutFn: () => 1}),
    usage: deps => createUsageController({...deps, setIntervalFn: () => 1, clearIntervalFn() {},
      GetUsageSummary: id => {
        reads.push(id);
        return {provider: 'antigravity', session_found: true, session_total: {input_tokens: 50}};
      }}),
  }});
  const {state} = f.app;
  const provider = 'antigravity', sessionId = 'antigravity:01900000-0000-7000-8000-000000000001';
  const runtimeToken = 'new-antigravity-first';
  const event = {provider, runtimeToken, sessionId};
  state.agentProviders.set(provider, {hasUsage: true, usagePush: true});
  state.terminals.set(runtimeToken, {token: runtimeToken, provider, dir: 'C:/test'});
  state.panes[0].token = runtimeToken;
  await f.app.start();
  try {
    await f.runtimeListeners.get('usage:changed')([event]);
    assert.deepEqual(reads, []);
    const update = f.runtimeListeners.get('agents:update');
    update([{...event, identityConfirmed: true}]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [sessionId]);
    assert.equal(state.usageByToken.get(runtimeToken).summary.session_total.input_tokens, 50);
    update([{...event, identityConfirmed: false}]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.usageByToken.get(runtimeToken).summary, null);
    assert.equal(state.newToReal.has(runtimeToken), false);
  } finally {
    f.app.stop();
  }
});

test('identity pairing remains synchronous before agent state mapping and reuse refresh', async () => {
  const order = [];
  const f = makeFixture({controllerFactories: {agent: deps => createAgentController({...deps,
    listRoot: null, documentRef: null, setIntervalFn: () => 1, clearIntervalFn() {}, setTimeoutFn: () => 1})}});
  await f.app.start();
  f.app.controllers.session.handleAgentIdentities = list => {
    order.push('identity');assert.equal(f.app.state.runningAgents.has('codex:one'), false);
    f.app.state.newToReal.set(list[0].runtimeToken, list[0].sessionId);
    f.app.state.realToNew.set(list[0].sessionId, list[0].runtimeToken);
    f.calls.factories.session.onPair({token: list[0].runtimeToken});
  };
  f.app.controllers.review.refreshReuse = () => {order.push('reuse');assert.equal(f.app.state.newToReal.get('runtime'), 'codex:one');};
  f.runtimeListeners.get('agents:update')([{provider: 'codex', sessionId: 'codex:one', runtimeToken: 'runtime', state: 'working'}]);
  assert.deepEqual(order, ['identity', 'reuse']);assert.equal(f.app.state.runningAgents.has('codex:one'), true);
  assert.equal(f.app.state.runningAgents.has('runtime'), false);f.app.stop();
});

test('cold fanout is compatible before start and stop disables it without teardown broadcasts', async () => {
  const f = makeFixture();f.calls.factories.terminal.onActivate('cold');
  assert.ok(f.calls.routed.some(([name]) => name === 'usage-activate'));
  f.app.stop();const stopped = f.calls.routed.length;
  f.calls.factories.terminal.onActivate('ignored');f.calls.factories.terminal.onDispose('ignored');
  f.calls.factories.session.onPair({token: 'ignored'});f.calls.factories.agent.onUnreadChange();
  assert.equal(f.calls.routed.length, stopped);
  await f.app.start();f.calls.factories.terminal.onActivate('restarted');
  assert.equal(f.calls.routed.filter(([name, token]) => name === 'usage-activate' && token === 'restarted').length, 1);
  f.app.controllers.session.stop = () => f.calls.factories.terminal.onDispose('teardown');
  const beforeStop = f.calls.routed.length;f.app.stop();assert.equal(f.calls.routed.length, beforeStop);
});

test('a retired startup rejection does not report errors in the restarted workspace', async () => {
  const errors = [];
  const f = makeFixture({onError: error => errors.push(error.message)});
  let rejectOld, enterOld;
  const entered = new Promise(resolve => {enterOld = resolve;});
  let calls = 0;
  f.app.controllers.panes.initialize = () => {
    if (++calls === 1) return new Promise((_, reject) => {rejectOld = reject;enterOld();});
    return Promise.resolve();
  };
  const old = f.app.start();
  await entered;
  f.app.stop();
  await f.app.start();
  rejectOld(Error('retired initialization failed'));
  await old;
  assert.deepEqual(errors, []);
  f.app.stop();
});

test('workspace global shortcuts toggle sidebar, focus search, switch panes, open settings, and zoom terminal font', async () => {
  const docListeners = new Map();
  const f = makeFixture();
  f.documentRef.addEventListener = (name, fn) => {
    if (!docListeners.has(name)) docListeners.set(name, new Set());
    docListeners.get(name).add(fn);
  };
  f.documentRef.removeEventListener = (name, fn) => {
    docListeners.get(name)?.delete(fn);
    if (docListeners.get(name)?.size === 0) docListeners.delete(name);
  };
  let searchFocused = 0, settingsToggled = 0, sidebarToggled = 0, sidebarExpanded = 0;
  const focusedPanes = [];
  const appliedFontSizes = [];
  f.elements.get('session-search').focus = () => { searchFocused += 1; };
  f.app.controllers.workspace.toggleSidebar = () => { sidebarToggled += 1; };
  f.app.controllers.workspace.setSidebarCollapsed = (val) => { if (!val) sidebarExpanded += 1; };
  f.app.controllers.settings.toggle = () => { settingsToggled += 1; };
  f.app.controllers.panes.getVisiblePaneIds = () => ['pane-0', 'pane-1'];
  f.app.controllers.panes.focusPane = (id) => { focusedPanes.push(id); };
  f.app.controllers.terminal.getFontSize = () => 14;
  f.app.controllers.terminal.applyFontSize = (size) => { appliedFontSizes.push(size); return size; };

  await f.app.start();
  const dispatchKey = (key, extras = {}) => {
    const event = { key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault() { this.prevented = true; }, ...extras };
    for (const fn of docListeners.get('keydown') || []) fn(event);
    return event;
  };

  assert.equal(dispatchKey('B', { ctrlKey: true, shiftKey: true }).prevented, true);
  assert.equal(sidebarToggled, 1);
  assert.equal(dispatchKey('K', { ctrlKey: true, shiftKey: true }).prevented, true);
  assert.equal(sidebarExpanded, 1);
  assert.equal(searchFocused, 1);
  assert.equal(dispatchKey(',', { ctrlKey: true }).prevented, true);
  assert.equal(settingsToggled, 1);
  assert.equal(dispatchKey('2', { altKey: true }).prevented, true);
  assert.deepEqual(focusedPanes, ['pane-1']);
  assert.equal(dispatchKey('=', { ctrlKey: true }).prevented, true);
  assert.equal(dispatchKey('-', { ctrlKey: true }).prevented, true);
  assert.equal(dispatchKey('0', { ctrlKey: true }).prevented, true);
  assert.deepEqual(appliedFontSizes, [15, 13, 14]);

  // Shortcuts must pause while a modal marks the workspace inert.
  f.elements.get('app').inert = true;
  dispatchKey('B', { ctrlKey: true, shiftKey: true });
  assert.equal(sidebarToggled, 1);

  f.app.stop();
  assert.equal(docListeners.size, 0);
});

test('bootstrap wires terminal onShortcut, dismisses transient menus when modals open, and blocks toast switching during inert modals', async () => {
  const docListeners = new Map();
  const f = makeFixture();
  f.documentRef.addEventListener = (name, fn) => {
    if (!docListeners.has(name)) docListeners.set(name, new Set());
    docListeners.get(name).add(fn);
  };
  f.documentRef.removeEventListener = (name, fn) => {
    docListeners.get(name)?.delete(fn);
    if (docListeners.get(name)?.size === 0) docListeners.delete(name);
  };
  const dismissed = [];
  const focusedPanes = [];
  const shownSessions = [];
  f.app.controllers.session.dismissTransientMenus = () => dismissed.push('session');
  f.app.controllers.terminal.closePathMenu = () => dismissed.push('path');
  f.app.controllers.panes.view = { closeLayoutMenu: () => dismissed.push('layout') };
  f.app.controllers.panes.getVisiblePaneIds = () => ['pane-0', 'pane-1'];
  f.app.controllers.panes.focusPane = (id) => focusedPanes.push(id);
  f.app.controllers.panes.showSession = (token) => shownSessions.push(token);
  f.app.controllers.settings.toggle = () => dismissed.push('settings-toggle');
  f.app.controllers.settings.isOpen = () => false;

  await f.app.start();

  // F02: terminal controller receives onShortcut and intercepts Alt+2 before xterm.
  assert.equal(typeof f.calls.factories.terminal.onShortcut, 'function');
  const alt2 = { key: '2', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  assert.equal(f.calls.factories.terminal.onShortcut(alt2), true);
  assert.equal(alt2.prevented, true);
  assert.deepEqual(focusedPanes, ['pane-1']);

  // Alt+3 when only 2 panes are visible is ignored (does not switch pane).
  const alt3 = { key: '3', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() { this.prevented = true; } };
  assert.equal(f.calls.factories.terminal.onShortcut(alt3), false);
  assert.deepEqual(focusedPanes, ['pane-1']);

  // F01: Ctrl+, dismisses transient menus before toggling settings.
  const ctrlComma = { key: ',', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, preventDefault() { this.prevented = true; } };
  assert.equal(f.calls.factories.terminal.onShortcut(ctrlComma), true);
  assert.ok(dismissed.includes('session'));
  assert.ok(dismissed.includes('path'));
  assert.ok(dismissed.includes('layout'));
  assert.equal(dismissed.at(-1), 'settings-toggle');

  // F03: clicking a toast while a modal marks workspace inert must NOT switch active terminal.
  f.app.state.terminals.set('sess-1', { exited: false });
  f.elements.get('app').inert = true;
  f.calls.factories.agent.onToastSelect('sess-1');
  assert.deepEqual(shownSessions, []);

  // Once the modal closes, toast selection jumps to the session normally.
  f.elements.get('app').inert = false;
  f.calls.factories.agent.onToastSelect('sess-1');
  assert.deepEqual(shownSessions, ['sess-1']);

  f.app.stop();
});

test('bootstrap forwards term:exit detail payload and wires terminal onReopen to sessionController.reopenSession', async () => {
  const f = makeFixture();
  const reopened = [];
  f.app.controllers.session.reopenSession = (session) => { reopened.push(session); return true; };
  await f.app.start();

  const detail = { code: 0xC0000005, hasCode: true };
  f.runtimeListeners.get('term:exit')('antigravity:b22', detail);
  assert.deepEqual(f.calls.routed.at(-1), ['exit', ['antigravity:b22', detail]]);

  const sample = { token: 'antigravity:b22', reopenId: 'antigravity:b22' };
  assert.equal(f.calls.factories.terminal.onReopen(sample), true);
  assert.deepEqual(reopened, [sample]);

  f.app.stop();
});

test('bootstrap wires Alt+X and Ctrl+Shift+P to command palette, intercepts xterm, and respects inert modals', async () => {
  const docListeners = new Map();
  const f = makeFixture();
  f.documentRef.addEventListener = (name, fn) => {
    if (!docListeners.has(name)) docListeners.set(name, new Set());
    docListeners.get(name).add(fn);
  };
  f.documentRef.removeEventListener = (name, fn) => {
    docListeners.get(name)?.delete(fn);
    if (docListeners.get(name)?.size === 0) docListeners.delete(name);
  };
  const dismissed = [];
  f.app.controllers.session.dismissTransientMenus = () => dismissed.push('session');
  await f.app.start();

  // Alt+X through terminal onShortcut opens command palette and prevents PTY leak.
  const altX = {
    key: 'x',
    code: 'KeyX',
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  assert.equal(f.calls.factories.terminal.onShortcut(altX), true);
  assert.equal(altX.prevented, true);
  assert.equal(altX.stopped, true);
  assert.equal(f.app.controllers.commandPalette.isOpen(), true);
  assert.equal(f.elements.get('app').inert, true);
  assert.ok(dismissed.includes('session'));

  // Key repeat is swallowed without closing the palette.
  const repeatAltX = { ...altX, repeat: true, prevented: false, stopped: false };
  assert.equal(f.calls.factories.terminal.onShortcut(repeatAltX), true);
  assert.equal(repeatAltX.prevented, true);
  assert.equal(f.app.controllers.commandPalette.isOpen(), true);

  // Pressing Alt+X again via document keydown toggles the palette closed.
  const closeEvt = {
    key: 'x',
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  for (const fn of [...(docListeners.get('keydown') || [])]) fn(closeEvt);
  assert.equal(closeEvt.prevented, true);
  assert.equal(f.app.controllers.commandPalette.isOpen(), false);
  assert.equal(f.elements.get('app').inert, false);

  // Ctrl+Shift+P opens the palette as an alias.
  const ctrlShiftP = {
    key: 'P',
    code: 'KeyP',
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  assert.equal(f.calls.factories.terminal.onShortcut(ctrlShiftP), true);
  assert.equal(f.app.controllers.commandPalette.isOpen(), true);
  f.app.controllers.commandPalette.close();
  assert.equal(f.app.controllers.commandPalette.isOpen(), false);

  // Another inert modal blocks opening the command palette.
  f.elements.get('app').inert = true;
  const blocked = { ...altX, prevented: false, stopped: false };
  assert.equal(f.calls.factories.terminal.onShortcut(blocked), false);
  assert.equal(f.app.controllers.commandPalette.isOpen(), false);

  f.app.stop();
  assert.equal(docListeners.size, 0);
});

test('bootstrap subscribes to dev:css-updated, hot-swaps stylesheet, resizes workspace, and cleans up on stop', async () => {
  const f = makeFixture();
  const head = new FakeNode('head');
  head.removeChild = (child) => {
    const idx = head.children.indexOf(child);
    if (idx >= 0) {
      head.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  };
  head.insertBefore = (child, ref) => {
    child.parentNode = head;
    const idx = ref ? head.children.indexOf(ref) : -1;
    if (idx >= 0) head.children.splice(idx, 0, child);
    else head.children.push(child);
    return child;
  };
  const initialLink = new FakeNode('link');
  initialLink.setAttribute('rel', 'stylesheet');
  initialLink.setAttribute('href', 'main.css');
  head.appendChild(initialLink);
  f.documentRef.head = head;

  await f.app.start();
  const listener = f.runtimeListeners.get('dev:css-updated');
  assert.equal(typeof listener, 'function');

  listener({ file: 'main.css', updatedAt: 1700000001234 });
  assert.equal(head.children.length, 2);
  const nextLink = head.children[1];
  assert.equal(nextLink.getAttribute('href'), 'main.css?t=1700000001234-1');

  const resizeBefore = f.calls.resize;
  nextLink.listeners.get('load')();
  assert.deepEqual(head.children, [nextLink]);
  assert.equal(f.calls.resize, resizeBefore + 1);

  // Starting an in-flight CSS swap and stopping the app must remove the pending link and unsubscribe.
  listener({ file: 'main.css', updatedAt: 1700000005678 });
  assert.equal(head.children.length, 2);
  f.app.stop();
  assert.deepEqual(head.children, [nextLink]);
  assert.equal(f.runtimeListeners.has('dev:css-updated'), false);
});

test('bootstrap handles dev:reload by flushing preferences, deduplicating triggers, and aborting if stopped mid-flush', async () => {
  let releaseFlush = null;
  const f = makeFixture({
    SetPreference: () => new Promise((resolve) => { releaseFlush = resolve; }),
  });
  let reloadCalls = 0;
  f.windowRef.location = { reload: () => { reloadCalls += 1; } };

  await f.app.start();
  // Trigger a pending preference write so flushPreferences awaits it.
  f.calls.factories.settings.storage.setItem('ui-theme', 'light');
  await Promise.resolve();
  const reloadListener = f.runtimeListeners.get('dev:reload');
  assert.equal(typeof reloadListener, 'function');

  // Rapid duplicate dev:reload events must trigger only one location.reload after flush completes.
  reloadListener({ files: ['main.js'], updatedAt: 1 });
  reloadListener({ files: ['index.html'], updatedAt: 2 });
  assert.equal(reloadCalls, 0);
  releaseFlush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(reloadCalls, 1);

  f.app.stop();
  assert.equal(f.runtimeListeners.has('dev:reload'), false);

  // Stopping the app while flush is in-flight must abort location.reload.
  releaseFlush = null;
  await f.app.start();
  f.calls.factories.settings.storage.setItem('ui-theme', 'dark');
  await Promise.resolve();
  f.runtimeListeners.get('dev:reload')({ files: ['main.js'], updatedAt: 3 });
  f.app.stop();
  releaseFlush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(reloadCalls, 1);
});
