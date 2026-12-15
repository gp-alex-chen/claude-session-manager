export function isLiveTerminal(state, token) {
  if (typeof token !== 'string' || !token) return false;
  const terminal = state?.terminals?.get(token);
  return Boolean(terminal && !terminal.exited && !state.closedTokens?.has(token));
}

// A supplied runtime is a specific target: never replace an invalid preferred
// token with another terminal. Callers that allow a direct fallback request it
// explicitly after trying the canonical mapping.
export function resolveLiveSessionToken(state, sessionId, preferredToken) {
  if (typeof sessionId !== 'string' || !sessionId || state?.closedTokens?.has(sessionId)) return null;
  const mapped = state?.realToNew?.get(sessionId);
  const token = preferredToken === undefined ? mapped || sessionId : preferredToken;
  if (!isLiveTerminal(state, token)) return null;
  const owner = state.newToReal?.get(token);
  if (state.newToReal?.has(token) && owner !== sessionId) return null;
  const pending = state.pendingNew?.find(item => item.token === token);
  // Codex can switch /new before a new restorable ID exists. AG observations
  // likewise supersede an older saved mapping without promoting that identity.
  if (pending?.identityKnown || pending?.ambiguous || pending?.observedID && pending.observedID !== sessionId
    || pending?.renameID && pending.renameID !== sessionId) return null;
  const confirmedPending = pending?.provider === 'antigravity' && pending.renameID === sessionId;
  return token === sessionId || mapped === token || owner === sessionId || confirmedPending ? token : null;
}

// Precedence: shared structured state, explicit provider metadata, optional
// legacy key compatibility, then Claude. ID-only history/restore callers
// disable key inference to keep their original state-or-Claude classification.
export function providerForSession(state, id, {explicitProvider, inferLegacyKey = true} = {}) {
  const provider = state?.sessionProviders?.get(id) || explicitProvider;
  if (provider) return provider;
  // Old saved review records omit the parent's provider. Keep key compatibility
  // here so business controllers consume one provider lookup boundary.
  if (inferLegacyKey && typeof id === 'string') {
    if (id.startsWith('codex:')) return 'codex';
    if (id.startsWith('antigravity:')) return 'antigravity';
  }
  return 'claude';
}
