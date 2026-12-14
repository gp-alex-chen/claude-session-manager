import {isLiveTerminal} from './identity.js';
import {pairPendingSessions, terminalForSession} from './pairing.js';
import {dirIdentity} from './view.js';

export function createSessionIdentities({
  state, backend, terminalController, paneController, setStatus, onPair, nowFn = Date.now,
  getLastLoaded, getClaudeHistory, updateHistoryName,
  renderHistory, renderNavigation, navigationSessions, syncActiveHighlight,
  removeHistorySession, removeArchivedSession, syncArchiveView,
}) {
  const pendingAdoptions = new Map();
  let adoptionInFlight = null;
  let adoptionInFlightGeneration = null;
  let adoptionGeneration = 0;
  const nativeSessions = new Map();
  const antigravityAliases = new Map();
  const deletedReviewTargets = new Set();
  let latestAgentIdentities = [];
  let identitiesEnabled = true;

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
      renderHistory();
    }
  }

  function syncAntigravityHistoryTitle(pending) {
    if (!pending || pending.provider !== 'antigravity') return false;
    const terminal = state.terminals.get(pending.token);
    if (!isLiveTerminal(state, pending.token)) return false;
    let name = antigravityAliases.get(pending.observedID);
    if (!name && !pending.statusLineTitle) {
      name = getLastLoaded().find(item => item.provider === 'antigravity' && item.id === pending.observedID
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
      if (info?.provider === 'antigravity' && isLiveTerminal(state, token)) {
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
            updateHistoryName(token, 'antigravity', name);
          }
          terminal.labelText = name;
          state.sessionNames.set(token, name);
          changed = true;
        }
        if (!name && syncAntigravityHistoryTitle(pending)) changed = true;
        continue;
      }
      if (info?.provider !== 'codex' || !id?.startsWith('codex:')
        || !isLiveTerminal(state, token)) continue;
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
          const updatedAtMs = pending?.updatedAtMs || nowFn();
          state.pendingNew = state.pendingNew.filter(item => item.token !== token);
          state.pendingNew.push({ token, dir: info.cwd || terminal.dir, provider: 'codex', name, identityKnown: true, updatedAtMs });
          terminal.labelText = name;
          changed = true;
        }
        continue;
      }
      const existingToken = state.realToNew.get(id) || (state.terminals.has(id) ? id : null);
      if (existingToken && existingToken !== token) continue;
      const previousID = state.newToReal.get(token);
      const history = getLastLoaded().find(item => item.id === id);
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
      const pending = state.pendingNew.find(item => item.token === token);
      const updatedAtMs = history?.updatedAtMs || nativeSessions.get(token)?.updatedAtMs || pending?.updatedAtMs || nowFn();
      state.pendingNew = state.pendingNew.filter(item => item.token !== token);
      terminal.labelText = name;
      terminal.dir = dir;
      state.sessionNames.set(id, name);
      state.sessionNames.set(token, name);
      state.sessionDirs.set(id, dir);
      state.sessionProviders.set(id, 'codex');
      nativeSessions.set(token, { id, dir, name, provider: 'codex', time: '已打开', updatedAtMs });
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
      lastLoaded: getClaudeHistory(),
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

  function withAntigravityAlias(row) {
    if (row.provider !== 'antigravity') return row;
    const alias = antigravityAliases.get(row.id) || row.alias;
    return alias && (row.name !== alias || row.alias !== alias) ? { ...row, name: alias, alias } : row;
  }

  function antigravityRenameKey(target) {
    if (!target.temporary) return target.id;
    return state.pendingNew.find(item => item.token === target.id && item.provider === 'antigravity')?.renameID;
  }

  function forgetDeletedReview({reviewId, targetId}) {
    // A query started before native deletion can still return its old snapshot.
    // Keep that confirmed target out of this renderer's caches and navigation.
    deletedReviewTargets.add(targetId);
    const token = state.realToNew.get(targetId) || targetId;
    if (state.terminals.has(token) && (!state.newToReal.has(token) || state.newToReal.get(token) === targetId)) terminalController.disposeSession(token);
    state.reviewSessions = (state.reviewSessions || []).filter(rec => rec.id !== reviewId);
    state.reviewDeletions = (state.reviewDeletions || []).filter(op => op.reviewId !== reviewId);
    removeHistorySession(targetId);
    removeArchivedSession(targetId);
    for (const [runtime,row] of nativeSessions) if (row.id === targetId) nativeSessions.delete(runtime);
    state.sessionNames.delete(targetId);state.sessionProviders.delete(targetId);state.sessionDirs.delete(targetId);state.unreadSessions.delete(targetId);
    state.realToNew.delete(targetId);if (state.newToReal.get(token) === targetId) state.newToReal.delete(token);
    state.closedTokens.add(targetId);
    renderHistory();syncArchiveView();
  }

  function prepareProviderRows(id, rows) {
    const incoming = rows.filter(row => (row.provider || 'claude') === id && !deletedReviewTargets.has(row.id));
    if (id === 'antigravity') {
      for (const row of incoming) if (row.alias) antigravityAliases.set(row.id, row.alias);
    }
    return incoming;
  }

  function syncHistory(list) {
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
    return antigravityTitleChanged;
  }

  function nativeRows(historyIDs) {
    for (const [token] of nativeSessions) {
      if (!state.terminals.has(token) || state.terminals.get(token)?.exited) nativeSessions.delete(token);
    }
    return [...nativeSessions.values()].filter(item => !historyIDs.has(item.id)).map(withAntigravityAlias);
  }
  function rememberNative(token, session) {nativeSessions.set(token, {...session});}
  function setAlias(id, name) {antigravityAliases.set(id, name);}
  function isDeleted(id) {return deletedReviewTargets.has(id);}
  function getGeneration() {return adoptionGeneration;}
  function hasPendingAdoptions() {return pendingAdoptions.size > 0;}
  function dropPendingAdoption(token) {pendingAdoptions.delete(token);}
  function refreshObservations() {handleAgentIdentities(latestAgentIdentities);}
  function start() {identitiesEnabled = true;}
  function pause() {identitiesEnabled = false;latestAgentIdentities = [];}
  function stop() {pause();adoptionGeneration++;pendingAdoptions.clear();}

  return {pairNewSessions, handleTerminalExit, handleAgentIdentities, withAntigravityAlias,
    antigravityRenameKey, forgetDeletedReview, prepareProviderRows, syncHistory, nativeRows,
    rememberNative, setAlias, isDeleted, getGeneration, hasPendingAdoptions, dropPendingAdoption,
    refreshObservations, start, pause, stop};
}
