const MIME = 'application/x-theone-session-reference';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;
const HAS_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const SUPPORTED_PROVIDERS = new Set(['claude', 'codex', 'antigravity']);
const PROVIDER_LABELS = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
let dragging = null;

export function isDraggableReferenceProvider(provider) {
  return SUPPORTED_PROVIDERS.has(provider || 'claude');
}

function isValidReferenceKey(provider, key) {
  if (typeof key !== 'string' || !key) return false;
  if (provider === 'claude') return UUID_RE.test(key);
  if (provider === 'codex' || provider === 'antigravity') {
    const prefix = provider + ':';
    return key.startsWith(prefix) && UUID_RE.test(key.slice(prefix.length));
  }
  return false;
}

export function beginReferenceDrag(session, event) {
  dragging = null;
  const provider = session?.provider || 'claude';
  if (!session || session.temporary || session.reviewContext || session.deletionPending
    || !isDraggableReferenceProvider(provider) || !isValidReferenceKey(provider, session.id)
    || !event?.dataTransfer) {
    event?.preventDefault?.();
    return;
  }
  dragging = {
    id: session.id,
    provider,
    dir: String(session.dir || ''),
    name: String(session.name || ''),
  };
  event.stopPropagation?.();
  event.dataTransfer.effectAllowed = 'copy';
  event.dataTransfer.setData(MIME, session.id);
}

export function peekReferenceDrag() { return dragging; }
export function endReferenceDrag() { dragging = null; }
export function takeReferenceDrag(event) {
  const selected = dragging;
  dragging = null;
  return selected && event?.dataTransfer?.getData(MIME) === selected.id ? selected : null;
}

function cleanInlineText(raw, maxLen) {
  const cleaned = String(raw || '')
    .replace(CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > maxLen ? chars.slice(0, maxLen).join('') + '…' : cleaned;
}

export function referenceText(ref) {
  const sessionId = String(ref?.sessionId || '');
  if (!SAFE_SESSION_ID_RE.test(sessionId)) throw new Error('无效会话 ID');
  const rawPath = String(ref?.path || '');
  if (!rawPath || HAS_CONTROL_RE.test(rawPath) || !/\.md$/i.test(rawPath)) {
    throw new Error('无效引用快照路径');
  }
  const agent = cleanInlineText(ref?.agentName || PROVIDER_LABELS[ref?.provider] || 'Agent', 24)
    .replace(/[\[\]]/g, '');
  const title = cleanInlineText(ref?.name || sessionId.slice(0, 8), 36)
    .replace(/[「」\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || sessionId.slice(0, 8);
  return `[引用 ${agent}「${title}」(${sessionId}) → ${rawPath}] `;
}
