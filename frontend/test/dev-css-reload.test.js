import test from 'node:test';
import assert from 'node:assert/strict';

import { createDevCssReloader } from '../src/app/dev-css-reload.js';

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.rel = '';
    this.href = '';
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.children.length
      ? this.parentNode.children[idx + 1]
      : null;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, reference) {
    child.parentNode = this;
    if (!reference) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(reference);
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'rel') this.rel = String(value);
    if (name === 'href') this.href = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
  }
  removeEventListener(name, fn) {
    this.listeners.get(name)?.delete(fn);
  }
  dispatch(name) {
    for (const fn of [...(this.listeners.get(name) || [])]) fn();
  }
}

function makeDoc(initialLinks = [{ rel: 'stylesheet', href: 'main.css' }]) {
  const head = new FakeElement('head');
  for (const spec of initialLinks) {
    const link = new FakeElement('link');
    link.setAttribute('rel', spec.rel);
    link.setAttribute('href', spec.href);
    head.appendChild(link);
  }
  return {
    head,
    createElement: (tag) => new FakeElement(tag),
    querySelectorAll: (selector) => {
      if (selector !== 'link[rel="stylesheet"]') return [];
      return head.children.filter((node) => node.tagName === 'LINK' && node.getAttribute('rel') === 'stylesheet');
    },
  };
}

test('createDevCssReloader swaps main.css atomically after load without FOUC and preserves base href', () => {
  const doc = makeDoc([
    { rel: 'stylesheet', href: 'other.css' },
    { rel: 'stylesheet', href: 'main.css' },
  ]);
  const initialOther = doc.head.children[0];
  const initialMain = doc.head.children[1];
  const applied = [];
  let clock = 1000;

  const reloader = createDevCssReloader({
    documentRef: doc,
    now: () => ++clock,
    onApplied: (info) => applied.push(info),
  });

  assert.equal(reloader.reload({ updatedAt: 1700000000000 }), true);
  assert.equal(doc.head.children.length, 3);
  assert.equal(doc.head.children[0], initialOther);
  assert.equal(doc.head.children[1], initialMain, 'old stylesheet stays attached until new one loads');
  const firstNext = doc.head.children[2];
  assert.equal(firstNext.getAttribute('href'), 'main.css?t=1700000000000-1');
  assert.equal(applied.length, 0);

  // Simulate load completion: old link removed, new link active, onApplied fired.
  firstNext.dispatch('load');
  assert.deepEqual(doc.head.children, [initialOther, firstNext]);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].href, 'main.css?t=1700000000000-1');

  // Second reload strips prior ?t= query cleanly and uses fallback clock when payload omitted.
  assert.equal(reloader.reload(), true);
  assert.equal(doc.head.children.length, 3);
  const secondNext = doc.head.children[2];
  assert.equal(secondNext.getAttribute('href'), 'main.css?t=1001-2');
  secondNext.dispatch('load');
  assert.deepEqual(doc.head.children, [initialOther, secondNext]);
  assert.equal(applied.length, 2);
});

test('createDevCssReloader preserves existing stylesheet when replacement fails to load', () => {
  const doc = makeDoc();
  const initialMain = doc.head.children[0];
  let appliedCount = 0;

  const reloader = createDevCssReloader({
    documentRef: doc,
    onApplied: () => { appliedCount += 1; },
  });

  assert.equal(reloader.reload({ updatedAt: 500 }), true);
  const failedLink = doc.head.children[1];
  failedLink.dispatch('error');

  assert.deepEqual(doc.head.children, [initialMain]);
  assert.equal(appliedCount, 0);
  assert.equal(failedLink.listeners.get('load')?.size ?? 0, 0);
  assert.equal(failedLink.listeners.get('error')?.size ?? 0, 0);
});

test('createDevCssReloader cancels superseded pending link on rapid reloads', () => {
  const doc = makeDoc();
  const initialMain = doc.head.children[0];
  const applied = [];

  const reloader = createDevCssReloader({
    documentRef: doc,
    onApplied: (info) => applied.push(info.href),
  });

  reloader.reload({ updatedAt: 100 });
  const firstPending = doc.head.children[1];
  const firstLoadListeners = [...(firstPending.listeners.get('load') || [])];

  reloader.reload({ updatedAt: 200 });
  const secondPending = doc.head.children[1];
  assert.deepEqual(doc.head.children, [initialMain, secondPending]);
  assert.equal(firstPending.parentNode, null);
  assert.equal(firstPending.listeners.get('load')?.size ?? 0, 0);

  // Even if an old listener were invoked manually, stale revision must be ignored.
  for (const fn of firstLoadListeners) fn();
  assert.deepEqual(doc.head.children, [initialMain, secondPending]);
  assert.deepEqual(applied, []);

  secondPending.dispatch('load');
  assert.deepEqual(doc.head.children, [secondPending]);
  assert.deepEqual(applied, ['main.css?t=200-2']);
});

test('createDevCssReloader stop cleans up pending swap while remaining restartable', () => {
  const doc = makeDoc();
  const initialMain = doc.head.children[0];
  let appliedCount = 0;

  const reloader = createDevCssReloader({
    documentRef: doc,
    onApplied: () => { appliedCount += 1; },
  });

  reloader.reload({ updatedAt: 300 });
  const pending = doc.head.children[1];
  const staleHandlers = [...(pending.listeners.get('load') || [])];
  reloader.stop();

  assert.deepEqual(doc.head.children, [initialMain]);
  for (const fn of staleHandlers) fn();
  assert.equal(appliedCount, 0);

  // Subsequent reload after restart works normally.
  assert.equal(reloader.reload({ updatedAt: 400 }), true);
  const next = doc.head.children[1];
  next.dispatch('load');
  assert.deepEqual(doc.head.children, [next]);
  assert.equal(appliedCount, 1);
});

test('createDevCssReloader appends into head when no initial link exists and no-ops without head', () => {
  const emptyDoc = makeDoc([]);
  const reloader = createDevCssReloader({ documentRef: emptyDoc });
  assert.equal(reloader.reload({ updatedAt: 999 }), true);
  assert.equal(emptyDoc.head.children.length, 1);
  assert.equal(emptyDoc.head.children[0].getAttribute('href'), 'main.css?t=999-1');

  const headlessReloader = createDevCssReloader({ documentRef: { createElement: () => new FakeElement('link') } });
  assert.equal(headlessReloader.reload({ updatedAt: 999 }), false);
});
