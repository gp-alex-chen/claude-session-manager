import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppState } from '../src/state/app-state.js';
import { createTerminalController } from '../src/terminal/controller.js';
import { formatExitCode, formatExitBannerText, normalizeExitInfo } from '../src/terminal/exit-status.js';
import { b64ToBytes, bytesToB64 } from '../src/utils.js';
import { createTermOptions, THEMES } from '../src/themes/catalog.js';
import { beginReferenceDrag } from '../src/sessions/reference-drag.js';

class FakeClassList {
  constructor() {
    this.values = new Set();
  }

  add(...names) {
    names.forEach((name) => this.values.add(name));
  }

  contains(name) {
    return this.values.has(name);
  }

  toggle(name, enabled) {
    if (enabled) this.values.add(name);
    else this.values.delete(name);
  }
}

class FakeHost {
  constructor() {
    this.classList = new FakeClassList();
    this.children = [];
    this.parentNode = null;
    this.removed = false;
    this.listeners = new Map();
  }

  addEventListener(name, callback) { this.listeners.set(name, callback); }
  emit(name, event) { return this.listeners.get(name)?.(event); }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  remove() {
    this.removed = true;
  }
}

class FakeFit {
  constructor() { this.fitCalls = 0; }
  fit() {
    this.fitCalls += 1;
    if (this.term) {
      this.term.resize(80, 24);
    }
  }
}

class FakeTerm {
  constructor(options) {
    this.options = { ...options };
    this.cols = 80;
    this.rows = 24;
    this.composition = {
      active: false,
      keydowns: [],
      compositionEnds: 0,
    };
    this.textarea = { value: '' };
    const thisTerm = this;
    this._core = {
      viewport: { scrollBarWidth: 15 },
      _keyDownSeen: false,
      _compositionHelper: {
        _compositionPosition: { start: 0, end: 0 },
        get isComposing() { return thisTerm.composition.active; },
        keydown: (event) => {
          this.composition.keydowns.push(event.keyCode);
          if (this.composition.active && ![16, 17, 18, 229].includes(event.keyCode)) {
            this.composition.active = false;
            const { start, end } = this._core._compositionHelper._compositionPosition;
            this.emitData(this.textarea.value.substring(start, end));
          }
          return !this.composition.active;
        },
        compositionend: () => {
          this.composition.compositionEnds += 1;
          this.composition.active = false;
          this.emitData(this.textarea.value);
        },
      },
    };
    this._core._keyDown = (event) => {
      this._core._keyDownSeen = true;
      const handled = this.keyHandler(event);
      if (handled && event.type === 'keydown') this._core._compositionHelper.keydown(event);
      return handled;
    };
    this.writes = [];
    this.pastes = [];
    this.disposed = false;
    this.selection = '';
    this.clearSelectionCalls = 0;
  }

  loadAddon(addon) { this.addon = addon; addon.term = this; }
  open(host) { this.host = host; }
  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.resizeHandler?.();
  }
  onData(handler) { this.dataHandler = handler; }
  onResize(handler) { this.resizeHandler = handler; }
  registerLinkProvider(provider) { this.pathLinkProvider = provider; }
  attachCustomKeyEventHandler(handler) { this.keyHandler = handler; }
  write(bytes) { this.writes.push(bytes); }
  paste(text) {
    this.pastes.push(text);
    if (this.options.pasteEmitsData) this.emitData(text);
  }
  getSelection() { return this.selection; }
  clearSelection() { this.selection = ''; this.clearSelectionCalls += 1; }
  focus() { this.focused = true; }
  dispose() { this.disposed = true; }
  emitData(data) { this.dataHandler(data); }
  emitKey(event) { return this._core._keyDown(event); }
  emitInput(event) {
    if (event.data && event.inputType === 'insertText'
      && (!event.composed || !this._core._keyDownSeen)) this.emitData(event.data);
  }
}

function createFixture(options = {}) {
  const state = createAppState();
  const hosts = [];
  const writes = [];
  const killed = [];
  const resizes = [];
  const statuses = [];
  const clipboardReads = [];
  const clipboardWrites = [];
  const exits = [];
  const storageWrites = [];
  const frames = [];
  const termOptions = { ...createTermOptions(), pasteEmitsData: options.pasteEmitsData };
  const documentRef = options.documentRef || {
    documentElement: { style: { setProperty() {} } },
  };
  const navigatorRef = { clipboard: { readText: async () => '粘贴内容' } };
  const controller = createTerminalController({
    state,
    backend: {
      TermWrite: (token, b64) => writes.push({ token, b64 }),
      TermResize: (token, cols, rows) => resizes.push({ token, cols, rows }),
      ExportSessionReference: options.exportSessionReference ?? options.referenceSession,
      OpenTerminalPath: options.openTerminalPath,
      TermKill: (token) => {
        assert.equal(state.closedTokens.has(token), true);
        killed.push(token);
      },
    },
    TerminalCtor: FakeTerm,
    FitAddonCtor: FakeFit,
    termOptions,
    themes: THEMES,
    setStatus: (message, kind) => statuses.push({ message, kind }),
    hostFactory: () => {
      const host = new FakeHost();
      hosts.push(host);
      return host;
    },
    appendHost: () => {},
    documentRef,
    navigatorRef,
    storageRef: {
      setItem(key, value) {
        if (options.storageSetError) throw new Error('storage unavailable');
        storageWrites.push([key, value]);
      },
    },
    layoutManaged: options.layoutManaged === true,
    readClipboard: options.readClipboard || (async () => {
      clipboardReads.push(true);
      return options.clipboardText ?? '粘贴内容';
    }),
    writeClipboard: options.writeClipboard || (async (text) => {
      clipboardWrites.push(text);
    }),
    requestFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
    onExit: (token) => exits.push(token),
    onDispose: options.onDispose,
  });
  return {
    state,
    controller,
    hosts,
    writes,
    killed,
    resizes,
    statuses,
    clipboardReads,
    clipboardWrites,
    storageWrites,
    frames,
    exits,
    termOptions,
    flushFrame: () => frames.shift()?.(),
  };
}

test('hidden terminal scrollbar clears xterm viewport compensation', () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture);

  assert.equal(session.term._core.viewport.scrollBarWidth, 0);
});

function openAndActivate(fixture, token = 'session-1') {
  fixture.controller.openTab(token, token);
  fixture.controller.activate(token);
  return fixture.state.terminals.get(token);
}

function pathMenuFixture(openTerminalPath) {
  class PathNode extends FakeHost {
    style = {};
    focus() { this.focused = true; }
    contains(target) { return this === target || this.children.includes(target); }
    removeEventListener(name) { this.listeners.delete(name); }
    remove() {
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    }
    getBoundingClientRect() { return { width: 150, height: 60 }; }
  }
  const documentRef = new PathNode();
  documentRef.body = new PathNode();
  documentRef.documentElement = { clientWidth: 800, clientHeight: 600 };
  documentRef.createElement = () => new PathNode();
  return { ...createFixture({ documentRef, openTerminalPath }), documentRef };
}

