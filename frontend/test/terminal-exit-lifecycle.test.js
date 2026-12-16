import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppState } from '../src/state/app-state.js';
import { createTerminalController } from '../src/terminal/controller.js';
import { createPaneController } from '../src/panes/controller.js';
import { createSessionController } from '../src/sessions/controller.js';
import { createTermOptions, THEMES } from '../src/themes/catalog.js';
import { bytesToB64 } from '../src/utils.js';

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...names) { names.forEach((n) => this.values.add(n)); }
  remove(...names) { names.forEach((n) => this.values.delete(n)); }
  contains(name) { return this.values.has(name); }
  toggle(name, force) {
    const next = force === undefined ? !this.values.has(name) : Boolean(force);
    if (next) this.values.add(name);
    else this.values.delete(name);
    return next;
  }
  forEach(cb) { this.values.forEach(cb); }
}

function matchesSelector(node, selector) {
  for (const part of selector.split(',').map((s) => s.trim())) {
    if (matchesSingle(node, part)) return true;
  }
  return false;
}

function matchesSingle(node, selector) {
  if (!selector) return false;
  if (selector.includes(' ')) {
    const tokens = selector.trim().split(/\s+/);
    const tail = tokens[tokens.length - 1];
    if (!matchesSingle(node, tail)) return false;
    let cur = node.parentNode;
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      while (cur && !matchesSingle(cur, tokens[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  }
  const classMatches = [...selector.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  const attrMatches = [...selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
  const tagMatch = selector.match(/^([a-zA-Z][\w-]*)/);
  if (tagMatch && node.tagName !== tagMatch[1].toUpperCase()) return false;
  for (const cls of classMatches) {
    const classes = String(node.className || '').split(/\s+/).filter(Boolean);
    if (!node.classList.contains(cls) && !classes.includes(cls)) return false;
  }
  for (const [, attr, val] of attrMatches) {
    const actual = attr.startsWith('data-')
      ? node.dataset[attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
      : node.attributes.get(attr);
    if (val === undefined) {
      if (actual === undefined) return false;
    } else if (String(actual) !== val) {
      return false;
    }
  }
  return true;
}

class FakeNode {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.className = '';
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.attributes = new Map();
    this.style = {
      values: new Map(),
      setProperty: (k, v) => this.style.values.set(k, String(v)),
      getPropertyValue: (k) => this.style.values.get(k) || '',
    };
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.title = '';
    this.tabIndex = 0;
    this.removed = false;
    this.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 });
  }
  get innerHTML() { return this._innerHTML || ''; }
  set innerHTML(val) { this._innerHTML = String(val); this.children = []; }
  append(...nodes) { nodes.forEach((n) => this.appendChild(n)); }
  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
    }
    child.parentNode = this;
    child.removed = false;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    this.removed = true;
  }
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(fn);
  }
  removeEventListener(name, fn) {
    const list = this.listeners.get(name);
    if (!list) return;
    this.listeners.set(name, list.filter((item) => item !== fn));
  }
  dispatchEvent(event) {
    const list = [...(this.listeners.get(event.type) || [])];
    let last;
    for (const fn of list) last = fn(event);
    if (event.bubbles && !event.cancelBubble) this.parentNode?.dispatchEvent(event);
    return last;
  }
  click() {
    return this.dispatchEvent({
      type: 'click',
      bubbles: true,
      cancelBubble: false,
      stopPropagation() { this.cancelBubble = true; },
      preventDefault() {},
    });
  }
  focus() {}
  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class FakeTerminal {
  constructor() {
    this.cols = 120;
    this.rows = 32;
    this.writes = [];
    this.disposed = false;
    this.focused = 0;
  }
  loadAddon() {}
  open(host) { this.host = host; }
  resize(cols, rows) { this.cols = cols; this.rows = rows; }
  write(bytes) { this.writes.push(new TextDecoder().decode(bytes)); }
  onData(cb) { this.dataCb = cb; }
  onResize(cb) { this.resizeCb = cb; }
  attachCustomKeyEventHandler(cb) { this.keyCb = cb; }
  focus() { this.focused += 1; }
  dispose() { this.disposed = true; }
}

class FakeFitAddon {
  fit() {}
}

function encode(text) {
  return bytesToB64(new TextEncoder().encode(text));
}

function createHarness(options = {}) {
  const state = createAppState();
  const statuses = [];
  const calls = {
    startSession: [],
    startNew: [],
    startNewAgent: [],
    termKill: [],
    termWrite: [],
  };
  let nextNewSeq = 0;
  const documentRef = {
    documentElement: new FakeNode('html'),
    body: new FakeNode('body'),
    createElement: (tag) => new FakeNode(tag),
    addEventListener() {},
    removeEventListener() {},
  };
  const windowRef = {
    addEventListener() {},
    removeEventListener() {},
    prompt: () => null,
    confirm: () => true,
  };
  const el = (tag, className, text) => {
    const node = new FakeNode(tag);
    if (className) {
      node.className = className;
      className.split(/\s+/).filter(Boolean).forEach((c) => node.classList.add(c));
    }
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const terminalRoot = new FakeNode('div');
  const statusBar = new FakeNode('div');
  const listRoot = new FakeNode('div');
  const filterRoot = new FakeNode('div');
  const hiddenPanel = new FakeNode('div');
  const hiddenCount = new FakeNode('span');
  const hiddenButton = new FakeNode('button');
  const eyeButton = new FakeNode('button');
  const openedButton = new FakeNode('button');
  const storageData = new Map();
  const storageRef = {
    getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
    setItem: (k, v) => storageData.set(k, String(v)),
  };

  const backend = {
    ListAgentProviders: async () => [
      { id: 'claude', name: 'Claude', hasStatus: true, hasUsage: true, newSessionRestorable: true },
      { id: 'antigravity', name: 'Antigravity', hasStatus: true, hasUsage: true, newSessionRestorable: true },
    ],
    ListProjects: async () => options.projects || ['D:/work'],
    ListProjectFavorites: async () => [],
    ListSessionsForProviders: options.ListSessionsForProviders || (async () => ({
      sessions: options.history || [],
      succeededProviders: ['claude', 'antigravity'],
      warnings: [],
    })),
    ListHiddenSessions: async () => [],
    GetOpenSessions: async () => [],
    StartSession: async (id, dir) => {
      calls.startSession.push([id, dir]);
      if (options.StartSession) return options.StartSession(id, dir);
      return id;
    },
    StartNew: async (dir) => {
      calls.startNew.push(dir);
      if (options.StartNew) return options.StartNew(dir);
      return 'new-claude-' + (++nextNewSeq);
    },
    StartNewAgent: async (provider, dir) => {
      calls.startNewAgent.push([provider, dir]);
      if (options.StartNewAgent) return options.StartNewAgent(provider, dir);
      return `new-${provider}-${++nextNewSeq}`;
    },
    TermKill: async (token) => { calls.termKill.push(token); },
    TermWrite: (token, b64) => { calls.termWrite.push([token, b64]); },
    TermResize: () => {},
  };

  let sessionController;
  let paneController;
  const setStatus = (message, kind = '') => statuses.push({ message, kind });
  const agentController = {
    classifyAgent: () => 'idle',
    renderUnreadMarks() {},
    refreshAgents() {},
  };

  const terminalController = createTerminalController({
    state,
    backend,
    TerminalCtor: FakeTerminal,
    FitAddonCtor: FakeFitAddon,
    termOptions: createTermOptions(),
    themes: THEMES,
    setStatus,
    layoutManaged: true,
    hostFactory: () => new FakeNode('div'),
    appendHost: (host) => terminalRoot.appendChild(host),
    documentRef,
    requestFrame: (cb) => cb(),
    onReopen: (session) => sessionController.reopenSession(session),
    onExit: (token) => {
      sessionController.handleTerminalExit(token);
      paneController.handleTerminalExit(token);
      sessionController.refreshSessionVisibility();
    },
    onDispose: (token) => {
      paneController.removeSession(token);
      sessionController.refreshSessionVisibility();
    },
  });

  paneController = createPaneController({
    state,
    terminalController,
    terminalRoot,
    statusBar,
    documentRef,
    storageRef,
    el,
    setStatus,
    requestFrame: (cb) => cb(),
  });

  sessionController = createSessionController({
    state,
    backend,
    terminalController,
    paneController,
    agentController,
    listRoot,
    filterRoot,
    hiddenPanel,
    hiddenCount,
    hiddenButton,
    eyeButton,
    openedButton,
    documentRef,
    windowRef,
    el,
    setStatus,
  });

  return {
    state, statuses, calls, listRoot,
    terminalController, paneController, sessionController,
    async init() {
      await paneController.initialize();
      await sessionController.initialize();
    },
  };
}

test('reopen failure preserves last screen, pane, and retry button for formal, paired, and unpaired terminals, and retry succeeds', async () => {
  let failStartSession = true;
  let failStartNew = true;
  let newSeq = 0;
  let releaseConcurrent;
  let markConcurrentEntered;
  const concurrentEntered = new Promise((r) => { markConcurrentEntered = r; });
  const h = createHarness({
    history: [
      { id: 'antigravity:formal-1', provider: 'antigravity', dir: 'D:/work', name: 'Formal AG' },
      { id: 'antigravity:paired-1', provider: 'antigravity', dir: 'D:/work', name: 'Paired AG' },
    ],
    StartSession: async (id) => {
      if (failStartSession) {
        // Even if the backend emitted stray bytes before rejecting, the old screen must stay untouched.
        h.terminalController.handleData(id, encode('stale-launch-output\n'));
        throw new Error('cli unavailable');
      }
      return id;
    },
    StartNew: async () => new Promise((_, reject) => {
      releaseConcurrent = () => reject(new Error('cancelled'));
      markConcurrentEntered();
    }),
    StartNewAgent: async (provider) => {
      if (failStartNew) throw new Error('spawn failed');
      return `new-${provider}-${++newSeq}`;
    },
  });
  await h.init();

  // 1. Formal session: fail reopen -> last screen & pane preserved -> retry succeeds.
  failStartSession = false;
  assert.equal(await h.sessionController.openFromList({ id: 'antigravity:formal-1', provider: 'antigravity', dir: 'D:/work', name: 'Formal AG' }), true);
  const formal = h.state.terminals.get('antigravity:formal-1');
  h.terminalController.handleData('antigravity:formal-1', encode('FATAL_FORMAL_LINE\n'));
  h.terminalController.handleExit('antigravity:formal-1', { code: 42, hasCode: true });

  failStartSession = true;
  const formalReopen = formal.host.querySelector('.term-exit-reopen');
  assert.ok(formalReopen);
  await formalReopen.click();
  assert.equal(h.state.terminals.get('antigravity:formal-1'), formal, 'failed formal reopen must keep original terminal');
  assert.equal(formal.term.disposed, false);
  assert.deepEqual(formal.term.writes, ['FATAL_FORMAL_LINE\n'], 'old screen must not be polluted by failed reopen output');
  assert.equal(h.paneController.findPaneByToken('antigravity:formal-1')?.id, 'pane-0');
  assert.equal(formalReopen.disabled, false, 'reopen button must re-enable after failure');

  failStartSession = false;
  await formalReopen.click();
  const formalAfter = h.state.terminals.get('antigravity:formal-1');
  assert.notEqual(formalAfter, formal);
  assert.equal(formal.term.disposed, true);
  assert.equal(formalAfter.exited, false);
  assert.equal(h.paneController.findPaneByToken('antigravity:formal-1')?.id, 'pane-0');

  // 2. Paired temporary session: fail reopen -> last screen preserved -> retry succeeds.
  failStartNew = false;
  assert.equal(await h.sessionController.startNew('D:/work', 'antigravity'), true);
  const pairedToken = [...h.state.terminals.keys()].find((t) => t.startsWith('new-antigravity-'));
  const paired = h.state.terminals.get(pairedToken);
  h.state.newToReal.set(pairedToken, 'antigravity:paired-1');
  h.state.realToNew.set('antigravity:paired-1', pairedToken);
  h.terminalController.handleData(pairedToken, encode('FATAL_PAIRED_LINE\n'));
  h.terminalController.handleExit(pairedToken, { code: 42, hasCode: true });

  failStartSession = true;
  const pairedReopen = paired.host.querySelector('.term-exit-reopen');
  await pairedReopen.click();
  assert.equal(h.state.terminals.get(pairedToken), paired, 'failed paired reopen must keep original crash screen');
  assert.equal(paired.term.disposed, false);
  assert.equal(h.paneController.findPaneByToken(pairedToken)?.id, 'pane-0');
  assert.equal(pairedReopen.disabled, false);

  failStartSession = false;
  await pairedReopen.click();
  assert.equal(h.state.terminals.has(pairedToken), false);
  assert.equal(paired.term.disposed, true);
  assert.equal(h.state.terminals.get('antigravity:paired-1')?.exited, false);
  assert.equal(h.paneController.findPaneByToken('antigravity:paired-1')?.id, 'pane-0');

  // 3. Unpaired temporary session: fail relaunch -> returns false, preserves screen -> retry succeeds.
  failStartNew = false;
  assert.equal(await h.sessionController.startNew('D:/work', 'antigravity'), true);
  const tempToken = [...h.state.terminals.keys()].find((t) => t.startsWith('new-antigravity-'));
  const temp = h.state.terminals.get(tempToken);
  h.terminalController.handleData(tempToken, encode('FATAL_TEMP_LINE\n'));
  h.terminalController.handleExit(tempToken, { code: 42, hasCode: true });

  failStartNew = true;
  assert.equal(await h.sessionController.reopenSession(temp), false, 'failed unpaired relaunch must return false');
  assert.equal(h.state.terminals.get(tempToken), temp);
  assert.equal(temp.term.disposed, false);
  assert.equal(h.paneController.findPaneByToken(tempToken)?.id, 'pane-0');

  // Reopen while another startNew launch is in flight must also return false and preserve the screen.
  failStartNew = false;
  const concurrent = h.sessionController.startNew('D:/work', 'claude');
  await concurrentEntered;
  const tempReopen = temp.host.querySelector('.term-exit-reopen');
  await tempReopen.click();
  assert.equal(tempReopen.disabled, false, 'busy startNew must re-enable retry button');
  assert.equal(h.state.terminals.get(tempToken), temp);
  assert.equal(h.paneController.findPaneByToken(tempToken)?.id, 'pane-0');
  releaseConcurrent();
  assert.equal(await concurrent, false);

  await tempReopen.click();
  assert.equal(h.state.terminals.has(tempToken), false);
  assert.equal(temp.term.disposed, true);
  const relaunchedToken = `new-antigravity-${newSeq}`;
  const relaunched = h.state.terminals.get(relaunchedToken);
  assert.ok(relaunched && !relaunched.exited);
  assert.equal(h.paneController.findPaneByToken(relaunchedToken)?.id, 'pane-0');
});

test('review session abnormal exit never opens an ordinary blank session and restores confirmed childId', async () => {
  const h = createHarness();
  await h.init();

  // Case A: Review terminal crashes before any childId is confirmed.
  h.sessionController.openReviewSession({
    id: 'rev-1',
    runtimeToken: 'new-antigravity-rev-1',
    parentId: 'antigravity:parent-1',
    parentName: '原任务',
    dir: 'D:/work',
    provider: 'antigravity',
  });
  const rev1 = h.state.terminals.get('new-antigravity-rev-1');
  h.terminalController.handleData('new-antigravity-rev-1', encode('review crash log\n'));
  h.terminalController.handleExit('new-antigravity-rev-1', { code: 42, hasCode: true });

  assert.equal(rev1.exited, true);
  assert.equal(rev1.reopenNew, undefined);
  assert.equal(rev1.reviewRetryBlocked, true);
  assert.equal(rev1.host.querySelector('.term-exit-reopen'), null, 'unconfirmed review crash must not render ordinary relaunch button');
  assert.match(rev1.host.querySelector('.term-exit-message').textContent, /重新发起审核/);
  assert.equal(await h.sessionController.reopenSession(rev1), false);
  assert.deepEqual(h.calls.startNewAgent, [], 'must never call StartNewAgent for a crashed review session');

  // Case B: Review terminal already confirmed childId (even before history lists it).
  h.sessionController.openReviewSession({
    id: 'rev-2',
    runtimeToken: 'new-antigravity-rev-2',
    childId: 'antigravity:child-confirmed',
    parentId: 'antigravity:parent-1',
    parentName: '原任务',
    dir: 'D:/work',
    provider: 'antigravity',
  });
  const rev2 = h.state.terminals.get('new-antigravity-rev-2');
  h.terminalController.handleExit('new-antigravity-rev-2', { code: 42, hasCode: true });

  assert.equal(rev2.reopenId, 'antigravity:child-confirmed');
  const reopenBtn = rev2.host.querySelector('.term-exit-reopen');
  assert.ok(reopenBtn);
  assert.equal(reopenBtn.textContent, '重新打开');
  await reopenBtn.click();
  assert.deepEqual(h.calls.startSession, [['antigravity:child-confirmed', 'D:/work']]);
  assert.deepEqual(h.calls.startNewAgent, [], 'confirmed review reopen must use StartSession, not StartNewAgent');
});

test('background abnormal exit, pane switch, and layout shrink keep temp crashes reachable & closeable while disposing evicted formal crashes', async () => {
  const h = createHarness({
    history: [
      { id: 'antigravity:formal-bg', provider: 'antigravity', dir: 'D:/work', name: 'Formal BG' },
    ],
  });
  await h.init();

  // Start unpaired temp A, switch single pane to B, then crash A in background.
  assert.equal(await h.sessionController.startNew('D:/work', 'antigravity'), true);
  const tokenA = 'new-antigravity-1';
  const termA = h.state.terminals.get(tokenA);
  h.terminalController.handleData(tokenA, encode('CRASH_OUTPUT_A\n'));

  assert.equal(await h.sessionController.startNew('D:/work', 'antigravity'), true);
  const tokenB = 'new-antigravity-2';
  assert.equal(h.paneController.findPaneByToken(tokenA), null);
  assert.equal(h.paneController.findPaneByToken(tokenB)?.id, 'pane-0');

  h.terminalController.handleExit(tokenA, { code: 42, hasCode: true });
  assert.equal(h.state.terminals.get(tokenA), termA);
  assert.equal(termA.term.disposed, false);

  // Switch to 2-column layout: A must be pickable in pane selector AND present in sidebar with close control.
  h.paneController.setLayout('split-cols-2');
  const pane1Selector = h.paneController.view.paneSelector('pane-1');
  const allOptions = pane1Selector.querySelectorAll('option');
  const optionA = allOptions.find((opt) => opt.value === tokenA);
  assert.ok(optionA, 'background-crashed temp session must remain pickable in pane selector');
  assert.equal(optionA.disabled, false);

  const sidebarRowA = h.listRoot.querySelector(`[data-id="${tokenA}"]`);
  assert.ok(sidebarRowA, 'background-crashed temp session must stay visible in sidebar');
  const closeA = sidebarRowA.querySelector('.s-close');
  assert.ok(closeA && closeA.hidden === false, 'crashed temp sidebar row must expose close action');

  // Clicking sidebar row remounts A's preserved crash screen into a pane.
  sidebarRowA.click();
  assert.ok(h.paneController.findPaneByToken(tokenA));
  assert.deepEqual(termA.term.writes, ['CRASH_OUTPUT_A\n']);

  // Shrinking back to single pane focused on B keeps A reachable & closeable, and clicking close disposes A.
  h.paneController.focusPane('pane-0');
  h.paneController.setLayout('single');
  assert.equal(h.paneController.findPaneByToken(tokenA), null);
  h.sessionController.closeRealSession(tokenA);
  assert.equal(h.state.terminals.has(tokenA), false);
  assert.equal(termA.term.disposed, true);

  // Formal exited session replaced in pane or shrunk out of layout is disposed immediately (no hidden leak).
  assert.equal(await h.sessionController.openFromList({ id: 'antigravity:formal-bg', provider: 'antigravity', dir: 'D:/work', name: 'Formal BG' }), true);
  const formal = h.state.terminals.get('antigravity:formal-bg');
  h.terminalController.handleExit('antigravity:formal-bg', { code: 42, hasCode: true });
  assert.equal(h.state.terminals.get('antigravity:formal-bg'), formal);
  h.paneController.showSession(tokenB, { paneId: 'pane-0' });
  assert.equal(h.state.terminals.has('antigravity:formal-bg'), false, 'evicted formal exited terminal must be disposed');
  assert.equal(formal.term.disposed, true);
});

test('early exit events arriving before StartNewAgent or StartSession resolves are reconciled without zombie state', async () => {
  let resolveNewWithData;
  let resolveNewNoData;
  let resolveNewClean;
  let resolveFormal;
  let newStep = 0;

  const h = createHarness({
    history: [
      { id: 'antigravity:early-formal', provider: 'antigravity', dir: 'D:/work', name: 'Early Formal' },
    ],
    StartNewAgent: async () => {
      newStep += 1;
      if (newStep === 1) return new Promise((r) => { resolveNewWithData = r; });
      if (newStep === 2) return new Promise((r) => { resolveNewNoData = r; });
      return new Promise((r) => { resolveNewClean = r; });
    },
    StartSession: async () => new Promise((r) => { resolveFormal = r; }),
  });
  await h.init();

  // Case 1: New session emits data + abnormal exit BEFORE StartNewAgent resolves.
  const launch1 = h.sessionController.startNew('D:/work', 'antigravity');
  h.terminalController.handleData('new-antigravity-early-1', encode('early crash\n'));
  h.terminalController.handleExit('new-antigravity-early-1', { code: 42, hasCode: true });
  resolveNewWithData('new-antigravity-early-1');
  assert.equal(await launch1, true);

  const t1 = h.state.terminals.get('new-antigravity-early-1');
  assert.equal(t1?.exited, true);
  assert.equal(h.state.pendingNew.some((i) => i.token === 'new-antigravity-early-1'), false, 'already-exited token must not enter pendingNew');
  assert.ok(t1.host.querySelector('.term-exit-reopen'), 'banner must be refreshed with relaunch button once dir/provider arrive');
  assert.equal(h.paneController.findPaneByToken('new-antigravity-early-1')?.id, 'pane-0');
  assert.match(h.statuses.at(-1).message, /异常退出（退出码 42）/);

  // Case 2: New session emits abnormal exit with NO prior data BEFORE StartNewAgent resolves.
  const launch2 = h.sessionController.startNew('D:/work', 'antigravity');
  h.terminalController.handleExit('new-antigravity-early-2', { code: 1, hasCode: true });
  resolveNewNoData('new-antigravity-early-2');
  assert.equal(await launch2, true);

  const t2 = h.state.terminals.get('new-antigravity-early-2');
  assert.equal(t2?.exited, true, 'must not leave exited=false zombie when exit arrived before openTab');
  assert.ok(t2.host.querySelector('.term-exit-reopen'));
  assert.equal(h.state.pendingNew.some((i) => i.token === 'new-antigravity-early-2'), false);

  // Case 3: New session emits normal exit (code 0) with NO data BEFORE StartNewAgent resolves.
  const launch3 = h.sessionController.startNew('D:/work', 'antigravity');
  h.terminalController.handleExit('new-antigravity-early-3', { code: 0, hasCode: true });
  resolveNewClean('new-antigravity-early-3');
  assert.equal(await launch3, true);
  assert.equal(h.state.terminals.has('new-antigravity-early-3'), false);
  assert.equal(h.state.pendingNew.some((i) => i.token === 'new-antigravity-early-3'), false);

  // Case 4: Formal session emits data + abnormal exit BEFORE StartSession resolves -> mounted in pane with banner.
  const launch4 = h.sessionController.openFromList({ id: 'antigravity:early-formal', provider: 'antigravity', dir: 'D:/work', name: 'Early Formal' });
  h.terminalController.handleData('antigravity:early-formal', encode('formal instant crash\n'));
  h.terminalController.handleExit('antigravity:early-formal', { code: 0xC0000005, hasCode: true });
  resolveFormal('antigravity:early-formal');
  assert.equal(await launch4, true);

  const t4 = h.state.terminals.get('antigravity:early-formal');
  assert.equal(t4?.exited, true);
  assert.equal(h.paneController.findPaneByToken('antigravity:early-formal')?.id, 'pane-0', 'early-exited formal screen must still mount in pane');
  assert.deepEqual(t4.term.writes, ['formal instant crash\n']);
  assert.ok(t4.host.querySelector('.term-exit-reopen'));
});

test('abnormal exit shows red error indicator and stays visible when collapsed for formal, paired, and unpaired sessions, clearing on reopen', async () => {
  const h = createHarness({
    history: [
      { id: 'antigravity:formal-err', provider: 'antigravity', dir: 'D:/work', name: 'Formal Err' },
      { id: 'antigravity:paired-err', provider: 'antigravity', dir: 'D:/work', name: 'Paired Err' },
      { id: 'antigravity:normal-exit', provider: 'antigravity', dir: 'D:/work', name: 'Normal Exit' },
      { id: 'antigravity:manual-kill', provider: 'antigravity', dir: 'D:/work', name: 'Manual Kill' },
    ],
  });
  await h.init();
  // Fold project group to verify abnormal exits stay visible while normal/manual exits fold away.
  h.state.collapsedDirs.add('d:/work');

  const rowOf = (id) => h.listRoot.querySelectorAll('.session-item').find((r) => r.dataset.id === id);

  // 1. Formal history session exits abnormally (code 42), even with unread set -> red error exclamation, not folded.
  await h.sessionController.openFromList({ id: 'antigravity:formal-err', provider: 'antigravity', dir: 'D:/work', name: 'Formal Err' });
  h.state.unreadSessions.add('antigravity:formal-err');
  h.terminalController.handleExit('antigravity:formal-err', { code: 42, hasCode: true });
  let formalRow = rowOf('antigravity:formal-err');
  assert.equal(formalRow.classList.contains('fold-hidden'), false);
  assert.equal(formalRow.querySelector('.s-indicator').dataset.indicator, 'error');
  assert.equal(formalRow.querySelector('.s-indicator').hidden, false);
  assert.match(formalRow.title, /异常退出 · 42/);

  // Reopening formal session succeeds -> clears abnormal error indicator.
  h.state.unreadSessions.delete('antigravity:formal-err');
  await h.sessionController.reopenSession(h.state.terminals.get('antigravity:formal-err'));
  formalRow = rowOf('antigravity:formal-err');
  assert.equal(formalRow.querySelector('.s-indicator').dataset.indicator, 'none');
  assert.equal(formalRow.querySelector('.s-indicator').hidden, true);

  // 2. Paired temporary terminal exits abnormally (code 42) -> formal history row matches via reopenId.
  await h.sessionController.startNew('D:/work', 'antigravity');
  const pairedToken = [...h.state.terminals.keys()].find((k) => k.startsWith('new-antigravity-'));
  h.state.newToReal.set(pairedToken, 'antigravity:paired-err');
  h.state.realToNew.set('antigravity:paired-err', pairedToken);
  h.terminalController.handleExit(pairedToken, { code: 42, hasCode: true });
  let pairedRow = rowOf('antigravity:paired-err');
  assert.equal(pairedRow.classList.contains('fold-hidden'), false);
  assert.equal(pairedRow.querySelector('.s-indicator').dataset.indicator, 'error');
  assert.equal(pairedRow.querySelector('.s-indicator').hidden, false);
  assert.match(pairedRow.title, /异常退出 · 42/);

  // Reopening paired session clears the retained ghost error.
  await h.sessionController.openFromList({ id: 'antigravity:paired-err', provider: 'antigravity', dir: 'D:/work', name: 'Paired Err' });
  pairedRow = rowOf('antigravity:paired-err');
  assert.equal(pairedRow.querySelector('.s-indicator').dataset.indicator, 'none');

  // 3. Unpaired temporary terminal exits abnormally -> stays visible with error indicator.
  await h.sessionController.startNew('D:/work', 'antigravity');
  const unpairedToken = [...h.state.terminals.keys()].find((k) => k.startsWith('new-antigravity-') && k !== pairedToken);
  h.terminalController.handleExit(unpairedToken, { code: 7, hasCode: true });
  const unpairedRow = rowOf(unpairedToken);
  assert.equal(unpairedRow.classList.contains('fold-hidden'), false);
  assert.equal(unpairedRow.querySelector('.s-indicator').dataset.indicator, 'error');

  // 4. Normal exit (code 0) and manual close stay non-error and fold cleanly.
  await h.sessionController.openFromList({ id: 'antigravity:normal-exit', provider: 'antigravity', dir: 'D:/work', name: 'Normal Exit' });
  h.terminalController.handleExit('antigravity:normal-exit', { code: 0, hasCode: true });
  const normalRow = rowOf('antigravity:normal-exit');
  assert.equal(normalRow.querySelector('.s-indicator').dataset.indicator, 'none');
  assert.equal(normalRow.classList.contains('fold-hidden'), true);

  await h.sessionController.openFromList({ id: 'antigravity:manual-kill', provider: 'antigravity', dir: 'D:/work', name: 'Manual Kill' });
  h.sessionController.closeRealSession('antigravity:manual-kill');
  const killedRow = rowOf('antigravity:manual-kill');
  assert.equal(killedRow.querySelector('.s-indicator').dataset.indicator, 'none');
  assert.equal(killedRow.classList.contains('fold-hidden'), true);
});
