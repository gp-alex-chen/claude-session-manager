import { formatVersion } from '../utils.js';
import { createNotificationSettings } from '../notifications/settings.js';
import { attachModalBehavior } from '../ui/modal.js';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
} from '../terminal/options.js';

export function createSettingsController(deps) {
  const {
    state,
    backend,
    terminalController,
    themes,
    settingsButton,
    themeButton,
    settingsMenu,
    settingsDialog,
    settingsClose,
    settingsVersion,
    workspaceRoot,
    categoryButtons = [],
    panels = {},
    documentRef,
    storage,
    el,
    setStatus,
    updateController,
  } = deps;

  let started = false;
  let buildGeneration = 0;
  let activeCategory = 'appearance';
  const categoryHandlers = new Map();
  const notificationSettings = createNotificationSettings({ backend, el, onSaved: deps.onNotificationSaved });
  const modal = workspaceRoot
    ? attachModalBehavior({
      overlay: settingsMenu,
      dialog: settingsDialog,
      documentRef,
      workspaceRoot,
      focusableSelector: 'button, input, textarea, select',
      onRequestClose: () => close(),
      keyboardTarget: documentRef,
    })
    : null;

  function isOpen() {
    return !settingsMenu.hidden;
  }

  function readStorage(key) {
    try {
      return storage?.getItem(key) || null;
    } catch (error) {
      return null;
    }
  }

  function writeStorage(key, value) {
    try { storage?.setItem(key, value); } catch (error) { /* storage is optional */ }
  }

  function applyUiTheme(mode) {
    const theme = mode === 'dark' ? 'dark' : 'light';
    state.uiTheme = theme;
    documentRef.documentElement.dataset.theme = theme;
    writeStorage('ui-theme', theme);
    if (themeButton) {
      themeButton.title = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
      themeButton.setAttribute('aria-label', themeButton.title);
      themeButton.setAttribute('aria-pressed', String(theme === 'dark'));
    }
  }

  function applyUiAnimations(enabled, persist = true) {
    state.uiAnimations = enabled;
    documentRef.documentElement.dataset.motion = enabled ? 'on' : 'off';
    if (persist) writeStorage('ui-animations', String(enabled));
  }

  function setCategory(category) {
    if (!panels[category]) return;
    activeCategory = category;
    for (const button of categoryButtons) {
      const selected = button.dataset.category === category;
      button.setAttribute('aria-selected', String(selected));
      button.classList.toggle('active', selected);
    }
    for (const [name, panel] of Object.entries(panels)) {
      panel.hidden = name !== category;
    }
  }

  function hide(restoreFocus = false) {
    notificationSettings.stop();
    buildGeneration += 1;
    if (modal) {
      modal.close({ restoreFocus });
      settingsMenu.setAttribute('aria-hidden', 'true');
      return;
    }
    settingsMenu.hidden = true;
    settingsMenu.setAttribute('aria-hidden', 'true');
    if (restoreFocus) settingsButton.focus?.();
  }

  function close(event) {
    event?.stopPropagation?.();
    hide(true);
  }

  function show(category) {
    if (category && panels[category]) activeCategory = category;
    if (modal) {
      const activeButton = categoryButtons.find((button) => button.dataset.category === activeCategory) || settingsClose;
      modal.open(activeButton);
      settingsMenu.setAttribute('aria-hidden', 'false');
    } else {
      settingsMenu.hidden = false;
      settingsMenu.setAttribute('aria-hidden', 'false');
    }
    setCategory(activeCategory);
    void build();
  }

  function toggle(category) {
    if (isOpen()) close();
    else show(category);
  }

  function onSettingsClick(event) {
    event.stopPropagation();
    if (isOpen()) close();
    else show();
  }

  function onOverlayClick(event) {
    if (event.target === settingsMenu) close(event);
  }

  function onDialogClick(event) {
    event.stopPropagation();
  }

  function onEscape(event) {
    if (event.key === 'Escape' && isOpen()) close(event);
  }

  function setPressed(button, selected) {
    button.setAttribute('aria-pressed', String(selected));
    button.classList.toggle('cur', selected);
  }

  function makeButton(className, text) {
    const button = el('button', className, text);
    button.type = 'button';
    return button;
  }

  function addHeading(panel, title, description) {
    panel.appendChild(el('h3', 'settings-section-title', title));
    if (description) panel.appendChild(el('p', 'settings-section-description', description));
  }

  function addThemeGroups(panel) {
    addHeading(panel, '界面模式', '选择应用界面的明暗主题。');
    const modeGroup = el('div', 'settings-mode-group');
    for (const [mode, text] of [['light', '日间模式'], ['dark', '夜间模式']]) {
      const item = makeButton('settings-segment', text);
      item.dataset.mode = mode;
      setPressed(item, mode === state.uiTheme);
      item.addEventListener('click', () => {
        applyUiTheme(mode);
        for (const button of modeGroup.children) setPressed(button, button.dataset.mode === mode);
      });
      modeGroup.appendChild(item);
    }
    panel.appendChild(modeGroup);

    addMotionGroup(panel);

    addHeading(panel, '终端配色', '为新建和已有终端选择配色方案。');
    const themeGrid = el('div', 'settings-theme-grid');
    for (const [key, theme] of Object.entries(themes)) {
      const item = makeButton('settings-theme-card');
      item.dataset.theme = key;
      item.style.setProperty('--theme-bg', theme.background);
      item.style.setProperty('--theme-fg', theme.foreground);
      const preview = el('span', 'settings-theme-preview');
      preview.setAttribute('aria-hidden', 'true');
      const backgroundSwatch = el('span', 'settings-theme-swatch settings-theme-swatch-bg');
      const foregroundSwatch = el('span', 'settings-theme-swatch settings-theme-swatch-fg');
      preview.append(backgroundSwatch, foregroundSwatch);
      item.appendChild(preview);
      const label = el('span', 'settings-theme-name', theme.name);
      item.appendChild(label);
      setPressed(item, key === state.currentTheme);
      item.addEventListener('click', () => {
        state.currentTheme = key;
        terminalController.applyTheme(key);
        for (const button of themeGrid.children) setPressed(button, button.dataset.theme === key);
      });
      themeGrid.appendChild(item);
    }
    panel.appendChild(themeGrid);
  }

  function addMotionGroup(panel) {
    const row = el('div', 'settings-motion-control');
    const text = el('div');
    const label = el('label', 'settings-motion-label', '启用界面动画');
    label.id = 'settings-motion-label';
    label.htmlFor = 'settings-motion-toggle';
    const description = el('p', 'settings-motion-description', '独立控制界面动画，不受系统设置影响。');
    description.id = 'settings-motion-description';
    text.append(label, description);

    const toggle = makeButton('settings-motion-switch');
    toggle.id = 'settings-motion-toggle';
    toggle.dataset.setting = 'ui-animations';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-labelledby', label.id);
    toggle.setAttribute('aria-describedby', description.id);
    toggle.setAttribute('aria-checked', String(state.uiAnimations));
    toggle.addEventListener('click', () => {
      applyUiAnimations(!state.uiAnimations);
      toggle.setAttribute('aria-checked', String(state.uiAnimations));
    });
    row.append(text, toggle);
    panel.appendChild(row);
  }

  function addFontSizeGroup(panel) {
    addHeading(panel, '终端字号', '调整新建和已有终端的文字大小。');
    const controls = el('div', 'settings-font-size-control');
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', '终端字号调整');

    const decrease = makeButton('settings-font-size-button', '−');
    decrease.dataset.fontAction = 'decrease';
    decrease.setAttribute('aria-label', '缩小终端字号');
    const output = el('output', 'settings-font-size-value');
    output.dataset.fontSize = 'current';
    output.setAttribute('aria-live', 'polite');
    output.setAttribute('aria-label', '当前终端字号');
    const increase = makeButton('settings-font-size-button', '+');
    increase.dataset.fontAction = 'increase';
    increase.setAttribute('aria-label', '放大终端字号');
    const reset = makeButton('settings-font-size-button settings-font-size-reset', '恢复默认');
    reset.dataset.fontAction = 'reset';
    reset.setAttribute('aria-label', '恢复默认终端字号');

    const paint = (value) => {
      output.value = String(value);
      output.textContent = value + ' px';
      decrease.disabled = value <= MIN_TERMINAL_FONT_SIZE;
      increase.disabled = value >= MAX_TERMINAL_FONT_SIZE;
      reset.disabled = value === DEFAULT_TERMINAL_FONT_SIZE;
      decrease.setAttribute('aria-disabled', String(decrease.disabled));
      increase.setAttribute('aria-disabled', String(increase.disabled));
      reset.setAttribute('aria-disabled', String(reset.disabled));
    };
    const applyDelta = (delta) => {
      const value = terminalController.applyFontSize(terminalController.getFontSize() + delta);
      paint(value);
    };
    decrease.addEventListener('click', () => applyDelta(-TERMINAL_FONT_SIZE_STEP));
    increase.addEventListener('click', () => applyDelta(TERMINAL_FONT_SIZE_STEP));
    reset.addEventListener('click', () => {
      paint(terminalController.applyFontSize(DEFAULT_TERMINAL_FONT_SIZE));
    });

    controls.append(decrease, output, increase, reset);
    paint(terminalController.getFontSize());
    panel.appendChild(controls);
  }

  function addShellGroup(generation, panel) {
    return Promise.all([
      Promise.resolve().then(() => backend.GetShell()).catch(() => 'cmd'),
      Promise.resolve().then(() => backend.ShellInstalled('pwsh')).catch(() => false),
    ]).then(([configuredShell, installed]) => {
      if (generation !== buildGeneration) return false;
      const shell = configuredShell === 'pwsh' ? 'pwsh' : 'cmd';
      addHeading(panel, '底层 Shell', '选择新启动或恢复会话使用的命令解释器。');
      const shellGrid = el('div', 'settings-shell-grid');
      const shellButtons = new Map();
      const setShellSelection = (selected) => {
        for (const [name, button] of shellButtons) setPressed(button, name === selected);
      };
      const shellFeedback = el('div', 'settings-note settings-shell-feedback');
      shellFeedback.setAttribute?.('role', 'status');
      shellFeedback.hidden = true;
      for (const [key, text, description] of [
        ['cmd', 'cmd.exe', 'Windows 自带，claude 退出后终端随之结束。'],
        ['pwsh', 'PowerShell 7', '需要 pwsh 在 PATH 中，claude 退出后停留在提示符。'],
      ]) {
        const item = makeButton('settings-shell-card');
        item.dataset.shell = key;
        item.appendChild(el('span', 'settings-shell-name', text));
        item.appendChild(el('span', 'settings-shell-description', description));
        const unavailable = key === 'pwsh' && !installed;
        item.disabled = unavailable;
        item.setAttribute('aria-disabled', String(unavailable));
        item.title = unavailable ? '未检测到 pwsh，请安装 PowerShell 7 并确保它在 PATH 中' : description;
        setPressed(item, key === shell);
        item.addEventListener('click', async () => {
          if (unavailable) return;
          try {
            await backend.SetShell(key);
          } catch (error) {
            const msg = '切换 Shell 失败: ' + error;
            shellFeedback.textContent = msg;
            shellFeedback.className = 'settings-note settings-shell-feedback is-error';
            shellFeedback.hidden = false;
            setStatus(msg, 'warn');
            return;
          }
          if (generation !== buildGeneration) return;
          setShellSelection(key);
          const okMsg = '底层 Shell 已切换: ' + (key === 'pwsh' ? 'pwsh' : 'cmd') + '（新启动/恢复的会话生效）';
          shellFeedback.textContent = okMsg;
          shellFeedback.className = 'settings-note settings-shell-feedback is-ok';
          shellFeedback.hidden = false;
          setStatus(okMsg, 'ok');
        });
        shellButtons.set(key, item);
        shellGrid.appendChild(item);
      }
      panel.appendChild(shellGrid);
      panel.appendChild(shellFeedback);
      if (!installed) {
        const message = shell === 'pwsh'
          ? '当前配置为 pwsh，但未检测到 pwsh；新启动的会话将以 cmd 兜底。'
          : 'pwsh 当前不可用；请安装 PowerShell 7 并确保它在 PATH 中。';
        panel.appendChild(el('div', 'settings-note is-warn', message));
      }
      return true;
    });
  }

  async function build() {
    notificationSettings.stop();
    const generation = ++buildGeneration;
    for (const panel of Object.values(panels)) panel.innerHTML = '';
    addThemeGroups(panels.appearance);
    addFontSizeGroup(panels.terminal);
    const shellBuild = addShellGroup(generation, panels.terminal);
    const notificationBuild = panels.notifications ? notificationSettings.mount(panels.notifications) : Promise.resolve();
    updateController.mount(panels.update);
    await Promise.all([shellBuild, notificationBuild]);
    if (generation !== buildGeneration) return;
  }

  const toggleTheme = () => { applyUiTheme(state.uiTheme === 'dark' ? 'light' : 'dark'); if (isOpen()) build(); };

  function start() {
    if (started) return;
    started = true;
    settingsButton.addEventListener('click', onSettingsClick);
    themeButton?.addEventListener('click', toggleTheme);
    if (!modal) settingsMenu.addEventListener('click', onOverlayClick);
    settingsDialog.addEventListener('click', onDialogClick);
    settingsClose?.addEventListener('click', close);
    for (const button of categoryButtons) {
      const handler = (event) => {
        event.stopPropagation?.();
        setCategory(button.dataset.category);
      };
      categoryHandlers.set(button, handler);
      button.addEventListener('click', handler);
    }
    if (!modal) documentRef.addEventListener('keydown', onEscape);
    setCategory(activeCategory);
  }

  function stop() {
    if (!started) return;
    started = false;
    settingsButton.removeEventListener?.('click', onSettingsClick);
    themeButton?.removeEventListener?.('click', toggleTheme);
    if (!modal) settingsMenu.removeEventListener?.('click', onOverlayClick);
    settingsDialog.removeEventListener?.('click', onDialogClick);
    settingsClose?.removeEventListener?.('click', close);
    for (const [button, handler] of categoryHandlers) {
      button.removeEventListener?.('click', handler);
    }
    categoryHandlers.clear();
    if (!modal) documentRef.removeEventListener?.('keydown', onEscape);
    hide();
  }

  async function initialize() {
    applyUiTheme(readStorage('ui-theme'));
    applyUiAnimations(readStorage('ui-animations') !== 'false', false);
    const savedTerminalTheme = readStorage('term-theme');
    state.currentTheme = themes[savedTerminalTheme] ? savedTerminalTheme : 'claude';
    terminalController.applyTheme(state.currentTheme, false);
    terminalController.applyFontSize(readStorage('term-font-size'), false);
    try {
      const version = await backend.GetVersion();
      const formatted = formatVersion(version);
      settingsButton.title = '设置 · ' + formatted;
      if (settingsVersion) settingsVersion.textContent = formatted;
      updateController.setCurrentVersion?.(formatted);
    } catch (error) {
      settingsButton.title = '设置';
      if (settingsVersion) settingsVersion.textContent = '';
    }
  }

  return {
    applyUiTheme,
    build,
    close,
    initialize,
    isOpen,
    open: show,
    start,
    stop,
    toggle,
    toggleTheme,
  };
}
