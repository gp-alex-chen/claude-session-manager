import {providerCapabilities} from '../agents/capabilities.js';

const QUOTA_REFRESH_MS = 15 * 60_000;

export function activeQuotaProvider(state) {
  const token = state.activeToken;
  const terminal = token ? state.terminals.get(token) : null;
  if (!terminal || terminal.exited) return null;
  const provider = terminal.provider || state.sessionProviders.get(token)
    || state.sessionProviders.get(state.newToReal.get(token)) || 'claude';
  return providerCapabilities(state, provider).hasQuota ? provider : null;
}

export function createQuotaController({ state, view, GetAccountQuota, storage, GetCodexResetCredits, ConsumeCodexResetCredit,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval, nowFn = () => Date.now() }) {
  const cache = new Map();
  const pending = new Map();
  let started = false; let timer = null; let generation = 0; let provider = null;
  let source = 'auto';
  // Event revisions invalidate quota reads, while explicit reset operations
  // retain their own revision so an event cannot discard a redemption result.
  const observedQuotaRevisions = new Map();
  const quotaRevision = id => observedQuotaRevisions.get(id) || 0;
  const revisions = new Map();
  const revision = id => revisions.get(id) || 0;
  const advance = id => { const value = revision(id) + 1; revisions.set(id, value); return value; };
  let resetDetails = null; let resetLoading = null; let resetUsing = null; let resetMessage = '';
  const apiPaused = () => {
    const snapshot=cache.get(provider)?.snapshot;
    return snapshot?.authMode==='api' && snapshot?.status==='unsupported';
  };
  const hasQuota = id => providerCapabilities(state, id).hasQuota;
  const validSource = id => id === 'auto' || hasQuota(id);
  const pushesQuota = id => providerCapabilities(state, id).quotaPush;
  const shouldPoll = () => started && provider && !pushesQuota(provider) && !apiPaused();
  function syncTimer() {
    const polling = shouldPoll();
    if (polling && timer===null) timer=setIntervalFn(() => {
      if (shouldPoll()) sync();
    },QUOTA_REFRESH_MS);
    if (!polling && timer!==null) {clearIntervalFn(timer);timer=null;}
  }
  function notify() {
    const entry = cache.get(provider);
    view.render({ provider, source, snapshot: entry?.snapshot || null,
      loading: !!pending.get(provider), error: entry?.error || '',
      resetDetails, resetLoading: !!resetLoading, resetUsing: !!resetUsing, resetMessage });
  }
  async function refresh(force = false) {
    const id = provider;
    if (id === 'codex' && (resetLoading || resetUsing)) return;
    if (!started || !id || pending.has(id)) return;
    const old = cache.get(id);
    const eventPending = quotaRevision(id) > (old?.quotaRevision || 0);
    if (!force && !eventPending && apiPaused()) return;
    if (!pushesQuota(id) && !force && !eventPending && old && nowFn() - old.attempted < QUOTA_REFRESH_MS) return;
    const epoch = generation;
    const stamp = revision(id);
    const eventStamp = quotaRevision(id);
    const current = () => started && generation === epoch && revision(id) === stamp && quotaRevision(id) === eventStamp;
    const request = {};
    pending.set(id, request); notify();
    try {
      const snapshot = await GetAccountQuota(id, force);
      if (!snapshot || snapshot.provider !== id) throw new Error('invalid quota response');
      if (current()) {
        cache.set(id, { snapshot, attempted: nowFn(), error: '', quotaRevision: eventStamp });
        if (id === 'codex' && !resetDetails?.pending) resetDetails = null;
      }
    } catch {
      if (current()) cache.set(id, { snapshot: old?.snapshot || null,
        attempted: nowFn(), error: '额度查询失败，请稍后重试', quotaRevision: eventStamp });
    } finally {
      if (pending.get(id) === request) pending.delete(id);
      if (current()) {
        // Measure the next interval from completion, including manual reads.
        // A timer started before a slow response could otherwise skip a tick.
        if (id===provider && timer!==null) {clearIntervalFn(timer);timer=null;}
        syncTimer();
      }
      if (started && generation === epoch) {
        // A newer event invalidated this response. Read the most recent local
        // observation once even if several events arrived during this call.
        if (provider === id && quotaRevision(id) !== eventStamp
          && quotaRevision(id) > (cache.get(id)?.quotaRevision || 0)) void refresh();
        else notify();
      }
    }
  }
  function observeQuotaEvent(event) {
    if (!started || !event || typeof event !== 'object' || Array.isArray(event)) return;
    const {provider: id, revision: version} = event;
    if (id === 'auto' || !hasQuota(id) || !Number.isSafeInteger(version) || version <= quotaRevision(id)) return;
    observedQuotaRevisions.set(id, version);
    if (provider === id) void refresh();
  }
  function sync({ keepOpen = false } = {}) {
    if (!started) return;
    const next = source === 'auto' ? activeQuotaProvider(state) : hasQuota(source) ? source : null;
    if (next !== provider) {
      provider = next;
      if (!keepOpen) view.close();
    }
    syncTimer();
    notify();
    if (started && provider) void refresh();
  }
  function setSource(value) {
    if (!started || !validSource(value)) return;
    source = value;
    storage?.setItem('quota-source', source);
    sync({ keepOpen: true });
  }
  async function loadResetCredits() {
    if (!started || provider !== 'codex' || resetLoading || resetUsing || !GetCodexResetCredits) return;
    const operation = {}; const epoch = generation; const stamp = advance('codex');
    resetLoading = operation; resetDetails = null; resetMessage = ''; notify();
    try {
      const result = await GetCodexResetCredits();
      if (!started || generation !== epoch || revision('codex') !== stamp) return;
      if (result?.snapshot?.provider !== 'codex') throw new Error('invalid reset details');
      resetDetails = result;
      cache.set('codex', { snapshot: result.snapshot, attempted: nowFn(), error: '', quotaRevision: quotaRevision('codex') });
    } catch {
      if (started && generation === epoch && revision('codex') === stamp) resetMessage = '重置卡详情读取失败，请刷新后再试。';
    } finally {
      if (resetLoading === operation) resetLoading = null;
      if (started && generation === epoch) {
        if (provider === 'codex' && timer !== null) { clearIntervalFn(timer); timer = null; }
        syncTimer(); notify();
      }
    }
  }
  async function consumeResetCredit(token, creditId) {
    if (!started || provider !== 'codex' || resetUsing || resetLoading || !ConsumeCodexResetCredit
      || !token || resetDetails?.offerToken !== token) return;
    if (resetDetails.pending && creditId !== resetDetails.pendingCreditId) return;
    const operation = {}; const epoch = generation; const stamp = advance('codex');
    resetUsing = operation; resetMessage = ''; notify();
    try {
      const result = await ConsumeCodexResetCredit(token, creditId);
      if (!started || generation !== epoch || revision('codex') !== stamp) return;
      const known = ['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'].includes(result?.outcome);
      resetMessage = result?.message || (known ? '使用请求已处理。' : '使用结果未知，请核对上次请求。');
      if (result?.snapshot?.provider === 'codex') {
        cache.set('codex', { snapshot: result.snapshot, attempted: nowFn(), error: '', quotaRevision: quotaRevision('codex') });
      } else {
        const old = cache.get('codex')?.snapshot;
        cache.set('codex', { snapshot: old ? { ...old, stale: true, resetCredits: null } : null, attempted: 0, error: '最新额度尚未确认，请刷新', quotaRevision: quotaRevision('codex') });
      }
      resetDetails = { ...resetDetails, snapshot: cache.get('codex')?.snapshot,
        offerToken: known ? '' : token, pending: !known, pendingCreditId: creditId };
    } catch {
      if (started && generation === epoch && revision('codex') === stamp) {
        resetMessage = '请求结果未确认，请核对上次请求；不会自动重试。';
        resetDetails = { ...resetDetails, pending: true, pendingCreditId: creditId };
      }
    } finally {
      if (resetUsing === operation) resetUsing = null;
      if (started && generation === epoch) {
        if (provider === 'codex' && timer !== null) { clearIntervalFn(timer); timer = null; }
        syncTimer(); notify();
      }
    }
  }
  function start() {
    if (started) return;
    const saved = storage?.getItem('quota-source');
    source = validSource(saved) ? saved : 'auto';
    started = true; generation++; view.start?.(); sync();
  }
  function stop() {
    if (!started) return;
    started = false; generation++; pending.clear(); cache.clear();
    observedQuotaRevisions.clear();
    resetDetails = null; resetLoading = null; resetUsing = null; resetMessage = ''; revisions.clear();
    if (timer !== null) clearIntervalFn(timer); timer = null;
    view.stop?.();
  }
  return { start, stop, sync, refresh, setSource, observeQuotaEvent, viewResetCredits: loadResetCredits, consumeResetCredit };
}
