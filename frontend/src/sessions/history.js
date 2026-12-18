import {listSig} from './pairing.js';
import {providerForSession} from './identity.js';
import {mergeProviderRows} from './order.js';
import {renderProviderBadge} from './provider-icons.js';

const HISTORY_CHECK_MS = 5000;
const HISTORY_RECONCILE_MS = 30_000;
const HISTORY_FOCUS_MIN_AGE_MS = 10_000;

export function createSessionHistory({
  state, backend, documentRef, windowRef, filterRoot = null, filterTrigger = null, filterPopover = null,
  historyNotice = null, storageRef = null, el, setStatus,
  getProviders, getGeneration, getRestoringIDs, isInitializing, isLaunching,
  prepareProviderRows, withAntigravityAlias, isDeleted, pairNewSessions, hasPendingAdoptions,
  beginArchiveRequest, isArchiveCurrent, replaceArchiveRows, syncArchiveView, refreshHidden, loadReviews,
  onRowsChanged, onNoticeChanged, onFilterMenuOpen = null, setIntervalFn = setInterval, clearIntervalFn = clearInterval, nowFn = Date.now,
}) {
  let lastLoaded = [];
  let lastListSignature = null;
  const historyByProvider = new Map();
  const historyReadAt = new Map();
  const historyWarningsByProvider = new Map();
  const pendingHistoryRefresh = new Set();
  let activeHistoryLoads = 0;
  let requestGeneration = 0;
  let filterGeneration = 0;
  let historyLoading = false;
  let sessionsLoaded = false;
  let filterReady = false;
  let filterMenuOpen = false;
  let started = false;
  let refreshTimer = null;

  function isFilterMenuOpen() {
    return Boolean(filterPopover && filterMenuOpen && !filterPopover.hidden);
  }

  function onFilterMenuOutside(event) {
    if (!isFilterMenuOpen()) return;
    const target = event?.target;
    if (filterTrigger?.contains?.(target) || filterPopover?.contains?.(target)) return;
    closeFilterMenu();
  }

  function onFilterMenuKeydown(event) {
    if (!isFilterMenuOpen()) return;
    if (event?.key !== 'Escape') return;
    event.preventDefault?.();
    event.stopPropagation?.();
    closeFilterMenu({ restoreFocus: true });
  }

  function onFilterMenuBlur() {
    closeFilterMenu();
  }

  function openFilterMenu() {
    if (!filterTrigger || !filterPopover) return;
    onFilterMenuOpen?.();
    filterMenuOpen = true;
    filterPopover.hidden = false;
    filterTrigger.setAttribute?.('aria-expanded', 'true');
    documentRef?.addEventListener?.('pointerdown', onFilterMenuOutside, true);
    documentRef?.addEventListener?.('keydown', onFilterMenuKeydown, true);
    windowRef?.addEventListener?.('blur', onFilterMenuBlur);
  }

  function closeFilterMenu({ restoreFocus = false } = {}) {
    if (!filterPopover) return;
    const wasOpen = filterMenuOpen || !filterPopover.hidden;
    filterMenuOpen = false;
    filterPopover.hidden = true;
    filterTrigger?.setAttribute?.('aria-expanded', 'false');
    documentRef?.removeEventListener?.('pointerdown', onFilterMenuOutside, true);
    documentRef?.removeEventListener?.('keydown', onFilterMenuKeydown, true);
    windowRef?.removeEventListener?.('blur', onFilterMenuBlur);
    if (wasOpen && restoreFocus && filterTrigger?.isConnected !== false) {
      filterTrigger?.focus?.({ preventScroll: true });
    }
  }

  filterTrigger?.addEventListener?.('click', (event) => {
    event?.stopPropagation?.();
    if (isFilterMenuOpen()) closeFilterMenu();
    else openFilterMenu();
  });

  function updateFilterTriggerSummary() {
    if (!filterTrigger) return;
    const providers = getProviders();
    const selected = providers.filter((provider) => state.selectedProviders.has(provider.id));
    const isFiltered = providers.length > 0 && selected.length > 0 && selected.length < providers.length;
    filterTrigger.classList?.toggle('is-filtered', isFiltered);
    const summaryNode = filterTrigger.querySelector?.('.brand-filter-summary');
    if (summaryNode) {
      summaryNode.textContent = isFiltered
        ? selected.map((provider) => provider.name).join(' · ')
        : '全部 Agent';
    }
    const label = isFiltered
      ? '筛选 Agent（当前：' + selected.map((provider) => provider.name).join('、') + '）'
      : '筛选 Agent（当前：全部）';
    filterTrigger.title = label;
    filterTrigger.setAttribute?.('aria-label', label);
  }

  const historyMessage = historyNotice ? el('p', 'history-message') : null;
  const historyRetry = historyNotice ? el('button', 'history-retry', '重试历史加载') : null;
  if (historyNotice) {
    historyNotice.hidden = true;
    historyMessage.setAttribute('role', 'status');
    historyRetry.type = 'button';
    historyNotice.append(historyMessage, historyRetry);
    historyRetry.addEventListener('click', async () => {
      if (historyLoading) return;
      try {
        const providerIDs = historyProviders().filter(id => historyWarningsByProvider.has(id));
        if (providerIDs.length && await loadSessions({ quiet: true, fresh: true, providerIDs }) === true) setStatus('历史已刷新', 'ok');
      } catch { /* The local notice retains the failure. */ }
    });
  }

  function historyWarnings() {
    if (!historyWarningsByProvider.size) return [];
    return [...new Set(historyProviders().flatMap(id => historyWarningsByProvider.get(id) || []))];
  }

  function rememberHistoryWarnings(ids, warnings, succeeded = []) {
    let changed = false;
    for (const id of ids) changed = historyWarningsByProvider.delete(id) || changed;
    if (!warnings?.length) return changed;
    const failed = ids.filter(id => !succeeded.includes(id));
    for (const id of failed.length ? failed : ids) historyWarningsByProvider.set(id, warnings);
    return true;
  }

  function renderHistoryNotice() {
    const warnings = historyWarnings();
    if (historyNotice) {
      historyNotice.hidden = !warnings.length;
      historyMessage.textContent = warnings.length
        ? '历史暂未完整载入，已打开的终端可继续使用。' + warnings.join('；') : '';
      historyRetry.disabled = historyLoading;
      historyRetry.textContent = historyLoading ? '正在刷新…' : '重试历史加载';
    }
    onNoticeChanged();
  }

  function providerForID(id) {
    // Untyped history runtimes retain the original state-or-Claude default.
    return providerForSession(state, id, {inferLegacyKey: false});
  }

  function historyProviders() {
    const ids = new Set(state.selectedProviders);
    for (const [token, terminal] of state.terminals) {
      const provider = terminal.provider || providerForID(token);
      if (token.startsWith('new-') && provider !== 'claude' && !state.newToReal.has(token)) continue;
      ids.add(provider);
    }
    for (const item of state.pendingNew) {
      if (!item.provider || item.provider === 'claude') ids.add('claude');
      else if (item.provider === 'antigravity' && item.observedID) ids.add('antigravity');
    }
    for (const id of getRestoringIDs()) ids.add(providerForID(id));
    return [...ids].sort();
  }

  function renderProviderFilters() {
    updateFilterTriggerSummary();
    if (!filterRoot) return;
    const focused = filterRoot.contains?.(documentRef.activeElement) ? documentRef.activeElement?.dataset.provider : null;
    filterRoot.innerHTML = '';
    for (const provider of getProviders()) {
      const selected = state.selectedProviders.has(provider.id);
      const button = el('button', 'provider-filter');
      button.type = 'button';
      button.dataset.provider = provider.id;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
      button.setAttribute('aria-label', '显示 ' + provider.name + ' 会话');
      button.disabled = selected && state.selectedProviders.size === 1;
      button.title = button.disabled ? '至少保留一种会话来源' : '显示或隐藏 ' + provider.name + ' 历史会话';
      const icon = renderProviderBadge({ provider: provider.id, name: provider.name, el });
      if (icon.classList.contains('s-provider-icon')) button.appendChild(icon);
      button.appendChild(el('span', 'provider-filter-label', provider.name));
      button.addEventListener('click', () => toggleProvider(provider.id));
      filterRoot.appendChild(button);
      if (focused === provider.id && !button.disabled) button.focus?.();
    }
  }

  async function toggleProvider(id) {
    if (!getProviders().some((provider) => provider.id === id)) return;
    if (state.selectedProviders.has(id)) {
      if (state.selectedProviders.size === 1) return;
      state.selectedProviders.delete(id);
    } else state.selectedProviders.add(id);
    filterGeneration++;
    storageRef?.setItem('session-provider-filter', JSON.stringify([...state.selectedProviders].sort()));
    renderProviderFilters();
    syncArchiveView();
    renderSessions(lastLoaded);
    await loadSessions();
  }

  function restoreProviderFilter() {
    let saved;
    try { saved = JSON.parse(storageRef?.getItem('session-provider-filter') || 'null'); } catch { /* Use defaults. */ }
    const available = new Set(getProviders().map((provider) => provider.id));
    const selected = Array.isArray(saved) ? saved.filter((id) => available.has(id)) : [];
    state.selectedProviders = new Set(selected.length ? selected : available);
    renderProviderFilters();
  }

  function historyResponse(response, ids) {
    if (Array.isArray(response)) return { sessions: response, succeededProviders: ids, warnings: [] };
    if (!response || !Array.isArray(response.sessions) || !Array.isArray(response.succeededProviders)) throw new Error('会话来源查询返回无效结果');
    return response;
  }

  async function readHistory(ids, readStartupHistory = null, onResult = null, fresh = false) {
    const listByProvider = fresh ? backend.RefreshSessionsForProviders ?? backend.ListSessionsForProviders : backend.ListSessionsForProviders;
    // Older wrappers retain their combined request contract. The current
    // boundary supports isolated requests with a single frontend run owner.
    if (typeof backend.BeginSessionRestore !== 'function' || typeof listByProvider !== 'function') {
      const response = typeof listByProvider === 'function' ? await listByProvider(ids) : await backend.ListSessions();
      const result = historyResponse(response, ids);
      await onResult?.(result, ids);
      return result;
    }
    const settled = await Promise.allSettled(ids.map(async id => {
      let result;
      try {
        if (readStartupHistory && id === 'antigravity') {
          result = historyResponse(await readStartupHistory(id), [id]);
        } else result = historyResponse(await listByProvider([id]), [id]);
        const belongsToProvider = row => (row.provider || 'claude') === id;
        result = { sessions: result.sessions.filter(belongsToProvider),
          archivedSessions: Array.isArray(result.archivedSessions) ? result.archivedSessions.filter(belongsToProvider) : undefined,
          succeededProviders: result.succeededProviders.filter(provider => provider === id), warnings: result.warnings || [] };
      } catch (error) {
        result = { sessions: [], succeededProviders: [], warnings: [id + ': ' + error] };
      }
      await onResult?.(result, [id]);
      return result;
    }));
    const rejected = settled.find(item => item.status === 'rejected');
    if (rejected) throw rejected.reason;
    const parts = settled.map(item => item.value);
    return {
      sessions: parts.flatMap(item => item.sessions),
      succeededProviders: parts.flatMap(item => item.succeededProviders),
      warnings: parts.flatMap(item => item.warnings || []),
    };
  }

  function replaceProviderRows(cache, rows, succeededProviders) {
    for (const id of succeededProviders) cache.set(id, prepareProviderRows(id, rows));
  }

  function cachedProviderRows(cache) {
    return mergeProviderRows(getProviders(), cache, withAntigravityAlias);
  }

  async function commitHistory(result, request, selection, isCurrent = () => true) {
    if (!isCurrent() || request !== requestGeneration || selection !== filterGeneration) return false;
    if (result.succeededProviders.includes('claude')) {
      await pairNewSessions(result.sessions.filter((item) => (item.provider || 'claude') === 'claude' && !isDeleted(item.id)));
    }
    if (!isCurrent() || request !== requestGeneration || selection !== filterGeneration) return false;
    replaceProviderRows(historyByProvider, result.sessions, result.succeededProviders);
    return true;
  }

  // A UI refresh may supersede rendering, but startup still needs the exact
  // response it requested to match persisted IDs. Keep those two results apart.
  async function loadHistorySnapshot({ quiet = false, skipUnchanged = false, isCurrent = () => true, readStartupHistory = null, onHistory = null, providerIDs, fresh = false } = {}) {
    const ids = providerIDs ?? historyProviders();
    if (!ids.length) return { status: true, result: null };
    const request = ++requestGeneration;
    const archiveRequest = beginArchiveRequest();
    const selection = filterGeneration;
    const current = () => isCurrent() && request === requestGeneration && selection === filterGeneration;
    historyLoading = true;
    renderHistoryNotice();
    let result = null;
    let needsLegacyArchive = false;
    try {
      result = await readHistory(ids, readStartupHistory, async (partial, owners) => {
        if (!isCurrent()) return;
        if (current()) {
          const readAt = nowFn();
          for (const id of owners) historyReadAt.set(id, readAt);
          if (rememberHistoryWarnings(owners, partial.warnings, partial.succeededProviders)) renderHistoryNotice();
        }
        if (await commitHistory(partial, request, selection, isCurrent) && current()) {
          const list = cachedProviderRows(historyByProvider);
          sessionsLoaded = true;
          const redraw = !skipUnchanged || listSig(list) !== lastListSignature;
          if (redraw) renderSessions(list);
          if (isArchiveCurrent(archiveRequest) && partial.succeededProviders.length) {
            if (Array.isArray(partial.archivedSessions)) {
              replaceArchiveRows(partial.archivedSessions, partial.succeededProviders);
              syncArchiveView();
            } else if (redraw) {
              needsLegacyArchive = true;
            }
          }
          if (!quiet && partial.warnings?.length) setStatus('读取会话失败: ' + partial.warnings.join('; '), 'warn');
        }
        // A filter may supersede rendering without revoking startup's local
        // response. Other providers keep querying while this one restores.
        if (isCurrent()) await onHistory?.(partial);
      }, fresh);
      if (!isCurrent()) return { status: null, result: null };
      if (!current()) return { status: null, result };
      historyLoading = false;
      renderHistoryNotice();
      if (needsLegacyArchive && isArchiveCurrent(archiveRequest)) void refreshHidden(true);
      return { status: !result.warnings?.length, result };
    } catch (error) {
      if (!isCurrent()) return { status: null, result: null };
      if (request !== requestGeneration || selection !== filterGeneration) return { status: null, result };
      historyLoading = false;
      const readAt = nowFn();
      for (const id of ids) historyReadAt.set(id, readAt);
      rememberHistoryWarnings(ids, [String(error)]);
      renderHistoryNotice();
      if (quiet) throw error;
      setStatus('加载会话失败: ' + error, 'warn');
      return { status: false, result };
    }
  }

  async function loadSessions(options) {
    const lifecycle = getGeneration();
    activeHistoryLoads++;
    try {
      if (loadReviews) await loadReviews();
      if (lifecycle !== getGeneration()) return null;
      return (await loadHistorySnapshot(options)).status;
    } finally {
      if (lifecycle === getGeneration()) {
        activeHistoryLoads--;
        flushPendingHistory();
      }
    }
  }

  async function refreshScheduledHistory(ids = []) {
    if (!filterReady || isInitializing() || isLaunching() || activeHistoryLoads) return;
    const requested = new Set([...pendingHistoryRefresh, ...ids]);
    const providerIDs = historyProviders().filter(id => requested.has(id));
    const fresh = providerIDs.some(id => pendingHistoryRefresh.has(id));
    pendingHistoryRefresh.clear();
    if (!providerIDs.length) return;
    const lifecycle = getGeneration();
    const status = await loadSessions({ quiet: true, skipUnchanged: true, providerIDs, fresh });
    // An explicit action may supersede a scheduled read while it is in flight.
    if (status === null && lifecycle === getGeneration()) {
      for (const id of providerIDs) pendingHistoryRefresh.add(id);
      flushPendingHistory();
    }
    return status;
  }

  function flushPendingHistory() {
    if (pendingHistoryRefresh.size) void refreshScheduledHistory().catch(() => {});
  }

  function reconcileHistory() {
    const now = nowFn();
    // Claude needs a fresh directory to pair the first saved session with its
    // temporary terminal. A closed terminal no longer needs this fast check.
    const awaitingClaude = hasPendingAdoptions() || state.pendingNew.some(item => {
      const terminal = state.terminals.get(item.token);
      return (item.provider || 'claude') === 'claude' && terminal && !terminal.exited;
    });
    const due = historyProviders().filter(id => {
      const interval = id === 'claude' && awaitingClaude ? HISTORY_CHECK_MS : HISTORY_RECONCILE_MS;
      return now - (historyReadAt.get(id) ?? -Infinity) >= interval;
    });
    return refreshScheduledHistory(due);
  }

  function refreshHistoryOnFocus() {
    if (!started || !filterReady || isInitializing() || documentRef.hidden) return;
    const now = nowFn();
    const due = historyProviders().filter(id => now - (historyReadAt.get(id) ?? -Infinity) >= HISTORY_FOCUS_MIN_AGE_MS);
    if (due.length) void requestHistoryRefresh(due).catch(() => {});
  }

  async function requestHistoryRefresh(ids) {
    for (const id of ids) pendingHistoryRefresh.add(id);
    // Notifications delivered in the same turn can share a single read.
    await Promise.resolve();
    return refreshScheduledHistory();
  }

  async function preflightClaude() {
    const request = ++requestGeneration;
    const selection = filterGeneration;
    let result;
    try { result = await readHistory(['claude']); }
    catch (error) {
      if (request !== requestGeneration || selection !== filterGeneration) return false;
      throw new Error('无法读取 Claude 历史，不能安全建立新会话身份: ' + error);
    }
    if (request !== requestGeneration || selection !== filterGeneration) return false;
    if (!result.succeededProviders.includes('claude')) throw new Error('无法读取 Claude 历史，不能安全建立新会话身份');
    if (!(await commitHistory(result, request, selection))) return false;
    if (request !== requestGeneration || selection !== filterGeneration) return false;
    renderSessions(cachedProviderRows(historyByProvider));
    return true;
  }

  function renderSessions(list) {
    list = list.filter(row => !isDeleted(row.id)).map(withAntigravityAlias);
    lastLoaded = list;
    lastListSignature = listSig(list);
    onRowsChanged(list);
  }
  function renderCurrent() {renderSessions(lastLoaded);}
  function getRows() {return lastLoaded;}
  function getClaudeHistory() {return historyByProvider.get('claude') || lastLoaded.filter(item => (item.provider || 'claude') === 'claude');}
  function updateHistoryName(id, provider, name) {
    const row = lastLoaded.find(item => item.id === id && item.provider === provider);
    if (row) row.name = name;
  }
  function removeSession(id) {
    lastLoaded = lastLoaded.filter(row => row.id !== id);
    for (const [provider, rows] of historyByProvider) historyByProvider.set(provider, rows.filter(row => row.id !== id));
  }
  function initializeFilter() {restoreProviderFilter();filterReady = true;}
  function getFilterGeneration() {return filterGeneration;}
  function hasLoadedSessions() {return sessionsLoaded;}
  function hasWarnings() {return historyWarnings().length > 0;}
  function isLoading() {return historyLoading;}
  function isStarted() {return started;}
  function invalidateHistory() {requestGeneration++;}
  function invalidateRequests() {filterGeneration++;requestGeneration++;}
  function start() {
    if (started) return;
    started = true;
    documentRef.addEventListener('visibilitychange', refreshHistoryOnFocus);
    windowRef.addEventListener('focus', refreshHistoryOnFocus);
    refreshTimer = setIntervalFn(() => {reconcileHistory().catch(() => {});}, HISTORY_CHECK_MS);
  }
  function pause() {
    filterReady = false;
    activeHistoryLoads = 0;
    historyLoading = false;
    pendingHistoryRefresh.clear();
    historyReadAt.clear();
  }
  function stop() {
    closeFilterMenu();
    if (!started) return;
    started = false;
    clearIntervalFn(refreshTimer);
    refreshTimer = null;
    documentRef.removeEventListener?.('visibilitychange', refreshHistoryOnFocus);
    windowRef.removeEventListener?.('focus', refreshHistoryOnFocus);
  }
  return {historyResponse, loadSessions, loadHistorySnapshot, requestHistoryRefresh,
    flushPendingHistory, renderSessions, renderCurrent, getRows, getClaudeHistory, updateHistoryName, removeSession,
    initializeFilter, closeFilterMenu, getFilterGeneration, hasLoadedSessions, hasWarnings, isLoading, isStarted,
    preflightClaude, invalidateHistory, invalidateRequests, start, pause, stop};
}
