import { isLiveTerminal, resolveLiveSessionToken } from '../sessions/identity.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
// One 1.5s pass, then 3s of quiet. Keep the complete cycle across remounts.
const FORWARD_MS = 4500;
// Two 1.2s return sweeps so report publication and feedback return are easy to spot.
const RETURN_MS = 2400;
const lists = new WeakMap();
const seenDeliveries = new WeakMap();

function svg(documentRef, tag, attributes) {
  const node = documentRef.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

// The overlay lives outside the overflow-hidden session cards. Its coordinates
// follow the actual name rows, including wrapping, resizing and folded rows.
export function mountReviewConnections({listRoot, state, agentController}) {
  const previous = lists.get(listRoot);
  const phases = previous?.phases || new Map();
  detachReviewConnections(listRoot);
  const documentRef = listRoot.ownerDocument;
  const windowRef = documentRef?.defaultView;
  if (!documentRef?.createElementNS || !windowRef) return;

  const view = {listRoot, state, agentController, windowRef, phases, groups: [], observer: null, timer: null, expiry: null, hoveredKey: null, cleanups: []};
  const keys = new Set();
  const bind = (target, type, handler) => {
    if (typeof target?.addEventListener !== 'function') return;
    target.addEventListener(type, handler);
    view.cleanups.push(() => target.removeEventListener?.(type, handler));
  };
  for (const body of listRoot.querySelectorAll('.group-body')) {
    const rows = [...body.children].filter(row => row.classList.contains('session-item'));
    const byID = new Map(rows.map(row => [row.dataset.id, row]));
    const overlay = svg(documentRef, 'svg', {class: 'review-connections', 'aria-hidden': 'true', focusable: 'false'});
    const guides = svg(documentRef, 'g', {class: 'review-connection-guides'});
    overlay.appendChild(guides);
    const links = [];
    for (const child of rows) {
      const key = child.dataset.reviewId;
      const parent = byID.get(child.dataset.reviewParentId);
      if (!key || !parent || parent === child) continue;
      const node = svg(documentRef, 'g', {class: 'review-connection'});
      node.dataset.reviewId = key;
      node.dataset.visible = 'false';
      const line = svg(documentRef, 'path', {class: 'review-connection-line', pathLength: '100'});
      const circuit = svg(documentRef, 'path', {class: 'review-connection-circuit', pathLength: '100'});
      const flowPaths = ['trail', 'middle', 'head'].map(name => svg(documentRef, 'path', {
        class: 'review-connection-' + name, pathLength: '100',
      }));
      const paths = [line, circuit, ...flowPaths];
      // Siblings share the gutter. Paint every quiet guide before any hover
      // circuit or moving highlight so a later sibling cannot obscure an earlier one.
      line.dataset.reviewId = key;
      line.dataset.visible = 'false';
      guides.appendChild(line);
      const arrival = svg(documentRef, 'circle', {class: 'review-connection-arrival', r: '2.5'});
      node.append(circuit, ...flowPaths, arrival);
      overlay.appendChild(node);
      const link = {key, parent, child, node, paths, flowPaths, arrival, applied: undefined};
      links.push(link);
      keys.add(key);
      if (typeof child.matches === 'function' && child.matches(':hover')) view.hoveredKey = key;
      bind(child, 'mouseenter', () => {
        if (lists.get(listRoot) !== view || child.classList.contains('fold-hidden')) return;
        view.hoveredKey = key;
        applyHover(view);
      });
      bind(child, 'mouseleave', () => {
        if (lists.get(listRoot) !== view || view.hoveredKey !== key) return;
        view.hoveredKey = null;
        applyHover(view);
      });
    }
    if (!links.length) continue;
    body.appendChild(overlay);
    view.groups.push({body, rows, overlay, links});
  }
  for (const key of phases.keys()) if (!keys.has(key)) phases.delete(key);
  if (!view.groups.length) return;
  bind(listRoot, 'mouseleave', () => {
    if (lists.get(listRoot) !== view || !view.hoveredKey) return;
    view.hoveredKey = null;
    applyHover(view);
  });
  lists.set(listRoot, view);
  if (windowRef.ResizeObserver) {
    view.observer = new windowRef.ResizeObserver(() => {
      if (lists.get(listRoot) === view) sync(view);
    });
    for (const {body, rows} of view.groups) {
      view.observer.observe(body);
      for (const row of rows) view.observer.observe(row);
    }
  }
}

function layout(view) {
  for (const {body, links} of view.groups) {
    const bounds = body.getBoundingClientRect();
    for (const link of links) {
      const {parent, child, node, paths, arrival} = link;
      let visible = false;
      if (bounds.width && bounds.height && !parent.classList.contains('fold-hidden') && !child.classList.contains('fold-hidden')) {
        // Use the badge's layout size, not its animated/scaled bounding box.
        const source = parent.querySelector('.s-name').getBoundingClientRect();
        const target = child.querySelector('.s-name').getBoundingClientRect();
        const sourceX = source.left + parent.querySelector('.badge').offsetWidth / 2 - bounds.left;
        const x = Math.min(sourceX, child.getBoundingClientRect().left - 5 - bounds.left);
        const y = source.top + parent.querySelector('.badge').offsetHeight + 2 - bounds.top;
        const endX = target.left - 2 - bounds.left;
        const endY = target.top + child.querySelector('.badge').offsetHeight / 2 - bounds.top;
        if (x >= 0 && endX > x && endY > y && endY <= bounds.height) {
          const radius = Math.min(5, endX - x, endY - y);
          const entry = Math.min(8, Math.max(0, endY - radius - y));
          // The line begins beneath the icon centre, then eases into the
          // indentation gutter so it never crosses the child card's content.
          const start = sourceX === x ? `M ${x} ${y}`
            : `M ${sourceX} ${y} C ${sourceX} ${y + entry / 2} ${x} ${y + entry / 2} ${x} ${y + entry}`;
          const d = `${start} V ${endY - radius} Q ${x} ${endY} ${x + radius} ${endY} H ${endX}`;
          if (link.path !== d) {
            for (const path of paths) path.setAttribute('d', d);
            arrival.setAttribute('cx', sourceX);
            arrival.setAttribute('cy', y);
            link.path = d;
          }
          visible = true;
        }
      }
      if (node.dataset.visible !== String(visible)) link.applied = undefined;
      node.dataset.visible = String(visible);
      paths[0].dataset.visible = String(visible);
    }
  }
}

function currentRelation(state, {key, parent, child}) {
  const record = state.reviewSessions.find(rec => rec.id === key);
  if (!record || record.parentId !== parent.dataset.id || child.dataset.deletionPending === 'true'
    || state.reviewDeletions.some(op => op.reviewId === key)) return false;
  const id = child.dataset.id;
  if (child.dataset.temporary === 'true') {
    const owner = state.newToReal.get(id);
    return record.runtimeToken === id && (!owner || record.childId === owner);
  }
  return record.childId === id;
}

function liveRuntime(state, link) {
  if (!currentRelation(state, link)) return null;
  const {child} = link;
  const id = child.dataset.id;
  return child.dataset.temporary === 'true' ? (isLiveTerminal(state, id) ? id : null) : resolveLiveSessionToken(state, id);
}

function applyHover(view) {
  let matchedVisible = false;
  for (const {links} of view.groups) {
    for (const link of links) {
      const active = Boolean(view.hoveredKey) && link.key === view.hoveredKey && link.node.dataset.visible === 'true';
      if (active) {
        matchedVisible = true;
        link.node.dataset.hovered = 'true';
        link.paths[0].dataset.hovered = 'true';
      } else {
        delete link.node.dataset.hovered;
        delete link.paths[0].dataset.hovered;
      }
    }
  }
  if (!matchedVisible) view.hoveredKey = null;
}

function applyPhase(link, phase, now) {
  if (link.applied === phase) return;
  const elapsed = phase ? Math.max(0, now - phase.since) : 0;
  const delay = phase?.mode === 'forward' ? elapsed % FORWARD_MS : elapsed;
  for (const node of [...link.flowPaths, link.arrival]) node.style.setProperty('animation-delay', `${-delay}ms`);
  link.node.dataset.flow = phase?.mode || 'idle';
  // The color describes the sender, not the currently selected UI theme or
  // the agent whose task status happens to be working.
  const sender = phase?.mode === 'return' ? link.child : phase?.mode === 'forward' ? link.parent : null;
  if (sender?.dataset.provider) link.node.dataset.provider = sender.dataset.provider;
  else delete link.node.dataset.provider;
  link.applied = phase;
}

function sync(view) {
  layout(view);
  applyHover(view);
  const now = view.windowRef.performance.now();
  let expiry = null;
  for (const {links} of view.groups) for (const link of links) {
    let phase = view.phases.get(link.key);
    if (!currentRelation(view.state, link)) phase = null;
    else if (phase?.mode === 'return' && now - phase.since < RETURN_MS
      && !link.parent.classList.contains('fold-hidden') && !link.child.classList.contains('fold-hidden')) {
      // Report publication is a business event. It can outlive the terminal
      // that wrote it, and is not cancelled by an unrelated native state.
      const end = phase.since + RETURN_MS;
      expiry = expiry === null ? end : Math.min(expiry, end);
    } else {
      const token = liveRuntime(view.state, link);
      const terminal = token && view.state.terminals.get(token);
      if (terminal && view.agentController.classifyAgent(link.child.dataset.id) === 'working') {
        if (phase?.mode !== 'forward' || phase.terminal !== terminal) phase = {mode: 'forward', since: now, terminal};
      } else phase = null;
    }
    if (phase) view.phases.set(link.key, phase);
    else view.phases.delete(link.key);
    applyPhase(link, phase, now);
  }
  if (view.expiry !== expiry) {
    view.windowRef.clearTimeout(view.timer);
    view.timer = null;
    view.expiry = expiry;
    if (expiry !== null) view.timer = view.windowRef.setTimeout(() => {
      view.timer = null;
      view.expiry = null;
      if (lists.get(view.listRoot) === view) sync(view);
    }, Math.max(0, Math.ceil(expiry - now)));
  }
}

export function updateReviewConnections(listRoot) {
  const view = lists.get(listRoot);
  if (view) sync(view);
}

// A new report ID is a durable publication receipt, not an agents:update
// snapshot or a generic feedback/file-delivery invalidation. Consume it once
// even when its relation is filtered out; later history renders cannot replay it.
export function playReviewReturn(listRoot, event) {
  if (event?.kind !== 'review_report' || typeof event.reviewId !== 'string' || !event.reviewId
    || typeof event.reportId !== 'string' || !event.reportId) return false;
  let seen = seenDeliveries.get(listRoot);
  if (!seen) seenDeliveries.set(listRoot, seen = new Set());
  const receipt = `${event.reviewId}\0${event.reportId}`;
  if (seen.has(receipt)) return false;
  seen.add(receipt);
  const view = lists.get(listRoot);
  if (!view) return true;
  layout(view);
  const now = view.windowRef.performance.now();
  let changed = false;
  for (const {links} of view.groups) for (const link of links) {
    if (link.key !== event.reviewId || !currentRelation(view.state, link) || link.node.dataset.visible !== 'true') continue;
    const phase = view.phases.get(link.key);
    if (phase?.mode === 'return' && now - phase.since < RETURN_MS) continue;
    view.phases.set(link.key, {mode: 'return', since: now});
    changed = true;
  }
  if (changed) sync(view);
  return true;
}

function detachReviewConnections(listRoot) {
  const view = lists.get(listRoot);
  if (!view) return;
  lists.delete(listRoot);
  for (const cleanup of view.cleanups) cleanup();
  view.cleanups.length = 0;
  view.observer?.disconnect();
  view.windowRef.clearTimeout(view.timer);
  for (const {overlay} of view.groups) overlay.remove();
}

export function disposeReviewConnections(listRoot) {
  detachReviewConnections(listRoot);
  seenDeliveries.delete(listRoot);
}
