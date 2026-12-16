import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommandPalette, matchCommands } from '../src/ui/command-palette.js';
import { buildWorkspaceCommands } from '../src/app/commands.js';
import { createSessionController } from '../src/sessions/controller.js';
import { createTerminalController } from '../src/terminal/controller.js';
import { createWorkspaceController } from '../src/workspace/controller.js';
import { createAppState } from '../src/state/app-state.js';

function makeDomFixture() {
  const docListeners = new Map();
  const documentRef = {
    activeElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
      if (docListeners.get(type)?.size === 0) docListeners.delete(type);
    },
    dispatch(type, values = {}) {
      const event = {
        target: this,
        prevented: false,
        stopped: false,
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
        ...values,
      };
      for (const fn of [...(docListeners.get(type) || [])]) fn(event);
      return event;
    },
    listenerCount(type) {
      return docListeners.get(type)?.size || 0;
    },
  };

  function makeNode(tag, className = '', textContent = '') {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set(String(className || '').split(/\s+/).filter(Boolean));
    const node = {
      tag,
      id: '',
      className,
      textContent,
      value: '',
      hidden: false,
      disabled: false,
      tabIndex: 0,
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      scrolled: 0,
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (name) => classes.has(name),
        toggle: (name, force) => {
          const next = force === undefined ? !classes.has(name) : Boolean(force);
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
      },
      append(...nodes) { nodes.forEach((child) => this.appendChild(child)); },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      },
      set innerHTML(_v) { this.children = []; },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.get(name); },
      removeAttribute(name) { attrs.delete(name); },
      focus() { documentRef.activeElement = this; },
      select() {},
      scrollIntoView() { this.scrolled += 1; },
      contains(target) { return target === this || this.children.some((c) => c.contains?.(target)); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatch(type, values = {}) {
        const event = {
          target: this,
          prevented: false,
          stopped: false,
          preventDefault() { this.prevented = true; },
          stopPropagation() { this.stopped = true; },
          ...values,
        };
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
        return event;
      },
      querySelectorAll(selector) {
        const all = this.children.flatMap((c) => [c, ...c.querySelectorAll('*')]);
        return all.filter((item) => selector.split(',').some((part) => {
          const s = part.trim();
          return s === '*'
            || s === item.tag
            || (s.startsWith('#') && item.id === s.slice(1))
            || (s.startsWith('.') && item.classList.contains(s.slice(1)));
        }));
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    };
    return node;
  }

  documentRef.body = makeNode('body');
  documentRef.createElement = (tag) => makeNode(tag);
  const workspaceRoot = { inert: false };
  const terminalFocus = makeNode('textarea', 'xterm-helper-textarea');
  terminalFocus.focus();

  return { documentRef, el: makeNode, workspaceRoot, terminalFocus };
}

test('matchCommands ranks exact, prefix, keyword, multi-token, subsequence and MRU ordering', () => {
  const commands = [
    { id: 'session.review', group: '当前会话', title: '发起审核…', english: 'Start Review', detail: '默认: Codex · gpt-5.4', keywords: ['review', 'audit', 'sh'] },
    { id: 'session.rename', group: '当前会话', title: '重命名当前会话…', english: 'Rename Session', keywords: ['rename'] },
    { id: 'view.toggle-sidebar', group: '视图', title: '收起侧栏', english: 'Hide Sidebar', keywords: ['sidebar', 'toggle'] },
    { id: 'ui.toggle-theme', group: '界面', title: '切换为浅色主题', english: 'Light Theme', keywords: ['theme', 'light'] },
    { id: 'layout.split-cols-2', group: '分屏布局', title: '切换为左右双分屏', english: 'Split Columns', keywords: ['layout', 'split', 'cols'] },
    null,
    { id: '', title: 'ignored' },
  ];

  // Empty query respects MRU first, then original order.
  const empty = matchCommands(commands, '', ['ui.toggle-theme', 'session.rename']);
  assert.deepEqual(
    empty.map((c) => c.id),
    ['ui.toggle-theme', 'session.rename', 'session.review', 'view.toggle-sidebar', 'layout.split-cols-2'],
  );

  // Chinese substring & multi-token AND match across title + detail.
  assert.deepEqual(matchCommands(commands, '审核 codex').map((c) => c.id), ['session.review']);
  assert.deepEqual(matchCommands(commands, '分屏 左右').map((c) => c.id), ['layout.split-cols-2']);

  // Visible English label match.
  assert.equal(matchCommands(commands, 'hide sidebar')[0].id, 'view.toggle-sidebar');
  assert.equal(matchCommands(commands, 'split columns')[0].id, 'layout.split-cols-2');

  // Keyword match.
  assert.equal(matchCommands(commands, 'theme')[0].id, 'ui.toggle-theme');

  // Ordered subsequence fuzzy match.
  assert.equal(matchCommands(commands, 'rvw')[0].id, 'session.review');
  assert.equal(matchCommands(commands, 'sb')[0].id, 'view.toggle-sidebar');

  // Non-matching query returns empty.
  assert.deepEqual(matchCommands(commands, '不存在的命令xyz'), []);
});