test('plain left click shows only the two path actions and opens only after a choice', async () => {
  const calls = [];
  const fixture = pathMenuFixture(async (...args) => calls.push(args));
  const session = openAndActivate(fixture);
  session.dir = 'D:\\example project';
  const label = 'outputs/windows/portable';
  session.term.buffer = { active: {
    getLine: (row) => row === 0 ? {
      length: label.length,
      getCell: (col) => ({ getWidth: () => 1, getChars: () => label[col] }),
    } : undefined,
    getNullCell: () => ({}),
  } };
  const click = { button: 0, ctrlKey: false, clientX: 799, clientY: 599 };
  session.term.pathLinkProvider.provideLinks(1, ([link]) => link.activate(click, link.text));
  const { body } = fixture.documentRef;
  const [menu] = body.children;
  assert.deepEqual(menu.children.map((button) => button.textContent), [label, '直接打开', '打开文件夹', '复制路径']);
  assert.equal(menu.style.left, '650px');
  assert.equal(menu.style.top, '540px');
  assert.equal(calls.length, 0);
  await menu.children[2].emit('click', {});
  assert.deepEqual(calls, [[session.dir, label, 'folder']]);
  assert.equal(body.children.length, 0);

  session.term.pathLinkProvider.provideLinks(1, ([link]) => link.activate(click, link.text));
  await body.children[0].children[3].emit('click', {});
  assert.deepEqual(fixture.clipboardWrites, [label]);
  assert.equal(calls.length, 1);
});

