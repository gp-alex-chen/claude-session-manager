import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = (file) => fs.readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');

test('workspace starts immediately and keeps theme switching in its existing toolbar', () => {
  const html = source('index.html');
  assert.doesNotMatch(html, /id="app-header"|app-brand|AGENT WORKSPACE|一个工作区，多种可能/);
  const toolbar = html.slice(html.indexOf('id="workspace-toolbar"'), html.indexOf('id="terminal"'));
  assert.match(toolbar, /id="btn-theme-toggle"/);
  assert.equal([...html.matchAll(/id="btn-theme-toggle"/g)].length, 1);
  assert.ok(html.indexOf('id="session-search-control"') < html.indexOf('id="provider-filters"'));
  const footer = html.slice(html.indexOf('id="sidebar-footer"'), html.indexOf('</aside>'));
  assert.ok(footer.indexOf('id="account-quota"') < footer.indexOf('id="btn-settings"'));
  assert.match(footer, /id="btn-hidden"/);
  assert.doesNotMatch(source('styles/base.css'), /app-header|app-brand/);
});

test('workbench retains inline context, neutral selection and pane identity', () => {
  const terminal = source('styles/terminal.css');
  assert.match(terminal, /#workspace-context\s*\{[^}]*display:\s*flex/);
  assert.match(source('styles/sidebar.css'), /\.session-item\.active\s*\{[^}]*background:\s*var\(--panel-2\)/);
  assert.match(source('panes/view.js'), /terminal-pane-identity/);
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
