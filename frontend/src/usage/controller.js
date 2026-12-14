import {providerCapabilities} from '../agents/capabilities.js';
import { visiblePaneIds } from '../panes/presets.js';

const REFRESH_AFTER_MS = 5_000;
const STALE_AFTER_MS = 15_000;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || 'usage unavailable');
}

function sameIdentity(left, right) {
  return left.token === right.token
    && left.provider === right.provider
    && left.sessionID === right.sessionID
    && left.canonicalID === right.canonicalID
    && left.projectDir === right.projectDir;
}

export function createUsageController(deps) {
  const {
    state,
    GetUsageSummary,
    render = () => {},
    view = null,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    getVisibleAssignments,
    nowFn = () => Date.now(),
  } = deps;

  let started = false;
  let refreshTimer = null;
  let lifecycle = 0;
  const projectVersions = new Map();
  const projectSuccessVersions = new Map();
  const projectRequests = new Map();
  const tokenVersions = new Map();
  const inFlight = new Map();
  const pendingUsageEvents = new Map();

  function notify() {
    render(state);
  }

  function nextProjectVersion(projectDir) {
    const version = (projectVersions.get(projectDir) || 0) + 1;
    projectVersions.set(projectDir, version);
    return version;
  }

  function pendingDir(token, sessionID) {
    const pending = state.pendingNew.find((item) => item.token === token);
    return pending?.dir || state.sessionDirs.get(sessionID) || '';
  }

  function identityForToken(token) {
    const normalizedToken = token || null;
    let realID = normalizedToken && state.newToReal.get(normalizedToken)
      ? state.newToReal.get(normalizedToken)
      : (normalizedToken?.startsWith('new-') ? '' : (normalizedToken || ''));
    const terminal = normalizedToken ? state.terminals.get(normalizedToken) : null;
    const projectDir = terminal?.dir || pendingDir(normalizedToken, realID);
    const provider = terminal?.provider || state.sessionProviders?.get(normalizedToken)
      || state.sessionProviders?.get(realID) || 'claude';
    const pending = state.pendingNew.find(item => item.token === normalizedToken);
    const mappedID = state.newToReal.get(normalizedToken);
    const agent = state.runningAgents.get(normalizedToken) || state.runningAgents.get(mappedID);
    const observedID = agent?.provider === provider && agent.runtimeToken === normalizedToken ? agent.sessionId : '';
    if (provider === 'antigravity') {
      // Observation authorizes a usage query only. AG terminals keep their
      // original runtime token, including after a native identity is known.
      const sessionID = agent?.identityConfirmed && observedID?.startsWith('antigravity:')
        && (!realID || realID === observedID) ? observedID : '';
      return {token: normalizedToken, sessionID, canonicalID: sessionID, projectDir, provider};
    }
    // Pairing can run before runningAgents is updated; the new binding wins.
    const canonicalID = mappedID || observedID || (pending?.identityKnown ? ''
      : pending?.renameID || (normalizedToken?.startsWith('new-') ? '' : normalizedToken || ''));
    if (provider === 'codex' && normalizedToken?.startsWith('new-codex-')) realID = normalizedToken;
    return { token: normalizedToken, sessionID: realID, canonicalID, projectDir, provider };
  }

  function currentIdentity() {
    return identityForToken(state.activeToken);
  }

  function emptyEntry(identity) {
    return {
      identity,
      summary: null,
      loading: false,
      waiting: false,
      stale: false,
      error: null,
      updatedAt: null,
    };
  }

  function syncLegacyActive() {
    const identity = currentIdentity();
    const entry = identity.token ? state.usageByToken.get(identity.token) : null;
    state.usageToken = identity.token;
    state.usageSessionID = identity.sessionID;
    state.usageProjectDir = identity.projectDir;
    state.usageSummary = entry?.summary || null;
    state.usageLoading = Boolean(entry?.loading);
    state.usageError = entry?.error || null;
    state.usageStale = Boolean(entry?.stale);
  }

  function ensureEntry(identity) {
    if (!identity.token) return null;
    const existing = state.usageByToken.get(identity.token);
    if (existing && sameIdentity(existing.identity, identity)) return existing;
    const entry = emptyEntry(identity);
    state.usageByToken.set(identity.token, entry);
    return entry;
  }

  function setEntry(token, identity, changes) {
    const current = state.usageByToken.get(token);
    if (!current || !sameIdentity(current.identity, identity)) return null;
    const next = { ...current, ...changes, identity };
    state.usageByToken.set(token, next);
    if (state.activeToken === token) syncLegacyActive();
    notify();
    return next;
  }

  function nextTokenVersion(token) {
    const version = (tokenVersions.get(token) || 0) + 1;
    tokenVersions.set(token, version);
    return version;
  }

  function acceptProjectSummary(projectDir, version, summary) {
    const latestSuccess = projectSuccessVersions.get(projectDir) || 0;
    if (version < latestSuccess) return false;
    projectSuccessVersions.set(projectDir, version);
    state.usageByProject.set(projectDir, summary);
    return true;
  }

  function visibleTokens() {
    if (typeof getVisibleAssignments === 'function') {
      return [...new Set((getVisibleAssignments() || [])
        .map((item) => typeof item === 'string' ? item : item?.token)
        .filter(Boolean))];
    }
    const visible = new Set(visiblePaneIds(state.layoutMode));
    const assigned = (state.panes || [])
      .filter((pane) => visible.has(pane.id) && pane.token)
      .map((pane) => pane.token);
    return [...new Set(assigned.length ? assigned : [state.activeToken].filter(Boolean))];
  }

  function isCurrentRequest(token, identity, requestID, tokenVersion, lifecycleID) {
    return lifecycle === lifecycleID
      && tokenVersions.get(token) === tokenVersion
      && inFlight.get(token)?.requestID === requestID
      && sameIdentity(identityForToken(token), identity)
      && sameIdentity(state.usageByToken.get(token)?.identity, identity);
  }

  function refreshToken(token, options = {}) {
    const identity = identityForToken(token);
    if (!identity.token) return Promise.resolve(null);

    const previous = state.usageByToken.get(token);
    if (previous && !sameIdentity(previous.identity, identity)) {
      nextTokenVersion(token);
      inFlight.delete(token);
      pendingUsageEvents.delete(token);
    }
    const entry = ensureEntry(identity);
    const hasUsage = providerCapabilities(state, identity.provider).hasUsage;
    if (!hasUsage) {
      setEntry(token, identity, { summary: null, loading: false, waiting: false, stale: false,
        error: (state.agentProviders?.get(identity.provider)?.name || identity.provider) + ' 用量暂不支持' });
      return Promise.resolve(null);
    }
    const now = nowFn();
    if (
      entry.summary
      && entry.updatedAt != null
      && now - entry.updatedAt >= STALE_AFTER_MS
      && !entry.stale
    ) {
      setEntry(token, identity, { stale: true });
    }
    const existingRequest = inFlight.get(token);
    if (
      options.dedupe !== false
      && existingRequest
      && sameIdentity(existingRequest.identity, identity)
    ) return existingRequest.promise;

    if (identity.sessionID === '' && (identity.token.startsWith('new-') || identity.provider === 'antigravity')) {
      setEntry(token, identity, {
        loading: false,
        waiting: true,
        error: null,
        stale: false,
      });
      return Promise.resolve(null);
    }

    if (!identity.projectDir) {
      setEntry(token, identity, {
        summary: null,
        loading: false,
        waiting: false,
        error: null,
        stale: false,
        updatedAt: null,
      });
      return Promise.resolve(null);
    }

    const fresh = entry.updatedAt != null && now - entry.updatedAt < REFRESH_AFTER_MS;
    if (options.force !== true && fresh && !pendingUsageEvents.has(token)) {
      if (state.activeToken === token) syncLegacyActive();
      return Promise.resolve(entry.summary);
    }

    const tokenVersion = nextTokenVersion(token);
    const projectVersion = nextProjectVersion(identity.projectDir);
    const requestID = Symbol(token);
    const lifecycleID = lifecycle;
    pendingUsageEvents.delete(token);
    setEntry(token, identity, { loading: true, waiting: false, error: null });
    let request;
    try {
      request = Promise.resolve(GetUsageSummary(identity.sessionID, identity.projectDir));
    } catch (error) {
      request = Promise.reject(error);
    }
    const promise = request.then((summary) => {
      if (!isCurrentRequest(token, identity, requestID, tokenVersion, lifecycleID)) return null;
      if (!summary || typeof summary !== 'object') throw new Error('usage summary unavailable');
      const updatedAt = nowFn();
      if (providerCapabilities(state, identity.provider).hasProjectUsage) acceptProjectSummary(identity.projectDir, projectVersion, summary);
      setEntry(token, identity, {
        summary,
        loading: false,
        waiting: false,
        error: null,
        stale: Boolean(summary.stale),
        updatedAt,
      });
      return summary;
    }).catch((error) => {
      if (!isCurrentRequest(token, identity, requestID, tokenVersion, lifecycleID)) return null;
      const current = state.usageByToken.get(token);
      setEntry(token, identity, {
        loading: false,
        error: errorMessage(error),
        stale: Boolean(current?.summary),
      });
      return null;
    }).finally(() => {
      if (inFlight.get(token)?.requestID !== requestID) return;
      inFlight.delete(token);
      const queued = pendingUsageEvents.get(token);
      if (!queued || !started || lifecycle !== lifecycleID) return;
      if (!sameIdentity(identityForToken(token), queued)) {
        pendingUsageEvents.delete(token);
        return;
      }
      if (visibleTokens().includes(token) && isEventTokenLive(token)) return refreshToken(token, {force: true});
      // A pane hidden during the read keeps its invalidation until shown again.
      setEntry(token, identity, {loading: false, stale: Boolean(state.usageByToken.get(token)?.summary)});
    });
    inFlight.set(token, { identity, promise, requestID });
    return promise;
  }

  function refreshActive(options = {}) {
    const force = options.force === undefined ? true : options.force;
    const dedupe = options.dedupe === undefined ? false : options.dedupe;
    return refreshToken(state.activeToken, { force, dedupe });
  }

  function refreshVisible(options = {}) {
    const force = options.force === undefined ? true : options.force;
    return Promise.all(visibleTokens().map((token) => refreshToken(token, { force })));
  }

  // A usage event can arrive before the first confirmed status. Reconcile
  // identity changes even when the next token update is a long way off.
  function syncUsageIdentities() {
    if (!started) return Promise.resolve([]);
    return Promise.all(visibleTokens().filter(token => {
      const current = state.usageByToken.get(token);
      return current?.identity?.provider === 'antigravity' && isEventTokenLive(token)
        && !sameIdentity(current.identity, identityForToken(token));
    }).map(token => refreshToken(token)));
  }

  function isEventTokenLive(token) {
    const terminal = state.terminals.get(token);
    const canonicalID = identityForToken(token).canonicalID;
    return Boolean(terminal && !terminal.exited && !state.closedTokens.has(token)
      && (!canonicalID || !state.closedTokens.has(canonicalID)));
  }

  function matchesUsageEvent(event, identity) {
    if (!event || typeof event !== 'object' || Array.isArray(event) || event.provider !== identity.provider) return false;
    if (event.runtimeToken != null && typeof event.runtimeToken !== 'string'
      || event.sessionId != null && typeof event.sessionId !== 'string') return false;
    if (!event.runtimeToken && !event.sessionId) {
      // A project-log change can invalidate both session and project
      // usage without identifying one particular running session.
      return providerCapabilities(state, identity.provider).hasProjectUsage;
    }
    if (event.runtimeToken) {
      if (event.runtimeToken !== identity.token) return false;
      return !event.sessionId || !identity.canonicalID || event.sessionId === identity.canonicalID;
    }
    return Boolean(event.sessionId && identity.canonicalID && event.sessionId === identity.canonicalID);
  }

  function observeUsageChanged(events) {
    if (!started || !Array.isArray(events)) return Promise.resolve([]);
    const reads = [];
    const visible = new Set(visibleTokens());
    for (const token of state.terminals.keys()) {
      if (!isEventTokenLive(token)) continue;
      const identity = identityForToken(token);
      if (!events.some(event => matchesUsageEvent(event, identity))) continue;
      const request = inFlight.get(token);
      if (request && sameIdentity(request.identity, identity)) {
        nextTokenVersion(token);
        pendingUsageEvents.set(token, identity);
        if (visible.has(token)) reads.push(request.promise);
      } else if (visible.has(token)) reads.push(refreshToken(token, {force: true}));
      else {
        // No hidden-pane RPC: remember freshness was invalidated for the next show.
        pendingUsageEvents.set(token, identity);
      }
    }
    return Promise.all(reads);
  }

  function prefetchProjects(list) {
    if (!started || !Array.isArray(list)) return Promise.resolve([]);
    const representatives = new Map();
    for (const session of list) {
      const provider = session?.provider || 'claude';
      const capabilities = providerCapabilities(state, provider);
      if (!capabilities.hasProjectUsage || !capabilities.hasUsage) continue;
      if (session?.dir && session?.id && !representatives.has(session.dir)) {
        representatives.set(session.dir, session.id);
      }
    }
    const requests = [];
    for (const [projectDir, sessionID] of representatives) {
      if (projectRequests.has(projectDir)) continue;
      const projectVersion = nextProjectVersion(projectDir);
      const lifecycleID = lifecycle;
      const requestID = Symbol(projectDir);
      projectRequests.set(projectDir, requestID);
      let request;
      try {
        request = Promise.resolve(GetUsageSummary(sessionID, projectDir));
      } catch (error) {
        request = Promise.reject(error);
      }
      requests.push(request.then((summary) => {
        if (
          lifecycle !== lifecycleID
          || projectRequests.get(projectDir) !== requestID
          || !summary
        ) return null;
        if (acceptProjectSummary(projectDir, projectVersion, summary)) notify();
        return summary;
      }).catch(() => null).finally(() => {
        if (projectRequests.get(projectDir) === requestID) projectRequests.delete(projectDir);
      }));
    }
    return Promise.all(requests);
  }

  function onActivate(token) {
    state.activeToken = token || null;
    syncLegacyActive();
    notify();
    return refreshToken(state.activeToken, { force: false });
  }

  function start() {
    if (started) return;
    started = true;
    lifecycle += 1;
    view?.start?.();
    refreshTimer = setIntervalFn(() => {
      const tokens = visibleTokens().filter(token => {
        const {provider} = identityForToken(token);
        return !providerCapabilities(state, provider).usagePush;
      });
      void Promise.all(tokens.map(token => refreshToken(token, {force: true})));
    }, 5000);
    if (state.activeToken) void refreshVisible({ force: false });
  }

  function stop() {
    if (started) {
      started = false;
      clearIntervalFn(refreshTimer);
      refreshTimer = null;
    }
    lifecycle += 1;
    inFlight.clear();
    pendingUsageEvents.clear();
    projectRequests.clear();
    for (const [token, entry] of state.usageByToken) {
      state.usageByToken.set(token, { ...entry, loading: false });
    }
    syncLegacyActive();
    view?.stop?.();
    notify();
  }

  function removeToken(token) {
    nextTokenVersion(token);
    inFlight.delete(token);
    pendingUsageEvents.delete(token);
    state.usageByToken.delete(token);
    if (state.activeToken === token) {
      syncLegacyActive();
      notify();
    }
  }

  return {
    currentIdentity,
    onActivate,
    observeUsageChanged,
    syncUsageIdentities,
    prefetchProjects,
    refreshActive,
    refreshToken,
    refreshVisible,
    removeToken,
    start,
    stop,
  };
}