test('native file links use the same path menu and dismiss when the terminal is unmounted', async () => {
  const calls = [];
  const fixture = pathMenuFixture(async (...args) => calls.push(args));
  const session = openAndActivate(fixture);
  session.dir = 'D:\\project';
  const uri = 'file:///D:/project/outputs/my%20build.exe';
  const click = { button: 0, ctrlKey: false, clientX: 100, clientY: 150 };
  const handler = session.term.options.linkHandler;
  const { body } = fixture.documentRef;
  assert.equal(handler.allowNonHttpProtocols, true);
  handler.activate({ ...click, button: 2 }, uri);
  session.term.selection = 'selection';
  handler.activate(click, uri);
  session.term.selection = '';
  handler.activate(click, 'https://example.com/ignored');
  assert.equal(body.children.length, 0);
  handler.activate(click, uri);
  await body.children[0].children[1].emit('click', {});
  assert.deepEqual(calls, [[session.dir, uri, 'open']]);
  handler.activate(click, uri);
  fixture.documentRef.emit('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(body.children.length, 0);
  handler.activate(click, uri);
  fixture.controller.unmountSession(session.token);
  assert.equal(body.children.length, 0);
  assert.equal(calls.length, 1);
});

test('OSC file links use their linked line label when the target has no fragment', async () => {
  const calls = [];
  const fixture = pathMenuFixture(async (...args) => calls.push(args));
  const session = openAndActivate(fixture);
  session.dir = 'D:\\project';
  const rendered = 'value (L316)';
  session.term.buffer = { active: {
    getLine: (y) => y === 1 ? { translateToString: (_, x1, x2) => rendered.slice(x1, x2) } : undefined,
  } };
  const range = { start: { x: 8, y: 2 }, end: { x: 11, y: 2 } };
  const click = { button: 0, clientX: 60, clientY: 80 };
  const uri = 'file:///D:/project/src/cache.go';
  const { body } = fixture.documentRef;
  const handler = session.term.options.linkHandler;
  handler.activate(click, uri, range);
  assert.equal(calls.length, 0);
  await body.children[0].children[1].emit('click', {});
  handler.activate(click, uri + '#L200', range);
  await body.children[0].children[1].emit('click', {});
  assert.deepEqual(calls, [[session.dir, uri + '#L316', 'open'], [session.dir, uri + '#L200', 'open']]);
});

function referenceDrag(source = {
  id: 'antigravity:01900000-0000-7000-8000-000000000001',
  provider: 'antigravity',
  dir: 'D:/work/audio',
  name: '音频排查',
}) {
  const values = new Map();
  const dataTransfer = { setData: (k, v) => values.set(k, v), getData: k => values.get(k) || '' };
  beginReferenceDrag(source, { dataTransfer });
  return { dataTransfer, preventDefault() {}, stopPropagation() {} };
}

test('dropping any agent session exports a Markdown snapshot and pastes the 4-item reference without submitting draft', async () => {
  const calls = [];
  const snapshotPath = 'D:\\work\\docs\\.theone\\refs\\antigravity-01900000-0000-7000-8000-000000000001.md';
  const fixture = createFixture({ exportSessionReference: async (...args) => {
    calls.push(args);
    return {
      provider: 'antigravity',
      agentName: 'Antigravity',
      sessionId: '01900000-0000-7000-8000-000000000001',
      name: '音频排查',
      path: snapshotPath,
      turnCount: 6,
      truncated: false,
    };
  } });
  // Cross-provider drop: Antigravity session dragged into a Claude terminal.
  const session = openAndActivate(fixture, 'claude-target'); session.provider = 'claude';
  session.term.textarea.value = 'Existing draft';
  await session.host.emit('drop', referenceDrag());
  assert.deepEqual(calls, [['claude-target', 'antigravity:01900000-0000-7000-8000-000000000001', 'D:/work/audio', '音频排查']]);
  assert.equal(session.term.pastes.length, 1);
  assert.equal(session.term.pastes[0], `[引用 Antigravity「音频排查」(01900000-0000-7000-8000-000000000001) → ${snapshotPath}] `);
  assert.doesNotMatch(session.term.pastes[0], /[\r\n\x1b]/);
  assert.equal(session.term.textarea.value, 'Existing draft');
  assert.deepEqual(fixture.writes, []);
});

test('a late reference cannot paste into a closed, moved, or switched terminal', async () => {
  for (const change of [s => { s.exited = true; }, s => { s.host.parentNode = {}; }, (s, f) => { f.state.newToReal.set(s.token, 'codex:new-identity'); }]) {
    let resolve;
    const fixture = createFixture({ exportSessionReference: () => new Promise(done => { resolve = done; }) });
    const session = openAndActivate(fixture, 'new-codex-late'); session.provider = 'codex';
    const pending = session.host.emit('drop', referenceDrag());
    change(session, fixture);
    resolve({
      provider: 'antigravity',
      agentName: 'Antigravity',
      sessionId: '01900000-0000-7000-8000-000000000001',
      name: 'Fixture',
      path: 'D:\\work\\.theone\\refs\\antigravity-01900000-0000-7000-8000-000000000001.md',
    });
    await pending;
    assert.deepEqual(session.term.pastes, []);
  }
});

test('exited terminals, self-drops and failed exports never paste a misleading reference', async () => {
  const fixture = createFixture({ exportSessionReference: async () => { throw Error('export failed'); } });
  const session = openAndActivate(fixture, 'codex:01900000-0000-7000-8000-000000000001');
  session.provider = 'codex';
  // Self-drop is rejected before backend call.
  await session.host.emit('drop', referenceDrag({
    id: 'codex:01900000-0000-7000-8000-000000000001',
    provider: 'codex',
    dir: 'D:/work/a',
    name: 'Self',
  }));
  // Exited terminal is rejected before backend call.
  session.exited = true;
  await session.host.emit('drop', referenceDrag());
  // Live non-self drop triggers backend failure and reports warning cleanly.
  session.exited = false;
  await session.host.emit('drop', referenceDrag());
  assert.deepEqual(session.term.pastes, []);
  assert.ok(fixture.statuses.some(s => s.kind === 'warn' && /自身终端/.test(s.message)));
  assert.ok(fixture.statuses.some(s => s.kind === 'warn' && /运行中的终端/.test(s.message)));
  assert.ok(fixture.statuses.some(s => s.kind === 'warn' && /引用会话失败/.test(s.message)));
});

test('closed data is ignored while unknown open data creates a terminal', () => {
  const fixture = createFixture();
  fixture.state.closedTokens.add('closed');
  fixture.controller.handleData('closed', bytesToB64(new TextEncoder().encode('late')));
  assert.equal(fixture.state.terminals.size, 0);

  const payload = bytesToB64(new TextEncoder().encode('hello'));
  fixture.controller.handleData('unknown', payload);
  const session = fixture.state.terminals.get('unknown');
  assert.ok(session?.term);
  assert.deepEqual(new TextDecoder().decode(session.term.writes[0]), 'hello');
});

test('close marks closed before killing and clears new-session mappings', () => {
  const fixture = createFixture();
  openAndActivate(fixture, 'new-1');
  fixture.state.pendingNew.push({ token: 'new-1', dir: 'work' });
  fixture.state.newToReal.set('new-1', 'real-1');
  fixture.state.realToNew.set('real-1', 'new-1');

  fixture.controller.closeTab('new-1');
  assert.deepEqual(fixture.killed, ['new-1']);
  assert.equal(fixture.state.closedTokens.has('new-1'), true);
  assert.equal(fixture.state.pendingNew.length, 0);
  assert.equal(fixture.state.newToReal.has('new-1'), false);
  assert.equal(fixture.state.realToNew.has('real-1'), false);
  assert.equal(fixture.state.terminals.has('new-1'), false);
});

test('late data and exit after close cannot resurrect a terminal', () => {
  const fixture = createFixture();
  openAndActivate(fixture, 'session-1');
  fixture.controller.closeTab('session-1');
  fixture.controller.handleData('session-1', bytesToB64(new Uint8Array([1])));
  fixture.controller.handleExit('session-1');
  assert.equal(fixture.state.terminals.has('session-1'), false);
  assert.equal(fixture.hosts[0].removed, true);
  assert.deepEqual(fixture.exits, ['session-1']);
});

test('exit callback runs even when the terminal was already marked closed', () => {
  const fixture = createFixture();
  fixture.state.closedTokens.add('closed');
  fixture.controller.handleExit('closed');
  assert.deepEqual(fixture.exits, ['closed']);
});

test('activate updates active token and clears unread state', () => {
  const fixture = createFixture();
  fixture.state.unreadSessions.add('session-1');
  const session = openAndActivate(fixture, 'session-1');
  assert.equal(fixture.state.activeToken, 'session-1');
  assert.equal(fixture.state.unreadSessions.has('session-1'), false);
  assert.equal(session.term.focused, true);
  assert.equal(session.host.classList.values.has('active'), true);
});

test('terminal focus does not overwrite the global status message', () => {
  const fixture = createFixture();
  openAndActivate(fixture, 'session-1');
  fixture.controller.focusSession('session-1');

  assert.deepEqual(fixture.statuses, []);
});

test('multiple terminals use overlapping hosts with only the active host shown', () => {
  const fixture = createFixture();
  const first = openAndActivate(fixture, 'session-1');
  const second = fixture.controller.openTab('session-2', 'session-2');
  fixture.controller.activate('session-2');

  assert.equal(first.host.classList.contains('term-host'), true);
  assert.equal(second.host.classList.contains('term-host'), true);
  assert.equal(first.host.classList.contains('active'), false);
  assert.equal(second.host.classList.contains('active'), true);
});

test('layout-managed terminals can stay mounted together and focus does not hide siblings', () => {
  const fixture = createFixture({ layoutManaged: true, onDispose: () => {} });
  const first = fixture.controller.openTab('first', 'first');
  const second = fixture.controller.openTab('second', 'second');
  fixture.controller.mountSession('first', new FakeHost());
  fixture.controller.mountSession('second', new FakeHost());

  fixture.controller.activate('second');
  assert.equal(first.visible, true);
  assert.equal(second.visible, true);
  assert.equal(first.host.classList.contains('is-mounted'), true);
  assert.equal(second.host.classList.contains('is-mounted'), true);
  assert.equal(fixture.state.activeToken, 'second');
});

test('layout-managed mounting and focus can defer fitting until layout settles', () => {
  const fixture = createFixture({ layoutManaged: true, onDispose: () => {} });
  const session = fixture.controller.openTab('first', 'first');
  fixture.controller.mountSession('first', new FakeHost(), { fit: false });
  assert.equal(session.fit.fitCalls, 0);
  assert.equal(fixture.frames.length, 0);

  fixture.controller.focusSession('first', { focus: false, resize: false });
  assert.equal(session.fit.fitCalls, 0);
  assert.equal(fixture.frames.length, 0);
});

test('layout-managed resize and font fitting cover every visible terminal with deduped sizes', () => {
  const fixture = createFixture({ layoutManaged: true, onDispose: () => {} });
  const first = fixture.controller.openTab('first', 'first');
  const second = fixture.controller.openTab('second', 'second');
  fixture.controller.mountSession('first', new FakeHost());
  fixture.controller.mountSession('second', new FakeHost());
  fixture.flushFrame();
  const resizes = fixture.resizes.length;

  fixture.controller.resizeVisible(['first', 'second']);
  assert.equal(fixture.resizes.length, resizes);
  const firstFits = first.fit.fitCalls;
  const secondFits = second.fit.fitCalls;
  fixture.controller.applyFontSize(18, false);
  fixture.flushFrame();
  assert.equal(first.fit.fitCalls, firstFits + 1);
  assert.equal(second.fit.fitCalls, secondFits + 1);
  assert.equal(fixture.resizes.length, resizes);
});

test('applyTheme updates options on existing terminals', () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'session-1');
  fixture.controller.applyTheme('dracula');
  assert.equal(fixture.state.currentTheme, 'dracula');
  assert.equal(session.term.options.theme, THEMES.dracula);
});

