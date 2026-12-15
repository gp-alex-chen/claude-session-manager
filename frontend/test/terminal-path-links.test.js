import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createPathLinkProvider } from '../src/terminal/path-links.js';
import { createPathMenu } from '../src/terminal/path-menu.js';

globalThis.self ??= globalThis;
const { Terminal } = createRequire(import.meta.url)('@xterm/xterm');

async function writeTerminal(t, output, cols) {
  const term = new Terminal({ cols, rows: 8 });
  t.after(() => term.dispose());
  await new Promise((resolve) => term.write(output, resolve));
  return term;
}

function linksOn(provider, row) {
  let links;
  provider.provideLinks(row, (value) => { links = value; });
  return links;
}

test('terminal paths are extracted from displayed text and retain their cell ranges', async (t) => {
  const term = await writeTerminal(t,
    '\x1b[4:4moutputs/windows/portable\x1b[0m，(src/main.go:12:3) D:\\out\\build.exe build.log ../..\r\n'
    + 'src/cache.go:316–330\r\n'
    + 'https://example.com/main.go \\\\server\\share\\out.exe C:relative.exe v1.5.1 (L316) 普通文本', 100);
  const calls = [];
  const provider = createPathLinkProvider(term, (...args) => calls.push(args));
  const links = linksOn(provider, 1);
  assert.deepEqual(links.map(({ text }) => text),
    ['outputs/windows/portable', 'src/main.go:12:3', 'D:\\out\\build.exe', 'build.log', '../..']);
  assert.deepEqual(links[0].range, { start: { x: 1, y: 1 }, end: { x: 24, y: 1 } });
  assert.deepEqual(linksOn(provider, 2).map(({ text }) => text), ['src/cache.go:316–330']);
  assert.equal(linksOn(provider, 3), undefined);
  assert.equal(calls.length, 0);
  const click = { button: 0, ctrlKey: false };
  links[0].activate(click, links[0].text);
  assert.deepEqual(calls, [[click, 'outputs/windows/portable']]);
});

test('both rows of a soft-wrapped path link to the full path with spaces and wide characters', async (t) => {
  const term = await writeTerminal(t, '产物 "./输出目录/构建 文件.exe"', 20);
  assert.equal(term.buffer.active.getLine(1).isWrapped, true);
  const provider = createPathLinkProvider(term, () => {});
  for (const row of [1, 2]) {
    const [link] = linksOn(provider, row);
    assert.equal(link.text, './输出目录/构建 文件.exe');
    assert.deepEqual(link.range, { start: { x: 7, y: 1 }, end: { x: 11, y: 2 } });
  }
});

test('path menu ignores scroll from other panes, closes on own host or document scroll, and respects inert modals', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  let removed = 0;
  function makeNode(tag) {
    const node = {
      tag, className: '', textContent: '', title: '', style: {}, children: [], listeners: new Map(),
      attributes: new Map(),
      setAttribute(k, v) { this.attributes.set(k, v); },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      contains(target) { return target === this || this.children.some(c => c.contains?.(target)); },
      addEventListener(type, fn) { this.listeners.set(type, fn); },
      getBoundingClientRect: () => ({ width: 160, height: 100 }),
      focus() { documentRef.activeElement = this; },
      remove() {
        removed += 1;
        const idx = documentRef.body.children.indexOf(this);
        if (idx >= 0) documentRef.body.children.splice(idx, 1);
      },
    };
    return node;
  }
  const documentRef = {
    body: makeNode('body'),
    documentElement: { clientWidth: 1200, clientHeight: 800 },
    activeElement: null,
    createElement: makeNode,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    defaultView: {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
    },
  };
  const workspaceRoot = { inert: false };
  const hostA = makeNode('div');
  const hostAChild = makeNode('div');
  hostA.appendChild(hostAChild);
  const hostB = makeNode('div');
  const sessionA = { visible: true, dir: 'work', host: hostA, term: { getSelection: () => '', focus() {} } };
  const menu = createPathMenu(documentRef, async () => {}, () => {}, async () => {}, workspaceRoot);

  // Blocked while modal marks workspace inert.
  workspaceRoot.inert = true;
  menu.show(sessionA, { button: 0, clientX: 40, clientY: 50 }, 'src/main.go');
  assert.equal(documentRef.body.children.length, 0);

  workspaceRoot.inert = false;
  menu.show(sessionA, { button: 0, clientX: 40, clientY: 50 }, 'src/main.go');
  assert.equal(documentRef.body.children.length, 1);

  // Scroll inside another pane must NOT dismiss path menu.
  for (const fn of docListeners.get('scroll') || []) fn({ target: hostB });
  assert.equal(documentRef.body.children.length, 1);

  // Keydown when activeElement moved outside the menu (e.g. into a modal) must not steal End/Home/Escape.
  const externalInput = makeNode('input');
  documentRef.activeElement = externalInput;
  let prevented = false;
  for (const fn of docListeners.get('keydown') || []) fn({ key: 'End', preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(documentRef.activeElement, externalInput);

  // Scroll inside source terminal host dismisses the menu cleanly.
  for (const fn of docListeners.get('scroll') || []) fn({ target: hostAChild });
  assert.equal(documentRef.body.children.length, 0);
  assert.equal(removed, 1);

  // Reopen and verify document scroll also dismisses it.
  menu.show(sessionA, { button: 0, clientX: 40, clientY: 50 }, 'src/main.go');
  assert.equal(documentRef.body.children.length, 1);
  for (const fn of docListeners.get('scroll') || []) fn({ target: documentRef });
  assert.equal(documentRef.body.children.length, 0);
});
