import {providerForSession} from '../sessions/identity.js';

export function reviewHierarchy(list, records = [], state, history = []) {
  const byID = new Map(list.map(row => [row.id, { ...row }]));
  const pending = new Set((state.reviewDeletions || []).map(op => op.reviewId));
  for (const rec of records) {
    const mapped = state.newToReal.get(rec.runtimeToken);
    let id = rec.childId || mapped || rec.runtimeToken;
    const live = state.terminals.get(rec.runtimeToken) || state.terminals.get(id);
    const active = live && !live.exited && !state.closedTokens.has(rec.runtimeToken)
      && (!rec.childId || !mapped || mapped === rec.childId);
    const ambiguousAntigravity = rec.provider === 'antigravity'
      && state.pendingNew?.some(item => item.token === rec.runtimeToken && item.ambiguous);
    if (active && rec.provider === 'antigravity' && !mapped && !ambiguousAntigravity && state.terminals.has(rec.runtimeToken)
      && rec.runtimeToken.startsWith('new-antigravity-')) {
      byID.delete(id);
      id = rec.runtimeToken;
    }
    if (!byID.has(id) && (active || pending.has(rec.id))) byID.set(id, {
      id, dir: rec.dir, name: '审核 · ' + (rec.parentName || '原会话'), provider: rec.provider,
      temporary: !rec.childId && !mapped, time: pending.has(rec.id) ? '删除结果待核验' : '已打开',
    });
    const child = byID.get(id);
    if (!child) continue;
    Object.assign(child, { reviewParentId: rec.parentId, reviewId: rec.id, deletionPending: pending.has(rec.id) });
    if (!byID.has(rec.parentId)) {
      const original = history.find(row => row.id === rec.parentId);
      byID.set(rec.parentId, { ...original, id: rec.parentId, dir: rec.dir,
        name: original?.name || rec.parentName || '原会话',
        provider: providerForSession(state, rec.parentId, {explicitProvider: original?.provider}),
        time: '原会话', reviewContext: true });
    }
  }
  const children = new Map();
  for (const row of byID.values()) if (row.reviewParentId) {
    if (!children.has(row.reviewParentId)) children.set(row.reviewParentId, []);
    children.get(row.reviewParentId).push(row);
  }
  return [...byID.values()].filter(row => !row.reviewParentId)
    .flatMap(row => [row, ...(children.get(row.id) || [])]);
}

export function retainReviewParents(snapshot, filtered) {
  const ids = new Set(filtered.map(row => row.id));
  for (const row of filtered) if (row.reviewParentId) ids.add(row.reviewParentId);
  return snapshot.filter(row => ids.has(row.id));
}