test('createCommandPalette supports Emacs navigation, IME safety, focus restoration and MRU promotion', async () => {
  const f = makeDomFixture();
  const executed = [];
  const statuses = [];
  let focusDuringRun = null;
  let inertDuringRun = null;

  const commands = [
    { id: 'cmd.first', group: '当前会话', title: '发起审核…', english: 'Start Review', keywords: ['review'], run: () => {
      focusDuringRun = f.documentRef.activeElement;
      inertDuringRun = f.workspaceRoot.inert;
      executed.push('first');
    } },
    { id: 'cmd.second', group: '视图', title: '收起侧栏', english: 'Hide Sidebar', keywords: ['sidebar'], run: () => { executed.push('second'); } },
    { id: 'cmd.third', group: '界面', title: '切换深浅主题', english: 'Toggle Theme', keywords: ['theme'], run: () => { executed.push('third'); } },
  ];

  const palette = createCommandPalette({
    documentRef: f.documentRef,
    el: f.el,
    workspaceRoot: f.workspaceRoot,
    getCommands: () => commands,
    setStatus: (msg, level) => statuses.push([msg, level]),
  });

  assert.equal(palette.isOpen(), false);
  palette.open();
  assert.equal(palette.isOpen(), true);
  assert.equal(f.workspaceRoot.inert, true);

  const input = f.documentRef.body.querySelector('#command-palette-input');
  const rows = () => f.documentRef.body.querySelectorAll('.command-palette-item');
  assert.equal(f.documentRef.activeElement, input);
  assert.equal(rows().length, 3);
  assert.equal(rows()[0].getAttribute('aria-selected'), 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), 'command-palette-opt-0');
  const firstHeadChildren = rows()[0].querySelector('.command-palette-item-head').children;
  assert.deepEqual(
    firstHeadChildren.map((n) => [n.className, n.textContent]),
    [
      ['command-palette-group', '当前会话'],
      ['command-palette-title', '发起审核…'],
      ['command-palette-english', 'Start Review'],
    ],
  );

  // Ctrl+N moves down, Ctrl+P wraps back up.
  input.dispatch('keydown', { key: 'n', ctrlKey: true });
  assert.equal(rows()[1].getAttribute('aria-selected'), 'true');
  assert.equal(rows()[1].scrolled, 1);

  input.dispatch('keydown', { key: 'p', ctrlKey: true });
  assert.equal(rows()[0].getAttribute('aria-selected'), 'true');
  input.dispatch('keydown', { key: 'p', ctrlKey: true });
  assert.equal(rows()[2].getAttribute('aria-selected'), 'true');

  // Home/End work when query is empty.
  input.dispatch('keydown', { key: 'Home' });
  assert.equal(rows()[0].getAttribute('aria-selected'), 'true');
  input.dispatch('keydown', { key: 'End' });
  assert.equal(rows()[2].getAttribute('aria-selected'), 'true');

  // IME composition Enter, ArrowDown/Up, and PageDown must be ignored so IME can navigate candidates.
  const beforeIme = input.getAttribute('aria-activedescendant');
  for (const imeEvent of [
    { key: 'Enter', isComposing: true },
    { key: 'Enter', keyCode: 229 },
    { key: 'ArrowDown', isComposing: true },
    { key: 'ArrowDown', keyCode: 229 },
    { key: 'ArrowUp', isComposing: true },
    { key: 'PageDown', keyCode: 229 },
  ]) {
    const evt = input.dispatch('keydown', imeEvent);
    assert.equal(evt.prevented, false);
  }
  assert.equal(input.getAttribute('aria-activedescendant'), beforeIme);
  assert.deepEqual(executed, []);
  assert.equal(palette.isOpen(), true);

  // Ctrl+G aborts palette and restores original terminal focus.
  const abortEvt = input.dispatch('keydown', { key: 'g', ctrlKey: true });
  assert.equal(abortEvt.prevented, true);
  assert.equal(palette.isOpen(), false);
  assert.equal(f.workspaceRoot.inert, false);
  assert.equal(f.documentRef.activeElement, f.terminalFocus);

  // Reopen, filter, and execute via Enter: original focus & inert must be restored BEFORE run() executes.
  palette.open();
  input.value = 'review';
  input.dispatch('input');
  assert.equal(rows().length, 1);
  // With non-empty query, Home/End should not be hijacked by the list.
  const homeWithText = input.dispatch('keydown', { key: 'Home' });
  assert.equal(homeWithText.prevented, false);

  const enterEvt = input.dispatch('keydown', { key: 'Enter' });
  assert.equal(enterEvt.prevented, true);
  assert.equal(palette.isOpen(), false);
  assert.deepEqual(executed, ['first']);
  assert.equal(focusDuringRun, f.terminalFocus);
  assert.equal(inertDuringRun, false);

  // Executing via mouse click promotes MRU on next open.
  palette.open();
  rows()[2].dispatch('mouseenter');
  assert.equal(rows()[2].getAttribute('aria-selected'), 'true');
  rows()[2].dispatch('click');
  assert.deepEqual(executed, ['first', 'third']);

  palette.open();
  assert.equal(rows()[0].dataset.commandId, 'cmd.third');
  assert.equal(rows()[1].dataset.commandId, 'cmd.first');

  palette.stop();
  assert.equal(palette.isOpen(), false);
  assert.equal(f.documentRef.body.querySelector('#command-palette-overlay'), null);
  assert.equal(f.documentRef.listenerCount('keydown'), 0);
  assert.deepEqual(statuses, []);
});

