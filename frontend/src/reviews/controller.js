export function reviewEfforts(provider) {
  return provider === 'codex' ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high', 'xhigh', 'max'];
}

export function createReviewController({state, backend, documentRef, el, setStatus, onStarted, onChange, workspaceRoot}) {
  let rules = [];
  let target = null;
  let editingID = '';
  let busy = false;
  let saving = false;
  let modelLoading = false;
  let modelGeneration = 0;
  let models = [];
  let modelNote, modelRetry;
  let overlay, dialog, input, nameInput, ruleList, agent, model, effort, errorNode, startButton, saveButton, closeButton, cancelButton, parentLabel;
  let previousFocus;
  let generation = 0;
  let loadGeneration = 0;
  let signature = '';

  async function load() {
    if (typeof backend.LoadReviewState !== 'function') return;
    const request = ++loadGeneration;
    try {
      const doc = await backend.LoadReviewState();
      if (request !== loadGeneration) return;
      if (!Array.isArray(doc?.rules) || !Array.isArray(doc?.sessions)) throw new Error('审核数据格式无效');
      const nextSignature = JSON.stringify(doc);
      if (nextSignature === signature) return;
      signature = nextSignature;
      rules = doc.rules;
      state.reviewSessions = doc.sessions;
      state.reviewDeletions = doc.deletions || [];
      renderRules();
      onChange?.();
    } catch (error) { setStatus('读取审核记录失败: ' + error, 'warn'); }
  }

  function button(text, className, action) {
    const node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }
  function field(text, node) {
    const label = el('label', 'review-field');
    label.append(el('span', 'review-field-label', text), node);
    return label;
  }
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
    input = el('textarea', 'review-requirement'); input.id = 'review-requirement';input.rows = 5;
    input.placeholder = '写下这次希望审核的内容、关注点或验收要求…';input.maxLength = 16384;
    input.addEventListener('input', updateButtons);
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
    agent = el('select');agent.id = 'review-agent';agent.addEventListener('change', () => {void loadModels();});
    model = el('select');model.id = 'review-model';model.addEventListener('change', updateEfforts);
    effort = el('select');effort.id = 'review-effort';
    config.append(field('Agent', agent), field('模型', model), field('思考等级', effort));
    const modelStatus = el('div', 'review-model-status');
    modelNote = el('span', 'review-model-note');modelNote.setAttribute('role', 'status');
    modelRetry = button('重试模型列表', 'review-model-retry', () => {void loadModels();});modelRetry.hidden = true;
    modelStatus.append(modelNote, modelRetry);
    const note = el('p', 'review-note', '独立会话将使用当前项目目录。不会自动附带原会话全文，需要的背景、文件或验收条件请写进要求。模型与思考等级须由所选 Agent 支持。');
    errorNode = el('p', 'review-error');errorNode.setAttribute('role', 'alert');
    const footer = el('div', 'review-footer');
    cancelButton = button('取消', 'review-secondary', close);
    startButton = button('开始审核', 'review-primary', start);
    footer.append(cancelButton, startButton);
    dialog.append(header, parentLabel, field('本次审核要求', input), saveRow, rulesHeader, ruleList, config, modelStatus, note, errorNode, footer);
    overlay.appendChild(dialog);documentRef.body.appendChild(overlay);
    overlay.addEventListener('click', event => {if (event.target === overlay) close();});
    overlay.addEventListener('keydown', event => {
      if (event.key === 'Escape') {event.preventDefault();event.stopPropagation();close();}
      if (event.key === 'Tab') {
        const nodes = [...dialog.querySelectorAll('button, input, textarea, select')].filter(v => !v.disabled && !v.hidden);
        const first = nodes[0], last = nodes.at(-1);
        if (event.shiftKey && documentRef.activeElement === first) {event.preventDefault();last?.focus();}
        else if (!event.shiftKey && documentRef.activeElement === last) {event.preventDefault();first?.focus();}
      }
    });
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
    startButton.disabled = busy || modelLoading || !input.value.trim();
    startButton.textContent = busy ? '正在启动…' : '开始审核';
    saveButton.disabled = busy || saving || !input.value.trim();
    saveButton.textContent = editingID ? '更新常用要求' : '保存为常用要求';
    closeButton.disabled = cancelButton.disabled = busy;
    for (const node of [input, nameInput, agent]) node.disabled = busy;
    model.disabled = busy || modelLoading;
    effort.disabled = busy || modelLoading || effort.options.length <= 1;
    modelRetry.disabled = busy || modelLoading;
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
  async function start() {
    if (busy || modelLoading || !target || !input.value.trim()) return;
    const selected = models.find(entry => entry.id === model.value);
    if ((model.value && !selected) || (effort.value && !selected?.efforts?.includes(effort.value))) {
      errorNode.textContent = '请选择列表中的模型与思考等级';return;
    }
    busy = true;errorNode.textContent = '';updateButtons();
    const lifecycle = generation;
    try {
      // A late list response must not replace the newly created child record.
      ++loadGeneration;
      const rec = await backend.StartReviewSession({parentId: target.id, parentName: target.name,
        dir: target.dir, provider: agent.value, model: selected?.effortModels?.[effort.value] || model.value,
        effort: effort.value, requirement: input.value});
      if (lifecycle !== generation) return;
      onStarted(rec);
      busy = false;close();
      setStatus('审核会话已打开，可在原会话下方继续交流', 'ok');
    } catch(error) {if (lifecycle === generation) errorNode.textContent = '启动失败: ' + error;}
    finally {busy = false;updateButtons();}
  }
  function open(session) {
    ensureView();if (busy) return;
    target = {...session};editingID = '';input.value = '';nameInput.value = '';model.value = '';errorNode.textContent = '';
    parentLabel.textContent = '原会话 · ' + session.name;parentLabel.title = session.dir;
    agent.innerHTML = '';
    for (const provider of state.agentProviders.values()) {
      if (!['claude', 'codex', 'antigravity'].includes(provider.id)) continue;
      const option = el('option', '', provider.name);option.value = provider.id;agent.appendChild(option);
    }
    agent.value = state.agentProviders.has(session.provider || 'claude') ? session.provider || 'claude' : agent.options[0]?.value || 'claude';
    renderRules();
    previousFocus = documentRef.activeElement;overlay.hidden = false;
    if (workspaceRoot) workspaceRoot.inert = true;
    input.focus();void loadModels();void load();
  }
  function close() {
    if (!overlay || busy) return;
    overlay.hidden = true;target = null;
    ++modelGeneration;modelLoading = false;
    if (workspaceRoot) workspaceRoot.inert = false;
    previousFocus?.focus?.();
  }
  function stop() {generation++;loadGeneration++;busy = false;close();}
  return {load, open, close, stop};
}
