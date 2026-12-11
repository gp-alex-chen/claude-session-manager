import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const indexHTML = fs.readFileSync(path.join(sourceDir, 'index.html'), 'utf8');
const sidebarCSS = fs.readFileSync(path.join(sourceDir, 'styles/sidebar.css'), 'utf8');

test('project navigation mounts its controls once above the session list', () => {
  const match = indexHTML.match(/<section id="project-bar"[\s\S]*?<\/section>/);
  assert.ok(match, 'project bar must exist');
  assert.ok(indexHTML.indexOf('id="project-bar"') < indexHTML.indexOf('id="session-list"'));
  for (const id of ['btn-eye', 'btn-add-project', 'btn-opened-only']) {
    assert.match(match[0], new RegExp(`<button[^>]*id="${id}"`));
    assert.equal([...indexHTML.matchAll(new RegExp(`id="${id}"`, 'g'))].length, 1);
  }
  const header = indexHTML.match(/<div id="sidebar-header">[\s\S]*?<label id="session-search-control"/)?.[0] || '';
  assert.ok(header);
  assert.doesNotMatch(header, /id="btn-eye"|id="btn-hidden"/);
});

test('project and group new-session controls remain visible and clickable without hover', () => {
  for (const selector of ['\\.project-bar-actions', '\\.plus']) {
    const block = sidebarCSS.match(new RegExp(selector + '\\s*\\{([^}]*)\\}'))?.[1] || '';
    assert.ok(block, selector + ' must have default styling');
    const opacity = block.match(/(?:^|;)\s*opacity:\s*([^;]+)/)?.[1];
    assert.notEqual(Number.parseFloat(opacity), 0, selector + ' is transparent by default');
    assert.doesNotMatch(block, /(?:pointer-events:\s*none|display:\s*none|visibility:\s*hidden)\s*(?:;|$)/);
  }
});

test('favorited project folder icons have a distinct visual state', () => {
  const normal = sidebarCSS.match(/\.folder-icon\s*\{([^}]*)\}/)?.[1] || '';
  const favorite = sidebarCSS.match(/\.folder-icon\.favorite\s*\{([^}]*)\}/)?.[1] || '';
  const styles = [...favorite.matchAll(/((?:color|background|outline|border)[\w-]*):\s*([^;]+)/g)];
  const regularStyles = new Map([...normal.matchAll(/([\w-]+):\s*([^;]+)/g)].map(([, property, value]) => [property, value.trim()]));
  assert.ok(styles.some(([, property, value]) => regularStyles.get(property) !== value.trim()), 'favorite must differ from the regular icon');
});

test('folded group rows are hidden and cannot receive pointer interaction', () => {
  const hidden = sidebarCSS.match(/\.group\.collapsed\s+\.group-body\s+\.session-item\.fold-hidden\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(hidden, /max-height:\s*0(?:px)?\s*(?:;|$)/);
  assert.match(hidden, /opacity:\s*0(?:\.0+)?\s*(?:;|$)/);
  assert.match(hidden, /pointer-events:\s*none/);
});
