const INLINE_GAP_PX = 8;
const TWO_ACTIONS_RESERVE_PX = 44;
const ONE_ACTION_RESERVE_PX = 24;

const observers = new WeakMap();

function visualLinesOf(element) {
  const doc = element?.ownerDocument;
  if (!doc?.createRange) return [];
  const range = doc.createRange();
  range.selectNodeContents(element);
  const raw = range.getClientRects?.();
  if (!raw || !raw.length) return [];
  const lines = [];
  for (const rect of raw) {
    if (!rect || rect.width <= 0.5 || rect.height <= 0.5) continue;
    const midY = rect.top + rect.height / 2;
    let bucket = lines.find((line) => Math.abs(midY - line.midY) <= Math.max(4, rect.height * 0.45));
    if (!bucket) {
      bucket = { top: rect.top, bottom: rect.bottom, midY, left: rect.left, right: rect.right };
      lines.push(bucket);
    } else {
      bucket.top = Math.min(bucket.top, rect.top);
      bucket.bottom = Math.max(bucket.bottom, rect.bottom);
      bucket.midY = (bucket.top + bucket.bottom) / 2;
      bucket.left = Math.min(bucket.left, rect.left);
      bucket.right = Math.max(bucket.right, rect.right);
    }
  }
  lines.sort((a, b) => a.top - b.top);
  return lines;
}

function actionReserveFor(item) {
  if (item.classList?.contains?.('review-context')) return 0;
  const more = item.querySelector?.('.s-more');
  const close = item.querySelector?.('.s-close');
  const moreVisible = Boolean(more && !more.hidden);
  const closeVisible = Boolean(close && !close.hidden);
  if (moreVisible && closeVisible) return TWO_ACTIONS_RESERVE_PX;
  if (moreVisible || closeVisible) return ONE_ACTION_RESERVE_PX;
  return 0;
}

function intrinsicMetaWidth(item) {
  const part = item.querySelector?.('.s-status');
  if (!part || part.hidden) return 0;
  const rectWidth = part.getBoundingClientRect?.()?.width || 0;
  return Math.ceil(Math.max(part.scrollWidth || 0, rectWidth));
}

function clearInlineMeta(item) {
  const hadClass = Boolean(item.classList?.contains?.('inline-meta'));
  item.classList?.remove?.('inline-meta');
  item.style?.removeProperty?.('--inline-meta-offset');
  return hadClass;
}

function computeInlineOffset(item) {
  if (!item || item.classList?.contains?.('fold-hidden')) return null;
  if (item.querySelector?.('.s-time')?.hidden) return null;
  const nameText = item.querySelector?.('.s-name-text');
  if (!nameText?.getBoundingClientRect) return null;
  const box = nameText.getBoundingClientRect();
  if (!box || box.width <= 0 || box.height <= 0) return null;
  // Clamped 3+ line titles fill line 2 to the ellipsis; keep metadata on its own row.
  if (typeof nameText.scrollHeight === 'number' && typeof nameText.clientHeight === 'number'
    && nameText.clientHeight > 0 && nameText.scrollHeight > nameText.clientHeight + 1) {
    return null;
  }
  const lines = visualLinesOf(nameText);
  // Single-line titles keep metadata on the second row; only unclamped 2-line titles share line 2.
  if (lines.length !== 2) return null;
  const lastLine = lines[1];
  const lastLineWidth = Math.ceil(Math.max(0, lastLine.right - box.left));
  if (lastLineWidth <= 0) return null;
  const offset = lastLineWidth + INLINE_GAP_PX;
  const remaining = Math.floor(box.width) - offset;
  const needed = intrinsicMetaWidth(item) + actionReserveFor(item);
  if (needed <= 0 || remaining < needed) return null;
  return offset;
}

export function syncSessionInlineMetadata(listRoot, { onLayoutChange, remount = false } = {}) {
  if (!listRoot?.querySelectorAll) return false;
  if (remount) disposeSessionInlineMetadata(listRoot);
  const items = [...listRoot.querySelectorAll('.session-item')];
  if (!items.length) {
    disposeSessionInlineMetadata(listRoot);
    return false;
  }
  ensureWidthObserver(listRoot, onLayoutChange);
  let changed = false;
  for (const item of items) {
    const offset = computeInlineOffset(item);
    if (offset === null) {
      if (clearInlineMeta(item)) changed = true;
      continue;
    }
    const nextValue = offset + 'px';
    const prevClass = Boolean(item.classList?.contains?.('inline-meta'));
    const prevValue = item.style?.getPropertyValue?.('--inline-meta-offset') || '';
    if (!prevClass) item.classList?.add?.('inline-meta');
    if (prevValue !== nextValue) item.style?.setProperty?.('--inline-meta-offset', nextValue);
    if (!prevClass || prevValue !== nextValue) changed = true;
  }
  const notify = onLayoutChange || observers.get(listRoot)?.onLayoutChange;
  if (changed) notify?.(listRoot);
  return changed;
}

function measureContentWidth(listRoot, entries) {
  if (typeof listRoot?.clientWidth === 'number' && listRoot.clientWidth > 0) {
    return Math.round(listRoot.clientWidth);
  }
  const entryWidth = entries?.[0]?.contentRect?.width;
  if (typeof entryWidth === 'number' && entryWidth > 0) {
    return Math.round(entryWidth);
  }
  return Math.round(listRoot?.getBoundingClientRect?.()?.width || 0);
}

function ensureWidthObserver(listRoot, onLayoutChange) {
  const existing = observers.get(listRoot);
  if (existing) {
    if (onLayoutChange) existing.onLayoutChange = onLayoutChange;
    const width = measureContentWidth(listRoot);
    if (width > 0) existing.lastWidth = width;
    return;
  }
  const doc = listRoot.ownerDocument;
  const windowRef = doc?.defaultView;
  if (!doc?.createRange || !windowRef?.ResizeObserver) return;
  const state = {
    lastWidth: measureContentWidth(listRoot),
    frame: null,
    onLayoutChange,
    observer: null,
    windowRef,
  };
  state.observer = new windowRef.ResizeObserver((entries) => {
    const width = measureContentWidth(listRoot, entries);
    if (width <= 0 || width === state.lastWidth) return;
    state.lastWidth = width;
    if (state.frame !== null) return;
    const run = () => {
      state.frame = null;
      if (observers.get(listRoot) !== state) return;
      syncSessionInlineMetadata(listRoot, { onLayoutChange: state.onLayoutChange });
    };
    if (typeof windowRef.requestAnimationFrame === 'function') {
      state.frame = windowRef.requestAnimationFrame(run);
    } else {
      run();
    }
  });
  state.observer.observe(listRoot);
  observers.set(listRoot, state);
}

export function disposeSessionInlineMetadata(listRoot) {
  const state = observers.get(listRoot);
  if (!state) return;
  observers.delete(listRoot);
  state.observer?.disconnect?.();
  if (state.frame !== null && typeof state.windowRef?.cancelAnimationFrame === 'function') {
    state.windowRef.cancelAnimationFrame(state.frame);
  }
  state.frame = null;
}