test('createCommandPalette reports sync throw and rejected async command errors to status bar', async () => {
  const f = makeDomFixture();
  const statuses = [];
  const palette = createCommandPalette({
    documentRef: f.documentRef,
    el: f.el,
    workspaceRoot: f.workspaceRoot,
    setStatus: (msg, level) => statuses.push([msg, level]),
    getCommands: () => [
      { id: 'cmd.sync-fail', title: '同步失败', run: () => { throw new Error('sync boom'); } },
      { id: 'cmd.async-fail', title: '异步失败', run: () => Promise.reject(new Error('async boom')) },
    ],
  });

  palette.open();
  const input = f.documentRef.body.querySelector('#command-palette-input');
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(statuses.length, 1);
  assert.match(statuses[0][0], /sync boom/);
  assert.equal(statuses[0][1], 'warn');

  palette.open();
  const rows = f.documentRef.body.querySelectorAll('.command-palette-item');
  const asyncRow = rows.find((r) => r.dataset.commandId === 'cmd.async-fail');
  asyncRow.dispatch('click');
  await Promise.resolve();
  assert.equal(statuses.length, 2);
  assert.match(statuses[1][0], /async boom/);
  assert.equal(statuses[1][1], 'warn');

  palette.stop();
});

test('buildWorkspaceCommands adapts to regular, review child, exited, temporary and empty contexts', () => {
  const calls = [];
  const baseDeps = {
    state: {
      uiTheme: 'dark',
      sidebarCollapsed: false,
      layoutMode: 'split-cols-2',
      focusedPaneId: 'pane-0',
      panes: [
        { id: 'pane-0', token: 'sess-1' },
        { id: 'pane-1', token: 'sess-2' },
      ],
      terminals: new Map([
        ['sess-1', { labelText: '实现命令面板', exited: false }],
        ['sess-2', { labelText: '后台排查', exited: false }],
      ]),
    },
    reviewController: {
      getDefault: (src) => (src === 'claude' ? { provider: 'codex', model: 'gpt-5.4', effort: 'high' } : null),
      reusableReviewsFor: (s) => (s.id === 'sess-1' ? [{ id: 'rev-1' }] : []),
      open: (session, opts) => calls.push(['review.open', session.id, opts || null]),
    },
    reviewFeedbackController: { open: (s) => calls.push(['feedback.open', s.id]) },
    reviewDeletionController: { open: (s) => calls.push(['delete.open', s.id]) },
    paneController: {
      getVisiblePaneIds: () => ['pane-0', 'pane-1'],
      setLayout: (mode) => calls.push(['layout', mode]),
      focusPane: (id) => calls.push(['focus-pane', id]),
      clearPane: (id) => calls.push(['clear-pane', id]),
    },
    workspaceController: {
      toggleSidebar: () => calls.push(['sidebar.toggle']),
      setSidebarCollapsed: (v) => calls.push(['sidebar.collapsed', v]),
    },
    terminalController: {
      getFontSize: () => 14,
      applyFontSize: (n) => calls.push(['font', n]),
    },
    settingsController: {
      open: (cat) => calls.push(['settings.open', cat || null]),
      toggleTheme: () => calls.push(['theme.toggle']),
    },
    updateController: { check: () => calls.push(['update.check']) },
    quotaController: { refresh: (force) => calls.push(['quota.refresh', force]) },
    searchInput: { focus: () => calls.push(['search.focus']), select: () => calls.push(['search.select']) },
  };

  // 1. Regular active session with remembered review default & reusable review.
  const regularCommands = buildWorkspaceCommands({
    ...baseDeps,
    sessionController: {
      getActiveSessionContext: () => ({
        token: 'sess-1',
        session: { id: 'sess-1', name: '实现命令面板', dir: 'D:\\plug\\fyne-sidebar', provider: 'claude' },
        terminal: { exited: false },
        exited: false,
        canReview: true,
        canReviewFeedback: false,
        canDeleteReview: false,
        canSyncAntigravity: false,
        canRename: true,
        canArchive: true,
        parentSession: null,
      }),
      getProviders: () => [
        { id: 'claude', name: 'Claude' },
        { id: 'codex', name: 'Codex' },
      ],
      startNew: (dir, provider) => calls.push(['startNew', dir, provider]),
      openFolder: (target) => calls.push(['openFolder', target.dir]),
      renameSession: (s) => calls.push(['rename', s.id]),
      closeRealSession: (id) => calls.push(['close', id]),
      archiveSession: (s) => calls.push(['archive', s.id]),
    },
  });

  const byId = (list, id) => list.find((c) => c.id === id);
  for (const cmd of regularCommands) {
    assert.ok(cmd.english && /^[A-Za-z0-9 ]+$/.test(cmd.english), `expected English label for ${cmd.id}, got ${cmd.english}`);
  }
  const reviewCmd = byId(regularCommands, 'session.review');
  assert.ok(reviewCmd);
  assert.match(reviewCmd.detail, /默认: Codex · gpt-5\.4 · high/);
  assert.ok(byId(regularCommands, 'session.review-continue'));
  assert.equal(byId(regularCommands, 'session.review-feedback'), undefined);
  assert.ok(byId(regularCommands, 'project.new.codex'));
  assert.ok(byId(regularCommands, 'pane.focus.2'));
  assert.ok(byId(regularCommands, 'pane.clear'));

  reviewCmd.run();
  byId(regularCommands, 'session.review-continue').run();
  byId(regularCommands, 'quota.refresh').run();
  byId(regularCommands, 'app.check-update').run();
  assert.deepEqual(calls, [
    ['review.open', 'sess-1', null],
    ['review.open', 'sess-1', { mode: 'reuse' }],
    ['quota.refresh', true],
    ['settings.open', 'update'],
    ['update.check'],
  ]);

  // 2. Review child session: hides Start Review, exposes Feedback, Parent jump, and Native Delete.
  const reviewChildCommands = buildWorkspaceCommands({
    ...baseDeps,
    sessionController: {
      getActiveSessionContext: () => ({
        token: 'codex:rev-child',
        session: { id: 'codex:rev-child', name: '审核 · 实现命令面板', dir: 'D:\\plug\\fyne-sidebar', provider: 'codex', reviewId: 'r1', reviewParentId: 'sess-1' },
        terminal: { exited: true },
        exited: true,
        canReview: false,
        canReviewFeedback: true,
        canDeleteReview: true,
        canSyncAntigravity: false,
        canRename: true,
        canArchive: true,
        parentSession: { id: 'sess-1', name: '实现命令面板', dir: 'D:\\plug\\fyne-sidebar' },
      }),
      getProviders: () => [],
    },
  });
  assert.equal(byId(reviewChildCommands, 'session.review'), undefined);
  assert.ok(byId(reviewChildCommands, 'session.review-feedback'));
  assert.ok(byId(reviewChildCommands, 'session.review-parent'));
  assert.ok(byId(reviewChildCommands, 'session.delete-review'));
  assert.ok(byId(reviewChildCommands, 'session.reopen'));
  assert.equal(byId(reviewChildCommands, 'session.close'), undefined);

  // 3. No active session: omits session & project commands, keeps global commands.
  const emptyCommands = buildWorkspaceCommands({
    ...baseDeps,
    state: { ...baseDeps.state, panes: [{ id: 'pane-0', token: null }] },
    paneController: { ...baseDeps.paneController, getVisiblePaneIds: () => ['pane-0'] },
    sessionController: { getActiveSessionContext: () => null, getProviders: () => [{ id: 'claude', name: 'Claude' }] },
  });
  assert.equal(emptyCommands.some((c) => c.id.startsWith('session.')), false);
  assert.equal(emptyCommands.some((c) => c.id.startsWith('project.new.')), false);
  assert.ok(byId(emptyCommands, 'nav.search'));
  assert.ok(byId(emptyCommands, 'app.settings'));
});

