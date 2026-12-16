import test from 'node:test';
import assert from 'node:assert/strict';
import { syncSessionInlineMetadata, disposeSessionInlineMetadata } from '../src/sessions/inline-meta.js';

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    contains: (name) => set.has(name),
    toggle: (name, force) => (force === undefined ? (set.has(name) ? (set.delete(name), false) : (set.add(name), true)) : (force ? (set.add(name), true) : (set.delete(name), false))),
  };
}

function makeStyle() {
  const props = new Map();
  return {
    setProperty: (k, v) => props.set(k, String(v)),
    getPropertyValue: (k) => props.get(k) || '',
    removeProperty: (k) => props.delete(k),
  };
}

function makeFixture({ listWidth = 240, rows = [] } = {}) {
  const resizeCallbacks = [];
  const disconnected = [];
  const frames = [];
  const canceledFrames = [];
  let nextFrameId = 1;
  let currentWidth = listWidth;

  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      resizeCallbacks.push(this);
    }
    observe(node) { this.observed.push(node); }
    disconnect() { disconnected.push(this); }
    trigger() { this.cb([]); }
  }

  const windowRef = {
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame(cb) {
      const id = nextFrameId++;
      frames.push({ id, cb });
      return id;
    },
    cancelAnimationFrame(id) {
      canceledFrames.push(id);
    },
  };

  const documentRef = {
    defaultView: windowRef,
    createRange() {
      let target = null;
      return {
        selectNodeContents(el) { target = el; },
        getClientRects() { return target?._rects || []; },
      };
    },
  };

  const items = rows.map((spec) => {
    const nameText = {
      ownerDocument: documentRef,
      _box: spec.box || { left: 34, width: 190, height: 33 },
      _rects: spec.rects || [],
      clientHeight: spec.clientHeight ?? 33,
      scrollHeight: spec.scrollHeight ?? 33,
      getBoundingClientRect() { return this._box; },
    };
    const meta = { hidden: Boolean(spec.metaHidden) };
    const status = {
      hidden: Boolean(spec.statusHidden),
      scrollWidth: spec.statusWidth ?? 56,
      getBoundingClientRect() { return { width: this.scrollWidth }; },
    };
    const more = { hidden: spec.moreHidden ?? false };
    const close = { hidden: spec.closeHidden ?? false };
    const parts = {
      '.s-time': meta,
      '.s-name-text': nameText,
      '.s-status': status,
      '.s-more': more,
      '.s-close': close,
    };
    return {
      classList: makeClassList(spec.classes || ['session-item']),
      style: makeStyle(),
      querySelector: (selector) => parts[selector] || null,
      parts,
    };
  });

  const listRoot = {
    ownerDocument: documentRef,
    getBoundingClientRect: () => ({ width: currentWidth, height: 400 }),
    querySelectorAll: (selector) => (selector === '.session-item' ? items : []),
  };

  return {
    listRoot,
    items,
    setListWidth(w) { currentWidth = w; },
    triggerResize() { for (const ro of resizeCallbacks) ro.trigger(); },
    flushFrames() {
      while (frames.length) {
        const next = frames.shift();
        next.cb();
      }
    },
    resizeCallbacks,
    disconnected,
    canceledFrames,
  };
}

