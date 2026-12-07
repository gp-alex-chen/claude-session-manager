const DEFAULT_INSTRUCTION = '请读取这份审核报告，并在当前会话反馈核对结果。';

export function createReviewFeedbackController({backend, documentRef, el, setStatus, workspaceRoot, onOpenParent, onFocusParent, onFileFeedback, setIntervalFn = setInterval, clearIntervalFn = clearInterval}) {
  let overlay, dialog, body, reportPreview, meta, reportLocation, message, history, send, closeButton, refreshButton, parentButton;
  let target = null, view = null, generation = 0, busy = false, loading = null, timer = null, previousFocus;

  function button(text, cls, action) {
    const node = el('button', cls, text);node.type = 'button';node.addEventListener('click', action);return node;
  }
  function field(text, input) { const label = el('label', 'review-field');label.append(el('span', 'review-field-label', text), input);return label; }
  function ensure() {
    if (overlay) return;
    overlay = el('div', 'review-overlay');overlay.id = 'review-feedback-overlay';overlay.hidden = true;
    dialog = el('section', 'review-dialog review-feedback-dialog');dialog.setAttribute('role', 'dialog');dialog.setAttribute('aria-modal', 'true');dialog.setAttribute('aria-labelledby', 'review-feedback-title');
    const header = el('div', 'review-header'), title = el('h2', '', '审核结果与反馈');title.id = 'review-feedback-title';
    closeButton = button('×', 'review-close', close);closeButton.setAttribute('aria-label', '关闭审核结果');header.append(title, closeButton);
    meta = el('p', 'review-parent');
    reportLocation = el('p', 'review-note file-instruction-path');reportLocation.id = 'review-report-location';
    const actions = el('div', 'review-save-row');
    refreshButton = button('读取最新报告', 'review-secondary', () => load(true));
    refreshButton.id = 'review-feedback-refresh';
    parentButton = button('打开原会话', 'review-secondary', openParent);
    parentButton.id = 'review-feedback-parent';
    actions.append(refreshButton, parentButton);
    const details = el('details', 'review-report-details');details.appendChild(el('summary', '', '查看原始审核报告'));
    reportPreview = el('pre', 'review-report-preview');reportPreview.id = 'review-report-preview';details.appendChild(reportPreview);
    body = el('textarea', 'review-requirement review-feedback-opinion');body.id = 'review-feedback-body';body.rows = 4;body.maxLength = 65536;
    body.placeholder = '留空时，只让原会话读取审核报告并反馈核对结果。可补充你的意见或特别要求。';body.addEventListener('input', update);
    message = el('p', 'review-note');message.setAttribute('role', 'status');
    history = el('div', 'review-feedback-history');history.setAttribute('aria-label', '反馈投递记录');
    const footer = el('div', 'review-footer');
    const cancel = button('关闭', 'review-secondary', close);send = button('确认发送给原会话', 'review-primary', queue);send.id = 'review-feedback-send';
    footer.append(cancel, send);
    dialog.append(header, meta, reportLocation, actions, details, field('待回传意见（可选）', body), message, history, footer);
    overlay.appendChild(dialog);documentRef.body.appendChild(overlay);
    overlay.addEventListener('click', event => {if(event.target === overlay) close();});
    overlay.addEventListener('keydown', event => {
      if(event.key === 'Escape') {event.preventDefault();event.stopPropagation();close();}
      if(event.key === 'Tab') {const nodes = [...dialog.querySelectorAll('button, textarea, summary')].filter(node => !node.hidden && !node.disabled), first = nodes[0], last = nodes.at(-1);
        if(event.shiftKey && documentRef.activeElement === first) {event.preventDefault();last?.focus();}
        else if(!event.shiftKey && documentRef.activeElement === last) {event.preventDefault();first?.focus();}}
    });
  }
  function update() {
    if (!overlay) return;
    const readingReport = loading === 'report';
    send.disabled = busy || readingReport || !view?.report;
    send.textContent = busy ? '正在准备…' : view?.canSendFile && onFileFeedback ? body.value.trim() ? '回传报告与意见…' : '回传审核报告…' : view?.canAutoSend ? '确认发送给原会话' : '保存反馈（待发送）';
    closeButton.disabled = busy;refreshButton.disabled = busy || readingReport;parentButton.disabled = busy || !view;
    body.disabled = busy || readingReport;
  }
  function renderHistory() {
    history.innerHTML = '';
    const labels = {queued:'旧队列待发送', prepared:'待确认', submitted:'接收待核验', dispatching:'发送中', accepted:'已接收', unknown:'结果未知', canceled:'已取消'};
    const legacyPending = (view?.feedback || []).filter(item => ['queued','dispatching','unknown'].includes(item.stage));
    const recent = [...(view?.feedback || []).filter(item => !legacyPending.includes(item)), ...(view?.fileTasks || [])].slice(-8).reverse();
    for (const item of [...legacyPending, ...recent]) {
      const row = el('div', 'review-feedback-record');row.dataset.feedbackId = item.id;
      row.append(el('strong', '', labels[item.stage] || item.stage), el('span', '', item.message || ''));
      if(item.stage === 'queued') row.appendChild(button('取消发送', 'review-secondary', async () => {
        if(busy) return;busy = true;update();
        try {await backend.CancelReviewFeedback(item.id);await load(false, true);} catch(error) {message.textContent = '取消失败：' + error;}
        finally {busy = false;update();}
      }));
      history.appendChild(row);
    }
  }
  async function load(capture = false, keepBody = false) {
    if(!target || (busy && !keepBody)) return;
    const selected = target, request = ++generation;
    loading = keepBody ? 'status' : 'report';update();
    try {
      const capturedReport = capture ? await backend.CaptureReviewReport(selected.reviewId) : null;
      let result = await backend.GetReviewFeedbackView(selected.reviewId);
      if(request !== generation || target !== selected || overlay.hidden) return;
      if(!result?.review || !Array.isArray(result.feedback)) throw Error('审核结果格式无效');
      const updateMessage = !keepBody || !view || (!view.report && result.report);
      const pinnedReport = keepBody ? view?.report : null;
      view = capturedReport || pinnedReport ? {...result, report:capturedReport || pinnedReport} : result;
      reportPreview.textContent = view.report?.body || '尚无已保存的审核报告。';
      meta.textContent = '原会话 · ' + result.review.parentName + (view.report ? ' · 报告 ' + view.report.hash.slice(0,8) : ' · 暂无报告');
      meta.title = result.reportPath || result.review.dir;
      reportLocation.textContent = result.reportPath ? '原始报告位置：' + result.reportPath : '';
      if (updateMessage) {
        message.textContent = result.canSendFile ? '留空只回传审核报告；填写后会附上补充意见。最终确认后发送到已打开的原会话。' : result.capabilityNote || '';
      }
      renderHistory();
      if(!result.report && !capture && !keepBody) {
        try {if(request === generation && target === selected) {loading = null;return load(true);}}
        catch(error) {if(request === generation) message.textContent = '尚无已保存的报告。可在审核结束后点击“读取最新报告”。';}
      }
    } catch(error) {
      if(request === generation && !overlay.hidden && (!keepBody || !view)) message.textContent = '读取失败：' + error;
    }
    finally {if(request === generation) {loading = null;update();}}
  }
  async function queue() {
    if(send.disabled || busy || !view?.report) return;
    const selected = target, reviewed = view, reportID = reviewed.report.id;
    busy = true;update();
    try {
      if (reviewed.canSendFile && onFileFeedback) {
        const hasOpinions = Boolean(body.value.trim());
        const file = await backend.SaveReviewFeedbackFile({reviewId:selected.reviewId,reportId:reportID,body:body.value,instruction:''});
        if (target !== selected || overlay.hidden) return;
        const rec = reviewed.review;
        const session = {id:rec.parentId,name:rec.parentName,dir:rec.dir,provider:rec.parentId.startsWith('codex:')?'codex':'antigravity'};
        busy = false;close();
        const message = hasOpinions ? '补充意见已保存，尚未投递。' : '审核报告已准备，尚未投递。';
        setStatus(message + '文件：' + file.path, 'ok');
        try {await onFileFeedback({session,file,instruction:hasOpinions?'请按文件中的报告位置读取原始审核报告，结合用户补充意见，在当前会话反馈核对结果。':DEFAULT_INSTRUCTION,message});}
        catch (error) {setStatus('文件已准备于 ' + file.path + '，尚未投递；打开发送面板失败：' + error, 'warn');}
        return;
      }
      const result = await backend.QueueReviewFeedback({reviewId:selected.reviewId, reportId:reportID, body:reviewed.report.body, instruction:body.value.trim() || DEFAULT_INSTRUCTION});
      if(target !== selected || overlay.hidden) return;
      message.textContent = result.message || '反馈已保存';
      if(reviewed.canAutoSend && result.stage === 'queued') {
        const rec = reviewed.review;
        // Focus is presentation-only. Automatic native restoration belongs
        // exclusively to the backend's verified, one-shot dispatcher.
        onFocusParent?.(rec.parentId);
      }
      if(target !== selected || overlay.hidden) return;
      await load(false, true);
      const status = result.stage === 'accepted' ? '该反馈已被原会话接收，未重复发送' : result.stage === 'unknown' || result.stage === 'dispatching' ? '该反馈的接收结果待核验，不会自动重发' : view?.canAutoSend ? '反馈已保存并排队，原会话可接收时发送' : '反馈已保存；该 Agent 暂不支持可靠自动投递';
      setStatus(status, view?.canAutoSend && result.stage !== 'unknown' ? 'ok' : 'warn');
    } catch(error) {if(target === selected && !overlay.hidden) message.textContent = '反馈未确认发送：' + error;}
    finally {if(target === selected && !overlay.hidden) {busy = false;update();}}
  }
  async function openParent() {
    if(!view || busy) return;
    const rec = view.review;close();
    try {await onOpenParent?.({id:rec.parentId, name:rec.parentName, dir:rec.dir, provider:rec.parentId.startsWith('codex:')?'codex':rec.parentId.startsWith('antigravity:')?'antigravity':'claude'});}
    catch(error) {setStatus('打开原会话失败：' + error, 'warn');}
  }
  async function open(session) {
    ensure();if(busy || !session.reviewId) return;
    generation++;target = {...session};view = null;body.value = '';reportPreview.textContent = '';reportLocation.textContent = '';history.innerHTML = '';message.textContent = '正在读取审核结果…';
    if(reportPreview.parentElement) reportPreview.parentElement.open = false;
    previousFocus = documentRef.activeElement;overlay.hidden = false;if(workspaceRoot) workspaceRoot.inert = true;
    const selected = target;
    await load(false);if(overlay.hidden || target !== selected) return;body.focus();
    if(timer === null) timer = setIntervalFn(() => {if(!busy && !loading && target) return load(false,true);}, 2000);
  }
  function close() {
    if(busy || !overlay) return;
    generation++;overlay.hidden = true;target = null;loading = null;
    if(timer !== null) {clearIntervalFn(timer);timer = null;}
    if(workspaceRoot) workspaceRoot.inert = false;
    previousFocus?.focus?.();
  }
  function stop() {busy = false;close();}
  return {open, close, stop, refreshStatus:()=>load(false,true)};
}
