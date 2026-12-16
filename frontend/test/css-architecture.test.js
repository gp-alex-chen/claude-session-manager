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

test('working status retains the shared provider color, with a quiet pulse on the small status dot instead of a spinning logo', () => {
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
  const dot = splitBlock(sidebar, '\\.s-status\\[data-status="working"\\]::before');
  assert.match(dot, /background:\s*var\(--provider-color/);
  assert.match(dot, /animation:\s*working-status-pulse\s+4s\s+[^;]*\binfinite\b/);
  assert.match(sidebar, /@keyframes working-status-pulse\s*\{\s*0%,\s*25%,\s*100%\s*\{[^}]*transparent/,
    'the final three quarters of the cycle must be quiet');
  assert.match(splitBlock(sidebar, '\\.s-status\\[data-status="working"\\]'), /color:\s*var\(--text\)/,
    'small status text must use a readable foreground rather than the logo color');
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
  assert.match(splitBlock(terminal, '#terminal \\.terminal-pane-slot\\.is-focused::after'), /border-color:\s*[^;]+/);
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

test('compact session cards omit redundant text tags, keep single-line metadata, and anchor actions on the metadata row', () => {
  const sidebar = read('sidebar.css');
  const item = splitBlock(sidebar, '\\.session-item');
  const verticalPadding = Number(item.match(/padding:\s*(\d+)px\s+\d+px/)?.[1]);
  assert.ok(verticalPadding <= 6, 'session card vertical padding should stay compact');
  const meta = splitBlock(sidebar, '\\.s-time');
  assert.match(meta, /flex-wrap:\s*nowrap/);
  assert.match(meta, /margin-top:\s*[0-2]px/);
  assert.doesNotMatch(sidebar, /\.s-provider-name\b|\.s-review-tag\b/);
  const actions = splitBlock(sidebar, '\\.s-more,\\s*\\.s-close');
  assert.match(actions, /position:\s*absolute/);
  assert.match(actions, /bottom:\s*\d+px/);
  // Secondary time/recovery hint must shrink before primary status and background task count.
  const timeVal = splitBlock(sidebar, '\\.s-time-value');
  assert.match(timeVal, /flex:\s*1\s+1\s+0/);
  // Status row takes over state glyphs and animations while left brand icon stays intact.
  assert.match(splitBlock(sidebar, '\\.s-status\\[data-status="blocked"\\]::before'), /content:\s*'⚠'/);
  assert.match(splitBlock(sidebar, '\\.s-status\\[data-status="blocked"\\]::before'), /color:\s*var\(--live-orange\)/);
  assert.match(splitBlock(sidebar, '\\.s-status\\[data-status="failed"\\]::before'), /content:\s*'⚠'/);
  assert.match(splitBlock(sidebar, '\\.s-status\\[data-status="failed"\\]::before'), /color:\s*var\(--danger\)/);
  assert.match(splitBlock(sidebar, '\\.s-status\\[data-status="interrupted"\\]::before'), /content:\s*'■'/);
  assert.match(splitBlock(sidebar, '\\.s-status\\.ended-anim'), /animation:\s*status-ended-flash/);
  assert.match(sidebar, /(?:^|\n)\.s-unread\s*\{[^}]*animation:\s*unread-pulse/);
  // Coarse pointer always reserves space for visible close buttons even on unselected rows.
  const coarse = sidebar.match(/@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
  assert.match(coarse, /\.s-close\s*\{\s*visibility:\s*visible;/);
  assert.match(coarse, /:has\(\.s-close:not\(\[hidden\]\)\)\s+\.s-time\s*\{\s*padding-right:\s*24px;/);
  // Multi-line titles that have spare room on line 2 pull metadata inline after the wrapped text.
  const inlineMeta = splitBlock(sidebar, '\\.session-item\\.inline-meta\\s+\\.s-time');
  assert.match(inlineMeta, /margin-top:\s*-16px/);
  assert.match(inlineMeta, /padding-left:\s*calc\(26px\s*\+\s*var\(--inline-meta-offset,\s*0px\)\)/);
  assert.match(inlineMeta, /pointer-events:\s*none/);
  assert.match(splitBlock(sidebar, '\\.session-item\\.inline-meta\\s+\\.s-time\\s*>\\s*\\*'), /pointer-events:\s*auto/);
});
