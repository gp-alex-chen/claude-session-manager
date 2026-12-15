import { renderProviderBadge } from './provider-icons.js';

const SIZE = 160;
const RADIUS = 56;

export function createAgentRing({ documentRef, windowRef, el, onSelect }) {
  let root, label, anchor, previousFocus;
  let items = [];
  let directory = '';
  let generation = 0;

  function close({ restoreFocus = false } = {}) {
    if (!root || root.hidden) return;
    ++generation;
    root.hidden = true;
    anchor?.setAttribute('aria-expanded', 'false');
    documentRef.removeEventListener?.('pointerdown', onOutsidePointer);
    documentRef.removeEventListener?.('scroll', onScroll, true);
    windowRef.removeEventListener?.('resize', dismiss);
    windowRef.removeEventListener?.('blur', dismiss);
    const focus = anchor || previousFocus;
    anchor = null;
    if (restoreFocus && focus?.isConnected !== false) focus?.focus?.({ preventScroll: true });
  }

  function dismiss() { close(); }
  function onOutsidePointer(event) {
    if (root.contains(event.target) || anchor?.contains?.(event.target)) return;
    close();
  }
  function onScroll(event) {
    // Terminal output also emits scroll events. Only the trigger's scroll
    // container or the page viewport can invalidate this popup's anchor.
    if (event.target === documentRef || event.target === documentRef.body
      || event.target === documentRef.documentElement || (anchor && event.target.contains?.(anchor))) close();
  }

  function activate(index, focus = false) {
    items.forEach((item, position) => { item.tabIndex = index === position ? 0 : -1; });
    label.textContent = items[index]?.dataset.name || '新建会话';
    if (focus) items[index]?.focus?.({ preventScroll: true });
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();event.stopPropagation();close({ restoreFocus: true });return;
    }
    if (event.key === 'Tab') { close();return; }
    const current = Math.max(0, items.indexOf(documentRef.activeElement));
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : ['ArrowRight', 'ArrowDown'].includes(event.key) ? (current + 1) % items.length
        : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? (current + items.length - 1) % items.length : -1;
    if (index >= 0) { event.preventDefault();event.stopPropagation();activate(index, true); }
  }

  function ensure() {
    if (root) return;
    root = el('div', 'agent-ring');root.id = 'agent-ring';root.hidden = true;
    root.setAttribute('role', 'menu');root.setAttribute('aria-label', '选择 Agent 新建会话');
    root.addEventListener('keydown', onKeydown);
    documentRef.body.appendChild(root);
  }

  function positionFor(trigger, fallbackEvent = {}) {
    const rect = trigger?.getBoundingClientRect?.();
    const x = rect ? (rect.left + rect.right) / 2 : fallbackEvent.clientX ?? SIZE / 2 + 8;
    const y = rect ? (rect.top + rect.bottom) / 2 : fallbackEvent.clientY ?? SIZE / 2 + 8;
    const clamp = (value, length) => Math.max(8, Math.min(value - SIZE / 2, length - SIZE - 8));
    root.style.left = clamp(x, windowRef.innerWidth) + 'px';
    root.style.top = clamp(y, windowRef.innerHeight) + 'px';
  }

  function rebindAnchor(nextAnchor) {
    if (!root || root.hidden) return false;
    if (!nextAnchor) { close(); return false; }
    if (anchor && anchor !== nextAnchor) anchor.setAttribute?.('aria-expanded', 'false');
    anchor = nextAnchor;
    anchor.setAttribute?.('aria-expanded', 'true');
    anchor.setAttribute?.('aria-controls', root.id);
    positionFor(anchor);
    return true;
  }

  function open(dir, providers, event = {}) {
    if (!providers.length) return;
    const trigger = event.currentTarget || null;
    if (root && !root.hidden && trigger === anchor && dir === directory) { close({ restoreFocus: true });return; }
    close();ensure();
    directory = dir;anchor = trigger;previousFocus = documentRef.activeElement;
    const request = ++generation;
    root.innerHTML = '';
    const orbit = el('div', 'agent-ring-orbit');orbit.setAttribute('aria-hidden', 'true');
    const cancel = el('button', 'agent-ring-hub');cancel.type = 'button';cancel.tabIndex = -1;
    cancel.setAttribute('role', 'menuitem');cancel.setAttribute('aria-label', '取消新建会话');cancel.title = '取消';
    cancel.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>';
    cancel.addEventListener('click', event => { event.stopPropagation();close({ restoreFocus: true }); });
    label = el('span', 'agent-ring-label', '新建会话');label.setAttribute('aria-hidden', 'true');
    root.append(orbit, cancel, label);
    items = providers.map((provider, index) => {
      const angle = (-90 + index * 360 / providers.length) * Math.PI / 180;
      const button = el('button', 'agent-ring-item');button.type = 'button';
      button.dataset.provider = provider.id;button.dataset.name = provider.name;
      button.setAttribute('role', 'menuitem');button.setAttribute('aria-label', '新建 ' + provider.name + ' 会话');
      button.title = '新建 ' + provider.name + ' 会话';
      button.style.setProperty('--agent-ring-x', Math.round(Math.cos(angle) * RADIUS) + 'px');
      button.style.setProperty('--agent-ring-y', Math.round(Math.sin(angle) * RADIUS) + 'px');
      const badge = renderProviderBadge({ provider: provider.id, name: provider.name, el });badge.setAttribute('aria-hidden', 'true');
      button.appendChild(badge);
      button.addEventListener('focus', () => activate(index));
      button.addEventListener('pointerenter', () => { label.textContent = provider.name; });
      button.addEventListener('pointerleave', () => { label.textContent = items.find(item => item === documentRef.activeElement)?.dataset.name || '新建会话'; });
      button.addEventListener('click', event => {
        event.stopPropagation();
        if (root.hidden || request !== generation) return;
        close();return onSelect(dir, provider.id);
      });
      root.appendChild(button);
      return button;
    });
    positionFor(trigger, event);
    root.hidden = false;
    anchor?.setAttribute('aria-expanded', 'true');anchor?.setAttribute('aria-controls', root.id);
    documentRef.addEventListener('pointerdown', onOutsidePointer);
    documentRef.addEventListener('scroll', onScroll, true);
    windowRef.addEventListener('resize', dismiss);windowRef.addEventListener('blur', dismiss);
    activate(0, true);
  }

  return { open, close, stop: dismiss, rebindAnchor, getDirectory: () => (root && !root.hidden ? directory : '') };
}
