import {providerForSession} from './identity.js';

export function createSessionRestore({
  state, backend, paneController, terminalController, documentRef, setStatus, getGeneration,
  loadAgentProviders, loadReviews, initializeFilter, loadProjects, loadProjectFavorites, refreshAgents,
  loadHistorySnapshot, openFromList, renderHistory, flushPendingHistory,
}) {
  let initializationRun = null;
  const restoringIDs = new Set();
  const activeRestoreTokens = new Set();

  function providerForID(id) {
    // Older GetOpenSessions returns IDs only; do not infer native leases from
    // their keys without structured provider metadata.
    return providerForSession(state, id, {inferLegacyKey: false});
  }
  async function initialize() {
    const run = {};
    const restoreBatches = new Map();
    // History receives only the snapshot; this run retains every lease for cleanup.
    async function readStartupHistory(id) {
      const batch = await backend.BeginSessionRestore(id);
      if (typeof batch?.token !== 'string' || !batch.token) throw new Error('启动恢复返回无效凭据');
      restoreBatches.set(id, batch.token);
      activeRestoreTokens.add(batch.token);
      return batch.history;
    }
    initializationRun = run;
    restoringIDs.clear();
    const lifecycle = getGeneration();
    const isCurrent = () => initializationRun === run && lifecycle === getGeneration();
    const initialPaneId = state.focusedPaneId;
    try {
      await loadAgentProviders(isCurrent);
      if (!isCurrent()) return;
      await loadReviews?.();
      if (!isCurrent()) return;
      initializeFilter();
      await loadProjects(isCurrent);
      if (!isCurrent()) return;
      await loadProjectFavorites();
      if (!isCurrent()) return;
      await refreshAgents();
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
      await loadHistorySnapshot({ isCurrent, readStartupHistory: needsAntigravityBatch ? readStartupHistory : null, onHistory: restoreAvailable });
      if (!isCurrent()) return;
      // A failed source never authorizes an empty baseline or a fresh session.
      for (const id of open) {
        if (!attempted.has(id) && !state.closedTokens.has(id)) setStatus('恢复失败：读取 ' + providerForID(id) + ' 历史失败，请稍后重试', 'warn');
      }
      restoringIDs.clear();
      renderHistory();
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

  function isInitializing() {return initializationRun !== null;}
  function isRestoring(id) {return restoringIDs.has(id);}
  function getRestoringIDs() {return [...restoringIDs];}
  function supportsRestore() {return typeof backend.RestoreSession === 'function';}
  function restoreSession(token, id) {return backend.RestoreSession(token, id);}
  function stop() {
    initializationRun = null;
    for (const token of activeRestoreTokens) Promise.resolve(backend.EndSessionRestore?.(token)).catch(() => {});
    activeRestoreTokens.clear();
    restoringIDs.clear();
  }
  return {initialize, isInitializing, isRestoring, getRestoringIDs, supportsRestore, restoreSession, stop};
}