test('single-line title keeps status on its own second line while 2-line title with room pulls status inline', () => {
  const f = makeFixture({
    rows: [
      {
        // Single-line title: 1 visual line -> must NOT inline metadata.
        box: { left: 34, width: 190, height: 17 },
        rects: [{ top: 10, bottom: 26, left: 34, right: 180, width: 146, height: 16 }],
        clientHeight: 17, scrollHeight: 17,
      },
      {
        // 2-line wrapped title with 1 char ("动", 12px wide) on line 2 -> fits inline cleanly.
        box: { left: 34, width: 190, height: 33 },
        rects: [
          { top: 40, bottom: 56, left: 34, right: 210, width: 176, height: 16 },
          { top: 56, bottom: 72, left: 34, right: 46, width: 12, height: 16 },
        ],
        clientHeight: 33, scrollHeight: 33,
        statusWidth: 56,
      },
    ],
  });
  let layoutChanges = 0;
  syncSessionInlineMetadata(f.listRoot, { onLayoutChange: () => { layoutChanges += 1; } });

  const [singleRow, wrappedRow] = f.items;
  assert.equal(singleRow.classList.contains('inline-meta'), false);
  assert.equal(singleRow.style.getPropertyValue('--inline-meta-offset'), '');

  assert.equal(wrappedRow.classList.contains('inline-meta'), true);
  assert.equal(wrappedRow.style.getPropertyValue('--inline-meta-offset'), '20px');
  assert.equal(layoutChanges, 1);

  disposeSessionInlineMetadata(f.listRoot);
});

test('clamped 3-line titles and crowded line-2 titles stay on a separate metadata row to avoid overlap with text or actions', () => {
  const f = makeFixture({
    rows: [
      {
        // 3+ line title clamped by -webkit-line-clamp: 2 (scrollHeight > clientHeight).
        box: { left: 34, width: 190, height: 33 },
        rects: [
          { top: 10, bottom: 26, left: 34, right: 224, width: 190, height: 16 },
          { top: 26, bottom: 42, left: 34, right: 90, width: 56, height: 16 },
        ],
        clientHeight: 33, scrollHeight: 49,
      },
      {
        // Unclamped 2-line title, but line 2 is 100px wide: remaining = 190 - (100 + 8) = 82px < 56 (status) + 44 (more+close).
        box: { left: 34, width: 190, height: 33 },
        rects: [
          { top: 60, bottom: 76, left: 34, right: 220, width: 186, height: 16 },
          { top: 76, bottom: 92, left: 34, right: 134, width: 100, height: 16 },
        ],
        clientHeight: 33, scrollHeight: 33,
        statusWidth: 56, moreHidden: false, closeHidden: false,
      },
      {
        // Same 100px line 2 on a review-context row (no action buttons => reserve 0): 82px >= 56px -> fits!
        classes: ['session-item', 'review-context'],
        box: { left: 34, width: 190, height: 33 },
        rects: [
          { top: 110, bottom: 126, left: 34, right: 220, width: 186, height: 16 },
          { top: 126, bottom: 142, left: 34, right: 134, width: 100, height: 16 },
        ],
        clientHeight: 33, scrollHeight: 33,
        statusWidth: 56, moreHidden: true, closeHidden: true,
      },
    ],
  });

  syncSessionInlineMetadata(f.listRoot);
  assert.equal(f.items[0].classList.contains('inline-meta'), false);
  assert.equal(f.items[1].classList.contains('inline-meta'), false);
  assert.equal(f.items[2].classList.contains('inline-meta'), true);
  assert.equal(f.items[2].style.getPropertyValue('--inline-meta-offset'), '108px');
  disposeSessionInlineMetadata(f.listRoot);
});

