const DEFAULT_INSTRUCTION = '按文件中的要求执行，并在当前会话说明结果。';

export function createFileInstructionController({backend, documentRef, el, workspaceRoot, setStatus, onFocusTarget, writeClipboard, setIntervalFn = setInterval, clearIntervalFn = clearInterval}) {
  let overlay, dialog, pathNode, instruction, preview, message, history, send, choose, closeButton, dismissButton, readyNote;
  let title, instructionField, continuationText, continuationField;
  let target = null, file = null, activeTaskID = '', busy = false, attempted = false, generation = 0, historyRequest = 0, timer = null, previousFocus;
  let continuation = null;
  const button = (text, cls, action) => {const node = el('button', cls, text);node.type = 'button';node.addEventListener('click', action);return node;};
  const manualContinuation = () => continuation && target?.provider === 'claude';
  function ensure() {
    if (overlay) return;
    overlay = el('div', 'review-overlay');overlay.id = 'file-instruction-overlay';overlay.hidden = true;
    dialog = el('section', 'review-dialog');dialog.setAttribute('role', 'dialog');dialog.setAttribute('aria-modal', 'true');dialog.setAttribute('aria-labelledby', 'file-instruction-title');
    const header = el('div', 'review-header');title = el('h2', '', '发送文件指令');title.id = 'file-instruction-title';
    closeButton = button('×', 'review-close', () => close());closeButton.setAttribute('aria-label', '关闭文件指令');header.append(title, closeButton);
    const targetNode = el('p', 'review-parent');targetNode.id = 'file-instruction-target';
    const fileRow = el('div', 'review-save-row');choose = button('选择本地文本文件', 'review-secondary', chooseFile);choose.id = 'file-instruction-choose';
    pathNode = el('p', 'review-note file-instruction-path', '尚未选择文件');pathNode.id = 'file-instruction-path';fileRow.append(choose);
    instructionField = el('label', 'review-field');instruction = el('input', 'review-requirement');instruction.type = 'text';instruction.maxLength = 1024;instruction.id = 'file-instruction-requirement';
    instruction.addEventListener('input', update);instructionField.append(el('span', 'review-field-label', '操作要求'), instruction);
    continuationField = el('label', 'review-field review-continuation-field');continuationField.hidden = true;
    continuationText = el('textarea', 'review-requirement');continuationText.rows = 6;continuationText.readOnly = true;
    continuationField.append(el('span', 'review-field-label', '本轮复审材料'), continuationText);
    preview = el('p', 'review-note file-instruction-path');preview.id = 'file-instruction-preview';
    readyNote = el('p', 'review-note', '请确认 AG 当前为普通输入区、输入框为空且没有打开菜单。');
    message = el('p', 'review-note');message.id = 'file-instruction-message';message.setAttribute('role', 'status');
    history = el('div', 'review-feedback-history');history.setAttribute('aria-label', '文件指令投递记录');
    const footer = el('div', 'review-footer');dismissButton = button('关闭', 'review-secondary', () => close(true));dismissButton.id = 'file-instruction-close';
    send = button('发送指令', 'review-primary', submit);send.id = 'file-instruction-send';footer.append(dismissButton, send);
    dialog.append(header, targetNode, fileRow, pathNode, instructionField, continuationField, preview, readyNote, message, history, footer);overlay.appendChild(dialog);documentRef.body.appendChild(overlay);
    overlay.addEventListener('click', event => {if (event.target === overlay) close();});
    overlay.addEventListener('keydown', event => {
      if (event.key === 'Escape') {event.preventDefault();event.stopPropagation();close();}
      if (event.key === 'Tab') {const nodes = [...dialog.querySelectorAll('button, input, textarea')].filter(node => !node.hidden && !node.disabled), first = nodes[0], last = nodes.at(-1);
        if (event.shiftKey && documentRef.activeElement === first) {event.preventDefault();last?.focus();}
        else if (!event.shiftKey && documentRef.activeElement === last) {event.preventDefault();first?.focus();}}
    });
  }
  function update() {
    if (!overlay) return;
    const ag = target?.provider === 'antigravity';
    const locked = Boolean(continuation);
    const manual = manualContinuation();
    send.disabled = busy || attempted || (manual ? !continuation.body : !file || !instruction.value.trim());
    send.hidden = attempted && !busy;
    send.textContent = manual ? '复制复审材料' : busy ? '正在发送…'
      : ag ? '输入区已就绪，发送' : locked ? '确认发送' : '发送指令';
    choose.hidden = instructionField.hidden = locked;
    choose.disabled = instruction.disabled = busy || attempted || locked;
    continuationField.hidden = continuationText.hidden = !locked;
    history.hidden = Boolean(manual);
    dismissButton.textContent = locked && !attempted ? '返回' : '关闭';
    closeButton.disabled = dismissButton.disabled = busy;readyNote.hidden = !ag || attempted && !busy;
    preview.textContent = !file || manual ? '' : locked ? instruction.value.trim()
      : `请读取「${file.path}」，${instruction.value.trim()}`;
  }
  async function loadHistory() {
    if (!target || busy || manualContinuation()) return;
    const selected = target, request = ++historyRequest, current = generation;
    try {
      const items = await backend.ListFileInstructions(selected.id);
      if (target !== selected || current !== generation || request !== historyRequest || overlay.hidden) return;
      const visibleItems = continuation ? items.filter(item => item.reviewId === continuation.reviewId) : items;
      const latest = visibleItems.find(item => item.id === activeTaskID);
      if (attempted && latest && ['accepted','submitted','unknown','canceled'].includes(latest.stage)) message.textContent = latest.message || '';
      history.innerHTML = '';
      const labels = {prepared:'待确认', dispatching:'发送中', submitted:'接收待核验', accepted:'已接收', unknown:'结果未知', canceled:'未发送'};
      for (const item of visibleItems.slice(-8).reverse()) {const row = el('div', 'review-feedback-record');row.dataset.taskId = item.id;row.append(el('strong', '', labels[item.stage] || item.stage), el('span', '', item.message || ''));row.title = item.path;history.appendChild(row);}
    } catch (error) {
      if (target === selected && current === generation && request === historyRequest && (!continuation || !message.textContent)) {
        message.textContent = '读取投递记录失败：' + error;
      }
    }
  }
  async function chooseFile() {
    if (busy || attempted || continuation) return;
    const selected = target, current = generation;busy = true;update();
    try {const result = await backend.ChooseInstructionFile();if (target === selected && current === generation && result?.path) {file = result;pathNode.textContent = file.path;pathNode.title = file.path;message.textContent = '';}}
    catch (error) {if (target === selected && current === generation) message.textContent = '选择文件失败：' + error;}
    finally {if (target === selected && current === generation) {busy = false;update();}}
  }
  async function submit() {
    if (send.disabled || busy || attempted || !target) return;
    if (manualContinuation()) {
      const current = generation;
      busy = true;update();
      try {
        const copied = await writeClipboard(continuation.body);
        if (copied === false) throw Error('复制失败');
        if (current === generation) message.textContent = '已复制复审材料，请在该 Claude 审核会话中粘贴并提交。';
      } catch {
        if (current === generation) {
          continuationText.focus();continuationText.select?.();
          message.textContent = '已选中本轮复审材料，可按 Ctrl+C 复制。';
        }
      } finally {
        if (current === generation) {busy = false;update();}
      }
      return;
    }
    if (!file) return;
    const selected = target, current = generation;busy = true;attempted = true;++historyRequest;update();
    activeTaskID = '';
    try {
      const request = {target:selected.id, path:file.path, instruction:instruction.value.trim(), expectedHash:file.hash || ''};
      if (continuation) request.reviewId = continuation.reviewId;
      const prepared = await backend.PrepareFileInstruction(request);
      if (target !== selected || current !== generation) return;
      activeTaskID = prepared.id;
      const result = await backend.SendFileInstruction(prepared.id, selected.provider === 'antigravity');
      if (target !== selected || current !== generation) return;
      if (continuation && result.stage === 'canceled') attempted = false;
      message.textContent = result.message || '发送状态已保存';setStatus?.(message.textContent, result.stage === 'accepted' ? 'ok' : 'warn');
    } catch (error) {
      if (target === selected && current === generation) {
        if (continuation && !activeTaskID) {
          attempted = false;
          message.textContent = '无法准备复审投递：' + error;
        } else message.textContent = '发送未确认：' + error + '；请先核对目标会话和投递记录。';
      }
    }
    finally {if (target === selected && current === generation) {busy = false;update();await loadHistory();}}
  }
  async function open(session, preset = {}) {
    ensure();generation++;target = {...session};file = preset.file || null;continuation = preset.continuation || null;activeTaskID = '';busy = false;attempted = false;instruction.value = preset.instruction || DEFAULT_INSTRUCTION;pathNode.textContent = file?.path || '尚未选择文件';pathNode.title = file?.path || '';history.innerHTML = '';
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
    title.textContent = !continuation ? '发送文件指令' : manualContinuation() ? '复审材料' : '确认继续审核';
    continuationText.value = continuation?.body || '';
    message.textContent = preset.message || (manualContinuation() ? '复制本轮材料，在该 Claude 审核会话中粘贴并提交。' : '');
    previousFocus = documentRef.activeElement;onFocusTarget?.(session.id, session.runtimeToken);overlay.querySelector('#file-instruction-target').textContent = '目标会话 · ' + session.name;
    overlay.hidden = false;if (workspaceRoot) workspaceRoot.inert = true;update();
    if (continuation) dismissButton.focus();else choose.focus();
    if (manualContinuation()) return;
    const opened = target, current = generation;
    await loadHistory();if (overlay.hidden || target !== opened || generation !== current) return;timer = setIntervalFn(loadHistory, 1500);
  }
  function close(back = false) {
    if (busy) return;
    generation++;target = null;
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
    if (overlay) overlay.hidden = true;
    if (workspaceRoot) workspaceRoot.inert = false;
    const onDismiss = continuation?.onDismiss;
    continuation = null;
    if (onDismiss) onDismiss(back && !attempted);else previousFocus?.focus?.();
  }
  function stop() {busy = false;continuation = null;close();}
  return {open, close, stop, refreshStatus:loadHistory};
}
