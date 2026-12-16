import { attachModalBehavior } from './modal.js';

const MAX_RECENT_COMMANDS = 32;
const PAGE_JUMP_SIZE = 6;

function normalizeText(value) {
  return String(value || '').trim().toLocaleLowerCase();
}

function subsequenceScore(haystack, needle) {
  if (!haystack || !needle || needle.length > haystack.length) return 0;
  let hi = 0;
  let firstMatch = -1;
  let prevMatch = -1;
  let contiguous = 0;
  for (let ni = 0; ni < needle.length; ni++) {
    const idx = haystack.indexOf(needle[ni], hi);
    if (idx === -1) return 0;
    if (firstMatch === -1) firstMatch = idx;
    if (idx === prevMatch + 1) contiguous++;
    prevMatch = idx;
    hi = idx + 1;
  }
  const span = prevMatch - firstMatch + 1;
  const compactness = Math.round((needle.length / span) * 8);
  const contiguity = Math.min(6, contiguous);
  return 16 + compactness + contiguity;
}

function scoreToken(entry, token) {
  let best = 0;
  if (entry.title === token) return 120;
  if (entry.title.startsWith(token)) best = Math.max(best, 96);
  else {
    const idx = entry.title.indexOf(token);
    if (idx !== -1) best = Math.max(best, 76 - Math.min(14, idx));
  }

  if (entry.english) {
    if (entry.english === token) best = Math.max(best, 84);
    else if (entry.english.startsWith(token)) best = Math.max(best, 72);
    else {
      const idx = entry.english.indexOf(token);
      if (idx !== -1) best = Math.max(best, 60 - Math.min(10, idx));
    }
  }

  for (const kw of entry.keywords) {
    if (kw === token) best = Math.max(best, 70);
    else if (kw.startsWith(token)) best = Math.max(best, 60);
    else if (kw.includes(token)) best = Math.max(best, 48);
  }

  if (entry.group && entry.group.includes(token)) best = Math.max(best, 34);
  if (entry.detail && entry.detail.includes(token)) best = Math.max(best, 32);
  if (entry.id && entry.id.includes(token)) best = Math.max(best, 28);

  if (best === 0) {
    const titleSub = subsequenceScore(entry.title, token);
    if (titleSub) best = Math.max(best, titleSub);
    const englishSub = subsequenceScore(entry.english, token);
    if (englishSub) best = Math.max(best, englishSub);
    for (const kw of entry.keywords) {
      const kwSub = subsequenceScore(kw, token);
      if (kwSub) best = Math.max(best, kwSub - 2);
    }
  }
  return best;
}

export function matchCommands(commands, query = '', recentIds = []) {
  const valid = (Array.isArray(commands) ? commands : []).filter((cmd) => cmd && cmd.id && cmd.title);
  const recentRank = new Map();
  if (Array.isArray(recentIds)) {
    recentIds.forEach((id, index) => {
      if (id && !recentRank.has(id)) recentRank.set(id, index);
    });
  }

  const tokens = normalizeText(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) {
    return valid
      .map((cmd, index) => ({
        cmd,
        index,
        recent: recentRank.has(cmd.id) ? recentRank.get(cmd.id) : Number.POSITIVE_INFINITY,
      }))
      .sort((a, b) => (a.recent - b.recent) || (a.index - b.index))
      .map((item) => item.cmd);
  }

  const scored = [];
  valid.forEach((cmd, index) => {
    const entry = {
      id: normalizeText(cmd.id),
      title: normalizeText(cmd.title),
      english: normalizeText(cmd.english),
      group: normalizeText(cmd.group),
      detail: normalizeText(cmd.detail),
      keywords: (Array.isArray(cmd.keywords) ? cmd.keywords : []).map(normalizeText).filter(Boolean),
    };
    let total = 0;
    for (const token of tokens) {
      const tokenScore = scoreToken(entry, token);
      if (tokenScore <= 0) return;
      total += tokenScore;
    }
    const recent = recentRank.has(cmd.id) ? recentRank.get(cmd.id) : Number.POSITIVE_INFINITY;
    const recentBoost = Number.isFinite(recent) ? Math.max(1, 8 - recent) : 0;
    scored.push({ cmd, index, score: total + recentBoost, recent });
  });

  scored.sort((a, b) => (b.score - a.score) || (a.recent - b.recent) || (a.index - b.index));
  return scored.map((item) => item.cmd);
}

