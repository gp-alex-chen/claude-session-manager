const workspaceOwners = new WeakMap();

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
  onRequestClose, onBeforeOpen, keyboardTarget = overlay,
}) {
  let opened = false;
  let destroyed = false;
  let previousFocus;

  function isOpen() {
    return opened && !overlay?.hidden;
  }

  function onBackdropClick(event) {
    if (isOpen() && event.target === overlay) onRequestClose();
  }

  function onKeydown(event) {
    if (!isOpen()) return;
    if (event.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      onRequestClose();
    } else if (event.key === 'Tab') {
      const nodes = [...(dialog?.querySelectorAll?.(focusableSelector) || [])]
        .filter(node => !node.disabled && !node.hidden);
      const first = nodes[0], last = nodes.at(-1);
      if (first && event.shiftKey && documentRef.activeElement === first) {
        event.preventDefault?.();last?.focus?.();
      } else if (last && !event.shiftKey && documentRef.activeElement === last) {
        event.preventDefault?.();first?.focus?.();
      }
    }
  }

  function open(initialFocus) {
    if (destroyed) return;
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
    if (overlay) overlay.hidden = false;
    if (workspaceRoot) workspaceRoot.inert = true;
    initialFocus?.focus?.();
  }

  // A node override retains the archive's fixed return button. Passing false
  // lets a continuation callback choose the parent panel's focus instead.
  function close({restoreFocus = true} = {}) {
    if (!opened) return;
    opened = false;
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
    keyboardTarget?.removeEventListener?.('keydown', onKeydown);
  }

  overlay?.addEventListener('click', onBackdropClick);
  keyboardTarget?.addEventListener('keydown', onKeydown);
  return {open, close, isOpen, destroy};
}