test('applyFontSize updates active and hidden terminals while new terminals inherit it', () => {
  const fixture = createFixture();
  const active = openAndActivate(fixture, 'active');
  const hidden = fixture.controller.openTab('hidden', 'hidden');
  fixture.controller.makeTerminal(hidden);
  const activeFits = active.fit.fitCalls;
  const hiddenFits = hidden.fit.fitCalls;
  const resizeCount = fixture.resizes.length;

  assert.equal(fixture.controller.applyFontSize(18.4), 18);
  assert.equal(fixture.controller.getFontSize(), 18);
  assert.equal(fixture.state.terminalFontSize, 18);
  assert.equal(fixture.termOptions.fontSize, 18);
  assert.equal(active.term.options.fontSize, 18);
  assert.equal(hidden.term.options.fontSize, 18);
  assert.equal(fixture.frames.length, 1);
  assert.equal(active.fit.fitCalls, activeFits);
  assert.equal(hidden.fit.fitCalls, hiddenFits);

  fixture.flushFrame();
  assert.equal(active.fit.fitCalls, activeFits + 1);
  assert.equal(hidden.fit.fitCalls, hiddenFits);
  assert.equal(fixture.resizes.length, resizeCount);
  assert.deepEqual(fixture.resizes.at(-1), { token: 'active', cols: 80, rows: 24 });

  const future = fixture.controller.openTab('future', 'future');
  fixture.controller.makeTerminal(future);
  assert.equal(future.term.options.fontSize, 18);
  assert.match(fixture.statuses.at(-1).message, /18px/);
});

test('applyFontSize normalizes values and coalesces active fits within one frame', () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'active');
  const fitCalls = session.fit.fitCalls;
  const focusState = session.term.focused;

  assert.equal(fixture.controller.getFontSize(), 14);
  fixture.controller.applyFontSize(Number.NaN, false);
  fixture.controller.applyFontSize(100, false);
  fixture.controller.applyFontSize(19.6, false);
  assert.equal(fixture.controller.getFontSize(), 20);
  assert.equal(fixture.frames.length, 1);

  fixture.flushFrame();
  assert.equal(session.fit.fitCalls, fitCalls + 1);
  assert.equal(session.term.focused, focusState);
});

test('applyFontSize persists normalized values even without notification', () => {
  const fixture = createFixture();
  openAndActivate(fixture, 'active');

  assert.equal(fixture.controller.applyFontSize(19.6, false), 20);
  assert.deepEqual(fixture.storageWrites.at(-1), ['term-font-size', '20']);

  const brokenStorage = createFixture({ storageSetError: true });
  openAndActivate(brokenStorage, 'active');
  assert.doesNotThrow(() => brokenStorage.controller.applyFontSize('invalid', false));
  assert.equal(brokenStorage.controller.getFontSize(), 14);
});

test('scheduled font fit ignores stale sessions after switching or closing', () => {
  const switched = createFixture();
  const first = openAndActivate(switched, 'first');
  const second = switched.controller.openTab('second', 'second');
  switched.controller.makeTerminal(second);
  switched.controller.applyFontSize(18, false);
  const firstFits = first.fit.fitCalls;
  switched.controller.activate('second');
  const secondFits = second.fit.fitCalls;
  switched.flushFrame();
  assert.equal(first.fit.fitCalls, firstFits);
  assert.equal(second.fit.fitCalls, secondFits);

  switched.controller.applyFontSize(19, false);
  switched.controller.applyFontSize(20, false);
  assert.equal(switched.frames.length, 1);
  switched.flushFrame();
  assert.equal(first.fit.fitCalls, firstFits);
  assert.equal(second.fit.fitCalls, secondFits + 1);

  const closed = createFixture();
  const session = openAndActivate(closed, 'closing');
  closed.controller.applyFontSize(17, false);
  const fits = session.fit.fitCalls;
  closed.controller.closeTab('closing');
  assert.doesNotThrow(() => closed.flushFrame());
  assert.equal(session.fit.fitCalls, fits);
});

test('terminal input preserves UTF-8 and shortcut semantics', async () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'session-1');
  session.term.emitData('中文');
  assert.equal(new TextDecoder().decode(b64ToBytes(fixture.writes[0].b64)), '中文');

  const event = (key, extras = {}) => ({
    type: 'keydown', key, ctrlKey: false, metaKey: false, shiftKey: false,
    preventDefault() { this.prevented = true; }, ...extras,
  });
  assert.equal(session.term.emitKey(event('v', { ctrlKey: true })), false);
  assert.equal(session.term.emitKey(event('v', { ctrlKey: true, shiftKey: true })), false);
  assert.equal(session.term.emitKey(event('Insert', { shiftKey: true })), false);
  assert.equal(session.term.emitKey(event('Enter', { ctrlKey: true })), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(session.term.pastes, ['粘贴内容', '粘贴内容', '粘贴内容']);
  assert.equal(new TextDecoder().decode(b64ToBytes(fixture.writes.at(-1).b64)), '\n');
});

test('Shift leaves xterm input fallback available for a Sogou composed commit', () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'session-1');
  session.term.composition.active = true;

  session.term.emitKey({
    type: 'keydown', key: 'Shift', keyCode: 16,
    ctrlKey: false, metaKey: false, shiftKey: true,
    preventDefault() { this.prevented = true; },
  });
  assert.equal(session.term.composition.active, true);
  assert.deepEqual(session.term.composition.keydowns, [16]);
  assert.equal(session.term._core._keyDownSeen, false);
  session.term.emitInput({ data: 'abcd', inputType: 'insertText', composed: true });

  assert.deepEqual(fixture.writes.map(({ b64 }) => new TextDecoder().decode(b64ToBytes(b64))), ['abcd']);
});

test('legacy Shift keyCode preserves the composed input fallback', () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'session-1');
  session.term.composition.active = true;

  session.term.emitKey({
    type: 'keydown', key: 'Process', keyCode: 16,
    ctrlKey: false, metaKey: false, shiftKey: true,
  });
  session.term.emitInput({ data: 'abcd', inputType: 'insertText', composed: true });

  assert.deepEqual(fixture.writes.map(({ b64 }) => new TextDecoder().decode(b64ToBytes(b64))), ['abcd']);
});

test('Shift preserves an already-seen keydown while other keys still arm the input guard', () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'session-1');
  const core = session.term._core;

  core._keyDownSeen = true;
  session.term.emitKey({ type: 'keydown', key: 'Shift', keyCode: 16 });
  assert.equal(core._keyDownSeen, true);

  core._keyDownSeen = false;
  session.term.emitKey({ type: 'keydown', key: 'a', keyCode: 65 });
  assert.equal(core._keyDownSeen, true);
  session.term.emitInput({ data: 'a', inputType: 'insertText', composed: true });
  assert.deepEqual(fixture.writes, []);
});

test('native compositionend still commits text when no input event arrives', () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'session-1');
  session.term.composition.active = true;
  session.term.emitKey({ type: 'keydown', key: 'Shift', keyCode: 16 });
  session.term.textarea.value = '中文';
  session.term._core._compositionHelper.compositionend();

  assert.equal(session.term.composition.compositionEnds, 1);
  assert.deepEqual(fixture.writes.map(({ b64 }) => new TextDecoder().decode(b64ToBytes(b64))), ['中文']);
});

const contextEvent = () => ({
  preventDefault() { this.prevented = (this.prevented || 0) + 1; },
  stopPropagation() { this.stopped = (this.stopped || 0) + 1; },
});

test('right click copies one UTF-8 multiline selection and clears it after success', async () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'session-1');
  session.term.selection = '第一行🙂\nsecond line\n第三行';
  const event = contextEvent();

  session.host.emit('contextmenu', event);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(event.prevented, 1);
  assert.equal(event.stopped, 1);
  assert.deepEqual(fixture.clipboardWrites, ['第一行🙂\nsecond line\n第三行']);
  assert.equal(fixture.clipboardReads.length, 0);
  assert.deepEqual(session.term.pastes, []);
  assert.equal(session.term.clearSelectionCalls, 1);
  assert.equal(session.term.selection, '');
});

