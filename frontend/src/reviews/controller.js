import {isLiveTerminal, resolveLiveSessionToken} from '../sessions/identity.js';
import {attachModalBehavior, createButton, createField} from '../ui/modal.js';
import { dirIdentity } from '../sessions/view.js';

const providerNames = {claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity'};
const continuationInstruction = '按文件中的本轮要求继续审核，并更新该审核会话的报告。';

export function reviewEfforts(provider) {
  return provider === 'codex' ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high', 'xhigh', 'max'];
}

export function createReviewController({
  state, backend, documentRef, el, setStatus, onStarted, onResumeReview, onContinueReview, onChange, workspaceRoot,
}) {
  let rules = [];
  let savedReviews = [];
  let savedDefaults = {};
  let lastReportTimes = new Map();
  let target = null;
  let editingID = '';
  let busy = false;
  let saving = false;
  let modelLoading = false;
  let modelGeneration = 0;
  let models = [];
  let pendingSelection = null;
  let userEditedConfig = false;
  let modelNote, modelRetry;
  let overlay, dialog, input, nameInput, ruleList, agent, model, effort, errorNode, startButton, saveButton, closeButton, cancelButton, parentLabel;
  let modal;
  let generation = 0;
  let loadGeneration = 0;
  let signature = '';
  let handoff, handoffNote, handoffRead, handoffFile;
  let handoffGeneration = 0;
  let mode = 'new';
  let newMode, reuseMode, reuseFields, reviewPicker, reuseNote, newConfig, reportNote;
  let choicesSignature = '';
  let dismissConfirmation = null;

  async function load() {
    if (typeof backend.LoadReviewState !== 'function') return;
    const request = ++loadGeneration;
    try {
      const doc = await backend.LoadReviewState();
      if (request !== loadGeneration) return;
      if (!Array.isArray(doc?.rules) || !Array.isArray(doc?.sessions)) throw new Error('审核数据格式无效');
      const nextSignature = JSON.stringify(doc);
      if (nextSignature === signature) {refreshReuse();return;}
      signature = nextSignature;
      rules = doc.rules;
      savedReviews = doc.sessions;
      savedDefaults = doc.defaults && typeof doc.defaults === 'object' ? {...doc.defaults} : {};
      // Runtime observations decorate the navigation copy, not the saved identities.
      state.reviewSessions = savedReviews.map(record => ({...record}));
      state.reviewDeletions = doc.deletions || [];
      lastReportTimes = new Map();
      for (const report of doc.reports || []) {
        if (report.createdAt > (lastReportTimes.get(report.reviewId) || '')) {
          lastReportTimes.set(report.reviewId, report.createdAt);
        }
      }
      renderRules();
      renderReviewOptions();
      syncOpenDefaults();
      refreshReuse();
      onChange?.();
    } catch (error) { if (request === loadGeneration) setStatus('读取审核记录失败: ' + error, 'warn'); }
  }

  const button = (text, className, action) => createButton(el, text, className, action);
  const field = (text, node) => createField(el, text, node);
  function ensureView() {
    if (overlay) return;
    overlay = el('div', 'review-overlay');
    overlay.id = 'review-overlay'; overlay.hidden = true;
    dialog = el('section', 'review-dialog');
    dialog.setAttribute('role', 'dialog');dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'review-title');
    const header = el('div', 'review-header');
    const title = el('h2', '', '发起审核');title.id = 'review-title';
    closeButton = button('×', 'review-close', close);closeButton.setAttribute('aria-label', '关闭审核面板');
    header.append(title, closeButton);
    parentLabel = el('p', 'review-parent');
    const modes = el('div', 'review-mode-options');
    modes.setAttribute('role', 'group');modes.setAttribute('aria-label', '审核会话');
    newMode = button('新建会话', 'review-mode-option', () => setMode('new'));newMode.id = 'review-mode-new';
    reuseMode = button('复用已有会话', 'review-mode-option', () => setMode('reuse'));reuseMode.id = 'review-mode-reuse';
    modes.append(newMode, reuseMode);
    const sessionOptions = el('div', 'review-session-options');
    sessionOptions.append(el('div', 'review-field-label', '审核会话'), modes);
    reuseFields = el('div', 'review-reuse-fields');reuseFields.hidden = true;
    reviewPicker = el('select');reviewPicker.id = 'review-existing-session';
    reviewPicker.addEventListener('change', () => {errorNode.textContent = '';updateButtons();});
    reuseNote = el('p', 'review-note');reuseNote.id = 'review-reuse-status';reuseNote.setAttribute('role', 'status');
    reuseFields.append(field('已有审核会话', reviewPicker), reuseNote);
    sessionOptions.appendChild(reuseFields);
    const handoffGroup = el('details', 'review-handoff');
    handoffGroup.appendChild(el('summary', '', '交付说明与文件（可选）'));
    handoff = el('textarea', 'review-requirement');handoff.id = 'review-handoff';handoff.rows = 3;handoff.maxLength = 8192;
    handoff.setAttribute('aria-label', '交给审核者的交付说明');
    handoff.placeholder = '自动附带最近回复，或添加交付文件。可补充本次成果、验证和已知限制。';
    const handoffActions = el('div', 'review-save-row');
    handoffRead = button('读取最近结果', 'review-handoff-read', () => readHandoff(false));
    handoffFile = button('添加交付文件', 'review-handoff-file', () => readHandoff(true));
    handoffNote = el('p', 'review-note');handoffNote.setAttribute('role', 'status');
    handoffActions.append(handoffRead, handoffFile);handoffGroup.append(handoff, handoffActions);
    input = el('textarea', 'review-requirement'); input.id = 'review-requirement';input.rows = 5;
    input.placeholder = '写下这次希望审核的内容、关注点或验收要求…（Ctrl+Enter 快速发起）';input.maxLength = 16384;
    input.addEventListener('input', updateButtons);
    input.addEventListener('keydown', (event) => {
      if (event?.isComposing || event?.keyCode === 229) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key === 'Enter' && !startButton.disabled) {
        event.preventDefault?.();
        event.stopPropagation?.();
        void start();
      }
    });
    const saveRow = el('div', 'review-save-row');
    nameInput = el('input', 'review-rule-name');nameInput.placeholder = '要求名称（可选）';nameInput.maxLength = 80;
    nameInput.setAttribute('aria-label', '常用审核要求名称');
    saveButton = button('保存为常用要求', 'review-secondary', saveRule);
    const reset = button('取消编辑', 'review-reset', () => {editingID = '';updateButtons();});
    reset.hidden = true;reset.id = 'review-reset';
    saveRow.append(nameInput, saveButton, reset);
    const rulesHeader = el('h3', '', '常用审核要求');
    ruleList = el('div', 'review-rules');ruleList.id = 'review-rules';
    const config = el('div', 'review-config');
    agent = el('select');agent.id = 'review-agent';agent.addEventListener('change', () => {userEditedConfig = true;pendingSelection = null;void loadModels();});
    model = el('select');model.id = 'review-model';model.addEventListener('change', () => {userEditedConfig = true;pendingSelection = null;updateEfforts();});
    effort = el('select');effort.id = 'review-effort';effort.addEventListener('change', () => {userEditedConfig = true;pendingSelection = null;updateButtons();});
    config.append(field('Agent', agent), field('模型', model), field('思考等级', effort));
    const modelStatus = el('div', 'review-model-status');
    modelNote = el('span', 'review-model-note');modelNote.setAttribute('role', 'status');
    modelRetry = button('重试模型列表', 'review-model-retry', () => {void loadModels();});modelRetry.hidden = true;
    modelStatus.append(modelNote, modelRetry);
    newConfig = el('div');newConfig.id = 'review-model-config';
    newConfig.append(config, modelStatus);
    sessionOptions.appendChild(newConfig);
    reportNote = el('p', 'review-note');
    errorNode = el('p', 'review-error');errorNode.setAttribute('role', 'alert');
    const footer = el('div', 'review-footer');
    cancelButton = button('取消', 'review-secondary', close);
    startButton = button('开始审核', 'review-primary', start);
    footer.append(cancelButton, startButton);
    dialog.append(header, parentLabel, sessionOptions, field('本轮审核要求', input), saveRow, rulesHeader, ruleList,
      handoffGroup, handoffNote, reportNote, errorNode, footer);
    overlay.appendChild(dialog);documentRef.body.appendChild(overlay);
    modal = attachModalBehavior({overlay, dialog, documentRef, workspaceRoot,
      focusableSelector: 'button, input, textarea, select, summary', onRequestClose: close});
  }

  function availableReviews(session = target) {
    if (!session) return [];
    const deleting = new Set((state.reviewDeletions || []).map(operation => operation.reviewId));
    return savedReviews.filter(record => {
      if (record.parentId !== session.id || dirIdentity(record.dir) !== dirIdentity(session.dir)
        || !record.childId || record.childId === record.parentId || deleting.has(record.id)) return false;
      return record.provider === 'claude' ? !record.childId.includes(':') && !record.childId.startsWith('new-')
        : ['codex', 'antigravity'].includes(record.provider) && record.childId.startsWith(record.provider + ':');
    });
  }

  function reviewName(record) {
    const terminal = reviewTerminal(record);
    return state.sessionNames.get(record.childId) || (terminal.status === 'open' && state.sessionNames.get(terminal.token))
      || '审核 · ' + (record.parentName || '原会话');
  }

  function reviewLabel(record) {
    const key = record.childId.split(':').at(-1).slice(-8);
    return [reviewName(record), providerNames[record.provider], key].join(' · ');
  }

  function reviewTime(record) {
    const reportTime = lastReportTimes.get(record.id);
    const date = new Date(reportTime || record.createdAt || '');
    if (Number.isNaN(date.valueOf())) return '';
    const formatted = date.toLocaleString(undefined, {dateStyle: 'short', timeStyle: 'short'});
    return (reportTime ? '最近报告 ' : '创建于 ') + formatted;
  }

  function renderReviewOptions() {
    if (!target || !reviewPicker) return;
    const reviews = availableReviews().sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
    const choices = reviews.map(record => ({id: record.id, label: reviewLabel(record)}));
    const next = JSON.stringify(choices);
    if (choicesSignature === next) return;
    choicesSignature = next;
    const selected = reviewPicker.value;
    reviewPicker.innerHTML = '';
    const placeholder = el('option', '', choices.length ? '选择已有审核会话' : '暂无可复用的审核会话');
    placeholder.value = '';
    reviewPicker.appendChild(placeholder);
    for (const choice of choices) {
      const option = el('option', '', choice.label);
      option.value = choice.id;
      reviewPicker.appendChild(option);
    }
    reviewPicker.value = choices.some(choice => choice.id === selected) ? selected : '';
  }

  function setMode(next) {
    if (busy || mode === next) return;
    mode = next;
    errorNode.textContent = '';
    if (mode === 'reuse' && !reviewPicker.value) {
      const reviews = availableReviews();
      if (reviews.length === 1) reviewPicker.value = reviews[0].id;
    }
    updateButtons();
  }

  function selectedReview() {
    return availableReviews().find(record => record.id === reviewPicker.value);
  }

  function reviewTerminal(record) {
    const id = record.childId;
    if (state.closedTokens.has(id)) return {token: id, status: 'closed'};
    const canonical = state.realToNew.get(id) || id;
    const resolved = resolveLiveSessionToken(state, id) || resolveLiveSessionToken(state, id, id);
    if (resolved) return {token: resolved, status: 'open'};
    // The original AG terminal can stay under a temporary runtime token.
    if (record.provider === 'antigravity') {
      const pending = state.pendingNew.find(item => item.provider === 'antigravity' && isLiveTerminal(state, item.token)
        && (item.renameID === id || item.observedID === id));
      if (pending) {
        if (resolveLiveSessionToken(state, id, pending.token)) return {token: pending.token, status: 'open'};
        return {token: pending.token, status: pending.ambiguous || (pending.observedID && pending.observedID !== id) ? 'switched' : 'waiting'};
      }
    }
    const runtime = record.runtimeToken;
    if (isLiveTerminal(state, runtime)) {
      const pending = state.pendingNew.find(item => item.token === runtime);
      if (resolveLiveSessionToken(state, id, runtime)) return {token: runtime, status: 'open'};
      const activeID = pending?.observedID || state.newToReal.get(runtime);
      return {token: runtime, status: pending?.ambiguous || (activeID && activeID !== id) ? 'switched' : 'waiting'};
    }
    if (isLiveTerminal(state, canonical)) return {token: canonical, status: 'switched'};
    return {token: id, status: 'closed'};
  }

  function refreshReuse() {
    if (target && !overlay.hidden && mode === 'reuse') updateButtons();
  }

  async function readHandoff(fromFile) {
    if (!target || busy) return;
    const selected = target, request = ++handoffGeneration, before = handoff.value;
    handoffNote.textContent = fromFile ? '请选择交付文件…' : '正在读取最近交付结果…';
    try {
      if (typeof (fromFile ? backend.ChooseReviewArtifact : backend.GetReviewHandoff) !== 'function') {
        handoffNote.textContent = fromFile ? '当前程序未提供文件选择功能。' : '当前程序未提供最近结果读取功能，可添加交付文件。';return;
      }
      const result = await (fromFile ? backend.ChooseReviewArtifact() : backend.GetReviewHandoff(selected.id, selected.dir));
      if (request !== handoffGeneration || target !== selected || overlay.hidden) return;
      if (!result?.text) {handoffNote.textContent = fromFile ? '未选择交付文件。' : '该会话暂无可读取的回复，可添加交付文件。';return;}
      if (!fromFile && handoff.value !== before) {handoffNote.textContent = '已保留你编辑的交付说明。';return;}
      handoff.value = fromFile ? [handoff.value.trim(), result.text].filter(Boolean).join('\n\n') : result.text;
      handoffNote.textContent = result.truncated ? '已附最近回复的摘录，可添加文件补充范围。' : '已附' + (result.source || '交付说明') + '，可展开修改。';
    } catch (error) {
      if (request === handoffGeneration && target === selected && !overlay.hidden) {
        const reason = String(error?.message || error || '未知错误').replace(/^Error:\s*/, '');
        handoffNote.textContent = (fromFile ? '添加交付文件失败：' : '读取最近结果失败：') + reason;
      }
    }
  }

  function sourceProviderOf(session) {
    return session?.provider || 'claude';
  }
  function savedDefaultFor(session) {
    const pref = savedDefaults?.[sourceProviderOf(session)];
    if (!pref || typeof pref !== 'object' || typeof pref.provider !== 'string' || !pref.provider) return null;
    return {
      provider: pref.provider,
      model: typeof pref.model === 'string' ? pref.model : '',
      effort: typeof pref.effort === 'string' ? pref.effort : '',
    };
  }
  function findModelEntry(savedModel) {
    if (!savedModel) return null;
    return models.find(entry => entry.id === savedModel
      || Object.values(entry.effortModels || {}).includes(savedModel)) || null;
  }
  function applyPendingSelection() {
    if (!pendingSelection || pendingSelection.provider !== agent.value) return;
    const pref = pendingSelection;
    pendingSelection = null;
    const entry = findModelEntry(pref.model);
    if (!entry) return;
    model.value = entry.id;
    updateEfforts();
    const levels = (entry.efforts || []).filter(value => reviewEfforts(agent.value).includes(value));
    if (pref.effort && levels.includes(pref.effort)) {
      effort.value = pref.effort;
    } else if (pref.model && entry.effortModels) {
      const matched = Object.entries(entry.effortModels).find(([, id]) => id === pref.model)?.[0];
      if (matched && levels.includes(matched)) effort.value = matched;
    }
    updateButtons();
  }
  function syncOpenDefaults() {
    if (!target || !overlay || overlay.hidden || mode !== 'new' || busy || userEditedConfig) return;
    const saved = savedDefaultFor(target);
    if (!saved || !state.agentProviders.has(saved.provider)) return;
    if (agent.value !== saved.provider) {
      agent.value = saved.provider;
      pendingSelection = {...saved};
      void loadModels();
      return;
    }
    if (modelLoading) {
      pendingSelection = {...saved};
      return;
    }
    if (!model.value && saved.model && models.length) {
      pendingSelection = {...saved};
      applyPendingSelection();
    }
  }

  function updateEfforts() {
    effort.innerHTML = '';
    const entry = models.find(v => v.id === model.value);
    const levels = (entry?.efforts || []).filter(value => reviewEfforts(agent.value).includes(value));
    const preset = Object.entries(entry?.effortModels || {}).find(([,id]) => id === entry.id)?.[0];
    for (const value of ['', ...levels]) {
      const option = el('option', '', value || (preset ? '预设 (' + preset + ')' : '默认'));option.value = value;effort.appendChild(option);
    }
    effort.value = levels.includes(preset) ? preset : '';
    updateButtons();
  }
  function renderModels() {
    model.innerHTML = '';
    const defaultOption = el('option', '', '默认模型（由 CLI 决定）');defaultOption.value = '';model.appendChild(defaultOption);
    for (const entry of models) {
      const option = el('option', '', entry.name);option.value = entry.id;model.appendChild(option);
    }
    model.value = '';
    updateEfforts();
  }
  async function loadModels() {
    const request = ++modelGeneration;
    const provider = agent.value;
    models = [];modelLoading = true;modelNote.textContent = '正在读取模型列表…';modelNote.title = '';modelRetry.hidden = true;
    renderModels();updateButtons();
    const current = () => request === modelGeneration && !overlay.hidden && provider === agent.value;
    try {
      const result = await backend.ListReviewModels(provider);
      if (!current()) return;
      if (!Array.isArray(result)) throw new Error('模型列表格式无效');
      const seen = new Set();
      models = result.filter(entry => {
        if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string' || seen.has(entry.id)) return false;
        seen.add(entry.id);return true;
      });
      modelNote.textContent = models.length ? '' : 'CLI 暂未提供其他可选模型，可使用默认模型。';
      modelRetry.hidden = models.length > 0;
      renderModels();
      applyPendingSelection();
    } catch(error) {
      if (!current()) return;
      modelNote.textContent = '模型列表读取失败，可使用默认模型或重试。';modelRetry.hidden = false;
      modelNote.title = String(error);
    } finally {
      if (current()) {modelLoading = false;updateButtons();}
    }
  }
  function updateButtons() {
    if (!overlay) return;
    const reuse = mode === 'reuse';
    reuseFields.hidden = !reuse;
    newConfig.hidden = reuse;
    newMode.setAttribute('aria-pressed', String(!reuse));
    reuseMode.setAttribute('aria-pressed', String(reuse));
    newMode.disabled = reuseMode.disabled = busy;
    reviewPicker.disabled = busy || !reuse || reviewPicker.options.length <= 1;
    const record = reuse ? selectedReview() : null;
    const status = record ? reviewTerminal(record).status : '';
    if (reuse) {
      const descriptions = {open: '已打开', closed: '已关闭，可打开后继续审核',
        waiting: '等待审核会话身份确认', switched: '终端已切换会话，请先核对或关闭该终端'};
      const detail = record ? [descriptions[status], reviewTime(record)].filter(Boolean).join(' · ')
        : reviewPicker.options.length > 1 ? '从当前原会话关联的审核中选择。' : '当前原会话暂无可复用的审核会话。';
      if (reuseNote.textContent !== detail) reuseNote.textContent = detail;
    }
    const empty = !input.value.trim();
    startButton.disabled = busy || (reuse
      ? !record || status === 'waiting' || status === 'switched' || (status === 'open' && empty)
      : modelLoading || empty);
    startButton.textContent = busy ? (reuse ? '正在处理…' : '正在启动…')
      : !reuse ? '开始审核'
        : status === 'closed' ? '打开审核会话'
          : record?.provider === 'claude' ? '预览复审材料…' : '继续审核…';
    reportNote.textContent = reuse ? '沿用该审核会话的上下文和报告位置。'
      : '报告保存在工作目录的 .theone/reviews 下，可预览后通过文件指令回传原会话。';
    saveButton.disabled = busy || saving || !input.value.trim();
    saveButton.textContent = editingID ? '更新常用要求' : '保存为常用要求';
    closeButton.disabled = cancelButton.disabled = busy;
    for (const node of [input, nameInput, handoff, handoffRead, handoffFile]) node.disabled = busy;
    agent.disabled = busy || reuse;
    model.disabled = busy || reuse || modelLoading;
    effort.disabled = busy || reuse || modelLoading || effort.options.length <= 1;
    modelRetry.disabled = busy || reuse || modelLoading;
    const reset = dialog.querySelector('#review-reset');if (reset) reset.hidden = !editingID;
  }
  function renderRules() {
    if (!ruleList) return;
    ruleList.innerHTML = '';
    if (!rules.length) {ruleList.appendChild(el('p', 'review-empty', '暂无常用要求。写好后可保存在这里，下次直接使用。'));return;}
    for (const rule of rules) {
      const row = el('div', 'review-rule');row.dataset.ruleId = rule.id;
      const use = button(rule.name, 'review-rule-use', () => {
        if (busy || saving) return;
        input.value = rule.text;nameInput.value = rule.name;editingID = '';
        updateButtons();input.focus();
      });use.title = rule.text;
      const edit = button('编辑', 'review-rule-edit', () => {
        if (busy || saving) return;
        input.value = rule.text;nameInput.value = rule.name;editingID = rule.id;
        updateButtons();input.focus();
      });
      const remove = button('删除', 'review-rule-delete', async () => {
        if (busy || saving) return;
        saving = true;updateButtons();
        ++loadGeneration;
        try {
          await backend.DeleteReviewRule(rule.id);
          rules = rules.filter(v => v.id !== rule.id);
          if (editingID === rule.id) editingID = '';
          renderRules();
        } catch(error) {errorNode.textContent = '删除失败: ' + error;}
        finally {saving = false;updateButtons();}
      });
      row.append(use, edit, remove);ruleList.appendChild(row);
    }
  }
  async function saveRule() {
    if (busy || saving || !input.value.trim()) return;
    const text = input.value;
    const name = nameInput.value.trim() || text.trim().split('\n')[0].slice(0, 40);
    saving = true;errorNode.textContent = '';updateButtons();
    ++loadGeneration;
    try {
      const rule = await backend.SaveReviewRule({id: editingID, name, text});
      rules = [...rules.filter(v => v.id !== rule.id), rule];editingID = '';
      renderRules();
      setStatus('已保存常用审核要求', 'ok');
    } catch(error) {errorNode.textContent = '保存失败: ' + error;}
    finally {saving = false;updateButtons();}
  }
  async function continueReview() {
    const record = selectedReview();
    if (busy || !target || !record) return;
    const terminal = reviewTerminal(record);
    if (terminal.status === 'waiting' || terminal.status === 'switched' || (terminal.status === 'open' && !input.value.trim())) return;
    const session = {id: record.childId, dir: record.dir, provider: record.provider, name: reviewName(record)};
    const original = target, lifecycle = generation;
    const current = () => lifecycle === generation && target === original && !overlay.hidden;
    let material;
    busy = true;errorNode.textContent = '';updateButtons();
    try {
      if (terminal.status === 'closed') {
        if (!await onResumeReview?.(session)) throw Error('未能打开审核会话，请核对恢复提示后重试');
        return;
      }
      ++handoffGeneration;
      material = await backend.SaveReviewContinuationFile({
        reviewId: record.id, parentId: original.id, requirement: input.value, handoff: handoff.value,
      });
      if (!current()) return;
      const latest = selectedReview();
      if (latest?.id !== record.id || latest.childId !== session.id || material?.targetId !== session.id
        || material.provider !== session.provider || dirIdentity(material.dir) !== dirIdentity(session.dir)
        || !material.file?.path || !material.file?.hash || typeof material.body !== 'string') {
        throw Error('复审目标或材料已变化，请重新确认');
      }
      const ready = reviewTerminal(latest);
      if (ready.status !== 'open') throw Error('审核会话已关闭或身份已变化，请重新确认');
      session.runtimeToken = ready.token;
    } catch (error) {
      material = null;
      if (current()) errorNode.textContent = '继续审核失败：' + error;
    } finally {
      if (current()) {busy = false;updateButtons();}
    }
    if (!current() || !material) return;
    const onDismiss = back => {
      if (dismissConfirmation !== onDismiss) return;
      dismissConfirmation = null;
      if (!back) {close();return;}
      modal.open();
      renderReviewOptions();updateButtons();
      if (startButton.disabled) input.focus();else startButton.focus();
    };
    dismissConfirmation = onDismiss;
    // Keep the parent modal's workspace ownership and return focus during confirmation.
    overlay.hidden = true;
    try {
      await onContinueReview({...session, name: reviewLabel(record)}, {
        file: material.file, instruction: continuationInstruction,
        continuation: {reviewId: record.id, body: material.body, onDismiss},
      });
    } catch (error) {
      if (dismissConfirmation !== onDismiss) return;
      onDismiss(true);
      errorNode.textContent = '打开发送确认失败：' + error;
    }
  }

  async function start() {
    if (mode === 'reuse') return continueReview();
    if (busy || modelLoading || !target || !input.value.trim()) return;
    const selected = models.find(entry => entry.id === model.value);
    if ((model.value && !selected) || (effort.value && !selected?.efforts?.includes(effort.value))) {
      errorNode.textContent = '请选择列表中的模型与思考等级';return;
    }
    busy = true;errorNode.textContent = '';updateButtons();
    ++handoffGeneration;
    const lifecycle = generation;
    try {
      // A late list response must not replace the newly created child record.
      ++loadGeneration;
      const sourceProvider = sourceProviderOf(target);
      const selectedProvider = agent.value;
      const selectedModel = selected?.effortModels?.[effort.value] || model.value;
      const selectedEffort = effort.value;
      const rec = await backend.StartReviewSession({parentId: target.id, parentName: target.name,
        dir: target.dir, provider: selectedProvider, model: selectedModel,
        effort: selectedEffort, requirement: input.value, handoff: handoff.value});
      if (lifecycle !== generation) return;
      savedDefaults = {
        ...savedDefaults,
        [sourceProvider]: {provider: selectedProvider, model: selectedModel, effort: selectedEffort},
      };
      signature = '';
      onStarted(rec);
      busy = false;close();
      setStatus('审核会话已打开，可在原会话下方继续交流', 'ok');
    } catch(error) {if (lifecycle === generation) errorNode.textContent = '启动失败: ' + error;}
    finally {busy = false;updateButtons();}
  }
  function open(session, options = {}) {
    ensureView();if (busy) return;
    generation++;mode = 'new';dismissConfirmation = null;
    userEditedConfig = false;pendingSelection = null;
    target = {...session};editingID = '';input.value = '';handoff.value = '';handoffNote.textContent = '';nameInput.value = '';model.value = '';errorNode.textContent = '';
    reviewPicker.value = '';
    renderReviewOptions();
    parentLabel.textContent = '原会话 · ' + session.name;parentLabel.title = session.dir;
    agent.innerHTML = '';
    for (const provider of state.agentProviders.values()) {
      if (!['claude', 'codex', 'antigravity'].includes(provider.id)) continue;
      const option = el('option', '', provider.name);option.value = provider.id;agent.appendChild(option);
    }
    const source = sourceProviderOf(session);
    const saved = savedDefaultFor(session);
    const preferredProvider = saved?.provider && state.agentProviders.has(saved.provider)
      ? saved.provider
      : (state.agentProviders.has(source) ? source : agent.options[0]?.value || 'claude');
    agent.value = preferredProvider;
    if (saved && saved.provider === preferredProvider) {
      pendingSelection = {...saved};
    }
    renderRules();
    const reusable = availableReviews();
    let initialFocus = input;
    if (options?.mode === 'reuse') {
      mode = 'reuse';
      if (reusable.length === 1) reviewPicker.value = reusable[0].id;
      else if (reusable.length > 1) initialFocus = reviewPicker;
      else initialFocus = closeButton;
      updateButtons();
    }
    modal.open(initialFocus);void loadModels();void load();void readHandoff(false);
  }
  function close() {
    if (!overlay || busy) return;
    generation++;target = null;dismissConfirmation = null;
    pendingSelection = null;userEditedConfig = false;
    ++handoffGeneration;
    ++modelGeneration;modelLoading = false;
    modal.close();
  }
  function stop() {generation++;loadGeneration++;busy = false;close();}
  function getDefault(sourceProvider) {
    return savedDefaultFor({provider: sourceProvider});
  }
  function reusableReviewsFor(session) {
    return availableReviews(session);
  }
  return {load, open, close, stop, refreshReuse, getDefault, reusableReviewsFor};
}
