import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stylesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/styles');
const sourceDir = path.resolve(stylesDir, '..');
const read = (name) => fs.readFileSync(path.join(stylesDir, name), 'utf8');
const splitBlock = (source, selector) => {
  const match = source.match(new RegExp(selector + '\\s*\\{([\\s\\S]*?)\\}'));
  return match ? match[1] : '';
};

test('account quota sits above settings and archive in the sidebar footer', () => {
  const html = fs.readFileSync(path.join(sourceDir, 'index.html'), 'utf8');
  const footer = html.match(/<div id="sidebar-footer">([\s\S]*?)<\/aside>/)?.[1] || '';
  assert.match(footer, /id="account-quota" hidden><\/div>[\s\S]*?id="btn-settings"[\s\S]*?id="btn-hidden"/);
  assert.equal([...html.matchAll(/id="account-quota"/g)].length, 1);
  const toolbar = html.match(/<div id="workspace-toolbar">([\s\S]*?)<div id="terminal">/)?.[1] || '';
  assert.doesNotMatch(toolbar, /id="account-quota"/);
});

test('footer quota details are anchored to the footer and open upward', () => {
  const footer = splitBlock(read('sidebar.css'), '#sidebar-footer');
  assert.match(footer, /position:\s*relative/);
  const details = splitBlock(read('quota.css'), '\\.quota-details');
  assert.match(details, /bottom:\s*calc\(100%\s*\+/);
  assert.match(details, /left:\s*[^;]+/);
  assert.doesNotMatch(details, /(?:^|;)\s*(?:top|right):/);
});

test('style entry imports every module once with tokens first, base second, and terminal last', () => {
  const entry = read('style.css');
  const imports = [...entry.matchAll(/@import\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  const modules = fs.readdirSync(stylesDir).filter(name => name.endsWith('.css') && name !== 'style.css');
  assert.deepEqual(imports.slice(0, 2), ['./themes.css', './base.css']);
  assert.equal(imports.at(-1), './terminal.css');
  assert.equal(new Set(imports).size, imports.length);
  assert.deepEqual(new Set(imports), new Set(modules.map(name => './' + name)));
  assert.equal(entry.replace(/@import\s+['"][^'"]+['"]\s*;/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim(), '');
  for (const file of modules) assert.equal(read(file).includes('@import'), false, file + ' must not import CSS');
});

test('themes define unique and matching dark/light tokens', () => {
  const themes = read('themes.css');
  const root = splitBlock(themes, ':root');
  const light = splitBlock(themes, 'html\\[data-theme="light"\\]');
  const names = (block) => [...block.matchAll(/--([\w-]+)\s*:/g)].map((match) => match[1]);
  const rootNames = names(root);
  const lightNames = names(light);
  assert.equal(new Set(rootNames).size, rootNames.length);
  assert.equal(new Set(lightNames).size, lightNames.length);
  const colorTokens = rootNames.filter((name) => name !== 'radius' && name !== 'radius-sm');
  assert.deepEqual(new Set(lightNames), new Set(colorTokens));
  const parseHex = (block, token) => {
    const hex = block.match(new RegExp(`--${token}:\\s*#([0-9a-f]{6})`, 'i'))?.[1];
    assert.ok(hex, `missing hex for --${token}`);
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  };
  for (const [label, block] of [['dark', root], ['light', light]]) {
    const [r, , b] = parseHex(block, 'accent');
    assert.ok(b > r, `${label} --accent should be blue-dominant`);
  }
});

test('all CSS variable references have a token declaration or dynamic ownership', () => {
  // Component-owned layout tokens (such as the shared header/popup height)
  // are valid declarations as well as the global theme tokens.
  const declared = new Set(fs.readdirSync(stylesDir).filter(name => name.endsWith('.css'))
    .flatMap(name => [...read(name).matchAll(/--([\w-]+)\s*:/g)].map(match => match[1])));
  const dynamic = new Set([
    'dot', 'term-bg', 'theme-bg', 'theme-fg',
    'terminal-split-columns-first', 'terminal-split-columns-second',
    'terminal-split-rows-first', 'terminal-split-rows-second',
    'sidebar-width',
    'inline-meta-offset',
    'agent-ring-x', 'agent-ring-y',
  ]);
  for (const file of fs.readdirSync(stylesDir).filter((name) => name.endsWith('.css'))) {
    const source = read(file);
    for (const [, name] of source.matchAll(/var\(--([\w-]+)/g)) {
      assert.equal(declared.has(name) || dynamic.has(name), true, `${file}: --${name}`);
    }
  }
});

test('controller-driven classes and states remain represented in split styles', () => {
  const css = fs.readdirSync(stylesDir)
    .filter((name) => name.endsWith('.css'))
    .map(read)
    .join('\n');
  for (const selector of [
    'active', 'fold-hidden', 'collapsed', 'off', 'idle', 'open', 'running',
    'blocked', 'working', 'ended-anim', 'unread', 'show', 'cur',
    'has-update', 'disabled', 'hidden', 'ok', 'warn',
  ]) {
    assert.match(css, new RegExp('\\.' + selector + '\\b|#status-bar\\.' + selector));
  }
});

test('working status keeps brand SVG calm and uses a green breathing dot alongside blue unread and alert indicators', () => {
  const themes = read('themes.css');
  for (const [provider, color] of [['claude', '#d97757'], ['codex', '#3b82f6'], ['antigravity', '#4285f4']]) {
    const definition = splitBlock(themes, `\\[data-provider="${provider}"\\]`);
    assert.match(definition, new RegExp(`--provider-color:\\s*${color}\\b`, 'i'));
  }
  const sidebar = read('sidebar.css');
  const working = splitBlock(sidebar, '\\.badge\\.working');
  assert.match(working, /color:\s*var\(--provider-color/);
  assert.match(working, /background-color:\s*color-mix\([^;]+--provider-color/);
  assert.doesNotMatch(working, /(?:animation|transform)\s*:/);
  assert.doesNotMatch(splitBlock(sidebar, '\\.badge\\.working\\.provider-status-icon svg'), /(?:animation|transform)\s*:/);
  assert.doesNotMatch(sidebar, /provider-spin/);
  const workingDot = splitBlock(sidebar, '\\.s-indicator\\[data-indicator="working"\\]::before');
  assert.match(workingDot, /background:\s*var\(--live-green\)/);
  assert.match(workingDot, /animation:\s*working-dot-breathe\b/);
  const unreadDot = splitBlock(sidebar, '\\.s-indicator\\[data-indicator="unread"\\]::before');
  assert.match(unreadDot, /background:\s*var\(--unread-dot\)/);
  assert.doesNotMatch(unreadDot, /animation\s*:/);
  assert.match(splitBlock(sidebar, '\\.s-indicator\\[data-indicator="attention"\\]'), /color:\s*var\(--live-orange\)/);
  assert.match(splitBlock(sidebar, '\\.s-indicator\\[data-indicator="error"\\]'), /color:\s*var\(--danger\)/);
});

test('review flow uses the sender brand color and includes a quiet interval in the forward cycle', () => {
  const sidebar = read('sidebar.css');
  assert.match(sidebar, /\.review-connection-head\s*\{\s*stroke:\s*var\(--provider-color/);
  assert.match(splitBlock(sidebar, '\\.review-connection-arrival'), /fill:\s*var\(--provider-color/);
  assert.match(sidebar, /data-flow="forward"[^\n]*\{\s*animation-duration:\s*4\.5s/);
  assert.match(sidebar, /data-flow="return"[^\n]*\{\s*animation:\s*review-flow-return\s+1\.2s\s+[^;]*\b2\s+both/);
  for (const layer of ['trail', 'middle', 'head']) {
    assert.match(sidebar, new RegExp(`@keyframes review-flow-forward-${layer}[\\s\\S]*?33\\.33\\w*%,\\s*100%\\s*\\{[^}]*opacity:\\s*0`));
  }
});

test('active session cards use a full border and surface lift without a left stripe that crosses review links', () => {
  const sidebar = read('sidebar.css');
  const active = splitBlock(sidebar, '\\.session-item\\.active');
  assert.doesNotMatch(active, /inset\s+\d+px\s+0\s+0|border-left/);
  assert.match(active, /border-color:\s*color-mix\([^;]+--accent/);
  assert.match(active, /background:\s*color-mix\([^;]+--panel-2[^;]+--panel-3/);
  const lightActive = splitBlock(sidebar, 'html\\[data-theme="light"\\] \\.session-item\\.active,\\s*html\\[data-theme="light"\\] \\.session-item\\.active:hover');
  assert.match(lightActive, /background:\s*var\(--panel-2\)/);
  assert.match(lightActive, /border-color:\s*color-mix\([^;]+--accent/);
});

test('the app animation switch is authoritative over system reduced-motion preferences', () => {
  const styles = fs.readdirSync(stylesDir).filter((name) => name.endsWith('.css'));
  const systemOverrides = styles.filter((name) => /prefers-reduced-motion/.test(read(name)));
  assert.deepEqual(systemOverrides, [], 'system media queries must not disable explicitly enabled app motion');
  const base = read('base.css');
  assert.match(base, /html\[data-motion="off"\][\s\S]*?animation:\s*none\s*!important/);
  assert.match(base, /html\[data-motion="off"\][\s\S]*?transition:\s*none\s*!important/);
});

test('terminal styles preserve pane layout, resizable tracks, and reachable terminal input', () => {
  const terminal = read('terminal.css');
  assert.match(splitBlock(terminal, '#terminal-pane'), /min-height:\s*0/);
  assert.match(splitBlock(terminal, '#terminal'), /min-height:\s*0/);
  const host = splitBlock(terminal, '\\.term-host');
  assert.match(host, /position:\s*absolute/);
  assert.match(host, /inset:\s*[^;]+/);
  assert.match(terminal, /terminal-pane-body \.term-host\.is-mounted/);
  assert.match(terminal, /\.term-host \.xterm \.xterm-viewport\s*\{[\s\S]*?scrollbar-width:\s*none/);
  assert.match(terminal, /\.term-host \.xterm \.xterm-viewport::-webkit-scrollbar\s*\{[\s\S]*?width:\s*0/);
  for (const mode of ['single', 'split-rows-2', 'split-cols-2', 'split-main-left-3', 'grid-2x2']) {
    assert.match(terminal, new RegExp(`#terminal\\[data-layout-mode="${mode}"\\]`), mode);
  }
  const menu = splitBlock(terminal, '\\.terminal-layout-menu');
  assert.match(menu, /top:\s*calc\(100%\s*\+/);
  assert.match(menu, /bottom:\s*auto/);
  const menuZ = Number(menu.match(/z-index:\s*(\d+)/)?.[1]);
  const dividerZ = Number(splitBlock(terminal, '#terminal \\.terminal-pane-divider').match(/z-index:\s*(\d+)/)?.[1]);
  assert.ok(menuZ > dividerZ, 'layout menu z-index must stay above pane dividers');
  assert.match(terminal, /\.term-scroll-bottom/);
  assert.match(terminal, /\.term-scrollbar/);
  assert.match(terminal, /#terminal\[data-layout-mode="split-main-left-3"\] \[data-pane-id="pane-0"\]\s*\{\s*grid-area:\s*1 \/ 1 \/ 4 \/ 2;/);
  assert.match(terminal, /#terminal\[data-layout-mode="split-main-left-3"\] \[data-pane-id="pane-1"\]\s*\{\s*grid-area:\s*1 \/ 3;/);
  assert.match(terminal, /#terminal\[data-layout-mode="split-main-left-3"\] \[data-pane-id="pane-2"\]\s*\{\s*grid-area:\s*3 \/ 3;/);
  assert.match(terminal, /#terminal\[data-layout-mode="grid-2x2"\] \[data-pane-id="pane-3"\]\s*\{\s*grid-area:\s*3 \/ 3;/);
  assert.match(terminal, /terminal-pane-divider-vertical[\s\S]*cursor:\s*col-resize/);
  assert.match(terminal, /terminal-pane-divider-horizontal[\s\S]*cursor:\s*row-resize/);
  assert.match(terminal, /terminal-pane-divider:hover::before/);
  assert.match(terminal, /terminal-pane-divider\.is-dragging::before/);
  assert.match(terminal, /--terminal-split-columns-first/);
  assert.match(terminal, /--terminal-split-rows-first/);
  assert.match(splitBlock(terminal, '#terminal \\.terminal-pane-slot::after'), /pointer-events:\s*none/);
  assert.doesNotMatch(terminal, /\.terminal-pane-slot\.is-focused::after/,
    'focused panes must not stack a full-saturation inner ::after border inside the outer slot border');
  const splitFocused = splitBlock(terminal, '#terminal\\[data-layout-mode\\]:not\\(\\[data-layout-mode="single"\\]\\) \\.terminal-pane-slot\\.is-focused');
  assert.match(splitFocused, /border-color:\s*color-mix\([^;]+--accent/);
  const splitFocusedHeader = splitBlock(terminal, '#terminal\\[data-layout-mode\\]:not\\(\\[data-layout-mode="single"\\]\\) \\.terminal-pane-slot\\.is-focused \\.terminal-pane-header');
  assert.match(splitFocusedHeader, /background:\s*color-mix\([^;]+--accent/);
});

test('compact CLI layout uses a single top row for status and keeps terminal insets small', () => {
  const terminal = read('terminal.css');
  const toolbar = splitBlock(terminal, '#workspace-toolbar');
  assert.match(toolbar, /min-height:\s*32px/);
  assert.doesNotMatch(splitBlock(terminal, '#status-bar'), /border-top:|min-height:|padding:/, 'inline notices must not create a separate vertical band');
  const layout = splitBlock(terminal, '#terminal\\.terminal-layout');
  assert.match(layout, /padding:\s*4px/);
  assert.match(splitBlock(terminal, '#terminal\\[data-layout-mode="single"\\]'), /padding:\s*2px/);
  assert.match(layout, /--terminal-pane-header-height:\s*34px/);
  const header = splitBlock(terminal, '#terminal \\.terminal-pane-header');
  assert.match(header, /flex:\s*0\s+0\s+var\(--terminal-pane-header-height\)/);
  assert.match(splitBlock(terminal, '#terminal \\.terminal-pane-identity'), /display:\s*flex/);
  assert.match(splitBlock(terminal, '#terminal \\.terminal-pane-usage-summary'), /flex-direction:\s*row/);
  assert.match(splitBlock(terminal, '\\.term-host'), /inset:\s*3px\s+2px\s+3px\s+4px/);
  assert.doesNotMatch(terminal, /\.terminal-pane-footer\b/);
  const popover = splitBlock(terminal, '#terminal \\.terminal-pane-usage-details');
  assert.match(popover, /position:\s*fixed/);
  assert.match(popover, /max-height:\s*calc\(100vh/);
});

test('complete selectors are owned by one CSS module', () => {
  const ownership = new Map();
  for (const file of fs.readdirSync(stylesDir).filter((name) => name.endsWith('.css'))) {
    const source = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const block of source.split('}')) {
      const selector = block.split('{')[0].trim();
      if (!selector || selector.startsWith('@')) continue;
      if (!ownership.has(selector)) ownership.set(selector, file);
      else assert.equal(ownership.get(selector), file, selector);
    }
  }
});

test('settings skeleton provides an overlay, dialog, navigation, and panel surface', () => {
  const menus = read('menus.css');
  const html = fs.readFileSync(path.join(sourceDir, 'index.html'), 'utf8');
  assert.match(menus, /#settings-menu\.settings-overlay/);
  assert.match(menus, /\.settings-dialog/);
  assert.match(menus, /\.settings-nav/);
  assert.match(menus, /\.settings-panel/);
  assert.match(html, /id="settings-nav"[^>]*role="tablist"/);
  const overlay = splitBlock(menus, '#settings-menu\\.settings-overlay:not\\(\\[hidden\\]\\)');
  assert.match(overlay, /opacity:\s*1/);
  assert.match(overlay, /visibility:\s*visible/);
  assert.match(menus, /#settings-menu\.settings-overlay\[hidden\]\s*\{[^}]*display:\s*none/);
  assert.match(menus, /\.settings-panel\[hidden\]\s*\{[^}]*display:\s*none/);
  assert.match(splitBlock(menus, '\\.settings-panel:not\\(\\[hidden\\]\\)'), /opacity:\s*1/);
  for (const category of ['appearance', 'terminal', 'update']) {
    assert.match(html, new RegExp(`id="settings-tab-${category}"[\\s\\S]*?role="tab"`));
    assert.match(html, new RegExp(`id="settings-tab-${category}"[\\s\\S]*?aria-controls="settings-panel-${category}"`));
  }
});

test('settings controls expose keyboard focus styling', () => {
  const menus = read('menus.css');
  for (const selector of ['settings-nav button', 'settings-theme-card', 'settings-shell-card', 'settings-font-size-button', 'update-action']) {
    assert.match(menus, new RegExp(selector + ':focus-visible'));
  }
});

test('settings layout adapts to narrow windows and keeps the update progress track', () => {
  const menus = read('menus.css');
  const dialog = splitBlock(menus, '\\.settings-dialog');
  assert.match(dialog, /width:\s*[^;]*vw/);
  assert.match(dialog, /max-height:\s*[^;]*vh/);
  assert.match(menus, /@media\s*\(max-width:\s*[^)]+\)[\s\S]*?\.settings-nav\s*\{[^}]*flex-direction:\s*row/);
  assert.match(splitBlock(menus, '\\.update-progress-region'), /position:\s*relative/);
  assert.match(menus, /\.update-progress-bar\s*\{/);
  assert.match(menus, /\.update-progress-label\s*\{/);
  assert.match(menus, /\.settings-font-size-control[\s\S]*display:\s*flex/);
  assert.match(menus, /\.settings-font-size-button:disabled/);
});

test('token usage popover is pane-local and has a bounded visible surface', () => {
  const terminal = read('terminal.css');
  const html = fs.readFileSync(path.join(sourceDir, 'index.html'), 'utf8');
  assert.match(terminal, /terminal-pane-usage-summary/);
  const details = splitBlock(terminal, '#terminal \\.terminal-pane-usage-details');
  assert.match(details, /position:\s*fixed/);
  assert.match(details, /max-height:\s*[^;]+/);
  assert.match(terminal, /\.terminal-pane-usage-details\[hidden\]\s*\{[^}]*display:\s*none/);
  const shown = splitBlock(terminal, '#terminal \\.terminal-pane-usage-details:not\\(\\[hidden\\]\\)');
  assert.match(shown, /opacity:\s*1/);
  assert.match(shown, /transform:\s*translateY\(0\) scale\(1\)/, 'visible usage details must not rely on motion being enabled');
  assert.doesNotMatch(html, /id="usage-summary"|id="usage-details"/);
  assert.match(html, /id="status-message"/);
});

test('Batch 3 overlays, toast stack, context menu, and sidebar density keep safe layering and focus cues', () => {
  const menus = read('menus.css');
  const sidebar = read('sidebar.css');
  const settingsZ = Number(splitBlock(menus, '#settings-menu\\.settings-overlay').match(/z-index:\s*(\d+)/)?.[1]);
  const reviewOverlayZ = Number(splitBlock(menus, '\\.review-overlay').match(/z-index:\s*(\d+)/)?.[1]);
  const agentRingZ = Number(splitBlock(menus, '\\.agent-ring').match(/z-index:\s*(\d+)/)?.[1]);
  const ctxZ = Number(splitBlock(menus, '#ctx-menu,\\s*\\.terminal-path-menu').match(/z-index:\s*(\d+)/)?.[1]);
  assert.ok(settingsZ > ctxZ, 'settings overlay must stay above context menu');
  assert.ok(settingsZ > agentRingZ, 'settings overlay must stay above agent ring');
  assert.ok(reviewOverlayZ > ctxZ, 'review overlay must stay above context menu');
  assert.ok(reviewOverlayZ > agentRingZ, 'review overlay must stay above agent ring');
  assert.match(menus, /#toast-stack\s*\{/);
  assert.match(menus, /\.toast-item\s*\{/);
  assert.match(menus, /\.terminal-path-preview\s*\{/);
  const ringLabel = splitBlock(menus, '\\.agent-ring-label');
  assert.match(ringLabel, /z-index:\s*[2-9]/);
  const item = splitBlock(sidebar, '\\.session-item');
  const maxHeight = Number(item.match(/max-height:\s*(\d+)px/)?.[1]);
  assert.ok(maxHeight >= 140, 'session card max-height must accommodate wrapped titles and metadata');
  assert.match(sidebar, /\.s-more\[hidden\]/);
  assert.match(sidebar, /#session-search-control:focus-within/);
});

test('exited terminal reserves bottom xterm padding above the exit banner so final lines remain visible', () => {
  const terminal = read('terminal.css');
  const exitedXterm = splitBlock(terminal, '\\.term-host\\.is-exited \\.xterm');
  assert.match(exitedXterm, /padding-bottom:\s*[3-9]\dpx/);
  const exitedScroll = splitBlock(terminal, '\\.term-host\\.is-exited \\.term-scroll-bottom');
  assert.match(exitedScroll, /bottom:\s*[4-9]\dpx/);
});

test('pure session cards float hover actions clear of status indicators and reserve a stable scrollbar gutter', () => {
  const sidebar = read('sidebar.css');
  const item = splitBlock(sidebar, '\\.session-item');
  const verticalPadding = Number(item.match(/padding:\s*(\d+)px\s+\d+px/)?.[1]);
  assert.ok(verticalPadding <= 6, 'session card vertical padding should stay compact');
  assert.doesNotMatch(sidebar, /\.s-provider-name\b|\.s-review-tag\b|\.session-item\.has-unread\s+\.s-name-text/);
  assert.match(sidebar, /\.s-time\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  const indicator = splitBlock(sidebar, '\\.s-indicator');
  assert.match(indicator, /position:\s*relative/);
  assert.match(indicator, /z-index:\s*4/);
  const actions = splitBlock(sidebar, '\\.s-actions');
  assert.match(actions, /position:\s*absolute/);
  assert.match(actions, /opacity:\s*0/);
  assert.match(actions, /pointer-events:\s*none/);
  assert.match(actions, /linear-gradient\([^;]+--session-surface/);
  const offsetActions = splitBlock(sidebar, '\\.session-item:has\\(\\.s-indicator:not\\(\\[hidden\\]\\)\\)\\s+\\.s-actions');
  assert.match(offsetActions, /right:\s*26px/, 'floating actions must shift left of visible status indicators to avoid close misclicks');
  assert.doesNotMatch(sidebar, /\.session-item\.active\s+\.(?:s-actions|s-more|s-close)\b/,
    'selected cards must not pin action buttons open without hover or keyboard focus');
  assert.match(sidebar, /\.session-item:not\(\.review-context\):hover\s+\.s-actions/);
  assert.match(sidebar, /\.session-item:not\(\.review-context\):focus-visible\s+\.s-actions/);
  assert.match(sidebar, /\.session-item:not\(\.review-context\)\s+\.s-actions:focus-within/);
  const coarse = sidebar.match(/@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
  assert.match(coarse, /position:\s*static/, 'coarse pointer must keep actions in flow so they never overlap indicators or titles');
  assert.match(coarse, /opacity:\s*1/);
  assert.match(coarse, /pointer-events:\s*auto/);
  const inlineMeta = splitBlock(sidebar, '\\.session-item\\.inline-meta\\s+\\.s-time');
  assert.match(inlineMeta, /margin-top:\s*-16px/);
  assert.match(inlineMeta, /padding-left:\s*calc\(26px\s*\+\s*var\(--inline-meta-offset,\s*0px\)\)/);
  assert.match(inlineMeta, /pointer-events:\s*none/);
  assert.match(splitBlock(sidebar, '\\.session-item\\.inline-meta\\s+\\.s-time\\s*>\\s*\\*'), /pointer-events:\s*auto/);
  assert.match(splitBlock(sidebar, '#session-list'), /scrollbar-gutter:\s*stable/);
});

test('sidebar filter pills, quota bars, review child spacing, pane context divider, and 6px auto-hide terminal scrollbar keep refined visual contrast', () => {
  const sidebar = read('sidebar.css');
  const quota = read('quota.css');
  const terminal = read('terminal.css');

  // 1. Provider filter popover items clearly distinguish selected (tinted surface + filled check indicator) from unselected (hollow ring).
  assert.match(splitBlock(sidebar, '\\.provider-filter-popover'), /position:\s*absolute/);
  assert.match(splitBlock(sidebar, '\\.provider-filter::after'), /border:\s*1\.5px\s+solid\s+var\(--border-strong\)/);
  assert.match(splitBlock(sidebar, '\\.provider-filter\\.selected::after'), /background:\s*var\(--accent\)/);
  assert.match(splitBlock(sidebar, '\\.provider-filter\\.selected'), /background:\s*color-mix\([^;]+--accent/);

  // 2. Quota bars use desaturated sage green (--quota-ok) and wider vertical spacing between bars.
  assert.match(splitBlock(quota, '\\.quota-summary-fill'), /background:\s*var\(--quota-ok\)/);
  const summaryGap = Number(splitBlock(quota, '\\.quota-summary').match(/gap:\s*(\d+)px/)?.[1]);
  assert.ok(summaryGap >= 11 && summaryGap <= 14, `expected wider quota bar gap, got ${summaryGap}px`);

  // 3. Review child card gets top breathing room and softened connector line.
  assert.match(splitBlock(sidebar, '\\.session-item\\.review-session'), /margin-top:\s*4px/);
  assert.match(splitBlock(sidebar, '\\n\\.review-connection-line'), /stroke:\s*color-mix\([^;]+--border-strong[^;]+transparent\)/);

  // 4. Right pane context is visually separated from the pane title with breathing room and a faint vertical hairline.
  const paneContext = splitBlock(terminal, '\\n\\.terminal-pane-context');
  assert.match(paneContext, /padding-left:\s*[89]px|padding-left:\s*10px/);
  assert.match(paneContext, /border-left:\s*1px\s+solid\s+color-mix\(/);

  // 5. Terminal overlay scrollbar uses a 6px translucent thumb hidden by default and shown only on scroll/scrollbar-hover/drag.
  assert.doesNotMatch(terminal, /\.term-host:hover\s+\.term-scrollbar/, 'resting cursor inside terminal must keep scrollbar hidden');
  assert.match(terminal, /\.term-scrollbar:hover:not\(\[hidden\]\)/);
  assert.match(splitBlock(terminal, '\\.term-scrollbar-thumb'), /width:\s*6px/);
});

test('wrapped session rows align badge, first line, status indicator, and hover actions along the first-line midline, and review hover circuits light up smoothly', () => {
  const sidebar = read('sidebar.css');
  const themes = read('themes.css');

  // First-line midline alignment: badge (20px), title line 1 (padding-top 2px + line-height 16px), indicator (20px flex-start), actions (top 5px, 20px).
  assert.match(splitBlock(sidebar, '\\.badge'), /height:\s*20px/);
  const nameText = splitBlock(sidebar, '\\.s-name-text');
  assert.match(nameText, /line-height:\s*16px/);
  assert.match(nameText, /padding-top:\s*2px/);
  const indicator = splitBlock(sidebar, '\\.s-indicator');
  assert.match(indicator, /align-self:\s*flex-start/);
  assert.match(indicator, /height:\s*20px/);
  const actions = splitBlock(sidebar, '\\.s-actions');
  assert.match(actions, /top:\s*5px/);
  assert.match(actions, /height:\s*20px/);

  // Hover circuit highlight transitions in 150ms into the soft theme blue token defined in both dark and light themes.
  const darkBlock = splitBlock(themes, ':root');
  const lightBlock = splitBlock(themes, 'html\\[data-theme="light"\\]');
  assert.match(darkBlock, /--review-circuit:\s*#[0-9a-f]{6}/i);
  assert.match(lightBlock, /--review-circuit:\s*#[0-9a-f]{6}/i);
  const circuit = splitBlock(sidebar, '\\.review-connection-circuit');
  assert.match(circuit, /stroke:\s*var\(--review-circuit/);
  assert.match(circuit, /opacity:\s*0/);
  assert.match(circuit, /transition:\s*opacity\s+150ms\s+ease/);
  assert.match(splitBlock(sidebar, '\\.review-connection\\[data-hovered="true"\\]\\s+\\.review-connection-circuit'), /opacity:\s*\.92/);
});

test('sidebar brand trigger hosts the enlarged inverted icon for agent filtering while search restores its search icon below', () => {
  const html = fs.readFileSync(path.join(sourceDir, 'index.html'), 'utf8');
  const brand = html.match(/<div id="sidebar-brand">([\s\S]*?)<\/div>\s*<label id="session-search-control"/)?.[1] || '';
  assert.match(brand, /id="btn-provider-filter"/);
  assert.match(brand, /class="brand-filter-icon"/);
  assert.match(brand, /id="provider-filter-popover"[^>]*hidden/);
  const searchBox = html.match(/<label id="session-search-control">([\s\S]*?)<\/label>/)?.[1] || '';
  assert.match(searchBox, /<svg[^>]*class="search-icon"/);
  assert.doesNotMatch(searchBox, /brand-filter-icon|search-brand-icon/);

  const sidebar = read('sidebar.css');
  const brandIcon = splitBlock(sidebar, '\\n\\.brand-filter-icon');
  assert.match(brandIcon, /background-image:\s*url\(['"]\.\.\/assets\/one-white\.png['"]\)/);
  const iconWidth = Number(brandIcon.match(/width:\s*(\d+)px/)?.[1]);
  assert.ok(iconWidth >= 30, `expected enlarged brand icon, got ${iconWidth}px`);
  assert.match(splitBlock(sidebar, 'html\\[data-theme="light"\\]\\s+\\.brand-filter-icon'), /background-image:\s*url\(['"]\.\.\/assets\/one-night\.png['"]\)/);
  assert.equal(fs.existsSync(path.join(sourceDir, 'assets/one-night.png')), true);
  assert.equal(fs.existsSync(path.join(sourceDir, 'assets/one-white.png')), true);
});
