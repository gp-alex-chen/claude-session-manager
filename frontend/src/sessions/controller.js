import { leafOf } from '../utils.js';
import { listSig, pairPendingSessions, terminalForSession } from './pairing.js';
import { dirIdentity, renderHiddenSessions, renderSessionList, updateProjectUsageLabels, updateNavigationPresentation } from './view.js';
import { projectNavigationStats } from './presentation.js';
import { renderProviderBadge } from './provider-icons.js';
import { reviewHierarchy, retainReviewParents } from '../reviews/hierarchy.js';
import { createAgentRing } from './agent-ring.js';

const HISTORY_CHECK_MS = 5000;
const HISTORY_RECONCILE_MS = 30_000;
const HISTORY_FOCUS_MIN_AGE_MS = 10_000;

export function createSessionController(deps) {
  const {
    state,
    backend,
    terminalController,
    paneController = null,
    agentController,
    listRoot,
    filterRoot = null,
    historyNotice = null,
    storageRef = null,
    addProjectButton = null,
    hiddenPanel,
    hiddenCount,
    hiddenButton,
    searchInput = null,
    openedButton = null,
    archiveOverlay = null,
    archiveDialog = null,
    archiveSearch = null,
    archiveClose = null,
    workspaceRoot = null,
    eyeButton,
    documentRef = typeof document === 'undefined' ? null : document,
    windowRef = typeof window === 'undefined' ? null : window,
    el,
    setStatus,
    onPair,
    onReview,
    onReviewFeedback,
    onDeleteReview,
    loadReviews,
    onProjects,
    onVisibilityChange,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    nowFn = Date.now,
  } = deps;

  let lastLoaded = [];
  let lastListSignature = null;
  let hiddenOpen = false;
  let newCounter = 0;
  let activeHistoryLoads = 0;
  const pendingHistoryRefresh = new Set();
  const historyReadAt = new Map();
  let refreshTimer = null;
  let started = false;
  let addProjectBound = false;
  let sessionsLoaded = false;
  let providers = [{ id: 'claude', name: 'Claude', hasStatus: true, hasUsage: true, newSessionRestorable: true }];
  const pendingAdoptions = new Map();
  let adoptionInFlight = null;
  let adoptionInFlightGeneration = null;
  let adoptionGeneration = 0;
  let filterGeneration = 0;
  const restoringIDs = new Set();
  const historyByProvider = new Map();
  let requestGeneration = 0;
  let hiddenRequestGeneration = 0;
  let newLaunchInFlight = false;
  let filterReady = false;
  let initializationRun = null;
  const activeRestoreTokens = new Set();
  let searchQuery = '';
  let openedOnly = false;
  const archiveByProvider = new Map();
  let lastArchiveSignature = '';
  const nativeSessions = new Map();
  const deletedReviewTargets = new Set();
  const antigravityAliases = new Map();
  let latestAgentIdentities = [];
  let identitiesEnabled = true;
  let historyLoading = false;
  const historyWarningsByProvider = new Map();
  let navigationEmpty = false;
  let emptySignature = '';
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
    if (navigationEmpty || !listRoot.children.length) renderEmptyNavigation();
    refreshFoldState();
  }

  function renderEmptyNavigation() {
    const historyIncomplete = historyWarnings().length > 0;
    const needsImport = !state.projects.length && !searchQuery && !openedOnly;
    const message = needsImport ? '导入文件夹以开始'
      : searchQuery ? '没有匹配的项目或会话' : openedOnly ? '尚无已打开的会话'
      : historyIncomplete ? '暂时无法读取完整历史'
        : historyLoading && !sessionsLoaded ? '正在读取会话…' : '添加项目或新建会话以开始';
    const hint = needsImport ? '选择项目文件夹后，只显示该目录的会话。'
      : searchQuery ? '调整搜索词或来源筛选后重试。'
      : openedOnly ? '关闭“已打开”筛选可浏览历史。'
        : historyIncomplete ? '可在上方重试；历史暂不可用不代表没有会话。'
          : historyLoading && !sessionsLoaded ? '各来源会陆续显示，工作区仍可使用。' : '添加工作目录后，从项目行的 + 选择 Agent。';
    const canAdd = !searchQuery && !openedOnly && (needsImport || ((!historyLoading || sessionsLoaded) && !historyIncomplete)) && Boolean(addProjectButton);
    const signature = [message, hint, canAdd].join('|');
    if (navigationEmpty && emptySignature === signature && listRoot.children.length) return;
    emptySignature = signature;
    listRoot.innerHTML = '';
    navigationEmpty = true;
    const empty = el('div', 'session-list-empty', message);
    empty.appendChild(el('p', 'session-list-hint', hint));
    if (canAdd) {
      const add = el('button', 'empty-add-project', '导入文件夹');
      add.type = 'button';
      add.addEventListener('click', () => addProjectButton.click());
      empty.appendChild(add);
    }
    listRoot.appendChild(empty);
  }

  function providerForID(id) {
    return state.sessionProviders.get(id) || 'claude';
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
    for (const id of restoringIDs) ids.add(providerForID(id));
    return [...ids].sort();
  }

  function importedDirectories() {
    return new Set(state.projects.map(dirIdentity).filter(Boolean));
  }

  function visibleHistory(list) {
    const imported = importedDirectories();
    return list.filter((item) => (imported.has(dirIdentity(item.dir)) || restoringIDs.has(item.id) || isOpened(item))
      && (state.selectedProviders.has(item.provider || 'claude')
        || restoringIDs.has(item.id) || Boolean(terminalForSession(state, item.id))));
  }

  function renderProviderFilters() {
    if (!filterRoot) return;
    const focused = filterRoot.contains?.(documentRef.activeElement) ? documentRef.activeElement?.dataset.provider : null;
    filterRoot.innerHTML = '';
    for (const provider of providers) {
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
    if (!providers.some((provider) => provider.id === id)) return;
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
    const available = new Set(providers.map((provider) => provider.id));
    const selected = Array.isArray(saved) ? saved.filter((id) => available.has(id)) : [];
    state.selectedProviders = new Set(selected.length ? selected : available);
    renderProviderFilters();
  }

  const contextMenu = documentRef.createElement('div');
  contextMenu.id = 'ctx-menu';
  documentRef.body.appendChild(contextMenu);
  const agentRing = createAgentRing({ documentRef, windowRef, el, onSelect: startNew });

  function syncActiveHighlight() {
    for (const item of listRoot.querySelectorAll('.session-item')) {
      const token = state.realToNew.get(item.dataset.id) || item.dataset.id;
      const ownsToken = !state.newToReal.has(token) || state.newToReal.get(token) === item.dataset.id;
      item.classList.toggle('active', ownsToken && token === state.activeToken);
      item.setAttribute('aria-current', String(ownsToken && token === state.activeToken));
    }
  }

  function refreshUsageLabels() {
    updateProjectUsageLabels({ listRoot, usageByProject: state.usageByProject });
  }

  function showTerminal(token, options = {}) {
    const { backgroundRestore, restoreToken, ...display } = options;
    if (backgroundRestore && paneController) {
      const ids = paneController.getPaneFillOrder?.() || paneController.getVisiblePaneIds?.() || [];
      const vacant = id => !state.panes.find(pane => pane.id === id)?.token
        || state.panes.find(pane => pane.id === id)?.token === token;
      const target = display.paneId && ids.includes(display.paneId) && vacant(display.paneId)
        ? display.paneId : ids.find(vacant);
      if (!target || display.show === false) { paneController.refresh?.(); return true; }
      display.paneId = target;
    }
    if (display.show === false) {
      paneController?.refresh?.();
      return true;
    }
    if (paneController?.showSession) return paneController.showSession(token, display);
    if (display.focus !== false) terminalController.activate(token);
    return true;
  }

  function refreshFoldState() {
    const rows = [...listRoot.querySelectorAll('.group .session-item')];
    for (const item of rows) {
      const id = item.dataset.id;
      const dir = dirIdentity(item.dataset.dir);
      const kind = agentController.classifyAgent(id);
      const hidden = !searchQuery && !openedOnly && state.collapsedDirs.has(dir) && (state.eyeGlobalOff || kind === 'idle');
      item.classList.toggle('fold-hidden', hidden);
    }
    const parents = new Set(rows.filter(item => item.dataset.reviewParentId && !item.classList.contains('fold-hidden'))
      .map(item => item.dataset.reviewParentId));
    for (const item of rows) if (parents.has(item.dataset.id)) item.classList.remove('fold-hidden');
    updateNavigationPresentation({ listRoot, state, agentController,
      projectStats: projectNavigationStats(navigationSessions(), state, { identify: dirIdentity, classify: id => agentController.classifyAgent(id) }),
      historyIncomplete: historyWarnings().length > 0 });
  }

  async function openFromList(sessionInfo, options = {}) {
    if (deletedReviewTargets.has(sessionInfo.id)) {setStatus('该审核会话已原生删除', 'warn');return false;}
    if (sessionInfo.deletionPending) {onDeleteReview?.(sessionInfo);return false;}
    sessionInfo = withAntigravityAlias(sessionInfo);
    const token = state.realToNew.get(sessionInfo.id) || sessionInfo.id;
    const currentID = state.newToReal.get(token);
    if (!sessionInfo.temporary && ((currentID && currentID !== sessionInfo.id)
      || state.pendingNew.some(item => item.token === token && item.identityKnown))) {
      setStatus('此终端已切换会话，请先关闭该终端再恢复原会话', 'warn');
      return false;
    }
    const targetPaneId = paneController?.getTargetPaneId?.(options.paneId) || options.paneId;
    const showOptions = targetPaneId ? { ...options, paneId: targetPaneId } : options;
    state.sessionDirs.set(sessionInfo.id, sessionInfo.dir);
    state.sessionProviders.set(sessionInfo.id, sessionInfo.provider || 'claude');
    const existingSession = state.terminals.get(token);
    if (existingSession) existingSession.dir = sessionInfo.dir;
    const existing = existingSession;
    if (existing && !existing.exited) {
      showTerminal(token, showOptions);
      state.unreadSessions.delete(sessionInfo.id);
      agentController.renderUnreadMarks();
      return true;
    }
    if (existing) terminalController.disposeSession(token);
    terminalController.openTab(token, sessionInfo.name);
    const opened = state.terminals.get(token);
    const launchLifecycle = adoptionGeneration;
    state.closedTokens.delete(token);
    state.closedTokens.delete(sessionInfo.id);
    if (opened) {
      opened.dir = sessionInfo.dir;
      opened.provider = sessionInfo.provider || 'claude';
    }
    try {
      if (options.restoreToken && typeof backend.RestoreSession === 'function') {
        setStatus('正在恢复: ' + sessionInfo.name, 'ok');
        await backend.RestoreSession(options.restoreToken, sessionInfo.id);
      } else await backend.StartSession(sessionInfo.id, sessionInfo.dir);
      if (state.terminals.get(token) !== opened || opened?.exited || state.closedTokens.has(token) || launchLifecycle !== adoptionGeneration) {
        if (!state.terminals.has(token) || state.terminals.get(token) === opened) {
          await Promise.resolve(backend.TermKill?.(token)).catch(() => {});
        }
        return false;
      }
      if (sessionInfo.provider === 'antigravity') nativeSessions.set(token, { ...sessionInfo });
      setStatus(sessionInfo.provider === 'antigravity'
        ? 'Antigravity 终端已打开，等待原生会话确认；退出时核对并保存，下次启动自动打开'
        : '已恢复: ' + sessionInfo.name, 'ok');
      state.unreadSessions.delete(sessionInfo.id);
      agentController.renderUnreadMarks();
      showTerminal(token, showOptions);
      renderNavigation();
      return true;
    } catch (error) {
      if (state.terminals.get(token) !== opened || state.closedTokens.has(token) || launchLifecycle !== adoptionGeneration) return false;
      setStatus('恢复失败: ' + error, 'warn');
      terminalController.disposeSession(token);
      return false;
    }
  }

  function closeRealSession(id) {
    const temporary = state.pendingNew.find((item) => item.token === id && item.provider && item.provider !== 'claude');
    if (temporary) {
      state.pendingNew = state.pendingNew.filter((item) => item !== temporary);
      terminalController.closeTab(id);
      renderSessions(lastLoaded);
      return;
    }
    if (state.newToReal.has(id) && state.newToReal.get(id) !== id) {
      setStatus('此终端已切换会话，请从当前会话关闭终端', 'warn');
      return;
    }
    const mappedToken = state.realToNew.get(id);
    pendingAdoptions.delete(mappedToken || id);
    if (mappedToken) {
      state.closedTokens.add(id);
      terminalController.closeTab(mappedToken);
    } else {
      terminalController.closeTab(id);
    }
    renderSessions(lastLoaded);
  }

  async function flushPendingAdoptions() {
    const requestedGeneration = adoptionGeneration;
    if (adoptionInFlight) {
      const inFlight = adoptionInFlight;
      if (adoptionInFlightGeneration === requestedGeneration) return inFlight;
      await inFlight;
      return flushPendingAdoptions();
    }
    if (!pendingAdoptions.size) return;
    const runGeneration = requestedGeneration;
    const run = (async () => {
      for (const [token, adoption] of pendingAdoptions) {
        if (adoptionGeneration !== runGeneration) return;
        try {
          await backend.AdoptSession(token, adoption.realId);
          if (adoptionGeneration !== runGeneration) return;
          if (pendingAdoptions.get(token) === adoption) pendingAdoptions.delete(token);
        } catch (error) {
          if (adoptionGeneration !== runGeneration) return;
          setStatus('会话持久化失败: ' + error, 'warn');
          break;
        }
      }
    })();
    adoptionInFlight = run;
    adoptionInFlightGeneration = runGeneration;
    try {
      await run;
    } finally {
      if (adoptionInFlight === run) {
        adoptionInFlight = null;
        adoptionInFlightGeneration = null;
      }
    }
  }

  function handleTerminalExit(token) {
    nativeSessions.delete(token);
    pendingAdoptions.delete(token);
    if (state.pendingNew.some((item) => item.token === token && item.provider && item.provider !== 'claude')) {
      state.pendingNew = state.pendingNew.filter((item) => item.token !== token);
      renderSessions(lastLoaded);
    }
  }

  function syncAntigravityHistoryTitle(pending) {
    if (!pending || pending.provider !== 'antigravity') return false;
    const terminal = state.terminals.get(pending.token);
    if (!terminal || terminal.exited || state.closedTokens.has(pending.token)) return false;
    let name = antigravityAliases.get(pending.observedID);
    if (!name && !pending.statusLineTitle) {
      name = lastLoaded.find(item => item.provider === 'antigravity' && item.id === pending.observedID
        && dirIdentity(item.dir) === dirIdentity(pending.dir))?.name;
    }
    if (!name || (pending.name === name && terminal.labelText === name)) return false;
    pending.name = name;
    terminal.labelText = name;
    state.sessionNames.set(pending.token, name);
    return true;
  }

  // Antigravity observations update display metadata without adoption. Only
  // Codex's confirmed branch below promotes its persisted native identity.
  function handleAgentIdentities(list) {
    if (!identitiesEnabled) return;
    latestAgentIdentities = Array.isArray(list) ? list : [];
    let changed = false;
    for (const info of latestAgentIdentities) {
      const token = info?.runtimeToken;
      const id = info?.sessionId;
      const terminal = state.terminals.get(token);
      if (info?.provider === 'antigravity' && terminal && !terminal.exited && !state.closedTokens.has(token)) {
        const pending = state.pendingNew.find(item => item.token === token && item.provider === 'antigravity');
        const renameID = info.identityConfirmed && id?.startsWith('antigravity:') ? id : '';
        const review = state.reviewSessions?.find(rec => rec.runtimeToken === token && !rec.childId);
        if (review && renameID) { review.childId = renameID; changed = true; }
        if (pending && (pending.renameID || '') !== renameID) {
          pending.renameID = renameID;
          changed = true;
        }
        if (pending && id && pending.observedID !== id) {
          pending.observedID = id;
          delete pending.statusLineTitle;
          changed = true;
        }
        if (pending && info.name) pending.statusLineTitle = info.name;
        const name = antigravityAliases.get(id) || info.name;
        if (name && nativeSessions.has(token)) {
          nativeSessions.set(token, { ...nativeSessions.get(token), name });
        }
        if (name && terminal.labelText !== name) {
          if (pending) pending.name = name;
          else if (id === token) {
            const history = lastLoaded.find(item => item.id === token && item.provider === 'antigravity');
            if (history) history.name = name;
          }
          terminal.labelText = name;
          state.sessionNames.set(token, name);
          changed = true;
        }
        if (!name && syncAntigravityHistoryTitle(pending)) changed = true;
        continue;
      }
      if (info?.provider !== 'codex' || !id?.startsWith('codex:')
        || !terminal || terminal.exited || state.closedTokens.has(token)) continue;
      if (!info.restorable) {
        const previousID = state.newToReal.get(token);
        if (previousID) {
          if (state.realToNew.get(previousID) === token) state.realToNew.delete(previousID);
          state.newToReal.delete(token);
          state.unreadSessions.delete(previousID);
          nativeSessions.delete(token);
        }
        const name = info.name || 'Codex 会话 · ' + id.slice(6, 14);
        const pending = state.pendingNew.find(item => item.token === token);
        if (!pending || !pending.identityKnown || pending.name !== name || previousID) {
          state.pendingNew = state.pendingNew.filter(item => item.token !== token);
          state.pendingNew.push({ token, dir: info.cwd || terminal.dir, provider: 'codex', name, identityKnown: true });
          terminal.labelText = name;
          changed = true;
        }
        continue;
      }
      const existingToken = state.realToNew.get(id) || (state.terminals.has(id) ? id : null);
      if (existingToken && existingToken !== token) continue;
      const previousID = state.newToReal.get(token);
      const history = lastLoaded.find(item => item.id === id);
      const name = history?.name || info.name || (previousID === id ? nativeSessions.get(token)?.name : null)
        || 'Codex 会话 · ' + id.slice(6, 14);
      const dir = history?.dir || info.cwd || terminal.dir;
      if (previousID === id && nativeSessions.get(token)?.name === name && nativeSessions.get(token)?.dir === dir) continue;
      if (previousID && previousID !== id) {
        if (state.realToNew.get(previousID) === token) state.realToNew.delete(previousID);
        state.unreadSessions.delete(previousID);
      }
      state.newToReal.set(token, id);
      state.realToNew.set(id, token);
      state.closedTokens.delete(id);
      if (state.unreadSessions.delete(token)) state.unreadSessions.add(id);
      state.pendingNew = state.pendingNew.filter(item => item.token !== token);
      terminal.labelText = name;
      terminal.dir = dir;
      state.sessionNames.set(id, name);
      state.sessionNames.set(token, name);
      state.sessionDirs.set(id, dir);
      state.sessionProviders.set(id, 'codex');
      nativeSessions.set(token, { id, dir, name, provider: 'codex', time: '已打开' });
      const review = state.reviewSessions?.find(rec => rec.runtimeToken === token && !rec.childId);
      if (review) review.childId = id;
      changed = true;
      onPair?.({ token, dir, provider: 'codex' }, id, nativeSessions.get(token));
    }
    if (changed) {
      renderNavigation();
      paneController?.setSessionOptions?.(navigationSessions());
      paneController?.refresh?.();
    }
  }

  function pairNewSessions(list) {
    state.pendingNew = pairPendingSessions({
      pending: state.pendingNew,
      lastLoaded: historyByProvider.get('claude') || lastLoaded.filter((item) => (item.provider || 'claude') === 'claude'),
      list,
      realToNew: state.realToNew,
      newToReal: state.newToReal,
      onPair: (pendingItem, realId, info) => {
        const terminal = state.terminals.get(pendingItem.token);
        if (terminal && info) terminal.labelText = info.name;
        if (terminal && info) terminal.dir = info.dir;
        if (info) state.sessionDirs.set(realId, info.dir);
        if (state.activeToken === pendingItem.token) syncActiveHighlight();
        pendingAdoptions.set(pendingItem.token, { realId });
        onPair?.(pendingItem, realId, info);
        return realId;
      },
    });
    return flushPendingAdoptions();
  }

  function historyResponse(response, ids) {
    if (Array.isArray(response)) return { sessions: response, succeededProviders: ids, warnings: [] };
    if (!response || !Array.isArray(response.sessions) || !Array.isArray(response.succeededProviders)) throw new Error('会话来源查询返回无效结果');
    return response;
  }

  async function readHistory(ids, restoreBatches = null, onResult = null, fresh = false) {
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
        if (restoreBatches && id === 'antigravity') {
          const batch = await backend.BeginSessionRestore(id);
          if (typeof batch?.token !== 'string' || !batch.token) throw new Error('启动恢复返回无效凭据');
          restoreBatches.set(id, batch.token);
          activeRestoreTokens.add(batch.token);
          result = historyResponse(batch.history, [id]);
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
    for (const id of succeededProviders) {
      const incoming = rows.filter(row => (row.provider || 'claude') === id && !deletedReviewTargets.has(row.id));
      if (id === 'antigravity') {
        for (const row of incoming) if (row.alias) antigravityAliases.set(row.id, row.alias);
      }
      cache.set(id, incoming);
    }
  }

  function withAntigravityAlias(row) {
    if (row.provider !== 'antigravity') return row;
    const alias = antigravityAliases.get(row.id) || row.alias;
    return alias && (row.name !== alias || row.alias !== alias) ? { ...row, name: alias, alias } : row;
  }

  function cachedProviderRows(cache) {
    return providers.flatMap(({ id }) => cache.get(id) || []).map(withAntigravityAlias);
  }

  async function commitHistory(result, request, selection, isCurrent = () => true) {
    if (!isCurrent() || request !== requestGeneration || selection !== filterGeneration) return false;
    if (result.succeededProviders.includes('claude')) {
      await pairNewSessions(result.sessions.filter((item) => (item.provider || 'claude') === 'claude' && !deletedReviewTargets.has(item.id)));
    }
    if (!isCurrent() || request !== requestGeneration || selection !== filterGeneration) return false;
    replaceProviderRows(historyByProvider, result.sessions, result.succeededProviders);
    return true;
  }

  // A UI refresh may supersede rendering, but startup still needs the exact
  // response it requested to match persisted IDs. Keep those two results apart.
  async function loadHistorySnapshot({ quiet = false, skipUnchanged = false, isCurrent = () => true, restoreBatches = null, onHistory = null, providerIDs, fresh = false } = {}) {
    const ids = providerIDs ?? historyProviders();
    if (!ids.length) return { status: true, result: null };
    const request = ++requestGeneration;
    const archiveRequest = ++hiddenRequestGeneration;
    const selection = filterGeneration;
    const current = () => isCurrent() && request === requestGeneration && selection === filterGeneration;
    historyLoading = true;
    renderHistoryNotice();
    let result = null;
    let needsLegacyArchive = false;
    try {
      result = await readHistory(ids, restoreBatches, async (partial, owners) => {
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
          if (archiveRequest === hiddenRequestGeneration && partial.succeededProviders.length) {
            if (Array.isArray(partial.archivedSessions)) {
              replaceProviderRows(archiveByProvider, partial.archivedSessions, partial.succeededProviders);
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
      if (needsLegacyArchive && archiveRequest === hiddenRequestGeneration) void refreshHidden(true);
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
    const lifecycle = adoptionGeneration;
    activeHistoryLoads++;
    try {
      if (loadReviews) await loadReviews();
      if (lifecycle !== adoptionGeneration) return null;
      return (await loadHistorySnapshot(options)).status;
    } finally {
      if (lifecycle === adoptionGeneration) {
        activeHistoryLoads--;
        flushPendingHistory();
      }
    }
  }

  async function refreshScheduledHistory(ids = []) {
    if (!filterReady || initializationRun || newLaunchInFlight || activeHistoryLoads) return;
    const requested = new Set([...pendingHistoryRefresh, ...ids]);
    const providerIDs = historyProviders().filter(id => requested.has(id));
    const fresh = providerIDs.some(id => pendingHistoryRefresh.has(id));
    pendingHistoryRefresh.clear();
    if (!providerIDs.length) return;
    const lifecycle = adoptionGeneration;
    const status = await loadSessions({ quiet: true, skipUnchanged: true, providerIDs, fresh });
    // An explicit action may supersede a scheduled read while it is in flight.
    if (status === null && lifecycle === adoptionGeneration) {
      for (const id of providerIDs) pendingHistoryRefresh.add(id);
      flushPendingHistory();
    }
    return status;
  }

  function flushPendingHistory() {
    if (pendingHistoryRefresh.size) void refreshScheduledHistory().catch(() => {});
  }

  function autoRefreshSessions() {
    return refreshScheduledHistory(historyProviders());
  }

  function reconcileHistory() {
    const now = nowFn();
    // Claude needs a fresh directory to pair the first saved session with its
    // temporary terminal. A closed terminal no longer needs this fast check.
    const awaitingClaude = pendingAdoptions.size || state.pendingNew.some(item => {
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
    if (!started || !filterReady || initializationRun || documentRef.hidden) return;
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

  function renderSessions(list) {
    list = list.filter(row => !deletedReviewTargets.has(row.id)).map(withAntigravityAlias);
    lastLoaded = list;
    lastListSignature = listSig(list);
    let antigravityTitleChanged = false;
    for (const session of list) {
      state.sessionNames.set(session.id, session.name);
      state.sessionDirs.set(session.id, session.dir);
      state.sessionProviders.set(session.id, session.provider || 'claude');
      if (session.provider === 'antigravity' && nativeSessions.has(session.id)) nativeSessions.set(session.id, { ...session });
      if (session.provider === 'antigravity' && session.alias) {
        const terminal = terminalForSession(state, session.id);
        if (terminal && terminal.labelText !== session.alias) {
          terminal.labelText = session.alias;
          antigravityTitleChanged = true;
        }
      }
      const token = state.realToNew.get(session.id);
      if (token && nativeSessions.has(token)) {
        nativeSessions.set(token, { ...session });
        const terminal = state.terminals.get(token);
        if (terminal) { terminal.labelText = session.name; terminal.dir = session.dir; }
        state.sessionNames.set(token, session.name);
      }
    }
    for (const pending of state.pendingNew) {
      if (syncAntigravityHistoryTitle(pending)) antigravityTitleChanged = true;
    }
    renderNavigation();
    const imported = importedDirectories();
    onProjects?.(visibleHistory(list).filter(item => imported.has(dirIdentity(item.dir))));
    agentController.refreshAgents();
    paneController?.setSessionOptions?.(navigationSessions());
    if (antigravityTitleChanged) paneController?.refresh?.();
  }

  function navigationSessions() {
    for (const [token] of nativeSessions) {
      if (!state.terminals.has(token) || state.terminals.get(token)?.exited) nativeSessions.delete(token);
    }
    const pendingTokens = new Set(state.pendingNew.filter(item => item.provider === 'codex').map(item => item.token));
    const observedAntigravity = new Set(state.pendingNew.filter(item => item.provider === 'antigravity').map(item => item.observedID).filter(Boolean));
    const historyIDs = new Set(lastLoaded.filter(item => !pendingTokens.has(item.id)).map(item => item.id));
    const native = [...nativeSessions.values()].filter(item => !historyIDs.has(item.id)).map(withAntigravityAlias);
    const temporarySessions = state.pendingNew
      .filter((item) => item.provider && item.provider !== 'claude')
      .filter((item) => isOpened({ id: item.token, temporary: true }))
      .map((item) => ({ id: item.token, dir: item.dir, name: item.name, provider: item.provider,
        temporary: true, time: item.provider === 'antigravity' ? '退出时确认保存 · 下次启动恢复'
          : item.identityKnown ? '等待 Codex 保存会话 · 暂不恢复' : '正在建立 Codex 会话' }));
    return reviewHierarchy([...visibleHistory(lastLoaded).filter(item => !pendingTokens.has(item.id) && !observedAntigravity.has(item.id)), ...native, ...temporarySessions], state.reviewSessions, state, lastLoaded);
  }

  function isOpened(session) {
    const terminal = session.temporary ? state.terminals.get(session.id) : terminalForSession(state, session.id);
    const token = state.realToNew.get(session.id) || session.id;
    return Boolean(terminal && !terminal.exited && !state.closedTokens.has(session.id) && !state.closedTokens.has(token));
  }

  function matchesSearch(session, query = searchQuery) {
    return !query || [session.name, session.dir, leafOf(session.dir || '')]
      .some(value => String(value || '').toLocaleLowerCase().includes(query));
  }

  function renderNavigation() {
    agentRing.close();
    navigationEmpty = false;
    const snapshot = navigationSessions();
    const projectStats = projectNavigationStats(snapshot, state, { identify: dirIdentity, classify: id => agentController.classifyAgent(id) });
    const visibleList = retainReviewParents(snapshot, snapshot.filter(item => (!openedOnly || isOpened(item)) && matchesSearch(item)));
    const projectDirs = state.projects.filter(dir => (!searchQuery || dir.toLocaleLowerCase().includes(searchQuery))
      && (!openedOnly || visibleList.some(item => dirIdentity(item.dir) === dirIdentity(dir))));
    if (!state.collapseAllDone && lastLoaded.length) {
      state.collapseAllDone = true;
      for (const session of snapshot) state.collapsedDirs.add(dirIdentity(session.dir));
    }

    renderSessionList({
      listRoot,
      list: visibleList,
      projects: projectDirs,
      forceExpanded: Boolean(searchQuery || openedOnly),
      state,
      agentController,
      el,
      onStartNew: chooseNewAgent,
      onToggleGroup: (dir, group) => {
        if (searchQuery || openedOnly) return;
        const identity = dirIdentity(dir);
        const collapsed = group.classList.toggle('collapsed');
        if (collapsed) state.collapsedDirs.add(identity);
        else state.collapsedDirs.delete(identity);
        refreshFoldState();
      },
      onOpen: openFromList,
      onClose: closeRealSession,
      onContextMenu: showContextMenu,
      favoriteProjects: state.projectFavorites,
      usageByProject: state.usageByProject,
      projectStats,
    });
    if (!listRoot.children.length) renderEmptyNavigation();
    if (openedButton) {
      openedButton.textContent = '已打开 ' + [...state.terminals.values()].filter(item => item && !item.exited).length;
      openedButton.setAttribute('aria-pressed', String(openedOnly));
      openedButton.title = openedOnly ? '显示已导入项目的历史会话' : '只显示已打开的会话';
    }
    refreshFoldState();
    agentController.renderUnreadMarks();
    syncActiveHighlight();
    onVisibilityChange?.();
  }

  async function startNew(dir, provider = 'claude') {
    if (newLaunchInFlight) return;
    newLaunchInFlight = true;
    const lifecycle = adoptionGeneration;
    const targetPaneId = paneController?.getTargetPaneId?.();
    try {
      if (provider === 'claude' && typeof backend.ListSessionsForProviders === 'function') {
        const request = ++requestGeneration;
        const selection = filterGeneration;
        let result;
        try { result = await readHistory(['claude']); }
        catch (error) {
          if (request !== requestGeneration || selection !== filterGeneration) return;
          throw new Error('无法读取 Claude 历史，不能安全建立新会话身份: ' + error);
        }
        if (request !== requestGeneration || selection !== filterGeneration) return;
        if (!result.succeededProviders.includes('claude')) throw new Error('无法读取 Claude 历史，不能安全建立新会话身份');
        if (!(await commitHistory(result, request, selection))) return;
        if (request !== requestGeneration || selection !== filterGeneration) return;
        renderSessions(cachedProviderRows(historyByProvider));
      }
      const token = provider === 'claude'
        ? await backend.StartNew(dir)
        : await backend.StartNewAgent(provider, dir);
      const providerName = providers.find((item) => item.id === provider)?.name || provider;
      const label = (provider === 'claude' ? '' : providerName + ' ') + '新会话 ' + (++newCounter) + ' · ' + leafOf(dir);
      state.sessionProviders.set(token, provider);
      terminalController.openTab(token, label);
      const terminal = state.terminals.get(token);
      if (terminal) { terminal.dir = dir; terminal.provider = provider; }
      state.pendingNew.push(provider === 'claude' ? { token, dir } : { token, dir, provider, name: label });
      if (provider === 'codex') handleAgentIdentities(latestAgentIdentities);
      if (provider !== 'claude') renderSessions(lastLoaded);
      else renderNavigation();
      showTerminal(token, targetPaneId ? { paneId: targetPaneId } : {});
      setStatus(provider === 'antigravity' ? 'Antigravity 终端已打开；退出时确认保存后，下次启动自动打开'
        : provider === 'claude' ? '已启动新会话: ' + leafOf(dir)
        : state.agentProviders.get(provider)?.newSessionRestorable === false
          ? providerName + ' 临时终端已打开，重启不自动恢复'
          : providerName + ' 新终端已打开，确认会话身份后自动加入恢复清单', 'ok');
    } catch (error) {
      if (lifecycle === adoptionGeneration) setStatus('新建失败: ' + error, 'warn');
    } finally {
      newLaunchInFlight = false;
      flushPendingHistory();
    }
  }

  function openReviewSession(rec) {
    const token = rec.runtimeToken;
    const label = '审核 · ' + (rec.parentName || '原会话');
    state.reviewSessions = [...(state.reviewSessions || []).filter(v => v.id !== rec.id), rec];
    state.sessionProviders.set(token, rec.provider);
    state.sessionNames.set(token, label);
    state.sessionDirs.set(token, rec.dir);
    terminalController.openTab(token, label);
    const terminal = state.terminals.get(token);
    if (terminal) { terminal.dir = rec.dir; terminal.provider = rec.provider; }
    if (rec.provider !== 'claude') state.pendingNew.push({token, dir: rec.dir, provider: rec.provider, name: label});
    state.collapsedDirs.delete(dirIdentity(rec.dir));
    if (rec.provider === 'codex') handleAgentIdentities(latestAgentIdentities);
    renderNavigation();
    paneController?.setSessionOptions?.(navigationSessions());
    showTerminal(token);
  }

  async function loadAgentProviders(isCurrent) {
    if (typeof backend.ListAgentProviders !== 'function') return;
    try {
      const list = await backend.ListAgentProviders();
      if (!isCurrent()) return;
      if (!Array.isArray(list) || !list.length) throw new Error('agent 列表为空');
      const valid = list.filter((item) => item?.id && item?.name);
      if (!valid.length) throw new Error('agent 列表为空');
      providers = valid;
      state.agentProviders = new Map(providers.map((item) => [item.id, item]));
    } catch (error) {
      if (isCurrent()) setStatus('加载 agent 列表失败: ' + error, 'warn');
    }
  }

  function chooseNewAgent(dir, event) {
    hideContextMenu();
    if (providers.length === 1) { agentRing.close();return startNew(dir, providers[0].id); }
    agentRing.open(dir, providers, event);
  }

  async function loadProjects(isCurrent = () => true) {
    if (typeof backend?.ListProjects !== 'function') {
      state.projects = [];
      if (sessionsLoaded) renderSessions(lastLoaded);
      else renderNavigation();
      syncArchiveView();
      return true;
    }
    try {
      const projects = await backend.ListProjects();
      if (!isCurrent()) return false;
      state.projects = Array.isArray(projects) ? projects : [];
      if (sessionsLoaded) renderSessions(lastLoaded);
      else renderNavigation();
      syncArchiveView();
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      state.projects = [];
      if (sessionsLoaded) renderSessions(lastLoaded);
      else renderNavigation();
      syncArchiveView();
      setStatus('加载项目失败: ' + error, 'warn');
      return false;
    }
  }

  async function loadProjectFavorites() {
    if (typeof backend?.ListProjectFavorites !== 'function') {
      state.projectFavorites = [];
      if (sessionsLoaded) renderSessions(lastLoaded);
      return true;
    }
    try {
      const favorites = await backend.ListProjectFavorites();
      state.projectFavorites = Array.isArray(favorites) ? favorites : [];
      if (sessionsLoaded) renderSessions(lastLoaded);
      return true;
    } catch (error) {
      state.projectFavorites = [];
      if (sessionsLoaded) renderSessions(lastLoaded);
      setStatus('加载项目收藏失败: ' + error, 'warn');
      return false;
    }
  }

  async function addProjectFromChooser() {
    if (typeof backend?.ChooseProjectDir !== 'function') return;
    const lifecycle = adoptionGeneration;
    let dir;
    try {
      dir = await backend.ChooseProjectDir();
      if (lifecycle !== adoptionGeneration) return;
    } catch (error) {
      if (lifecycle !== adoptionGeneration) return;
      setStatus('选择项目目录失败: ' + error, 'warn');
      return;
    }
    if (dir === '' || dir === undefined || dir === null) return;
    if (typeof backend?.AddProject !== 'function') return;
    try {
      await backend.AddProject(dir);
      if (lifecycle !== adoptionGeneration) return;
      if (await loadProjects(() => lifecycle === adoptionGeneration)) {
        state.collapseAllDone = true;
        state.collapsedDirs.delete(dirIdentity(dir));
        renderNavigation();
        setStatus('已导入文件夹: ' + leafOf(dir), 'ok');
      }
    } catch (error) {
      if (lifecycle !== adoptionGeneration) return;
      setStatus('添加项目失败: ' + error, 'warn');
    }
  }

  function bindProjectButton() {
    if (addProjectBound || !addProjectButton || typeof addProjectButton.addEventListener !== 'function') return;
    addProjectBound = true;
    addProjectButton.addEventListener('click', addProjectFromChooser);
  }

  async function removeProject(target) {
    const identity = dirIdentity(target.dir);
    if (!importedDirectories().has(identity)) return false;
    if (typeof backend.DeleteProject !== 'function') {
      setStatus('移除项目功能不可用', 'warn');
      return false;
    }
    const lifecycle = adoptionGeneration;
    try {
      await backend.DeleteProject(target.dir);
      if (lifecycle !== adoptionGeneration) return false;
      state.projects = state.projects.filter(dir => dirIdentity(dir) !== identity);
      state.projectFavorites = state.projectFavorites.filter(dir => dirIdentity(dir) !== identity);
      renderSessions(lastLoaded);
      syncArchiveView();
      const hasOpenSession = navigationSessions().some(item => dirIdentity(item.dir) === identity && isOpened(item));
      setStatus('已移除项目: ' + leafOf(target.dir)
        + (hasOpenSession ? '（文件和已打开会话保留）' : '（文件保留）'), 'ok');
      return true;
    } catch (error) {
      if (lifecycle === adoptionGeneration) setStatus('移除项目失败: ' + error, 'warn');
      return false;
    }
  }

  function addContextItem(label, callback, danger) {
    const item = el('div', 'ctx-item' + (danger ? ' danger' : ''), label);
    item.addEventListener('click', () => {
      hideContextMenu();
      return callback();
    });
    contextMenu.appendChild(item);
  }

  function showContextMenu(x, y, target) {
    agentRing.close();
    contextMenu.innerHTML = '';
    if (target.type === 'directory') {
      addContextItem(target.favorite ? '取消收藏' : '添加收藏', () => toggleProjectFavorite(target));
      addContextItem('打开文件夹', () => openFolder(target));
      if (importedDirectories().has(dirIdentity(target.dir))) {
        addContextItem('移除项目', () => removeProject(target), true);
      }
    } else if (target.type === 'session') {
      const provider = state.agentProviders?.get(target.provider || 'claude');
      if (target.reviewId && !target.deletionPending && onReviewFeedback) addContextItem('审核结果与反馈…', () => onReviewFeedback(target));
      if (target.reviewId && !target.temporary && onDeleteReview) addContextItem('删除会话（Agent 原生）…', () => onDeleteReview(target), true);
      if (!target.temporary && !target.reviewParentId && !target.reviewContext && onReview) addContextItem('审核…', () => onReview(target));
      const restrictedTemporary = target.temporary && (!provider?.hasLocalRename || !antigravityRenameKey(target));
      if (restrictedTemporary && !target.reviewId) {
        hideContextMenu();
        return;
      }
      if (!restrictedTemporary && !target.deletionPending && (provider?.hasLocalRename || provider?.hasRename !== false)) addContextItem('重命名…', () => renameSession(target));
      if (!target.temporary && !target.deletionPending) addContextItem('归档（不再显示）', () => deleteSession(target), true);
    }
    contextMenu.style.left = Math.min(x, windowRef.innerWidth - 160) + 'px';
    contextMenu.style.top = Math.min(y, windowRef.innerHeight - 140) + 'px';
    contextMenu.style.display = 'block';
  }

  async function toggleProjectFavorite(target) {
    if (typeof backend?.SetProjectFavorite !== 'function') {
      setStatus('项目收藏功能不可用', 'warn');
      return false;
    }
    const favorite = !target.favorite;
    try {
      await backend.SetProjectFavorite(target.dir, favorite);
    } catch (error) {
      setStatus((favorite ? '添加收藏失败: ' : '取消收藏失败: ') + error, 'warn');
      return false;
    }
    const identity = dirIdentity(target.dir);
    const current = Array.isArray(state.projectFavorites) ? state.projectFavorites : [];
    state.projectFavorites = current.filter((dir) => dirIdentity(dir) !== identity);
    if (favorite) state.projectFavorites.unshift(target.dir);
    renderSessions(lastLoaded);
    setStatus(favorite ? '已收藏项目: ' + leafOf(target.dir) : '已取消收藏: ' + leafOf(target.dir), 'ok');
    return true;
  }

  async function openFolder(target) {
    if (typeof backend?.OpenFolder !== 'function') {
      setStatus('打开文件夹功能不可用', 'warn');
      return false;
    }
    try {
      await backend.OpenFolder(target.dir);
      return true;
    } catch (error) {
      setStatus('打开文件夹失败: ' + error, 'warn');
      return false;
    }
  }

  function hideContextMenu() {
    contextMenu.style.display = 'none';
  }

  function antigravityRenameKey(target) {
    if (!target.temporary) return target.id;
    return state.pendingNew.find(item => item.token === target.id && item.provider === 'antigravity')?.renameID;
  }

  async function renameSession(target) {
    const isLocal = state.agentProviders?.get(target.provider)?.hasLocalRename;
    const localKey = isLocal && antigravityRenameKey(target);
    if (isLocal && !localKey) return;
    const lifecycle = adoptionGeneration;
    const current = state.sessionNames.get(target.id) || target.name;
    const input = windowRef.prompt(
      isLocal ? '重命名会话（名称保存在 TheOne，最多 120 个字符）'
        : '重命名会话（同步到 agent 的原生会话名称，最多 120 个字符）',
      current,
    );
    if (input === null) return;
    const name = input.trim();
    if (!name) {
      setStatus('会话名称不能为空', 'warn');
      return;
    }
    try {
      await backend.RenameSession(target.id, name);
    } catch (error) {
      setStatus('重命名失败: ' + error, 'warn');
      return;
    }
    if (isLocal) {
      if (lifecycle !== adoptionGeneration) return;
      antigravityAliases.set(localKey, name);
      // Discard history replies requested before the local write completed.
      requestGeneration += 1;
      hiddenRequestGeneration += 1;
      const terminal = !target.temporary && terminalForSession(state, target.id);
      if (terminal) terminal.labelText = name;
      renderSessions(lastLoaded);
      syncArchiveView();
      if (terminal) paneController?.refresh?.();
      setStatus('已保存 TheOne 会话名称「' + name + '」', 'ok');
      return;
    }
    state.sessionNames.set(target.id, name);
    const terminal = terminalForSession(state, target.id);
    if (terminal) terminal.labelText = name;
    const refreshed = await loadSessions();
    if (refreshed === null) return;
    if (!refreshed) {
      setStatus('原生重命名成功，但会话列表刷新失败: ' + name, 'warn');
      return;
    }
    setStatus('已原生重命名: ' + name, 'ok');
  }

  async function deleteSession(target) {
    if (!windowRef.confirm('归档会话（不再显示）？\n会话文件不会被删除，可随时在顶部「归档」中恢复。')) return;
    try {
      await backend.DeleteSession(target.id);
    } catch (error) {
      setStatus('归档失败: ' + error, 'warn');
      return;
    }
    closeRealSession(target.id);
    state.sessionNames.delete(target.id);
    await loadSessions();
    setStatus('已归档（不再显示）: ' + target.name, 'warn');
  }

  function forgetDeletedReview({reviewId, targetId}) {
    // A query started before native deletion can still return its old snapshot.
    // Keep that confirmed target out of this renderer's caches and navigation.
    deletedReviewTargets.add(targetId);
    const token = state.realToNew.get(targetId) || targetId;
    if (state.terminals.has(token) && (!state.newToReal.has(token) || state.newToReal.get(token) === targetId)) terminalController.disposeSession(token);
    state.reviewSessions = (state.reviewSessions || []).filter(rec => rec.id !== reviewId);
    state.reviewDeletions = (state.reviewDeletions || []).filter(op => op.reviewId !== reviewId);
    lastLoaded = lastLoaded.filter(row => row.id !== targetId);
    for (const cache of [historyByProvider, archiveByProvider]) for (const [provider,rows] of cache) cache.set(provider, rows.filter(row => row.id !== targetId));
    for (const [runtime,row] of nativeSessions) if (row.id === targetId) nativeSessions.delete(runtime);
    state.sessionNames.delete(targetId);state.sessionProviders.delete(targetId);state.sessionDirs.delete(targetId);state.unreadSessions.delete(targetId);
    state.realToNew.delete(targetId);if (state.newToReal.get(token) === targetId) state.newToReal.delete(token);
    state.closedTokens.add(targetId);
    renderSessions(lastLoaded);syncArchiveView();
  }

  async function refreshHidden(silent) {
    const generation = filterGeneration;
    const request = ++hiddenRequestGeneration;
    const ids = [...state.selectedProviders].sort();
    let result;
    try {
      const response = typeof backend.ListHiddenSessionsForProviders === 'function'
        ? await backend.ListHiddenSessionsForProviders(ids) : await backend.ListHiddenSessions();
      result = historyResponse(response, ids);
    } catch (error) {
      if (generation !== filterGeneration || request !== hiddenRequestGeneration) return;
      if (!silent || hiddenOpen) setStatus('加载归档失败: ' + error, 'warn');
      return;
    }
    if (generation !== filterGeneration || request !== hiddenRequestGeneration) return;
    const succeeded = result.succeededProviders.filter(id => ids.includes(id));
    replaceProviderRows(archiveByProvider, result.sessions, succeeded);
    syncArchiveView();
    if ((!silent || hiddenOpen) && result.warnings?.length) {
      const prefix = succeeded.length ? '部分会话来源的归档读取失败: ' : '加载归档失败: ';
      setStatus(prefix + result.warnings.join('; '), 'warn');
    }
  }

  function visibleArchivedSessions() {
    const imported = importedDirectories();
    return cachedProviderRows(archiveByProvider).filter(item => imported.has(dirIdentity(item.dir))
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

  function setArchiveOpen(open, restoreFocus = true) {
    hiddenOpen = open;
    hiddenPanel.classList.toggle('hidden', !open);
    hiddenButton.setAttribute('aria-expanded', String(open));
    if (archiveOverlay) archiveOverlay.hidden = !open;
    if (workspaceRoot) workspaceRoot.inert = open;
    if (open) {
      renderArchive();
      archiveSearch?.focus?.();
      refreshHidden(false);
    } else if (restoreFocus) hiddenButton.focus?.();
  }

  function onArchiveKeydown(event) {
    if (!hiddenOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault?.();
      setArchiveOpen(false);
    } else if (event.key === 'Tab' && archiveDialog) {
      const controls = [...(archiveDialog.querySelectorAll?.('button, input, [tabindex="0"]') || [])].filter(item => !item.disabled && !item.hidden);
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && documentRef.activeElement === first) {
        event.preventDefault?.(); last?.focus?.();
      } else if (!event.shiftKey && documentRef.activeElement === last) {
        event.preventDefault?.(); first?.focus?.();
      }
    }
  }

  function setEyeIcon(off) {
    eyeButton.innerHTML = off
      ? [
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"',
        ' stroke="currentColor" stroke-width="1.8" stroke-linecap="round">',
        '<path d="M4 10.2C6 8.4 8.8 7.4 12 7.4s6 1 8 2.8"/>',
        '<path d="M4 13.8c2 1.8 4.8 2.8 8 2.8s6-1 8-2.8"/>',
        '<path d="M6.5 5.5l11 13"/></svg>',
      ].join('')
      : [
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"',
        ' stroke="currentColor" stroke-width="1.8" stroke-linecap="round"',
        ' stroke-linejoin="round"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12',
        ' 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12"',
        ' r="2.8"/></svg>',
      ].join('');
  }

  function paintEye() {
    eyeButton.classList.toggle('off', state.eyeGlobalOff);
    const label = state.eyeGlobalOff
      ? '折叠时隐藏所有会话（点击开启：折叠时显示运行中的）'
      : '折叠时显示运行中的会话（点击关闭：折叠即全部隐藏）';
    eyeButton.title = label;
    eyeButton.setAttribute('aria-label', label);
    setEyeIcon(state.eyeGlobalOff);
  }

  async function initialize() {
    const run = {};
    const restoreBatches = new Map();
    initializationRun = run;
    restoringIDs.clear();
    const lifecycle = adoptionGeneration;
    const isCurrent = () => initializationRun === run && lifecycle === adoptionGeneration;
    const initialPaneId = state.focusedPaneId;
    try {
      await loadAgentProviders(isCurrent);
      if (!isCurrent()) return;
      await loadReviews?.();
      if (!isCurrent()) return;
      restoreProviderFilter();
      filterReady = true;
      await loadProjects(isCurrent);
      if (!isCurrent()) return;
      await loadProjectFavorites();
      if (!isCurrent()) return;
      await agentController.refreshAgents();
      if (!isCurrent()) return;
      let open;
      try {
        if (typeof backend.GetOpenSessionRefs === 'function') {
          const refs = await backend.GetOpenSessionRefs();
          if (!isCurrent()) return;
          open = [];
          for (const ref of Array.isArray(refs) ? refs : []) {
            if (!state.agentProviders.has(ref.provider)) continue;
            state.sessionProviders.set(ref.id, ref.provider);
            open.push(ref.id);
          }
        } else open = await backend.GetOpenSessions();
      } catch (error) {
        if (!isCurrent()) return;
        open = [];
        setStatus('读取待恢复会话失败: ' + error, 'warn');
      }
      if (!isCurrent()) return;
      open = Array.isArray(open) ? open : [];
      for (const id of open) restoringIDs.add(id);
      if (open.length) setStatus('正在后台读取历史并恢复 ' + open.length + ' 个会话，界面可继续使用', 'ok');
      const attempted = new Set();
      const reservedPanes = new Set();
      let autoFocused = false;
      const canFocusFirst = () => {
        const active = documentRef.activeElement;
        return isCurrent() && !autoFocused && !state.activeToken && state.focusedPaneId === initialPaneId
          && (!active || active === documentRef.body || active === documentRef.documentElement);
      };
      const restoreAvailable = async result => {
        for (const id of open) {
          if (!isCurrent()) return;
          if (attempted.has(id) || !result.succeededProviders.includes(providerForID(id))) continue;
          attempted.add(id);
          if (state.closedTokens.has(id)) { restoringIDs.delete(id); continue; }
          const session = result.sessions.find(item => item.id === id);
          if (!session) {
            setStatus('恢复失败：原生历史未返回上次会话 ' + id + '，请刷新历史后重试', 'warn');
            restoringIDs.delete(id);
            continue;
          }
          const panes = paneController?.getPaneFillOrder?.() || paneController?.getVisiblePaneIds?.() || [];
          const paneId = panes.find(pane => !reservedPanes.has(pane) && !state.panes.find(item => item.id === pane)?.token);
          if (paneId) reservedPanes.add(paneId);
          try {
            const restoreOptions = { paneId, focus: false,
              backgroundRestore: true, restoreToken: restoreBatches.get(providerForID(id)) };
            if (paneController && !paneId) restoreOptions.show = false;
            const ok = await openFromList(session, restoreOptions);
            if (!ok && paneId) reservedPanes.delete(paneId);
            if (ok && (!paneController || paneId) && canFocusFirst()) {
              autoFocused = true;
              if (paneController) paneController.focusFirstAssigned?.();
              else terminalController.activate(state.realToNew.get(id) || id);
            }
          } catch (error) {
            if (paneId) reservedPanes.delete(paneId);
            if (isCurrent()) setStatus('恢复失败: ' + error, 'warn');
          } finally {
            if (isCurrent()) restoringIDs.delete(id);
          }
        }
      };
      const needsAntigravityBatch = open.some(id => providerForID(id) === 'antigravity' && !state.closedTokens.has(id));
      await loadHistorySnapshot({ isCurrent, restoreBatches: needsAntigravityBatch ? restoreBatches : null, onHistory: restoreAvailable });
      if (!isCurrent()) return;
      // A failed source never authorizes an empty baseline or a fresh session.
      for (const id of open) {
        if (!attempted.has(id) && !state.closedTokens.has(id)) setStatus('恢复失败：读取 ' + providerForID(id) + ' 历史失败，请稍后重试', 'warn');
      }
      restoringIDs.clear();
      renderSessions(lastLoaded);
    } finally {
      await Promise.allSettled([...restoreBatches.values()].map(token => {
        activeRestoreTokens.delete(token);
        return backend.EndSessionRestore?.(token);
      }));
      if (initializationRun === run) {
        restoringIDs.clear();
        initializationRun = null;
        flushPendingHistory();
      }
    }
  }

  function start() {
    if (started) return;
    started = true;
    identitiesEnabled = true;
    documentRef.addEventListener('keydown', onArchiveKeydown);
    documentRef.addEventListener('visibilitychange', refreshHistoryOnFocus);
    windowRef.addEventListener('focus', refreshHistoryOnFocus);
    refreshTimer = setIntervalFn(() => {
      reconcileHistory().catch(() => {});
    }, HISTORY_CHECK_MS);
  }

  function stop() {
    agentRing.stop();
    identitiesEnabled = false;
    latestAgentIdentities = [];
    setArchiveOpen(false, false);
    filterReady = false;
    initializationRun = null;
    activeHistoryLoads = 0;
    historyLoading = false;
    pendingHistoryRefresh.clear();
    historyReadAt.clear();
    for (const token of activeRestoreTokens) Promise.resolve(backend.EndSessionRestore?.(token)).catch(() => {});
    activeRestoreTokens.clear();
    restoringIDs.clear();
    if (started) {
      started = false;
      clearIntervalFn(refreshTimer);
      refreshTimer = null;
      documentRef.removeEventListener?.('keydown', onArchiveKeydown);
      documentRef.removeEventListener?.('visibilitychange', refreshHistoryOnFocus);
      windowRef.removeEventListener?.('focus', refreshHistoryOnFocus);
    }
    adoptionGeneration += 1;
    filterGeneration += 1;
    requestGeneration += 1;
    hiddenRequestGeneration += 1;
    pendingAdoptions.clear();
  }

  hiddenButton.addEventListener('click', () => {
    setArchiveOpen(!hiddenOpen);
  });
  archiveClose?.addEventListener('click', () => setArchiveOpen(false));
  archiveOverlay?.addEventListener('click', event => { if (event.target === archiveOverlay) setArchiveOpen(false); });
  archiveSearch?.addEventListener('input', renderArchive);
  searchInput?.addEventListener('input', () => {
    searchQuery = String(searchInput.value || '').trim().toLocaleLowerCase();
    renderNavigation();
  });
  openedButton?.addEventListener('click', () => { openedOnly = !openedOnly; renderNavigation(); });
  eyeButton.addEventListener('click', () => {
    state.eyeGlobalOff = !state.eyeGlobalOff;
    paintEye();
    refreshFoldState();
  });
  paintEye();
  bindProjectButton();
  documentRef.addEventListener('click', hideContextMenu);
  windowRef.addEventListener('blur', hideContextMenu);

  return {
    autoRefreshSessions,
    closeRealSession,
    deleteSession,
    initialize,
    listSig,
    loadSessions,
    loadProjects,
    loadProjectFavorites,
    openFromList,
    openFolder,
    pairNewSessions,
    handleTerminalExit,
    handleAgentIdentities,
    refreshFoldState,
    refreshHidden,
    requestHistoryRefresh,
    renderSessions,
    refreshUsageLabels,
    renameSession,
    start,
    startNew,
    openReviewSession,
    forgetDeletedReview,
    chooseNewAgent,
    toggleProjectFavorite,
    stop,
    syncActiveHighlight,
    toggleProvider,
    refreshSessionVisibility: renderNavigation,
  };
}
