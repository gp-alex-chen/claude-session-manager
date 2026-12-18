import { createSessionHistory } from './history.js';
import { createSessionRestore } from './restore.js';
import { createSessionProjects } from './projects.js';
import { createSessionArchive } from './archive.js';
import { createSessionIdentities } from './identities.js';
import { isLiveTerminal, resolveLiveSessionToken } from './identity.js';
import { orderNavigationSessions, sessionTimestamp } from './order.js';
import { leafOf } from '../utils.js';
import { terminalForSession } from './pairing.js';
import { dirIdentity, renderSessionList, updateProjectUsageLabels, updateNavigationPresentation } from './view.js';
import { projectNavigationStats, shouldFoldSession } from './presentation.js';
import { reviewHierarchy, retainReviewParents } from '../reviews/hierarchy.js';
import { createAgentRing } from './agent-ring.js';
import { formatGlobalExitStatus, formatPaneExitStatus } from '../terminal/exit-status.js';

export function createSessionController(deps) {
  const {
    state,
    backend,
    terminalController,
    paneController = null,
    agentController,
    listRoot,
    filterRoot = null,
    filterTrigger = null,
    filterPopover = null,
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

  let newCounter = 0;
  let providers = [{ id: 'claude', name: 'Claude', hasStatus: true, hasUsage: true, newSessionRestorable: true }];
  let newLaunchInFlight = false;
  let searchQuery = '';
  let openedOnly = false;
  let navigationEmpty = false;
  let emptySignature = '';
  const syncingAntigravity = new Set();
  const identities = createSessionIdentities({
    state, backend, terminalController, paneController, setStatus, onPair, nowFn,
    onAntigravitySyncNeeded: () => { void history.requestHistoryRefresh(['antigravity']).catch(() => {}); },
    getLastLoaded: () => history.getRows(), getClaudeHistory: () => history.getClaudeHistory(),
    updateHistoryName: (...args) => history.updateHistoryName(...args),
    renderHistory: () => history.renderCurrent(), renderNavigation, syncActiveHighlight,
    removeHistorySession: id => history.removeSession(id),
    removeArchivedSession: id => archive.removeSession(id), syncArchiveView: () => archive.syncArchiveView(),
  });
  const {pairNewSessions, handleTerminalExit, handleAgentIdentities, withAntigravityAlias,
    antigravityRenameKey, forgetDeletedReview} = identities;
  const archive = createSessionArchive({
    state, backend, hiddenPanel, hiddenCount, hiddenButton, archiveOverlay, archiveDialog,
    archiveSearch, archiveClose, documentRef, workspaceRoot, el, setStatus,
    getFilterGeneration: () => history.getFilterGeneration(), getProviders: () => providers,
    importedDirectories: () => projects.importedDirectories(),
    prepareProviderRows: identities.prepareProviderRows, withAntigravityAlias, matchesSearch,
    historyResponse: (...args) => history.historyResponse(...args), loadSessions: (...args) => history.loadSessions(...args),
  });
  const {refreshHidden, syncArchiveView} = archive;
  const projects = createSessionProjects({
    state, backend, addProjectButton, setStatus, getGeneration: identities.getGeneration,
    hasLoadedSessions: () => history.hasLoadedSessions(), renderHistory: () => history.renderCurrent(),
    renderNavigation, syncArchiveView,
    hasOpenSessionInDirectory: identity => navigationSessions().some(item => dirIdentity(item.dir) === identity && isOpened(item)),
  });
  const {importedDirectories, loadProjects, loadProjectFavorites, bindProjectButton,
    addProjectFromChooser, removeProject, toggleProjectFavorite, openFolder} = projects;
  const restore = createSessionRestore({
    state, backend, paneController, terminalController, documentRef, setStatus, getGeneration: identities.getGeneration,
    loadAgentProviders, loadReviews, initializeFilter: () => history.initializeFilter(),
    loadProjects, loadProjectFavorites, refreshAgents: () => agentController.refreshAgents(),
    loadHistorySnapshot: options => history.loadHistorySnapshot(options), openFromList,
    renderHistory: () => history.renderCurrent(), flushPendingHistory: () => history.flushPendingHistory(),
  });
  const {initialize} = restore;
  const history = createSessionHistory({
    state, backend, documentRef, windowRef, filterRoot, filterTrigger, filterPopover, historyNotice, storageRef, el, setStatus,
    getProviders: () => providers, getGeneration: identities.getGeneration,
    onFilterMenuOpen: () => {
      hideContextMenu();
      agentRing.close();
    },
    getRestoringIDs: restore.getRestoringIDs, isInitializing: restore.isInitializing, isLaunching: () => newLaunchInFlight,
    prepareProviderRows: identities.prepareProviderRows, withAntigravityAlias, isDeleted: identities.isDeleted,
    pairNewSessions, hasPendingAdoptions: identities.hasPendingAdoptions,
    beginArchiveRequest: archive.beginRequest, isArchiveCurrent: archive.isCurrent, replaceArchiveRows: archive.replaceRows,
    syncArchiveView, refreshHidden, loadReviews, onRowsChanged: onHistoryRowsChanged,
    onNoticeChanged: () => {
      if (navigationEmpty || !listRoot.children.length) renderEmptyNavigation();
      refreshFoldState();
    },
    setIntervalFn, clearIntervalFn, nowFn,
  });
  const {loadSessions, requestHistoryRefresh, renderSessions} = history;

  function renderEmptyNavigation() {
    const historyIncomplete = history.hasWarnings();
    const needsImport = !state.projects.length && !searchQuery && !openedOnly;
    const message = needsImport ? '导入文件夹以开始'
      : searchQuery ? '没有匹配的项目或会话' : openedOnly ? '尚无已打开的会话'
      : historyIncomplete ? '暂时无法读取完整历史'
        : history.isLoading() && !history.hasLoadedSessions() ? '正在读取会话…' : '添加项目或新建会话以开始';
    const hint = needsImport ? '选择项目文件夹后，只显示该目录的会话。'
      : searchQuery ? '调整搜索词或来源筛选后重试。'
      : openedOnly ? '关闭“已打开”筛选可浏览历史。'
        : historyIncomplete ? '可在上方重试；历史暂不可用不代表没有会话。'
          : history.isLoading() && !history.hasLoadedSessions() ? '各来源会陆续显示，工作区仍可使用。' : '添加工作目录后，从项目行的 + 选择 Agent。';
    const canAdd = !searchQuery && !openedOnly && (needsImport || ((!history.isLoading() || history.hasLoadedSessions()) && !historyIncomplete)) && Boolean(addProjectButton);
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

  function visibleHistory(list) {
    const imported = importedDirectories();
    return list.filter((item) => (imported.has(dirIdentity(item.dir)) || restore.isRestoring(item.id) || isOpened(item))
      && (state.selectedProviders.has(item.provider || 'claude')
        || restore.isRestoring(item.id) || Boolean(terminalForSession(state, item.id))));
  }

  let contextMenuFocus = null;
  let contextMenuOpen = false;
  const contextMenu = documentRef.createElement('div');
  contextMenu.id = 'ctx-menu';
  contextMenu.setAttribute?.('role', 'menu');
  contextMenu.setAttribute?.('aria-label', '会话与项目操作');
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

  function refreshFoldState(projectStats) {
    const rows = [...listRoot.querySelectorAll('.group .session-item')];
    for (const item of rows) {
      const id = item.dataset.id;
      const dir = dirIdentity(item.dataset.dir);
      const kind = agentController.classifyAgent(id);
      const hidden = shouldFoldSession({
        state, id, dir, classification: kind, forceExpanded: Boolean(searchQuery || openedOnly),
      });
      item.classList.toggle('fold-hidden', hidden);
    }
    const openParents = new Set(rows
      .filter(item => !item.classList.contains('fold-hidden') && isOpened({
        id: item.dataset.id,
        temporary: item.dataset.temporary === 'true',
      }))
      .map(item => item.dataset.id));
    for (const item of rows) {
      if (item.dataset.reviewParentId && openParents.has(item.dataset.reviewParentId)) {
        item.classList.remove('fold-hidden');
      }
    }
    const parents = new Set(rows.filter(item => item.dataset.reviewParentId && !item.classList.contains('fold-hidden'))
      .map(item => item.dataset.reviewParentId));
    for (const item of rows) if (parents.has(item.dataset.id)) item.classList.remove('fold-hidden');
    updateNavigationPresentation({ listRoot, state, agentController,
      projectStats: projectStats ?? projectNavigationStats(navigationSessions(), state, { identify: dirIdentity, classify: id => agentController.classifyAgent(id) }),
      historyIncomplete: history.hasWarnings() });
  }

  async function openFromList(sessionInfo, options = {}) {
    if (identities.isDeleted(sessionInfo.id)) {setStatus('该审核会话已原生删除', 'warn');return false;}
    if (sessionInfo.deletionPending) {onDeleteReview?.(sessionInfo);return false;}
    sessionInfo = withAntigravityAlias(sessionInfo);
    const token = state.realToNew.get(sessionInfo.id) || sessionInfo.id;
    const currentID = state.newToReal.get(token);
    if (!sessionInfo.temporary && ((currentID && currentID !== sessionInfo.id)
      || state.pendingNew.some(item => item.token === token && item.identityKnown))) {
      setStatus('此终端已切换会话，请先关闭该终端再恢复原会话', 'warn');
      return false;
    }
    if (sessionInfo.exitedTemporary) {
      const existingExited = state.terminals.get(token);
      if (existingExited?.exited) {
        const targetPaneId = paneController?.getTargetPaneId?.(options.paneId) || options.paneId;
        showTerminal(token, targetPaneId ? { ...options, paneId: targetPaneId } : options);
        renderNavigation();
        return true;
      }
      return false;
    }
    let reopenPaneId = options.paneId;
    const ghostTokens = [];
    for (const [ghostToken, ghost] of [...state.terminals.entries()]) {
      if (ghostToken !== token && ghost?.exited && ghost.reopenId === sessionInfo.id) {
        if (!reopenPaneId) reopenPaneId = paneController?.findPaneByToken?.(ghostToken)?.id;
        ghostTokens.push(ghostToken);
      }
    }
    if (options.replaceToken && options.replaceToken !== token && !ghostTokens.includes(options.replaceToken)) {
      const replacing = state.terminals.get(options.replaceToken);
      if (replacing?.exited) {
        if (!reopenPaneId) reopenPaneId = paneController?.findPaneByToken?.(options.replaceToken)?.id;
        ghostTokens.push(options.replaceToken);
      }
    }
    const targetPaneId = paneController?.getTargetPaneId?.(reopenPaneId) || reopenPaneId;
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
    const launchLifecycle = identities.getGeneration();
    const useStagedLaunch = typeof terminalController.beginLaunch === 'function';
    let staged = null;
    let opened = null;
    state.closedTokens.delete(token);
    state.closedTokens.delete(sessionInfo.id);
    if (useStagedLaunch) {
      staged = terminalController.beginLaunch(token, sessionInfo.name, {
        dir: sessionInfo.dir,
        provider: sessionInfo.provider || 'claude',
      });
    } else if (!existing) {
      terminalController.openTab(token, sessionInfo.name);
      opened = state.terminals.get(token);
      if (opened) {
        opened.dir = sessionInfo.dir;
        opened.provider = sessionInfo.provider || 'claude';
      }
    }
    try {
      if (options.restoreToken && restore.supportsRestore()) {
        setStatus('正在恢复: ' + sessionInfo.name, 'ok');
        await restore.restoreSession(options.restoreToken, sessionInfo.id);
      } else await backend.StartSession(sessionInfo.id, sessionInfo.dir);
      const launchStale = launchLifecycle !== identities.getGeneration()
        || state.closedTokens.has(token)
        || (useStagedLaunch
          ? !terminalController.isLaunchActive?.(token, staged)
          : (opened ? state.terminals.get(token) !== opened : state.terminals.get(token) !== existing));
      if (launchStale) {
        if (useStagedLaunch) terminalController.abortLaunch?.(token, staged);
        if (!state.terminals.has(token) || (opened && state.terminals.get(token) === opened)) {
          await Promise.resolve(backend.TermKill?.(token)).catch(() => {});
        }
        return false;
      }
      if (useStagedLaunch) {
        opened = terminalController.commitLaunch(token, staged);
      } else if (existing) {
        terminalController.disposeSession(token);
        terminalController.openTab(token, sessionInfo.name);
        opened = state.terminals.get(token);
        if (opened) {
          opened.dir = sessionInfo.dir;
          opened.provider = sessionInfo.provider || 'claude';
        }
      }
      if (!opened) return false;
      if (opened.exited) {
        showTerminal(token, showOptions);
        for (const ghostToken of ghostTokens) {
          if (state.terminals.get(ghostToken)?.exited) terminalController.disposeSession(ghostToken);
        }
        if (typeof terminalController.notifyCommittedExit === 'function') {
          terminalController.notifyCommittedExit(token);
        } else {
          setStatus(formatGlobalExitStatus(opened), 'warn');
        }
        renderNavigation();
        return true;
      }
      if (sessionInfo.provider === 'antigravity') identities.rememberNative(token, sessionInfo);
      setStatus(sessionInfo.provider === 'antigravity'
        ? 'Antigravity 终端已打开，等待原生会话确认；退出时核对并保存，下次启动自动打开'
        : '已恢复: ' + sessionInfo.name, 'ok');
      state.unreadSessions.delete(sessionInfo.id);
      agentController.renderUnreadMarks();
      showTerminal(token, showOptions);
      for (const ghostToken of ghostTokens) {
        if (state.terminals.get(ghostToken)?.exited) terminalController.disposeSession(ghostToken);
      }
      renderNavigation();
      return true;
    } catch (error) {
      if (useStagedLaunch) {
        if (!terminalController.isLaunchActive?.(token, staged)) return false;
        terminalController.abortLaunch?.(token, staged);
        if (state.closedTokens.has(token) || launchLifecycle !== identities.getGeneration()) return false;
        setStatus('恢复失败: ' + error, 'warn');
        return false;
      }
      if ((opened && state.terminals.get(token) !== opened) || state.closedTokens.has(token) || launchLifecycle !== identities.getGeneration()) return false;
      setStatus('恢复失败: ' + error, 'warn');
      if (opened) terminalController.disposeSession(token);
      return false;
    }
  }

  function liveReviewChildTargets(parentId, excludedTokens) {
    const targets = [];
    const seenTokens = new Set(excludedTokens);
    for (const rec of state.reviewSessions || []) {
      if (!rec || rec.parentId !== parentId) continue;
      if (rec.childId) {
        const token = resolveLiveSessionToken(state, rec.childId);
        if (!token || seenTokens.has(token)) continue;
        seenTokens.add(token);
        targets.push({ id: rec.childId, token });
        continue;
      }
      const runtimeToken = rec.runtimeToken;
      if (!isLiveTerminal(state, runtimeToken) || seenTokens.has(runtimeToken)) continue;
      const pending = state.pendingNew.find((item) => item.token === runtimeToken);
      if (pending?.ambiguous) continue;
      const owner = state.newToReal.get(runtimeToken);
      if (owner) {
        const token = resolveLiveSessionToken(state, owner, runtimeToken);
        if (!token || seenTokens.has(token)) continue;
        seenTokens.add(token);
        targets.push({ id: owner, token });
        continue;
      }
      seenTokens.add(runtimeToken);
      targets.push({ id: runtimeToken, token: runtimeToken });
    }
    return targets;
  }

  function closeSingleSession(id) {
    const temporary = state.pendingNew.find((item) => item.token === id);
    if (temporary) {
      const wasLive = isOpened({ id, temporary: true });
      state.pendingNew = state.pendingNew.filter((item) => item !== temporary);
      terminalController.closeTab(id);
      return wasLive;
    }
    if (state.newToReal.has(id) && state.newToReal.get(id) !== id) {
      return false;
    }
    const wasLive = isOpened({ id, temporary: false });
    const mappedToken = state.realToNew.get(id);
    identities.dropPendingAdoption(mappedToken || id);
    if (mappedToken) {
      state.closedTokens.add(id);
      terminalController.closeTab(mappedToken);
    } else {
      terminalController.closeTab(id);
    }
    return wasLive;
  }

  function closeRealSession(id) {
    const temporary = state.pendingNew.find((item) => item.token === id);
    if (!temporary && state.newToReal.has(id) && state.newToReal.get(id) !== id) {
      setStatus('此终端已切换会话，请从当前会话关闭终端', 'warn');
      return;
    }
    const parentWasLive = isOpened({ id, temporary: Boolean(temporary) });
    const parentToken = state.realToNew.get(id) || id;
    const childTargets = parentWasLive ? liveReviewChildTargets(id, [parentToken]) : [];
    closeSingleSession(id);
    let closedReviews = 0;
    for (const child of childTargets) {
      if (closeSingleSession(child.id)) closedReviews += 1;
    }
    renderSessions(history.getRows());
    if (closedReviews > 0) {
      setStatus('已关闭主会话及 ' + closedReviews + ' 个关联审核会话', 'ok');
    }
  }

  function onHistoryRowsChanged(list) {
    const antigravityTitleChanged = identities.syncHistory(list);
    renderNavigation();
    const imported = importedDirectories();
    onProjects?.(visibleHistory(list).filter(item => imported.has(dirIdentity(item.dir))));
    agentController.refreshAgents();
    if (antigravityTitleChanged) paneController?.refresh?.();
  }

  function navigationSessions() {
    const rows = history.getRows();
    const pendingTokens = new Set(state.pendingNew.filter(item => item.provider === 'codex').map(item => item.token));
    const observedAntigravity = new Set(state.pendingNew
      .filter(item => item.provider === 'antigravity' && !item.ambiguous).map(item => item.observedID).filter(Boolean));
    const historyByID = new Map(rows.map(item => [item.id, item]));
    const historyIDs = new Set(rows.filter(item => !pendingTokens.has(item.id)).map(item => item.id));
    const native = identities.nativeRows(historyIDs);
    const temporarySessions = [...state.pendingNew]
      .reverse()
      .filter((item) => isOpened({ id: item.token, temporary: true }))
      .map((item) => {
        const provider = item.provider || 'claude';
        const name = item.name || state.terminals.get(item.token)?.labelText || '新会话';
        return {
          id: item.token, dir: item.dir, name, provider,
          updatedAtMs: Math.max(sessionTimestamp(item), sessionTimestamp(historyByID.get(item.observedID))),
          temporary: true,
          time: provider === 'antigravity'
            ? (item.ambiguous ? '会话已切换 · 暂不恢复' : '退出时确认保存 · 下次启动恢复')
            : provider === 'claude'
              ? '等待 Claude 首条消息 · 配对后保存'
              : item.identityKnown ? '等待 Codex 保存会话 · 暂不恢复' : '正在建立 Codex 会话',
        };
      });
    const temporaryTokens = new Set(temporarySessions.map(item => item.id));
    const exitedTemporarySessions = [...state.terminals.values()]
      .filter((session) => session?.exited && session.exitInfo?.abnormal
        && session.token.startsWith('new-') && !session.reopenId
        && !state.closedTokens.has(session.token) && !temporaryTokens.has(session.token))
      .reverse()
      .map((session) => {
        const provider = session.provider || state.sessionProviders.get(session.token) || 'claude';
        return {
          id: session.token,
          dir: session.dir || state.sessionDirs.get(session.token) || '',
          name: session.labelText || session.name || '新会话',
          provider,
          updatedAtMs: session.exitedAtMs || nowFn(),
          temporary: true,
          exitedTemporary: true,
          time: formatPaneExitStatus(session.exitInfo),
        };
      });
    const hierarchy = reviewHierarchy([...visibleHistory(rows).filter(item => !pendingTokens.has(item.id) && !observedAntigravity.has(item.id)), ...native, ...temporarySessions, ...exitedTemporarySessions], state.reviewSessions, state, rows);
    return orderNavigationSessions(hierarchy, { isOpened });
  }

  function isOpened(session) {
    if (!session.temporary) return Boolean(resolveLiveSessionToken(state, session.id));
    // Temporary navigation rows address the raw runtime before adoption.
    const token = state.realToNew.get(session.id) || session.id;
    return isLiveTerminal(state, session.id) && !state.closedTokens.has(token);
  }

  function matchesSearch(session, query = searchQuery) {
    return !query || [session.name, session.dir, leafOf(session.dir || '')]
      .some(value => String(value || '').toLocaleLowerCase().includes(query));
  }

  function renderNavigation({ syncPicker = true } = {}) {
    navigationEmpty = false;
    const snapshot = navigationSessions();
    const projectStats = projectNavigationStats(snapshot, state, { identify: dirIdentity, classify: id => agentController.classifyAgent(id) });
    const openedParents = new Set(snapshot.filter(item => isOpened(item)).map(item => item.id));
    const visibleList = retainReviewParents(
      snapshot,
      snapshot.filter(item => (!openedOnly || isOpened(item) || openedParents.has(item.reviewParentId)) && matchesSearch(item)),
    );
    const projectDirs = state.projects.filter(dir => (!searchQuery || dir.toLocaleLowerCase().includes(searchQuery))
      && (!openedOnly || visibleList.some(item => dirIdentity(item.dir) === dirIdentity(dir))));
    const openRingDir = agentRing.getDirectory?.();
    if (!state.collapseAllDone && history.getRows().length) {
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
    if (openRingDir) {
      const targetId = dirIdentity(openRingDir);
      const nextPlus = [...(listRoot.querySelectorAll?.('.group-head') || [])]
        .find((head) => dirIdentity(head.dataset?.dir || '') === targetId)
        ?.querySelector?.('.plus') || null;
      if (nextPlus) agentRing.rebindAnchor?.(nextPlus);
      else agentRing.close();
    }
    if (!listRoot.children.length) renderEmptyNavigation();
    if (openedButton) {
      openedButton.textContent = '已打开 ' + [...state.terminals.values()].filter(item => item && !item.exited).length;
      openedButton.setAttribute('aria-pressed', String(openedOnly));
      openedButton.title = openedOnly ? '显示已导入项目的历史会话' : '只显示已打开的会话';
    }
    refreshFoldState(projectStats);
    if (syncPicker) paneController?.setSessionOptions?.(snapshot);
    agentController.renderUnreadMarks();
    syncActiveHighlight();
    onVisibilityChange?.();
  }

  async function startNew(dir, provider = 'claude', options = {}) {
    if (newLaunchInFlight) return false;
    newLaunchInFlight = true;
    const lifecycle = identities.getGeneration();
    const targetPaneId = options.paneId || paneController?.getTargetPaneId?.();
    try {
      if (provider === 'claude' && typeof backend.ListSessionsForProviders === 'function' && !await history.preflightClaude()) return false;
      const token = provider === 'claude'
        ? await backend.StartNew(dir)
        : await backend.StartNewAgent(provider, dir);
      if (lifecycle !== identities.getGeneration() || state.closedTokens.has(token)) {
        await Promise.resolve(backend.TermKill?.(token)).catch(() => {});
        return false;
      }
      const providerName = providers.find((item) => item.id === provider)?.name || provider;
      const label = (provider === 'claude' ? '' : providerName + ' ') + '新会话 ' + (++newCounter) + ' · ' + leafOf(dir);
      state.sessionProviders.set(token, provider);
      state.sessionNames.set(token, label);
      state.sessionDirs.set(token, dir);
      const earlyExit = terminalController.consumeEarlyExit?.(token) || null;
      const preExisting = state.terminals.get(token);
      if (!preExisting) {
        if (earlyExit && !earlyExit.abnormal) {
          setStatus('会话已退出: ' + label, 'warn');
          renderNavigation();
          return true;
        }
        terminalController.openTab(token, label);
      } else {
        preExisting.name = label;
        preExisting.labelText = label;
      }
      const terminal = state.terminals.get(token);
      if (terminal) { terminal.dir = dir; terminal.provider = provider; }
      if (earlyExit) {
        terminalController.handleExit(token, earlyExit);
        const afterExit = state.terminals.get(token);
        if (afterExit?.exited) {
          showTerminal(token, targetPaneId ? { paneId: targetPaneId } : {});
        }
        renderNavigation();
        return true;
      }
      if (terminal?.exited) {
        if (!terminal.exitInfo?.abnormal) {
          terminalController.disposeSession(token);
          setStatus(formatGlobalExitStatus(terminal), 'warn');
          renderNavigation();
          return true;
        }
        if (!terminal.reopenId && !terminal.reviewRetryBlocked && dir) {
          terminal.reopenNew = { dir, provider };
        }
        terminalController.refreshExitBanner?.(token);
        showTerminal(token, targetPaneId ? { paneId: targetPaneId } : {});
        renderNavigation();
        setStatus(formatGlobalExitStatus(terminal), 'warn');
        return true;
      }
      state.pendingNew.push({ token, dir, provider, name: label, updatedAtMs: nowFn() });
      if (provider === 'codex') identities.refreshObservations();
      if (provider !== 'claude') renderSessions(history.getRows());
      else renderNavigation();
      showTerminal(token, targetPaneId ? { paneId: targetPaneId } : {});
      setStatus(provider === 'antigravity' ? 'Antigravity 终端已打开；退出时确认保存后，下次启动自动打开'
        : provider === 'claude' ? '已启动新会话: ' + leafOf(dir)
        : state.agentProviders.get(provider)?.newSessionRestorable === false
          ? providerName + ' 临时终端已打开，重启不自动恢复'
          : providerName + ' 新终端已打开，确认会话身份后自动加入恢复清单', 'ok');
      return true;
    } catch (error) {
      if (lifecycle === identities.getGeneration()) setStatus('新建失败: ' + error, 'warn');
      return false;
    } finally {
      newLaunchInFlight = false;
      history.flushPendingHistory();
    }
  }

  function openReviewSession(rec) {
    const token = rec.runtimeToken;
    const label = '审核 · ' + (rec.parentName || '原会话');
    state.reviewSessions = [...(state.reviewSessions || []).filter(v => v.id !== rec.id), rec];
    state.sessionProviders.set(token, rec.provider);
    state.sessionNames.set(token, label);
    state.sessionDirs.set(token, rec.dir);
    const earlyExit = terminalController.consumeEarlyExit?.(token) || null;
    const preExisting = state.terminals.get(token);
    if (!preExisting) {
      if (earlyExit && !earlyExit.abnormal) {
        renderNavigation();
        return;
      }
      terminalController.openTab(token, label);
    } else {
      preExisting.name = label;
      preExisting.labelText = label;
    }
    const terminal = state.terminals.get(token);
    if (terminal) { terminal.dir = rec.dir; terminal.provider = rec.provider; }
    if (earlyExit) {
      terminalController.handleExit(token, earlyExit);
      if (state.terminals.get(token)?.exited) showTerminal(token);
      renderNavigation();
      return;
    }
    if (terminal?.exited) {
      if (!terminal.exitInfo?.abnormal) {
        terminalController.disposeSession(token);
        renderNavigation();
        return;
      }
      delete terminal.reopenNew;
      if (rec.childId) {
        terminal.reopenId = rec.childId;
        terminal.reviewRetryBlocked = false;
      } else {
        delete terminal.reopenId;
        terminal.reviewRetryBlocked = true;
        terminal.reviewParentName = rec.parentName || '';
      }
      terminalController.refreshExitBanner?.(token);
      showTerminal(token);
      renderNavigation();
      setStatus(formatGlobalExitStatus(terminal), 'warn');
      return;
    }
    if (rec.provider !== 'claude') state.pendingNew.push({token, dir: rec.dir, provider: rec.provider, name: label, updatedAtMs: nowFn()});
    state.collapsedDirs.delete(dirIdentity(rec.dir));
    if (rec.provider === 'codex') identities.refreshObservations();
    renderNavigation();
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
    if (workspaceRoot?.inert) return;
    hideContextMenu();
    if (providers.length === 1) { agentRing.close();return startNew(dir, providers[0].id); }
    agentRing.open(dir, providers, event);
  }

  function addContextItem(label, callback, danger) {
    const item = el('button', 'ctx-item' + (danger ? ' danger' : ''), label);
    item.type = 'button';
    item.setAttribute?.('role', 'menuitem');
    item.addEventListener('click', (event) => {
      event?.stopPropagation?.();
      hideContextMenu();
      return callback();
    });
    contextMenu.appendChild(item);
  }

  function showContextMenu(x, y, target) {
    if (workspaceRoot?.inert) return;
    agentRing.close();
    hideContextMenu();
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
      const canSyncAntigravity = Boolean(target.temporary && target.provider === 'antigravity' && identities.canSyncAntigravity(target.id));
      if (canSyncAntigravity) addContextItem('同步会话', () => syncAntigravitySession(target));
      const restrictedTemporary = target.temporary && (!provider?.hasLocalRename || !antigravityRenameKey(target));
      if (restrictedTemporary && !target.reviewId && !canSyncAntigravity) {
        hideContextMenu();
        return;
      }
      if (!restrictedTemporary && !target.deletionPending && (provider?.hasLocalRename || provider?.hasRename !== false)) addContextItem('重命名…', () => renameSession(target));
      if (!target.temporary && !target.deletionPending) addContextItem('归档（不再显示）', () => deleteSession(target), true);
    }
    if (!contextMenu.children.length) {
      hideContextMenu();
      return;
    }
    contextMenuFocus = documentRef.activeElement || null;
    contextMenuOpen = true;
    contextMenu.style.display = 'block';
    const rect = contextMenu.getBoundingClientRect?.();
    const width = rect?.width || 210;
    const height = rect?.height || Math.max(44, contextMenu.children.length * 36 + 12);
    const maxX = Math.max(8, (windowRef.innerWidth || 1000) - width - 8);
    const maxY = Math.max(8, (windowRef.innerHeight || 800) - height - 8);
    contextMenu.style.left = Math.max(8, Math.min(x, maxX)) + 'px';
    contextMenu.style.top = Math.max(8, Math.min(y, maxY)) + 'px';
    documentRef.addEventListener?.('keydown', onContextMenuKeydown, true);
    documentRef.addEventListener?.('pointerdown', onContextMenuOutside, true);
    listRoot?.addEventListener?.('scroll', onContextMenuDismiss);
    windowRef.addEventListener?.('resize', onContextMenuDismiss);
    contextMenu.children[0]?.focus?.({ preventScroll: true });
  }

  async function syncAntigravitySession(target) {
    const token = target.id;
    if (syncingAntigravity.has(token)) return false;
    const lifecycle = identities.getGeneration();
    syncingAntigravity.add(token);
    setStatus('正在同步 Antigravity 原生会话…', 'ok');
    try {
      await Promise.resolve(agentController.refreshAgents?.()).catch(() => {});
      if (lifecycle !== identities.getGeneration() || !isLiveTerminal(state, token)) return false;
      if (state.newToReal.has(token)) {
        const realId = state.newToReal.get(token);
        setStatus('已同步 Antigravity 会话: ' + (state.sessionNames.get(realId) || target.name), 'ok');
        return true;
      }
      const pending = state.pendingNew.find(item => item.token === token && item.provider === 'antigravity');
      if (!pending) return false;
      if (pending.ambiguous) {
        setStatus('此 Antigravity 终端已切换会话，无法同步到原会话', 'warn');
        return false;
      }
      const ok = await loadSessions({ quiet: true, fresh: true, providerIDs: ['antigravity'] });
      if (lifecycle !== identities.getGeneration() || !isLiveTerminal(state, token)) return false;
      identities.refreshObservations();
      if (state.newToReal.has(token)) {
        const realId = state.newToReal.get(token);
        setStatus('已同步 Antigravity 会话: ' + (state.sessionNames.get(realId) || target.name), 'ok');
        return true;
      }
      const latest = state.pendingNew.find(item => item.token === token && item.provider === 'antigravity');
      if (!latest) return false;
      if (ok === false) {
        setStatus('同步失败：读取 Antigravity 原生历史失败，请稍后重试', 'warn');
        return false;
      }
      if (ok === null) {
        setStatus('会话列表正在刷新，请稍后重试同步', 'warn');
        return false;
      }
      if (latest.ambiguous) {
        setStatus('此 Antigravity 终端已切换会话，无法同步到原会话', 'warn');
        return false;
      }
      if (!latest.renameID) {
        setStatus('Antigravity 会话身份尚未确认，请先在终端发送消息后再同步', 'warn');
        return false;
      }
      const conflict = state.realToNew.get(latest.renameID) || (state.terminals.has(latest.renameID) ? latest.renameID : null);
      if (conflict && conflict !== token) {
        setStatus('该 Antigravity 原生会话已在另一个终端打开，无法重复同步', 'warn');
        return false;
      }
      setStatus('Antigravity 原生历史中尚未找到该会话，请先完成一轮对话后再同步', 'warn');
      return false;
    } catch (error) {
      if (lifecycle === identities.getGeneration()) setStatus('同步 Antigravity 会话失败: ' + error, 'warn');
      return false;
    } finally {
      syncingAntigravity.delete(token);
    }
  }

  function onContextMenuDismiss() {
    hideContextMenu();
  }

  function onContextMenuOutside(event) {
    if (contextMenu.contains?.(event.target)) return;
    hideContextMenu();
  }

  function onContextMenuKeydown(event) {
    if (!contextMenuOpen) return;
    if (workspaceRoot?.inert) {
      hideContextMenu();
      return;
    }
    const items = [...(contextMenu.children || [])].filter((node) => !node.disabled && !node.hidden);
    const active = documentRef.activeElement;
    if (active && active !== contextMenu && !items.includes(active) && !contextMenu.contains?.(active)) return;
    if (event.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      hideContextMenu({ restoreFocus: true });
      return;
    }
    if (event.key === 'Tab') {
      hideContextMenu();
      return;
    }
    if (!items.length) return;
    const current = items.indexOf(active);
    let next = -1;
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length;
    else if (event.key === 'ArrowUp') next = current <= 0 ? items.length - 1 : current - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    if (next >= 0) {
      event.preventDefault?.();
      event.stopPropagation?.();
      items[next]?.focus?.({ preventScroll: true });
    }
  }

  function dismissTransientMenus() {
    hideContextMenu();
    agentRing.close();
    history.closeFilterMenu();
  }

  function hideContextMenu({ restoreFocus = false } = {}) {
    if (!contextMenuOpen && contextMenu.style.display !== 'block') return;
    contextMenuOpen = false;
    contextMenu.style.display = 'none';
    documentRef.removeEventListener?.('keydown', onContextMenuKeydown, true);
    documentRef.removeEventListener?.('pointerdown', onContextMenuOutside, true);
    listRoot?.removeEventListener?.('scroll', onContextMenuDismiss);
    windowRef.removeEventListener?.('resize', onContextMenuDismiss);
    const prev = contextMenuFocus;
    contextMenuFocus = null;
    if (restoreFocus && prev?.isConnected !== false) prev?.focus?.({ preventScroll: true });
  }

  async function renameSession(target) {
    const isLocal = state.agentProviders?.get(target.provider)?.hasLocalRename;
    const localKey = isLocal && antigravityRenameKey(target);
    if (isLocal && !localKey) return;
    const lifecycle = identities.getGeneration();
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
      if (lifecycle !== identities.getGeneration()) return;
      identities.setAlias(localKey, name);
      // Discard history replies requested before the local write completed.
      history.invalidateHistory();
      archive.invalidateRequests();
      const terminal = terminalForSession(state, localKey);
      if (terminal) terminal.labelText = name;
      renderSessions(history.getRows());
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
    const opened = isOpened(target);
    const label = target.name ? `「${target.name}」` : '此会话';
    const note = opened
      ? `归档会话 ${label}（不再显示）？\n当前已打开的终端连接也会立即关闭；会话文件不会被删除，可随时在左下角「归档」中恢复。`
      : `归档会话 ${label}（不再显示）？\n会话文件不会被删除，可随时在左下角「归档」中恢复。`;
    if (!windowRef.confirm(note)) return;
    try {
      await backend.DeleteSession(target.id);
    } catch (error) {
      setStatus('归档失败: ' + error, 'warn');
      return;
    }
    closeRealSession(target.id);
    state.sessionNames.delete(target.id);
    await loadSessions();
    setStatus('已归档（不再显示）: ' + target.name, 'ok');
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

  function start() {
    if (history.isStarted()) return;
    identities.start();
    archive.start();
    history.start();
  }

  function stop() {
    agentRing.stop();
    hideContextMenu();
    syncingAntigravity.clear();
    identities.pause();
    archive.closeView();
    // Quiesce reads before releasing leases; invalidate epochs after detaching listeners.
    history.pause();
    restore.stop();
    history.stop();
    identities.stop();
    history.invalidateRequests();
    archive.stop();
  }

  searchInput?.addEventListener('input', () => {
    searchQuery = String(searchInput.value || '').trim().toLocaleLowerCase();
    renderNavigation({ syncPicker: false });
  });
  openedButton?.addEventListener('click', () => { openedOnly = !openedOnly; renderNavigation({ syncPicker: false }); });
  eyeButton.addEventListener('click', () => {
    state.eyeGlobalOff = !state.eyeGlobalOff;
    paintEye();
    refreshFoldState();
  });
  paintEye();
  bindProjectButton();
  documentRef.addEventListener('click', onContextMenuDismiss);
  windowRef.addEventListener('blur', onContextMenuDismiss);

  async function reopenSession(session) {
    if (!session) return false;
    const paneId = paneController?.findPaneByToken?.(session.token)?.id;
    if (session.reopenId) {
      const id = session.reopenId;
      const matched = history.getRows().find((item) => item.id === id);
      const info = matched || {
        id,
        dir: session.dir || state.sessionDirs.get(id) || '',
        name: session.labelText || session.name || state.sessionNames.get(id) || id,
        provider: session.provider || state.sessionProviders.get(id) || 'claude',
      };
      if (!info.dir) {
        setStatus('无法重新打开：缺少会话工作目录', 'warn');
        return false;
      }
      const reopenOptions = { replaceToken: session.token };
      if (paneId) reopenOptions.paneId = paneId;
      return openFromList(info, reopenOptions);
    }
    if (session.reviewRetryBlocked || state.reviewSessions?.some((rec) => rec.runtimeToken === session.token && !rec.childId)) {
      setStatus('该审核终端尚未确认子会话，请从原会话重新发起审核', 'warn');
      return false;
    }
    if (session.reopenNew?.dir) {
      const { dir, provider } = session.reopenNew;
      const ok = await startNew(dir, provider || 'claude', paneId ? { paneId } : {});
      if (ok && state.terminals.get(session.token) === session) {
        terminalController.disposeSession(session.token);
      }
      return ok;
    }
    return false;
  }

  function getActiveSessionContext() {
    const activeToken = state.activeToken;
    if (!activeToken) return null;
    const snapshot = navigationSessions();
    let target = snapshot.find((item) => {
      const token = state.realToNew.get(item.id) || item.id;
      const ownsToken = !state.newToReal.has(token) || state.newToReal.get(token) === item.id;
      return ownsToken && token === activeToken;
    }) || null;
    const terminal = state.terminals.get(activeToken) || null;
    if (!target) {
      if (!terminal) return null;
      const realId = state.newToReal.get(activeToken);
      const id = realId || activeToken;
      target = {
        id,
        dir: terminal.dir || state.sessionDirs.get(id) || state.sessionDirs.get(activeToken) || '',
        name: terminal.labelText || terminal.name || state.sessionNames.get(id) || state.sessionNames.get(activeToken) || id,
        provider: terminal.provider || state.sessionProviders.get(id) || state.sessionProviders.get(activeToken) || 'claude',
        temporary: !realId && activeToken.startsWith('new-'),
      };
      const reviewRec = (state.reviewSessions || []).find((rec) => rec.childId === target.id
        || (rec.runtimeToken === activeToken && (!realId || realId === rec.childId)));
      if (reviewRec) {
        target.reviewId = reviewRec.id;
        target.reviewParentId = reviewRec.parentId;
      }
    }
    const provider = state.agentProviders?.get(target.provider || 'claude');
    const canReview = Boolean(!target.temporary && !target.reviewParentId && !target.reviewContext && target.dir && onReview);
    const canReviewFeedback = Boolean(target.reviewId && !target.deletionPending && onReviewFeedback);
    const canDeleteReview = Boolean(target.reviewId && !target.temporary && onDeleteReview);
    const canSyncAntigravity = Boolean(target.temporary && target.provider === 'antigravity' && identities.canSyncAntigravity(target.id));
    const restrictedTemporary = Boolean(target.temporary && (!provider?.hasLocalRename || !antigravityRenameKey(target)));
    const canRename = Boolean(!restrictedTemporary && !target.deletionPending && (provider?.hasLocalRename || provider?.hasRename !== false));
    const canArchive = Boolean(!target.temporary && !target.deletionPending);
    const parentSession = target.reviewParentId
      ? snapshot.find((item) => item.id === target.reviewParentId && !item.reviewContext) || null
      : null;
    const pendingEntry = state.pendingNew.find((item) => item.token === activeToken) || null;
    const pendingIdentity = pendingEntry
      ? {
        entry: pendingEntry,
        observedID: pendingEntry.observedID || '',
        renameID: pendingEntry.renameID || '',
        identityKnown: Boolean(pendingEntry.identityKnown),
        ambiguous: Boolean(pendingEntry.ambiguous),
      }
      : null;
    return {
      token: activeToken,
      session: target,
      terminal,
      pendingIdentity,
      exited: Boolean(terminal?.exited),
      canReview,
      canReviewFeedback,
      canDeleteReview,
      canSyncAntigravity,
      canRename,
      canArchive,
      parentSession,
    };
  }

  function verifySessionContext(ctx) {
    if (!ctx?.session || !ctx.token) return false;
    const fail = () => {
      setStatus('当前会话身份或终端状态已变化，请重新打开命令面板选择', 'warn');
      return false;
    };
    const currentTerminal = state.terminals.get(ctx.token) || null;
    if (ctx.terminal && currentTerminal !== ctx.terminal) return fail();
    if (ctx.exited) {
      if (!currentTerminal || !currentTerminal.exited) return fail();
      return true;
    }
    if (ctx.terminal && (!currentTerminal || currentTerminal.exited || state.closedTokens.has(ctx.token))) {
      return fail();
    }
    if (ctx.session.temporary) {
      if (state.newToReal.has(ctx.token)) return fail();
      const currentPending = state.pendingNew.find((item) => item.token === ctx.token) || null;
      if (ctx.pendingIdentity) {
        if (!currentPending
          || currentPending !== ctx.pendingIdentity.entry
          || (currentPending.observedID || '') !== ctx.pendingIdentity.observedID
          || (currentPending.renameID || '') !== ctx.pendingIdentity.renameID
          || Boolean(currentPending.identityKnown) !== ctx.pendingIdentity.identityKnown
          || Boolean(currentPending.ambiguous) !== ctx.pendingIdentity.ambiguous) {
          return fail();
        }
      } else if (currentPending) {
        return fail();
      }
      return true;
    }
    if (resolveLiveSessionToken(state, ctx.session.id, ctx.token) !== ctx.token) {
      return fail();
    }
    return true;
  }

  return {
    addProject: addProjectFromChooser,
    archiveSession: deleteSession,
    closeRealSession,
    dismissTransientMenus,
    getActiveSessionContext,
    getProviders: () => [...providers],
    initialize,
    loadSessions,
    openArchive: (options) => archive.open(options),
    openFolder,
    openFromList,
    reopenSession,
    handleTerminalExit,
    handleAgentIdentities,
    refreshFoldState,
    requestHistoryRefresh,
    refreshUsageLabels,
    renameSession,
    start,
    startNew,
    syncAntigravitySession,
    openReviewSession,
    forgetDeletedReview,
    stop,
    syncActiveHighlight,
    verifySessionContext,
    refreshSessionVisibility: renderNavigation,
  };
}