test('right click after native paste does not read or paste a second time', async () => {
  const clipboardText = '右键按下已粘贴🙂\n下一行';
  const fixture = createFixture({ clipboardText, pasteEmitsData: true });
  const session = openAndActivate(fixture, 'session-1');
  session.term.emitData(clipboardText);
  assert.equal(fixture.writes.length, 1);
  const event = contextEvent();

  session.host.emit('contextmenu', event);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(event.prevented, 1);
  assert.equal(event.stopped, 1);
  assert.equal(fixture.clipboardReads.length, 0);
  assert.deepEqual(fixture.clipboardWrites, []);
  assert.deepEqual(session.term.pastes, []);
  assert.equal(fixture.writes.length, 1);
});

test('contextmenu copy and keyboard paste failures are contained', async () => {
  const copyFixture = createFixture({
    writeClipboard: async () => { throw new Error('copy denied'); },
  });
  const copySession = openAndActivate(copyFixture, 'copy');
  copySession.term.selection = 'keep selected';
  const copyEvent = contextEvent();

  const pasteFixture = createFixture({
    readClipboard: async () => { throw new Error('paste denied'); },
  });
  const pasteSession = openAndActivate(pasteFixture, 'paste');
  const pasteEvent = {
    type: 'keydown', key: 'v', ctrlKey: true, metaKey: false, shiftKey: false,
    preventDefault() { this.prevented = true; },
  };

  await assert.doesNotReject(async () => {
    copySession.host.emit('contextmenu', copyEvent);
    pasteSession.term.emitKey(pasteEvent);
    await new Promise((resolve) => setImmediate(resolve));
  });

  assert.equal(copyEvent.prevented, 1);
  assert.equal(copyEvent.stopped, 1);
  assert.equal(copySession.term.selection, 'keep selected');
  assert.equal(copySession.term.clearSelectionCalls, 0);
  assert.deepEqual(copyFixture.statuses.at(-1), {
    message: '复制失败: Error: copy denied', kind: 'warn',
  });
  assert.equal(pasteEvent.prevented, true);
  assert.deepEqual(pasteSession.term.pastes, []);
  assert.deepEqual(pasteFixture.statuses.at(-1), {
    message: '粘贴失败: Error: paste denied', kind: 'warn',
  });
});


test('terminal supports Ctrl+Shift+C / Ctrl+Insert copy and Ctrl+=/-/0 font scaling without browser zoom', async () => {
  const fixture = createFixture();
  const session = openAndActivate(fixture, 'session-1');
  session.term.selection = 'copied log line';
  const key = (k, extras = {}) => ({
    type: 'keydown', key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
    preventDefault() { this.prevented = true; }, ...extras,
  });

  const copy1 = key('C', { ctrlKey: true, shiftKey: true });
  assert.equal(session.term.emitKey(copy1), false);
  assert.equal(copy1.prevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.clipboardWrites, ['copied log line']);
  assert.equal(fixture.writes.length, 0);

  session.term.selection = 'second copy';
  const copy2 = key('Insert', { ctrlKey: true });
  assert.equal(session.term.emitKey(copy2), false);
  assert.equal(copy2.prevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.clipboardWrites, ['copied log line', 'second copy']);

  session.term.selection = '';
  const emptyCopy = key('c', { ctrlKey: true, shiftKey: true });
  assert.equal(session.term.emitKey(emptyCopy), false);
  assert.equal(fixture.writes.length, 0);

  const zoomIn = key('=', { ctrlKey: true });
  assert.equal(session.term.emitKey(zoomIn), false);
  assert.equal(zoomIn.prevented, true);
  assert.equal(fixture.controller.getFontSize(), 15);

  const zoomOut = key('-', { ctrlKey: true });
  assert.equal(session.term.emitKey(zoomOut), false);
  assert.equal(fixture.controller.getFontSize(), 14);

  fixture.controller.applyFontSize(18, false);
  const zoomReset = key('0', { ctrlKey: true });
  assert.equal(session.term.emitKey(zoomReset), false);
  assert.equal(fixture.controller.getFontSize(), 14);
});

test('reference dragleave ignores child transitions and invalid drag refuses drop with single warning per drag', async () => {
  let refCalls = 0;
  const fixture = createFixture({
    referenceSession: async () => { refCalls += 1; },
  });
  const claude = openAndActivate(fixture, '00000000-0000-7000-8000-000000000001');
  claude.provider = 'claude';
  const child = {};
  claude.host.contains = (target) => target === child;

  const makeTransfer = () => {
    const store = new Map();
    return { dropEffect: '', setData: (k, v) => store.set(k, v), getData: (k) => store.get(k) || '' };
  };
  // Self-drop is refused without spamming repeated dragover warnings.
  const dtSelf = makeTransfer();
  beginReferenceDrag({ id: '00000000-0000-7000-8000-000000000001', provider: 'claude', dir: 'work', name: 'Self' }, { dataTransfer: dtSelf });
  const overSelf1 = { type: 'dragover', dataTransfer: dtSelf, preventDefault() { this.prevented = true; }, stopPropagation() {} };
  claude.host.emit('dragover', overSelf1);
  assert.equal(overSelf1.prevented, undefined, 'self-drop host must not preventDefault so browser refuses invalid drop');
  assert.equal(dtSelf.dropEffect, 'none');
  assert.equal(claude.host.classList.contains('is-reference-drop-target'), false);
  assert.equal(fixture.statuses.length, 1);
  assert.match(fixture.statuses[0].message, /自身终端/);

  const overSelf2 = { type: 'dragover', dataTransfer: dtSelf, preventDefault() { this.prevented = true; }, stopPropagation() {} };
  claude.host.emit('dragover', overSelf2);
  assert.equal(fixture.statuses.length, 1);

  const dropSelf = { type: 'drop', dataTransfer: dtSelf, preventDefault() {}, stopPropagation() {} };
  await claude.host.emit('drop', dropSelf);
  assert.equal(refCalls, 0);

  // Exited terminal refuses drop and warns once per new drag.
  claude.exited = true;
  const dtNext = makeTransfer();
  beginReferenceDrag({ id: 'codex:00000000-0000-7000-8000-000000000003', provider: 'codex', dir: 'work', name: 'RefNext' }, { dataTransfer: dtNext });
  claude.host.emit('dragover', { type: 'dragover', dataTransfer: dtNext, preventDefault() {}, stopPropagation() {} });
  assert.equal(fixture.statuses.length, 2);
  assert.match(fixture.statuses[1].message, /运行中的终端/);

  // Any live non-self terminal (including Claude receiving a Codex or Antigravity drag) accepts drop cleanly without flickering across internal xterm children.
  claude.exited = false;
  const dtCross = makeTransfer();
  beginReferenceDrag({ id: 'codex:00000000-0000-7000-8000-000000000002', provider: 'codex', dir: 'work', name: 'Ref2' }, { dataTransfer: dtCross });
  const overCross = { type: 'dragover', dataTransfer: dtCross, preventDefault() { this.prevented = true; }, stopPropagation() {} };
  claude.host.emit('dragover', overCross);
  assert.equal(overCross.prevented, true);
  assert.equal(dtCross.dropEffect, 'copy');
  assert.equal(claude.host.classList.contains('is-reference-drop-target'), true);
  claude.host.emit('dragleave', { relatedTarget: child });
  assert.equal(claude.host.classList.contains('is-reference-drop-target'), true, 'moving across internal xterm children must not flicker');
  claude.host.emit('dragleave', { relatedTarget: null });
  assert.equal(claude.host.classList.contains('is-reference-drop-target'), false);
});