test('sessionController.getActiveSessionContext mirrors sidebar review and temporary session rules', async () => {
  const f = makeDomFixture();
  const state = createAppState();
  state.projects = ['D:\\work\\demo'];
  state.agentProviders = new Map([
    ['claude', { id: 'claude', name: 'Claude', hasRename: true }],
    ['codex', { id: 'codex', name: 'Codex', hasRename: true }],
    ['antigravity', { id: 'antigravity', name: 'Antigravity', hasLocalRename: true }],
  ]);
  state.reviewSessions = [{
    id: 'rev-1',
    parentId: 's-parent',
    parentName: '主会话',
    childId: 'codex:s-child',
    dir: 'D:\\work\\demo',
    provider: 'codex',
  }];
  state.terminals.set('s-parent', { token: 's-parent', dir: 'D:\\work\\demo', provider: 'claude', labelText: '主会话', exited: false });
  state.terminals.set('codex:s-child', { token: 'codex:s-child', dir: 'D:\\work\\demo', provider: 'codex', labelText: '审核 · 主会话', exited: false });

  const listRoot = f.el('div');
  const hiddenPanel = f.el('div');
  const hiddenCount = f.el('span');
  const hiddenButton = f.el('button');
  const eyeButton = f.el('button');

  const controller = createSessionController({
    state,
    backend: {
      ListSessions: async () => [
        { id: 's-parent', name: '主会话', dir: 'D:\\work\\demo', provider: 'claude', updatedAtMs: 200 },
        { id: 'codex:s-child', name: '审核 · 主会话', dir: 'D:\\work\\demo', provider: 'codex', updatedAtMs: 100 },
      ],
    },
    terminalController: { closeTab() {}, disposeSession() {}, openTab() {}, activate() {} },
    agentController: { classifyAgent: () => 'open', renderUnreadMarks() {}, refreshAgents() {} },
    listRoot,
    hiddenPanel,
    hiddenCount,
    hiddenButton,
    eyeButton,
    documentRef: f.documentRef,
    windowRef: { addEventListener() {}, removeEventListener() {}, innerWidth: 1200, innerHeight: 800 },
    el: f.el,
    setStatus() {},
    onReview() {},
    onReviewFeedback() {},
    onDeleteReview() {},
  });

  await controller.loadSessions();

  state.activeToken = 's-parent';
  const parentCtx = controller.getActiveSessionContext();
  assert.equal(parentCtx.session.id, 's-parent');
  assert.equal(parentCtx.canReview, true);
  assert.equal(parentCtx.canReviewFeedback, false);
  assert.equal(parentCtx.canDeleteReview, false);
  assert.equal(parentCtx.canArchive, true);

  state.activeToken = 'codex:s-child';
  const childCtx = controller.getActiveSessionContext();
  assert.equal(childCtx.session.id, 'codex:s-child');
  assert.equal(childCtx.canReview, false);
  assert.equal(childCtx.canReviewFeedback, true);
  assert.equal(childCtx.canDeleteReview, true);
  assert.equal(childCtx.parentSession?.id, 's-parent');

  controller.stop();
});