export function createCommandPalette({
  documentRef = typeof document === 'undefined' ? null : document,
  el,
  workspaceRoot = null,
  getCommands = () => [],
  setStatus = null,
} = {}) {
  let overlay = null;
  let dialog = null;
  let input = null;
  let countNode = null;
  let listNode = null;
  let modal = null;
  let allCommands = [];
  let filtered = [];
  let rowNodes = [];
  let selectedIndex = 0;
  let recentIds = [];

  function recordRecent(id) {
    if (!id) return;
    recentIds = [id, ...recentIds.filter((item) => item !== id)].slice(0, MAX_RECENT_COMMANDS);
  }

  function optionId(index) {
    return 'command-palette-opt-' + index;
  }

  function updateSelectionVisual({ scroll = false } = {}) {
    rowNodes.forEach((row, index) => {
      const active = index === selectedIndex;
      row.classList?.toggle?.('is-selected', active);
      row.setAttribute?.('aria-selected', String(active));
      if (active && scroll) row.scrollIntoView?.({ block: 'nearest' });
    });
    if (input) {
      if (filtered.length && rowNodes[selectedIndex]) {
        input.setAttribute?.('aria-activedescendant', optionId(selectedIndex));
      } else {
        input.removeAttribute?.('aria-activedescendant');
      }
    }
  }

  function setSelected(nextIndex, { scroll = true } = {}) {
    if (!filtered.length) {
      selectedIndex = 0;
      updateSelectionVisual();
      return;
    }
    const len = filtered.length;
    selectedIndex = ((nextIndex % len) + len) % len;
    updateSelectionVisual({ scroll });
  }

  function execute(command) {
    if (!command || typeof command.run !== 'function') return;
    recordRecent(command.id);
    close({ restoreFocus: command.restoreFocus !== false });
    try {
      const result = command.run();
      if (result && typeof result.catch === 'function') {
        result.catch((error) => {
          setStatus?.('执行命令失败: ' + ((error && error.message) || error), 'warn');
        });
      }
    } catch (error) {
      setStatus?.('执行命令失败: ' + ((error && error.message) || error), 'warn');
    }
  }

  function renderList() {
    if (!listNode) return;
    const query = input?.value || '';
    filtered = matchCommands(allCommands, query, recentIds);
    selectedIndex = 0;
    rowNodes = [];
    listNode.innerHTML = '';

    if (countNode) {
      const hasQuery = Boolean(query.trim());
      countNode.textContent = hasQuery
        ? `${filtered.length} / ${allCommands.length}`
        : `${allCommands.length} 条命令`;
    }

    if (!filtered.length) {
      const empty = el('div', 'command-palette-empty', allCommands.length ? '没有匹配的命令' : '当前没有可用命令');
      listNode.appendChild(empty);
      updateSelectionVisual();
      return;
    }

    filtered.forEach((cmd, index) => {
      const row = el('button', 'command-palette-item' + (cmd.danger ? ' is-danger' : ''));
      row.type = 'button';
      row.id = optionId(index);
      row.tabIndex = -1;
      row.dataset.commandId = cmd.id;
      row.setAttribute?.('role', 'option');
      row.setAttribute?.('aria-selected', String(index === selectedIndex));

      const main = el('span', 'command-palette-item-main');
      const head = el('span', 'command-palette-item-head');
      if (cmd.group) head.appendChild(el('span', 'command-palette-group', cmd.group));
      head.appendChild(el('span', 'command-palette-title', cmd.title));
      if (cmd.english) head.appendChild(el('span', 'command-palette-english', cmd.english));
      main.appendChild(head);
      if (cmd.detail) {
        const detail = el('span', 'command-palette-detail', cmd.detail);
        detail.title = cmd.detail;
        main.appendChild(detail);
      }
      row.appendChild(main);

      if (cmd.shortcut) {
        row.appendChild(el('kbd', 'command-palette-shortcut', cmd.shortcut));
      }

      row.addEventListener?.('mouseenter', () => {
        if (selectedIndex !== index) setSelected(index, { scroll: false });
      });
      row.addEventListener?.('mousedown', (event) => {
        event?.preventDefault?.();
      });
      row.addEventListener?.('click', (event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        execute(cmd);
      });

      rowNodes.push(row);
      listNode.appendChild(row);
    });

    updateSelectionVisual({ scroll: false });
  }

  function onInputKeydown(event) {
    if (!isOpen()) return;
    if (event?.isComposing || event?.keyCode === 229) return;
    const key = String(event?.key || '');
    const lower = key.toLowerCase();
    const ctrlOnly = Boolean(event?.ctrlKey && !event?.altKey && !event?.metaKey && !event?.shiftKey);

    if (ctrlOnly && lower === 'g') {
      event.preventDefault?.();
      event.stopPropagation?.();
      close();
      return;
    }

    if (key === 'ArrowDown' || (ctrlOnly && lower === 'n')) {
      event.preventDefault?.();
      event.stopPropagation?.();
      setSelected(selectedIndex + 1, { scroll: true });
      return;
    }

    if (key === 'ArrowUp' || (ctrlOnly && lower === 'p')) {
      event.preventDefault?.();
      event.stopPropagation?.();
      setSelected(selectedIndex - 1, { scroll: true });
      return;
    }

    if (key === 'PageDown' && filtered.length) {
      event.preventDefault?.();
      event.stopPropagation?.();
      setSelected(Math.min(filtered.length - 1, selectedIndex + PAGE_JUMP_SIZE), { scroll: true });
      return;
    }

    if (key === 'PageUp' && filtered.length) {
      event.preventDefault?.();
      event.stopPropagation?.();
      setSelected(Math.max(0, selectedIndex - PAGE_JUMP_SIZE), { scroll: true });
      return;
    }

    if ((key === 'Home' || key === 'End') && !input?.value && filtered.length) {
      event.preventDefault?.();
      event.stopPropagation?.();
      setSelected(key === 'Home' ? 0 : filtered.length - 1, { scroll: true });
      return;
    }

    if (key === 'Enter') {
      event.preventDefault?.();
      event.stopPropagation?.();
      const target = filtered[selectedIndex];
      if (target) execute(target);
    }
  }

  function ensureView() {
    if (overlay || !documentRef?.body || typeof el !== 'function') return;
    overlay = el('div', 'command-palette-overlay');
    overlay.id = 'command-palette-overlay';
    overlay.hidden = true;

    dialog = el('section', 'command-palette-dialog');
    dialog.id = 'command-palette-dialog';
    dialog.setAttribute?.('role', 'dialog');
    dialog.setAttribute?.('aria-modal', 'true');
    dialog.setAttribute?.('aria-label', '命令面板');

    const header = el('div', 'command-palette-header');
    const promptBadge = el('span', 'command-palette-prompt', 'M-x');
    promptBadge.setAttribute?.('aria-hidden', 'true');

    input = el('input', 'command-palette-input');
    input.id = 'command-palette-input';
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = '输入命令名称或关键词…';
    input.setAttribute?.('role', 'combobox');
    input.setAttribute?.('aria-label', '搜索命令');
    input.setAttribute?.('aria-expanded', 'true');
    input.setAttribute?.('aria-autocomplete', 'list');
    input.setAttribute?.('aria-controls', 'command-palette-list');
    input.addEventListener?.('input', renderList);
    input.addEventListener?.('keydown', onInputKeydown);

    countNode = el('span', 'command-palette-count');
    countNode.setAttribute?.('aria-hidden', 'true');
    header.append(promptBadge, input, countNode);

    listNode = el('div', 'command-palette-list');
    listNode.id = 'command-palette-list';
    listNode.setAttribute?.('role', 'listbox');
    listNode.setAttribute?.('aria-label', '可用命令');

    const footer = el('div', 'command-palette-footer');
    footer.setAttribute?.('aria-hidden', 'true');
    footer.append(
      el('span', 'command-palette-hint', '↑↓ / Ctrl+N/P 选择'),
      el('span', 'command-palette-hint', 'Enter 执行'),
      el('span', 'command-palette-hint', 'Esc / Ctrl+G 关闭'),
    );

    dialog.append(header, listNode, footer);
    overlay.appendChild(dialog);
    documentRef.body.appendChild(overlay);

    modal = attachModalBehavior({
      overlay,
      dialog,
      documentRef,
      workspaceRoot,
      focusableSelector: 'input',
      onRequestClose: () => close(),
    });
  }

  function isOpen() {
    return Boolean(modal?.isOpen?.());
  }

  function open() {
    ensureView();
    if (!modal || !input) return false;
    try {
      const list = getCommands();
      allCommands = Array.isArray(list) ? list.filter((cmd) => cmd && cmd.id && cmd.title) : [];
    } catch (error) {
      allCommands = [];
      setStatus?.('加载命令列表失败: ' + ((error && error.message) || error), 'warn');
    }
    input.value = '';
    selectedIndex = 0;
    renderList();
    modal.open(input);
    input.select?.();
    return true;
  }

  function close(options) {
    if (!modal) return;
    modal.close(options);
  }

  function toggle() {
    if (isOpen()) {
      close();
      return false;
    }
    return open();
  }

  function stop() {
    if (modal) {
      modal.destroy();
      modal = null;
    }
    if (input) {
      input.removeEventListener?.('input', renderList);
      input.removeEventListener?.('keydown', onInputKeydown);
    }
    overlay?.remove?.();
    overlay = null;
    dialog = null;
    input = null;
    countNode = null;
    listNode = null;
    allCommands = [];
    filtered = [];
    rowNodes = [];
    selectedIndex = 0;
  }

  return {
    open,
    close,
    toggle,
    isOpen,
    stop,
  };
}