test('terminal shows floating back-to-bottom button when scrolled up and tracks new output', () => {
  const makeNode = (tag) => {
    const listeners = new Map();
    const classes = new FakeClassList();
    return {
      tag, className: '', textContent: '', hidden: false, style: {}, children: [],
      classList: classes,
      setAttribute() {},
      appendChild(child) { this.children.push(child); return child; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      click() { listeners.get('click')?.({ preventDefault() {}, stopPropagation() {} }); },
    };
  };
  let scrollHandler = null;
  class ScrollFakeTerm extends FakeTerm {
    constructor(options) {
      super(options);
      this.buffer = { active: { baseY: 120, viewportY: 120 } };
      this.scrolledToBottom = 0;
    }
    onScroll(fn) { scrollHandler = fn; }
    scrollToBottom() {
      this.scrolledToBottom += 1;
      this.buffer.active.viewportY = this.buffer.active.baseY;
      scrollHandler?.();
    }
  }
  const state = createAppState();
  const controller = createTerminalController({
    state,
    backend: { TermWrite() {}, TermResize() {}, TermKill() {} },
    TerminalCtor: ScrollFakeTerm,
    FitAddonCtor: FakeFit,
    termOptions: createTermOptions(),
    themes: THEMES,
    documentRef: { documentElement: { style: { setProperty() {} } }, createElement: makeNode },
    hostFactory: () => new FakeHost(),
    appendHost() {},
  });
  const session = controller.openTab('scroll-1', 'Scroll');
  controller.activate('scroll-1');
  const backBtn = session.host.children.find(node => node.className === 'term-scroll-bottom');
  assert.ok(backBtn, 'back-to-bottom button should be mounted inside term-host');
  assert.equal(backBtn.hidden, true);

  session.term.buffer.active.viewportY = 40;
  scrollHandler();
  assert.equal(backBtn.hidden, false);
  assert.equal(backBtn.classList.contains('has-new'), false);

  controller.handleData('scroll-1', bytesToB64(new TextEncoder().encode('new line\n')));
  assert.equal(backBtn.classList.contains('has-new'), true);

  backBtn.click();
  assert.equal(session.term.scrolledToBottom, 1);
  assert.equal(backBtn.hidden, true);
  assert.equal(backBtn.classList.contains('has-new'), false);
});

test('overlay scrollbar thumb drag uses travel = trackHeight - thumbHeight and cleans up on pointercancel', () => {
  const docListeners = new Map();
  const makeNode = (tag) => {
    const listeners = new Map();
    const node = {
      tag, className: '', textContent: '', hidden: false, style: {}, children: [],
      classList: new FakeClassList(),
      setAttribute() {},
      appendChild(child) { this.children.push(child); return child; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      emit(type, ev) { return listeners.get(type)?.(ev); },
      getBoundingClientRect() {
        if (this.className === 'term-scrollbar-thumb') {
          return { top: parseFloat(this.style.top) || 0, height: parseFloat(this.style.height) || 0 };
        }
        return { top: 0, height: 706 };
      },
    };
    return node;
  };
  let scrollHandler = null;
  class RatioFakeTerm extends FakeTerm {
    constructor(options) {
      super(options);
      this.rows = 34;
      this.buffer = { active: { type: 'normal', baseY: 34, viewportY: 0 } };
    }
    onScroll(fn) { scrollHandler = fn; }
    scrollToLine(line) {
      this.buffer.active.viewportY = Math.max(0, Math.min(this.buffer.active.baseY, line));
      scrollHandler?.();
    }
  }
  const state = createAppState();
  const documentRef = {
    documentElement: { style: { setProperty() {} } },
    createElement: makeNode,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  };
  const controller = createTerminalController({
    state,
    backend: { TermWrite() {}, TermResize() {}, TermKill() {} },
    TerminalCtor: RatioFakeTerm,
    FitAddonCtor: FakeFit,
    termOptions: createTermOptions(),
    themes: THEMES,
    documentRef,
    hostFactory: () => new FakeHost(),
    appendHost() {},
  });
  const session = controller.openTab('ratio-1', 'Ratio');
  controller.activate('ratio-1');
  session.term.rows = 34;
  const track = session.host.children.find(node => node.className === 'term-scrollbar');
  const thumb = track.children[0];
  scrollHandler();

  // Short history: rows=34, baseY=34 -> thumbHeight = 353px, travel = 353px.
  // Dragging 353px down from viewportY=0 must reach exact baseY=34 (not 17).
  track.emit('pointerdown', { button: 0, target: thumb, clientY: 100, preventDefault() {}, stopPropagation() {} });
  assert.equal(track.classList.contains('is-dragging'), true);
  for (const fn of docListeners.get('pointermove') || []) fn({ clientY: 100 + 176.5 });
  assert.equal(session.term.buffer.active.viewportY, 17);
  for (const fn of docListeners.get('pointermove') || []) fn({ clientY: 100 + 353 });
  assert.equal(session.term.buffer.active.viewportY, 34);

  // pointercancel must stop dragging and detach document listeners cleanly.
  for (const fn of [...(docListeners.get('pointercancel') || [])]) fn({});
  assert.equal(track.classList.contains('is-dragging'), false);
  assert.equal(docListeners.get('pointermove')?.size || 0, 0);
  assert.equal(docListeners.get('pointercancel')?.size || 0, 0);

  // Deep scrollback with min-height clamp (24px): trackHeight=200, ratio=0.08 -> 16px clamps to 24px, travel=176.
  track.getBoundingClientRect = () => ({ top: 0, height: 200 });
  session.term.rows = 24;
  session.term.buffer.active.baseY = 5000;
  session.term.buffer.active.viewportY = 0;
  scrollHandler();
  assert.equal(thumb.style.height, '24.0px');
  track.emit('pointerdown', { button: 0, target: thumb, clientY: 50, preventDefault() {}, stopPropagation() {} });
  for (const fn of docListeners.get('pointermove') || []) fn({ clientY: 50 + 176 });
  assert.equal(session.term.buffer.active.viewportY, 5000);
  for (const fn of [...(docListeners.get('pointerup') || [])]) fn({});
});

test('real xterm 5.5.0 intercepts Alt+2 via onShortcut with zero TermWrite bytes and hides/restores scrollbar across ESC[?1049h/l', async (t) => {
  globalThis.self ??= globalThis;
  const { createRequire } = await import('node:module');
  const { Terminal } = createRequire(import.meta.url)('@xterm/xterm');

  class HeadlessRealXterm extends Terminal {
    constructor(options) {
      super({ ...options, cols: 80, rows: 10, scrollback: 200 });
    }
    loadAddon() {}
    open() {}
    focus() {}
  }

  const makeNode = (tag) => ({
    tag, className: '', textContent: '', hidden: false, style: {}, children: [],
    classList: new FakeClassList(),
    setAttribute() {},
    appendChild(child) { this.children.push(child); return child; },
    addEventListener() {},
    getBoundingClientRect: () => ({ top: 0, height: 300 }),
  });

  const writes = [];
  const shortcuts = [];
  const state = createAppState();
  const controller = createTerminalController({
    state,
    backend: {
      TermWrite: (token, b64) => writes.push({ token, b64 }),
      TermResize() {},
      TermKill() {},
    },
    TerminalCtor: HeadlessRealXterm,
    FitAddonCtor: FakeFit,
    termOptions: createTermOptions(),
    themes: THEMES,
    onShortcut: (ev) => {
      if (ev.altKey && ev.key === '2') {
        shortcuts.push('Alt+2');
        ev.preventDefault?.();
        return true;
      }
      return false;
    },
    documentRef: { documentElement: { style: { setProperty() {} } }, createElement: makeNode },
    hostFactory: () => new FakeHost(),
    appendHost() {},
  });

  const session = controller.openTab('real-xterm-1', 'Real');
  t.after(() => controller.disposeSession('real-xterm-1'));
  controller.activate('real-xterm-1');
  const backBtn = session.host.children.find(node => node.className === 'term-scroll-bottom');
  const track = session.host.children.find(node => node.className === 'term-scrollbar');

  // F02: Alt+2 passes through real xterm _core._keyDown and is blocked before any TermWrite occurs.
  const alt2 = {
    type: 'keydown', key: '2', code: 'Digit2', keyCode: 50,
    altKey: true, ctrlKey: false, shiftKey: false, metaKey: false,
    preventDefault() { this.prevented = true; }, stopPropagation() {},
  };
  session.term._core._keyDown(alt2);
  assert.deepEqual(shortcuts, ['Alt+2']);
  assert.equal(alt2.prevented, true);
  assert.equal(writes.length, 0, 'Alt+2 shortcut must never leak ESC+2 into PTY');

  // F08: Write scrollback in normal buffer, scroll up, then enter and exit alternate screen buffer.
  let lines = '';
  for (let i = 1; i <= 30; i++) lines += `line ${i}\r\n`;
  controller.handleData('real-xterm-1', bytesToB64(new TextEncoder().encode(lines)));
  await new Promise((resolve) => session.term.write('', resolve));
  assert.ok(session.term.buffer.active.baseY > 0);

  session.term._core.buffer.ydisp = 0;
  session.term._core._onScroll.fire(0);
  assert.equal(backBtn.hidden, false);
  assert.equal(track.hidden, false);

  // Enter alternate screen buffer (ESC[?1049h): both back-to-bottom pill and overlay scrollbar must hide.
  controller.handleData('real-xterm-1', bytesToB64(new TextEncoder().encode('\x1b[?1049hFull-screen TUI')));
  await new Promise((resolve) => session.term.write('', resolve));
  assert.equal(session.term.buffer.active.type, 'alternate');
  assert.equal(backBtn.hidden, true);
  assert.equal(track.hidden, true);

  // Exit alternate screen buffer (ESC[?1049l): scrolled-up normal buffer restores both controls.
  controller.handleData('real-xterm-1', bytesToB64(new TextEncoder().encode('\x1b[?1049l')));
  await new Promise((resolve) => session.term.write('', resolve));
  assert.equal(session.term.buffer.active.type, 'normal');
  assert.equal(backBtn.hidden, false);
  assert.equal(track.hidden, false);
});

test('exit status formatting handles normal, nonzero, signed and unsigned Windows NTSTATUS codes', () => {
  assert.equal(formatExitCode(0), '0');
  assert.equal(formatExitCode(1), '1');
  assert.equal(formatExitCode(42), '42');
  assert.equal(formatExitCode(0xC0000005), '0xC0000005（内存访问冲突）');
  assert.equal(formatExitCode(-1073741819), '0xC0000005（内存访问冲突）');
  assert.equal(formatExitCode(0xC00000FD), '0xC00000FD（栈溢出）');
  assert.equal(formatExitCode(0xC0000409), '0xC0000409（栈缓冲区异常）');
  assert.equal(formatExitCode(0xC000013A), '0xC000013A（控制台中断）');
  assert.equal(formatExitCode(0xC0000374), '0xC0000374');
  assert.deepEqual(normalizeExitInfo(undefined), { killed: false, hasCode: false, code: null, abnormal: false });
  assert.deepEqual(normalizeExitInfo({ code: 0, hasCode: true }), { killed: false, hasCode: true, code: 0, abnormal: false });
  assert.deepEqual(normalizeExitInfo({ code: 1, hasCode: true, killed: true }), { killed: true, hasCode: true, code: 1, abnormal: false });
  assert.equal(formatExitBannerText(normalizeExitInfo({ code: 0xC0000005, hasCode: true })), '进程异常退出 · 退出码 0xC0000005（内存访问冲突）');
});

test('abnormal exit preserves terminal output, suppresses further writes, renders exit banner and reopens in place', async () => {
  const makeNode = (tag) => {
    const listeners = new Map();
    const classes = new Set();
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      title: '',
      type: '',
      disabled: false,
      children: [],
      parentNode: null,
      attributes: new Map(),
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        contains: (n) => classes.has(n),
        toggle: (n, on) => (on ? classes.add(n) : classes.delete(n)),
      },
      setAttribute: (k, v) => node.attributes.set(k, String(v)),
      appendChild: (child) => { child.parentNode = node; node.children.push(child); return child; },
      remove: () => {
        if (!node.parentNode) return;
        node.parentNode.children = node.parentNode.children.filter((item) => item !== node);
        node.parentNode = null;
      },
      addEventListener: (name, fn) => listeners.set(name, fn),
      click: (ev = { stopPropagation() {} }) => listeners.get('click')?.(ev),
    };
    return node;
  };

  let resolveReopen;
  const reopenCalls = [];
  const state = createAppState();
  const writes = [];
  const statuses = [];
  const exits = [];
  const killed = [];
  const controller = createTerminalController({
    state,
    backend: {
      TermWrite: (token, b64) => writes.push({ token, b64 }),
      TermResize() {},
      TermKill: (token) => killed.push(token),
    },
    TerminalCtor: FakeTerm,
    FitAddonCtor: FakeFit,
    termOptions: createTermOptions(),
    themes: THEMES,
    setStatus: (msg, cls) => statuses.push({ msg, cls }),
    onExit: (token) => exits.push(token),
    onReopen: (session) => {
      reopenCalls.push({ token: session.token, reopenId: session.reopenId, reopenNew: session.reopenNew });
      return new Promise((resolve) => { resolveReopen = resolve; });
    },
    documentRef: { documentElement: { style: { setProperty() {} } }, createElement: makeNode },
    hostFactory: () => new FakeHost(),
    appendHost() {},
  });

  // 1. Formal session crashes with 0xC0000005.
  const formal = controller.openTab('antigravity:b22', '添加右键同步功能建议');
  formal.dir = 'D:/plug/fyne-sidebar';
  formal.provider = 'antigravity';
  controller.activate('antigravity:b22');
  controller.handleExit('antigravity:b22', { code: 0xC0000005, hasCode: true });

  assert.equal(formal.exited, true);
  assert.equal(formal.exitInfo.abnormal, true);
  assert.equal(formal.term.disposed, false, 'terminal screen must be preserved on exit');
  assert.equal(formal.host.classList.contains('is-exited'), true);
  formal.term.emitData('怎么退出了\r');
  assert.equal(writes.length, 0, 'exited terminal must not forward input to PTY');
  assert.match(statuses.at(-1).msg, /0xC0000005（内存访问冲突）/);

  const banner = formal.host.children.find((node) => node.className === 'term-exit-banner');
  assert.ok(banner);
  assert.equal(banner.classList.contains('is-abnormal'), true);
  assert.equal(banner.children[0].textContent, '进程异常退出 · 退出码 0xC0000005（内存访问冲突）');
  const [reopenBtn, dismissBtn] = banner.children[1].children;
  assert.equal(reopenBtn.textContent, '重新打开');

  // Reopen disables button while in-flight and restores it when reopen returns false.
  const clicking = reopenBtn.click();
  assert.equal(reopenBtn.disabled, true);
  assert.equal(reopenBtn.textContent, '正在重新打开…');
  resolveReopen(false);
  await clicking;
  assert.equal(reopenBtn.disabled, false);
  assert.equal(reopenBtn.textContent, '重新打开');
  assert.deepEqual(reopenCalls[0], { token: 'antigravity:b22', reopenId: 'antigravity:b22', reopenNew: undefined });

  // Dismiss button closes and disposes the exited terminal.
  dismissBtn.click();
  assert.equal(state.terminals.has('antigravity:b22'), false);
  assert.deepEqual(killed, ['antigravity:b22']);

  // 2. Paired temporary session crashes abnormally: mappings clear, but screen & reopenId stay.
  const paired = controller.openTab('new-antigravity-1', '新建 AG');
  paired.dir = 'D:/plug/fyne-sidebar';
  paired.provider = 'antigravity';
  state.newToReal.set('new-antigravity-1', 'antigravity:real-1');
  state.realToNew.set('antigravity:real-1', 'new-antigravity-1');
  controller.activate('new-antigravity-1');
  controller.handleExit('new-antigravity-1', { code: 0xC0000005, hasCode: true });
  assert.equal(state.newToReal.has('new-antigravity-1'), false);
  assert.equal(state.realToNew.has('antigravity:real-1'), false);
  assert.equal(state.terminals.get('new-antigravity-1'), paired);
  assert.equal(paired.exited, true);
  assert.equal(paired.reopenId, 'antigravity:real-1');

  // 3. Unpaired temporary session crashes abnormally on startup: screen stays with relaunch info.
  const fresh = controller.openTab('new-antigravity-2', 'AG 新会话');
  fresh.dir = 'D:/plug/fyne-sidebar';
  fresh.provider = 'antigravity';
  state.pendingNew.push({ token: 'new-antigravity-2', dir: 'D:/plug/fyne-sidebar', provider: 'antigravity' });
  controller.activate('new-antigravity-2');
  controller.handleExit('new-antigravity-2', { code: 1, hasCode: true });
  assert.equal(state.pendingNew.length, 0);
  assert.equal(state.terminals.get('new-antigravity-2'), fresh);
  assert.deepEqual(fresh.reopenNew, { dir: 'D:/plug/fyne-sidebar', provider: 'antigravity' });
  const freshBanner = fresh.host.children.find((node) => node.className === 'term-exit-banner');
  assert.equal(freshBanner.children[1].children[0].textContent, '重新启动');

  // 4. Normal exit (code 0) of a temporary session still disposes cleanly as before.
  const cleanNew = controller.openTab('new-antigravity-3', '正常退出');
  state.pendingNew.push({ token: 'new-antigravity-3', dir: 'D:/plug/fyne-sidebar', provider: 'antigravity' });
  controller.activate('new-antigravity-3');
  controller.handleExit('new-antigravity-3', { code: 0, hasCode: true });
  assert.equal(state.terminals.has('new-antigravity-3'), false);
  assert.equal(cleanNew.term.disposed, true);
  assert.ok(exits.includes('new-antigravity-3'));
});