test('command palette calls getCommands exactly once per open', () => {
  const f = makeDomFixture();
  let reads = 0;
  const palette = createCommandPalette({
    documentRef: f.documentRef,
    el: f.el,
    workspaceRoot: f.workspaceRoot,
    getCommands: () => {
      reads += 1;
      return [{ id: 'cmd.one', title: '单次读取', run() {} }];
    },
  });
  palette.open();
  assert.equal(reads, 1);
  palette.stop();
});

test('captured close command rejects stale or switched Codex sessions without calling TermKill, while allowing latest temporary close', async () => {
  const oldId = 'codex:01900000-0000-7000-8000-000000000001';
  const newId = 'codex:01900000-0000-7000-8000-000000000002';

  async function runScenario(mode) {
    const f = makeDomFixture();
    const state = createAppState();
    state.projects = ['D:\\work\\demo'];
    state.agentProviders = new Map([
      ['claude', { id: 'claude', name: 'Claude', hasRename: true }],
      ['codex', { id: 'codex', name: 'Codex', hasRename: true }],
    ]);
    const kills = [];
    const statuses = [];
    const terminalController = createTerminalController({
      state,
      backend: { TermKill: (token) => kills.push(token) },
      layoutManaged: true,
      hostFactory: () => f.el('div'),
      appendHost: () => {},
    });
    const sessionController = createSessionController({
      state,
      backend: {
        ListSessions: async () => [{ id: oldId, name: 'OLD', dir: 'D:\\work\\demo', provider: 'codex', updatedAtMs: 100 }],
      },
      terminalController,
      agentController: { classifyAgent: () => 'open', renderUnreadMarks() {}, refreshAgents() {} },
      listRoot: f.el('div'),
      hiddenPanel: f.el('div'),
      hiddenCount: f.el('span'),
      hiddenButton: f.el('button'),
      eyeButton: f.el('button'),
      documentRef: f.documentRef,
      windowRef: { addEventListener() {}, removeEventListener() {}, innerWidth: 1200, innerHeight: 800 },
      el: f.el,
      setStatus: (msg, level) => statuses.push([msg, level]),
      onReview() {},
    });
    await sessionController.loadSessions();

    const term = terminalController.openTab(oldId, 'OLD');
    term.provider = 'codex';
    term.dir = 'D:\\work\\demo';
    state.activeToken = oldId;
    sessionController.handleAgentIdentities([
      { provider: 'codex', runtimeToken: oldId, sessionId: oldId, restorable: true, name: 'OLD' },
    ]);

    const palette = createCommandPalette({
      documentRef: f.documentRef,
      el: f.el,
      workspaceRoot: f.workspaceRoot,
      setStatus: (msg, level) => statuses.push([msg, level]),
      getCommands: () => buildWorkspaceCommands({ state, sessionController }),
    });
    palette.open();
    const input = f.documentRef.body.querySelector('#command-palette-input');
    input.value = '关闭当前终端';
    input.dispatch('input');
    assert.equal(f.documentRef.body.querySelector('.command-palette-item')?.dataset.commandId, 'session.close');

    if (mode === 'pending') {
      sessionController.handleAgentIdentities([
        { provider: 'codex', runtimeToken: oldId, sessionId: newId, restorable: false, name: 'NEW' },
      ]);
    } else if (mode === 'saved') {
      sessionController.handleAgentIdentities([
        { provider: 'codex', runtimeToken: oldId, sessionId: newId, restorable: true, name: 'NEW' },
      ]);
    } else if (mode === 'replaced') {
      const replacement = { ...term, labelText: 'REPLACED' };
      state.terminals.set(oldId, replacement);
    }

    input.dispatch('keydown', { key: 'Enter' });

    if (mode === 'stable') {
      assert.deepEqual(kills, [oldId]);
      assert.equal(state.terminals.size, 0);
    } else {
      assert.deepEqual(kills, []);
      assert.equal(state.terminals.size, 1);
      assert.equal(statuses.at(-1)?.[1], 'warn');
    }

    // After switching to unsaved pending B, reopening palette allows closing the latest temporary row.
    if (mode === 'pending') {
      palette.open();
      input.value = '关闭当前终端';
      input.dispatch('input');
      input.dispatch('keydown', { key: 'Enter' });
      assert.deepEqual(kills, [oldId]);
      assert.equal(state.terminals.size, 0);
    }

    sessionController.stop();
    palette.stop();
  }

  for (const mode of ['stable', 'pending', 'saved', 'replaced']) {
    await runScenario(mode);
  }
});

