const workspaceOwners = new WeakMap();
const modalDismissers = new WeakMap();
const openStack = [];
const handledKeyEvents = new WeakSet();

export function registerModalDismissal(workspaceRoot, callback) {
  if (!workspaceRoot || typeof callback !== 'function') return () => {};
  let set = modalDismissers.get(workspaceRoot);
  if (!set) {
    set = new Set();
    modalDismissers.set(workspaceRoot, set);
  }
  set.add(callback);
  return () => {
    set.delete(callback);
    if (set.size === 0) modalDismissers.delete(workspaceRoot);
  };
}

export function hasOpenModal(workspaceRoot) {
  if (workspaceRoot?.inert) return true;
  return openStack.some((entry) => entry.isOpen() && (!workspaceRoot || entry.workspaceRoot === workspaceRoot));
}

function dismissTransientFor(workspaceRoot) {
  const set = workspaceRoot && modalDismissers.get(workspaceRoot);
  if (!set) return;
  for (const callback of [...set]) {
    try { callback(); } catch { /* ignore transient cleanup failure */ }
  }
}

function isFocusableVisible(node) {
  if (!node || node.disabled || node.hidden) return false;
  if (typeof node.closest === 'function') {
    if (node.closest('[hidden]')) return false;
    if (node.closest('details:not([open]) > :not(summary)')) return false;
  }
  return true;
}

export function createButton(el, text, className, onClick) {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

export function createField(el, labelText, control) {
  const label = el('label', 'review-field');
  label.append(el('span', 'review-field-label', labelText), control);
  return label;
}

export function attachModalBehavior({
  overlay, dialog, documentRef, workspaceRoot,
  focusableSelector = 'button, input, textarea, select',
  onRequestClose, onBeforeOpen, keyboardTarget,
}) {
  const keyTarget = keyboardTarget || (typeof documentRef?.addEventListener === 'function' ? documentRef : overlay);
  const instance = { workspaceRoot };
  let opened = false;
  let destroyed = false;
  let previousFocus;

  function isOpen() {
    return opened && !overlay?.hidden;
  }

  function isTopmost() {
    for (let i = openStack.length - 1; i >= 0; i--) {
      if (openStack[i].isOpen()) return openStack[i] === instance;
    }
    return true;
  }

  function onBackdropClick(event) {
    if (isOpen() && event.target === overlay) onRequestClose();
  }

  function onKeydown(event) {
    if (!isOpen() || !isTopmost()) return;
    if (event && typeof event === 'object' && handledKeyEvents.has(event)) return;
    if (event.key === 'Escape') {
      if (event && typeof event === 'object') handledKeyEvents.add(event);
      event.preventDefault?.();
      event.stopPropagation?.();
      onRequestClose();
    } else if (event.key === 'Tab') {
      const nodes = [...(dialog?.querySelectorAll?.(focusableSelector) || [])]
        .filter(isFocusableVisible);
      const first = nodes[0], last = nodes.at(-1);
      if (!first) return;
      const active = documentRef.activeElement;
      const insideDialog = typeof dialog?.contains === 'function'
        ? dialog.contains(active)
        : nodes.includes(active);
      if (!insideDialog) {
        if (event && typeof event === 'object') handledKeyEvents.add(event);
        event.preventDefault?.();
        (event.shiftKey ? last : first)?.focus?.();
      } else if (event.shiftKey && active === first) {
        if (event && typeof event === 'object') handledKeyEvents.add(event);
        event.preventDefault?.();last?.focus?.();
      } else if (!event.shiftKey && active === last) {
        if (event && typeof event === 'object') handledKeyEvents.add(event);
        event.preventDefault?.();first?.focus?.();
      }
    }
  }

  function pushStack() {
    const idx = openStack.indexOf(instance);
    if (idx !== -1) openStack.splice(idx, 1);
    openStack.push(instance);
  }

  function popStack() {
    const idx = openStack.indexOf(instance);
    if (idx !== -1) openStack.splice(idx, 1);
  }

  function open(initialFocus) {
    if (destroyed) return;
    dismissTransientFor(workspaceRoot);
    // Session activation may move focus; retain the caller's focus first.
    const focus = documentRef.activeElement;
    onBeforeOpen?.();
    if (!opened) {
      previousFocus = focus;
      opened = true;
      if (workspaceRoot) {
        let ownership = workspaceOwners.get(workspaceRoot);
        if (!ownership) {
          ownership = {count: 0, previousInert: Boolean(workspaceRoot.inert)};
          workspaceOwners.set(workspaceRoot, ownership);
        }
        ownership.count++;
      }
    }
    pushStack();
    if (overlay) overlay.hidden = false;
    if (workspaceRoot) workspaceRoot.inert = true;
    initialFocus?.focus?.();
  }

  // A node override retains the archive's fixed return button. Passing false
  // lets a continuation callback choose the parent panel's focus instead.
  function close({restoreFocus = true} = {}) {
    if (!opened) return;
    opened = false;
    popStack();
    if (overlay) overlay.hidden = true;
    if (workspaceRoot) {
      const ownership = workspaceOwners.get(workspaceRoot);
      if (ownership && --ownership.count === 0) {
        workspaceRoot.inert = ownership.previousInert;
        workspaceOwners.delete(workspaceRoot);
      }
    }
    const focus = restoreFocus === true ? previousFocus : restoreFocus;
    previousFocus = null;
    focus?.focus?.();
  }

  function destroy() {
    if (destroyed) return;
    close();
    destroyed = true;
    overlay?.removeEventListener?.('click', onBackdropClick);
    keyTarget?.removeEventListener?.('keydown', onKeydown);
  }

  instance.isOpen = isOpen;
  overlay?.addEventListener('click', onBackdropClick);
  keyTarget?.addEventListener('keydown', onKeydown);
  return {open, close, isOpen, destroy};
}
