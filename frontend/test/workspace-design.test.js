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

test('approved workbench uses card spacing, neutral selection and two-line pane identity', () => {
  const terminal = source('styles/terminal.css');
  assert.match(terminal, /#workspace-toolbar\s*\{[^}]*min-height:\s*40px/);
  assert.match(terminal, /#workspace-context\s*\{[^}]*display:\s*flex/);
  assert.match(terminal, /#terminal\.terminal-layout\s*\{[^}]*padding:\s*14px/);
  assert.match(terminal, /#terminal \.terminal-pane-slot\s*\{[^}]*border-radius:\s*var\(--radius\)/);
  assert.match(source('styles/sidebar.css'), /\.session-item\.active\s*\{[^}]*background:\s*var\(--panel-2\)/);
  assert.match(source('panes/view.js'), /terminal-pane-identity/);
});