test('archive modal restores terminal focus when opened from command palette and hidden button when opened from sidebar', async () => {
  const f = makeDomFixture();
  const state = createAppState();
  const hiddenPanel = f.el('div');
  const hiddenCount = f.el('span');
  const hiddenButton = f.el('button');
  const archiveOverlay = f.el('div');
  archiveOverlay.hidden = true;
  const archiveDialog = f.el('section');
  const archiveSearch = f.el('input');
  const archiveClose = f.el('button');
  archiveDialog.append(archiveSearch, archiveClose);
  archiveOverlay.append(archiveDialog);
  f.documentRef.body.appendChild(archiveOverlay);

  const sessionController = createSessionController({
    state,
    backend: { ListArchivedSessions: async () => [] },
    terminalController: { closeTab() {}, disposeSession() {}, openTab() {}, activate() {} },
    agentController: { classifyAgent: () => 'open', renderUnreadMarks() {}, refreshAgents() {} },
    listRoot: f.el('div'),
    hiddenPanel,
    hiddenCount,
    hiddenButton,
    archiveOverlay,
    archiveDialog,
    archiveSearch,
    archiveClose,
    workspaceRoot: f.workspaceRoot,
    eyeButton: f.el('button'),
    documentRef: f.documentRef,
    windowRef: { addEventListener() {}, removeEventListener() {}, innerWidth: 1200, innerHeight: 800 },
    el: f.el,
    setStatus() {},
  });
  sessionController.start();

  // 1. Open archive via command palette while focused in terminal -> Escape returns focus to terminal.
  f.terminalFocus.focus();
  const palette = createCommandPalette({
    documentRef: f.documentRef,
    el: f.el,
    workspaceRoot: f.workspaceRoot,
    getCommands: () => buildWorkspaceCommands({ state, sessionController }),
  });
  palette.open();
  const input = f.documentRef.body.querySelector('#command-palette-input');
  input.value = '打开归档会话';
  input.dispatch('input');
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(f.documentRef.activeElement, archiveSearch);
  f.documentRef.dispatch('keydown', { key: 'Escape' });
  assert.equal(f.workspaceRoot.inert, false);
  assert.equal(f.documentRef.activeElement, f.terminalFocus);

  // 2. Open archive via sidebar button -> Escape still returns focus to hiddenButton.
  hiddenButton.dispatch('click');
  assert.equal(f.documentRef.activeElement, archiveSearch);
  f.documentRef.dispatch('keydown', { key: 'Escape' });
  assert.equal(f.workspaceRoot.inert, false);
  assert.equal(f.documentRef.activeElement, hiddenButton);

  sessionController.stop();
  palette.stop();
});

