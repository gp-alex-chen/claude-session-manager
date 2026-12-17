const STYLESHEET_BASENAME = 'main.css';

function normalizeBaseHref(rawHref) {
  const text = String(rawHref || '').trim();
  if (!text) return '';
  const withoutHash = text.split('#', 1)[0];
  return withoutHash.split('?', 1)[0];
}

function isTargetStylesheet(link, targetName = STYLESHEET_BASENAME) {
  if (!link) return false;
  const rel = String(link.getAttribute?.('rel') ?? link.rel ?? '').trim().toLowerCase();
  if (rel && rel !== 'stylesheet') return false;
  const baseHref = normalizeBaseHref(link.getAttribute?.('href') ?? link.href ?? '');
  if (!baseHref) return false;
  const normalized = baseHref.replace(/\\/g, '/').toLowerCase();
  const suffix = targetName.toLowerCase();
  return normalized === suffix || normalized.endsWith('/' + suffix);
}

function removeNode(node) {
  if (!node) return;
  if (typeof node.remove === 'function') {
    node.remove();
    return;
  }
  node.parentNode?.removeChild?.(node);
}

function findActiveStylesheet(documentRef, targetName, pendingLink) {
  let candidates = [];
  if (typeof documentRef?.querySelectorAll === 'function') {
    candidates = [...documentRef.querySelectorAll('link[rel="stylesheet"]')];
  } else if (Array.isArray(documentRef?.head?.children)) {
    candidates = documentRef.head.children;
  }
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const link = candidates[index];
    if (link === pendingLink) continue;
    if (isTargetStylesheet(link, targetName)) return link;
  }
  return null;
}

export function createDevCssReloader({
  documentRef,
  targetName = STYLESHEET_BASENAME,
  now = () => Date.now(),
  onApplied,
} = {}) {
  let activeLink = null;
  let pending = null;
  let revision = 0;
  let seq = 0;

  function cancelPending() {
    if (!pending) return;
    const { link, onLoad, onError } = pending;
    pending = null;
    link.removeEventListener?.('load', onLoad);
    link.removeEventListener?.('error', onError);
    removeNode(link);
  }

  function reload(payload) {
    if (!documentRef?.createElement) return false;
    cancelPending();
    if (!activeLink || !activeLink.parentNode) {
      activeLink = findActiveStylesheet(documentRef, targetName, null);
    }
    const previousLink = activeLink;
    const parent = previousLink?.parentNode || documentRef.head;
    if (!parent) return false;

    const baseHref = normalizeBaseHref(
      previousLink?.getAttribute?.('href') ?? previousLink?.href ?? targetName,
    ) || targetName;
    const stamp = Number.isFinite(payload?.updatedAt) && payload.updatedAt > 0
      ? Math.trunc(payload.updatedAt)
      : now();
    const nextHref = `${baseHref}?t=${stamp}-${++seq}`;
    const myRevision = ++revision;

    const nextLink = documentRef.createElement('link');
    nextLink.rel = 'stylesheet';
    nextLink.href = nextHref;
    nextLink.setAttribute?.('rel', 'stylesheet');
    nextLink.setAttribute?.('href', nextHref);

    const cleanup = () => {
      nextLink.removeEventListener?.('load', onLoad);
      nextLink.removeEventListener?.('error', onError);
    };
    const onLoad = () => {
      cleanup();
      if (pending?.link === nextLink) pending = null;
      if (myRevision !== revision) {
        removeNode(nextLink);
        return;
      }
      if (previousLink && previousLink !== nextLink) {
        removeNode(previousLink);
      }
      activeLink = nextLink;
      onApplied?.({ href: nextHref, payload });
    };
    const onError = () => {
      cleanup();
      if (pending?.link === nextLink) pending = null;
      removeNode(nextLink);
    };

    pending = { link: nextLink, onLoad, onError };
    nextLink.addEventListener?.('load', onLoad);
    nextLink.addEventListener?.('error', onError);

    if (previousLink?.parentNode === parent && typeof parent.insertBefore === 'function') {
      parent.insertBefore(nextLink, previousLink.nextSibling || null);
    } else if (typeof parent.appendChild === 'function') {
      parent.appendChild(nextLink);
    } else {
      cancelPending();
      return false;
    }
    return true;
  }

  function stop() {
    revision += 1;
    cancelPending();
  }

  return { reload, stop };
}