test('exited terminal blocks Ctrl+Enter, paste, onData, and TermResize while keeping copy enabled', async () => {
  const state = createAppState();
  const writes = [];
  const resizes = [];
  let clipboardReads = 0;
  const copied = [];
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      title: '',
      disabled: false,
      children: [],
      attributes: new Map(),
      listeners: new Map(),
      classList: new FakeClassList(),
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      addEventListener(name, fn) { this.listeners.set(name, fn); },
      setAttribute(name, value) { this.attributes.set(name, value); },
      remove() { this.removed = true; },
    };
    return node;
  };
  const controller = createTerminalController({
    state,
    backend: {
      TermWrite: (token, b64) => writes.push([token, b64]),
      TermResize: (token, cols, rows) => resizes.push([token, cols, rows]),
      TermKill: () => {},
    },
    TerminalCtor: FakeTerm,
    FitAddonCtor: FakeFit,
    termOptions: createTermOptions(),
    themes: THEMES,
    readClipboard: async () => { clipboardReads += 1; return 'pasted-text'; },
    writeClipboard: async (text) => { copied.push(text); },
    documentRef: { documentElement: { style: { setProperty() {} } }, createElement: makeNode },
    hostFactory: () => new FakeHost(),
    appendHost() {},
  });

  const session = controller.openTab('claude-1', 'Claude');
  controller.activate('claude-1');
  resizes.length = 0;

  controller.handleExit('claude-1', { code: 42, hasCode: true });
  assert.equal(session.exited, true);

  // Ordinary input, Ctrl+Enter, Ctrl+V, Shift+Insert, and stale writeTerm must all be ignored.
  session.term.emitData('hello');
  session.term.keyHandler({ type: 'keydown', ctrlKey: true, key: 'Enter', preventDefault() {} });
  session.term.keyHandler({ type: 'keydown', ctrlKey: true, key: 'v', preventDefault() {} });
  session.term.keyHandler({ type: 'keydown', shiftKey: true, key: 'Insert', preventDefault() {} });
  controller.writeTerm(session, 'direct');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(writes, []);
  assert.equal(clipboardReads, 0, 'exited terminal must not read clipboard on paste shortcut');

  // Local fit after exit must not emit TermResize to the backend.
  controller.fitAndSync(session);
  assert.deepEqual(resizes, []);

  // Copy shortcut still copies selected crash output.
  session.term.selection = 'fatal error 0xC0000005';
  session.term.keyHandler({ type: 'keydown', ctrlKey: true, shiftKey: true, key: 'C', preventDefault() {}, stopPropagation() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(copied, ['fatal error 0xC0000005']);
});