test('sidebar toggle command reflects real workspaceController collapsed state across startup restore and toggles', () => {
  const f = makeDomFixture();
  const state = createAppState();
  const makeWorkspaceNode = () => {
    const node = f.el('div');
    node.style = { setProperty() {} };
    return node;
  };
  const nodes = Object.fromEntries([
    'app', 'sidebar', 'sidebar-divider', 'btn-sidebar-toggle',
    'workspace-toolbar', 'window-controls', 'btn-window-minimize', 'btn-window-maximize', 'btn-window-close',
    'workspace-project', 'workspace-directory', 'workspace-summary', 'status-message',
  ].map((id) => [id, makeWorkspaceNode()]));
  const store = new Map([['sidebar-collapsed', 'true']]);
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const workspaceController = createWorkspaceController({
    state,
    nodes,
    documentRef: f.documentRef,
    storage,
    runtime: {},
  });
  workspaceController.initialize();
  workspaceController.start();

  const toggleCmd = () => buildWorkspaceCommands({ state, workspaceController })
    .find((c) => c.id === 'view.toggle-sidebar');

  // Restored collapsed on startup.
  assert.equal(nodes.sidebar.hidden, true);
  assert.equal(toggleCmd().title, '展开侧栏');
  assert.match(toggleCmd().detail, /已收起/);

  // First toggle expands sidebar.
  toggleCmd().run();
  assert.equal(nodes.sidebar.hidden, false);
  assert.equal(toggleCmd().title, '收起侧栏');
  assert.match(toggleCmd().detail, /已展开/);

  // Second toggle collapses sidebar again.
  toggleCmd().run();
  assert.equal(nodes.sidebar.hidden, true);
  assert.equal(toggleCmd().title, '展开侧栏');

  workspaceController.stop();
});
