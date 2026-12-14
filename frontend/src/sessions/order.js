// Single source of truth for sidebar, archive, pane-picker, and project-group
// ordering across providers.

export function sessionTimestamp(session) {
  const value = session?.updatedAtMs;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

// Primary order: opened sessions first, then descending updatedAtMs across
// providers. Equal timestamps (including legacy fixtures without updatedAtMs)
// return 0 so ES2019+ stable sort preserves input order.
export function compareSessionOrder(left, right) {
  const leftOpened = Boolean(left?.opened);
  const rightOpened = Boolean(right?.opened);
  if (leftOpened !== rightOpened) return leftOpened ? -1 : 1;
  const leftMs = sessionTimestamp(left);
  const rightMs = sessionTimestamp(right);
  if (leftMs !== rightMs) return rightMs - leftMs;
  return 0;
}

export function mergeProviderRows(providers, cache, mapRow = null) {
  const rows = [];
  for (const { id } of Array.isArray(providers) ? providers : []) {
    const items = cache?.get(id);
    if (!Array.isArray(items)) continue;
    for (const row of items) rows.push(mapRow ? mapRow(row) : row);
  }
  return rows.sort(compareSessionOrder);
}

// Preserves review parent-child grouping as atomic units while sorting both
// top-level units and children within a parent using compareSessionOrder.
export function orderNavigationSessions(rows, { isOpened = () => false } = {}) {
  if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? [...rows] : [];
  const units = [];
  for (const row of rows) {
    const current = units[units.length - 1];
    if (row?.reviewParentId && current && current.parent.id === row.reviewParentId) {
      current.children.push(row);
    } else {
      units.push({ parent: row, children: [] });
    }
  }
  const ranked = units.map(({ parent, children }) => {
    const orderedChildren = children.length > 1
      ? [...children].sort((left, right) => compareSessionOrder(
        { opened: isOpened(left), updatedAtMs: sessionTimestamp(left) },
        { opened: isOpened(right), updatedAtMs: sessionTimestamp(right) },
      ))
      : children;
    const unitRows = [parent, ...orderedChildren];
    const openedRows = unitRows.filter(isOpened);
    const opened = openedRows.length > 0;
    const openedMs = opened ? Math.max(...openedRows.map(sessionTimestamp)) : 0;
    const updatedAtMs = openedMs || Math.max(...unitRows.map(sessionTimestamp));
    return { rows: unitRows, opened, updatedAtMs };
  });
  ranked.sort(compareSessionOrder);
  return ranked.flatMap(unit => unit.rows);
}

export function orderProjectGroups(groups, favoriteProjects = [], { identify = value => value } = {}) {
  const favoriteOrder = new Map();
  for (const projectDir of Array.isArray(favoriteProjects) ? favoriteProjects : []) {
    const identity = identify(projectDir);
    if (identity && !favoriteOrder.has(identity)) favoriteOrder.set(identity, favoriteOrder.size);
  }
  const ordered = [...groups].map((group, index) => ({
    ...group,
    favorite: favoriteOrder.has(group.identity),
    order: index,
  }));
  ordered.sort((left, right) => {
    const leftRank = favoriteOrder.get(left.identity);
    const rightRank = favoriteOrder.get(right.identity);
    if (leftRank !== undefined || rightRank !== undefined) {
      if (leftRank === undefined) return 1;
      if (rightRank === undefined) return -1;
      return leftRank - rightRank;
    }
    return left.order - right.order;
  });
  return ordered;
}
