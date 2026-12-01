import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppState } from '../src/state/app-state.js';
import { createTerminalController } from '../src/terminal/controller.js';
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
      ReferenceCodexSession: options.referenceSession,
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
  assert.deepEqual(menu.children.map((button) => button.textContent), ['直接打开', '打开文件夹']);
  assert.equal(menu.style.left, '650px');
  assert.equal(menu.style.top, '540px');
  assert.equal(calls.length, 0);
  await menu.children[1].emit('click', {});
  assert.deepEqual(calls, [[session.dir, label, 'folder']]);
  assert.equal(body.children.length, 0);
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
  await body.children[0].children[0].emit('click', {});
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
  await body.children[0].children[0].emit('click', {});
  handler.activate(click, uri + '#L200', range);
  await body.children[0].children[0].emit('click', {});
  assert.deepEqual(calls, [[session.dir, uri + '#L316', 'open'], [session.dir, uri + '#L200', 'open']]);
});

function referenceDrag() {
  const values = new Map();
  const dataTransfer = { setData: (k, v) => values.set(k, v), getData: k => values.get(k) || '' };
  beginReferenceDrag({ id: 'codex:01900000-0000-7000-8000-000000000001', provider: 'codex' }, { dataTransfer });
  return { dataTransfer, preventDefault() {}, stopPropagation() {} };
}

test('dropping a session references the exact target terminal without submitting its draft', async () => {
  const calls = [];
  const fixture = createFixture({ referenceSession: async (...args) => {
    calls.push(args); return { reference: 'ref_' + 'a'.repeat(32), sessionId: '01900000-0000-7000-8000-000000000001', name: 'Referenced fixture' };
  } });
  const session = openAndActivate(fixture, 'new-codex-target'); session.provider = 'codex';
  session.term.textarea.value = 'Existing draft';
  await session.host.emit('drop', referenceDrag());
  assert.deepEqual(calls, [['new-codex-target', 'codex:01900000-0000-7000-8000-000000000001']]);
  assert.equal(session.term.pastes.length, 1);
  assert.equal(session.term.pastes[0], '[@Referenced fixture](thread://01900000-0000-7000-8000-000000000001) ');
  assert.doesNotMatch(session.term.pastes[0], /[\r\n\x1b]/);
  assert.equal(session.term.textarea.value, 'Existing draft');
  assert.deepEqual(fixture.writes, []);
});

test('a late reference cannot paste into a closed, moved, or switched terminal', async () => {
  for (const change of [s => { s.exited = true; }, s => { s.host.parentNode = {}; }, (s, f) => { f.state.newToReal.set(s.token, 'codex:new-identity'); }]) {
    let resolve;
    const fixture = createFixture({ referenceSession: () => new Promise(done => { resolve = done; }) });
    const session = openAndActivate(fixture, 'new-codex-late'); session.provider = 'codex';
    const pending = session.host.emit('drop', referenceDrag());
    change(session, fixture);
    resolve({ reference: 'ref_' + 'a'.repeat(32), name: 'Fixture' });
    await pending;
    assert.deepEqual(session.term.pastes, []);
  }
});

test('unsupported terminals and failed grants never paste a misleading reference', async () => {
  const fixture = createFixture({ referenceSession: async () => { throw Error('not authorized'); } });
  const session = openAndActivate(fixture);
  await session.host.emit('drop', referenceDrag());
  session.provider = 'codex';
  await session.host.emit('drop', referenceDrag());
  assert.deepEqual(session.term.pastes, []);
  assert.equal(fixture.statuses.length, 2);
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
