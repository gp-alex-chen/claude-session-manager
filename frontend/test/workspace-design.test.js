import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = (file) => fs.readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');

test('theme switching is a unique workspace toolbar control and search precedes provider filters', () => {
  const html = source('index.html');
  const toolbar = html.slice(html.indexOf('id="workspace-toolbar"'), html.indexOf('id="terminal"'));
  assert.match(toolbar, /<button[^>]*id="btn-theme-toggle"[^>]*aria-label=/);
  assert.equal([...html.matchAll(/id="btn-theme-toggle"/g)].length, 1);
  assert.ok(html.indexOf('id="session-search-control"') >= 0);
  assert.ok(html.indexOf('id="session-search-control"') < html.indexOf('id="provider-filters"'));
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
