import {attachModalBehavior} from '../ui/modal.js';
import {mergeProviderRows} from './order.js';
import {listSig} from './pairing.js';
import {dirIdentity, renderHiddenSessions} from './view.js';

export function createSessionArchive({
  state, backend, hiddenPanel, hiddenCount, hiddenButton, archiveOverlay, archiveDialog,
  archiveSearch, archiveClose, documentRef, workspaceRoot, el, setStatus,
  getFilterGeneration, getProviders, importedDirectories, prepareProviderRows,
  withAntigravityAlias, historyResponse, matchesSearch, loadSessions,
}) {
  const archiveByProvider = new Map();
  let hiddenOpen = false;
  let hiddenRequestGeneration = 0;
  let lastArchiveSignature = '';
  let archiveModal = null;

  function beginRequest() {return ++hiddenRequestGeneration;}
  function isCurrent(request) {return request === hiddenRequestGeneration;}
  function invalidateRequests() {hiddenRequestGeneration++;}
  function replaceRows(rows, succeededProviders) {
    for (const id of succeededProviders) archiveByProvider.set(id, prepareProviderRows(id, rows));
  }
  function removeSession(id) {
    for (const [provider, rows] of archiveByProvider) archiveByProvider.set(provider, rows.filter(row => row.id !== id));
  }

  async function refreshHidden(silent) {
    const generation = getFilterGeneration();
    const request = ++hiddenRequestGeneration;
    const ids = [...state.selectedProviders].sort();
    let result;
    try {
      const response = typeof backend.ListHiddenSessionsForProviders === 'function'
        ? await backend.ListHiddenSessionsForProviders(ids) : await backend.ListHiddenSessions();
      result = historyResponse(response, ids);
    } catch (error) {
      if (generation !== getFilterGeneration() || request !== hiddenRequestGeneration) return;
      if (!silent || hiddenOpen) setStatus('加载归档失败: ' + error, 'warn');
      return;
    }
    if (generation !== getFilterGeneration() || request !== hiddenRequestGeneration) return;
    const succeeded = result.succeededProviders.filter(id => ids.includes(id));
    replaceRows(result.sessions, succeeded);
    syncArchiveView();
    if ((!silent || hiddenOpen) && result.warnings?.length) {
      const prefix = succeeded.length ? '部分会话来源的归档读取失败: ' : '加载归档失败: ';
      setStatus(prefix + result.warnings.join('; '), 'warn');
    }
  }

  function visibleArchivedSessions() {
    const imported = importedDirectories();
    return mergeProviderRows(getProviders(), archiveByProvider, withAntigravityAlias).filter(item => imported.has(dirIdentity(item.dir))
      && state.selectedProviders.has(item.provider || 'claude'));
  }

  function syncArchiveView() {
    const rows = visibleArchivedSessions();
    const signature = listSig(rows);
    if (signature === lastArchiveSignature) return;
    lastArchiveSignature = signature;
    const count = rows.length;
    hiddenCount.textContent = count ? ' · ' + count : '';
    if (hiddenOpen) renderArchive();
  }

  function renderArchive() {
    const query = String(archiveSearch?.value || '').trim().toLocaleLowerCase();
    renderHiddenSessions({
      hiddenPanel,
      list: visibleArchivedSessions().filter(item => matchesSearch(item, query)),
      emptyMessage: query ? '没有匹配的归档会话' : '（无归档会话）',
      el,
      onRestore: async (session) => {
        try {
          await backend.UnhideSession(session.id);
        } catch (error) {
          setStatus('恢复失败: ' + error, 'warn');
          return;
        }
        if ((await loadSessions()) === null) return;
        archiveSearch?.focus?.();
        setStatus('已恢复显示: ' + session.name, 'ok');
      },
    });
  }

  function ensureArchiveModal() {
    if (archiveModal) return archiveModal;
    archiveModal = attachModalBehavior({
      overlay: archiveOverlay, dialog: archiveDialog, documentRef, workspaceRoot,
      focusableSelector: 'button, input, [tabindex="0"]', keyboardTarget: documentRef,
      onRequestClose: () => setArchiveOpen(false),
    });
    return archiveModal;
  }

  let archiveReturnFocus = hiddenButton;

  function setArchiveOpen(open, options = true) {
    const restoreFocus = typeof options === 'boolean' ? options : options?.restoreFocus !== false;
    const returnFocus = typeof options === 'object' && options && 'returnFocus' in options
      ? options.returnFocus
      : hiddenButton;
    hiddenOpen = open;
    hiddenPanel.classList.toggle('hidden', !open);
    hiddenButton.setAttribute('aria-expanded', String(open));
    if (open) {
      archiveReturnFocus = returnFocus;
      const modal = ensureArchiveModal();
      modal.open();
      renderArchive();
      archiveSearch?.focus?.();
      refreshHidden(false);
    } else {
      const target = restoreFocus ? archiveReturnFocus : false;
      archiveReturnFocus = hiddenButton;
      archiveModal?.close({restoreFocus: target});
    }
  }

  function start() {ensureArchiveModal();}
  function closeView() {
    setArchiveOpen(false, false);
    archiveModal?.destroy();
    archiveModal = null;
  }
  function stop() {closeView();invalidateRequests();}

  hiddenButton.addEventListener('click', () => setArchiveOpen(!hiddenOpen));
  archiveClose?.addEventListener('click', () => setArchiveOpen(false));
  archiveSearch?.addEventListener('input', renderArchive);
  return {beginRequest, isCurrent, invalidateRequests, replaceRows, removeSession,
    refreshHidden, syncArchiveView, open: (options) => setArchiveOpen(true, options), start, closeView, stop};
}
