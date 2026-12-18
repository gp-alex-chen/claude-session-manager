import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = (file) => fs.readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');

test('the toolbar replaces the title bar and native controls stay outside the inert workspace', () => {
  const html = source('index.html');
  const controls = html.slice(html.indexOf('id="window-controls"'), html.indexOf('id="archive-overlay"'));
  assert.match(html, /<\/main>\s*<\/div>\s*<div id="window-controls"/);
  for (const action of ['minimize', 'maximize', 'close']) {
    assert.match(controls, new RegExp('<button id="btn-window-' + action + '"[^>]*aria-label='));
  }
  const styles = source('styles/terminal.css');
  assert.match(styles, /(?:^|\n)#window-controls\s*\{[^}]*background:\s*var\(--bar-bg\)/,
    'window icons need the toolbar surface even over a dark modal backdrop');
  assert.match(styles, /#workspace-toolbar\s*\{[^}]*--wails-draggable:\s*drag\b/);
  assert.match(styles, /#workspace-toolbar button[^{]*\.terminal-layout-control\s*\{[^}]*--wails-draggable:\s*no-drag\b/);
});

test('theme switching is a unique workspace toolbar control and brand filter precedes search', () => {
  const html = source('index.html');
  const toolbar = html.slice(html.indexOf('id="workspace-toolbar"'), html.indexOf('id="terminal"'));
  assert.match(toolbar, /<button[^>]*id="btn-theme-toggle"[^>]*aria-label=/);
  assert.equal([...html.matchAll(/id="btn-theme-toggle"/g)].length, 1);
  assert.ok(html.indexOf('id="btn-provider-filter"') >= 0);
  assert.ok(html.indexOf('id="provider-filter-popover"') > html.indexOf('id="btn-provider-filter"'));
  assert.ok(html.indexOf('id="provider-filters"') > html.indexOf('id="provider-filter-popover"'));
  assert.ok(html.indexOf('id="session-search-control"') > html.indexOf('id="provider-filters"'));
});

test('global notifications and the live workspace summary share the top toolbar without a bottom row', () => {
  const html = source('index.html');
  const terminal = html.indexOf('id="terminal"');
  const toolbar = html.slice(html.indexOf('id="workspace-toolbar"'), terminal);
  assert.match(toolbar, /<div id="status-bar"[^>]*role="status"[^>]*aria-live="polite"[^>]*>[\s\S]*?id="status-message"[\s\S]*?id="workspace-summary"/);
  assert.doesNotMatch(html.slice(terminal), /id="status-bar"|id="status-message"|id="workspace-summary"/);
  for (const id of ['status-bar', 'status-message', 'workspace-summary']) {
    assert.equal([...html.matchAll(new RegExp(`id="${id}"`, 'g'))].length, 1);
  }
});