test('inline metadata reacts to background-task row visibility, sidebar width resizes, and cleans up on dispose', () => {
  const f = makeFixture({
    listWidth: 240,
    rows: [
      {
        // Background-task row starts hidden on normal cards -> must NOT set inline-meta.
        metaHidden: true,
        box: { left: 34, width: 190, height: 33 },
        rects: [
          { top: 10, bottom: 26, left: 34, right: 210, width: 176, height: 16 },
          { top: 26, bottom: 42, left: 34, right: 104, width: 70, height: 16 },
        ],
        statusWidth: 56,
      },
    ],
  });
  const row = f.items[0];
  let callbacks = 0;
  syncSessionInlineMetadata(f.listRoot, { onLayoutChange: () => { callbacks += 1; } });
  assert.equal(row.classList.contains('inline-meta'), false);

  // Background task row becomes visible: 56 + 44 = 100 <= 112 -> pulls inline cleanly.
  row.parts['.s-time'].hidden = false;
  syncSessionInlineMetadata(f.listRoot);
  assert.equal(row.classList.contains('inline-meta'), true);

  // Longer background task label exceeds remaining width: 90 + 44 = 134 > 112 -> drops cleanly to line 3.
  row.parts['.s-status'].scrollWidth = 90;
  syncSessionInlineMetadata(f.listRoot);
  assert.equal(row.classList.contains('inline-meta'), false);

  // Shorter label fits inline again, then sidebar widens so title fits on 1 line -> clears inline after resize RAF.
  row.parts['.s-status'].scrollWidth = 56;
  syncSessionInlineMetadata(f.listRoot);
  assert.equal(row.classList.contains('inline-meta'), true);

  f.setListWidth(320);
  row.parts['.s-name-text']._box = { left: 34, width: 270, height: 17 };
  row.parts['.s-name-text']._rects = [{ top: 10, bottom: 26, left: 34, right: 260, width: 226, height: 16 }];
  row.parts['.s-name-text'].clientHeight = 17;
  row.parts['.s-name-text'].scrollHeight = 17;
  f.triggerResize();
  f.flushFrames();
  assert.equal(row.classList.contains('inline-meta'), false);
  assert.ok(callbacks >= 4);

  // When background tasks clear (meta hidden again), inline-meta stays cleared.
  row.parts['.s-time'].hidden = true;
  syncSessionInlineMetadata(f.listRoot);
  assert.equal(row.classList.contains('inline-meta'), false);

  // Pending RAF is cancelled and ResizeObserver disconnected on dispose.
  f.setListWidth(260);
  f.triggerResize();
  disposeSessionInlineMetadata(f.listRoot);
  assert.equal(f.disconnected.length, 1);
  assert.equal(f.canceledFrames.length, 1);
});

test('inline metadata recomputes when scrollbar toggles clientWidth even while outer border-box width stays constant', () => {
  const f = makeFixture({
    listWidth: 242,
    rows: [
      {
        // With a 9px scrollbar present (clientWidth 233), title wraps to 2 lines (24px on line 2).
        box: { left: 52, width: 157, height: 33 },
        rects: [
          { top: 10, bottom: 26, left: 52, right: 205, width: 153, height: 16 },
          { top: 26, bottom: 42, left: 52, right: 76, width: 24, height: 16 },
        ],
        clientHeight: 33,
        scrollHeight: 33,
        statusWidth: 56,
      },
    ],
  });
  // Simulate scrollbar absent on initial mount (242), then present (233) during a direct sync, then absent again (242).
  let clientWidth = 242;
  Object.defineProperty(f.listRoot, 'clientWidth', { get: () => clientWidth });

  const row = f.items[0];
  let layoutChanges = 0;
  syncSessionInlineMetadata(f.listRoot, { onLayoutChange: () => { layoutChanges += 1; } });

  // Direct sync after folder expand adds scrollbar: clientWidth shrinks to 233 while outer rect width remains 242.
  clientWidth = 233;
  syncSessionInlineMetadata(f.listRoot);
  assert.equal(row.classList.contains('inline-meta'), true);
  assert.equal(row.style.getPropertyValue('--inline-meta-offset'), '32px');

  // Folder collapses and scrollbar disappears: clientWidth returns to 242, title unwraps to 1 line,
  // while getBoundingClientRect().width is still 242. ResizeObserver must clear stale inline-meta.
  clientWidth = 242;
  row.parts['.s-name-text']._box = { left: 52, width: 166, height: 17 };
  row.parts['.s-name-text']._rects = [{ top: 10, bottom: 26, left: 52, right: 218, width: 166, height: 16 }];
  row.parts['.s-name-text'].clientHeight = 17;
  row.parts['.s-name-text'].scrollHeight = 17;
  const before = layoutChanges;
  f.triggerResize();
  f.flushFrames();

  assert.equal(row.classList.contains('inline-meta'), false);
  assert.equal(row.style.getPropertyValue('--inline-meta-offset'), '');
  assert.equal(layoutChanges, before + 1);

  disposeSessionInlineMetadata(f.listRoot);
});
