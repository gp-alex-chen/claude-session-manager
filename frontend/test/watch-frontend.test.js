import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startFrontendWatch } from '../scripts/watch-frontend.js';

function waitFor(predicate, { timeoutMs = 5000, intervalMs = 25, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      try {
        const value = predicate();
        if (value) {
          resolve(value);
          return;
        }
      } catch (error) {
        reject(error);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test('watch-frontend withholds dist/index.html on failed initial build and publishes all entry files after recovery', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'theone-watch-fail-'));
  const srcDir = path.join(root, 'src');
  const distDir = path.join(root, 'dist');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(path.join(srcDir, 'index.html'), '<!doctype html><link rel="stylesheet" href="main.css"><script src="main.js"></script>');
  writeFileSync(path.join(srcDir, 'style.css'), "@import './does-not-exist.css';\nbody { color: red; }\n");
  writeFileSync(path.join(srcDir, 'main.js'), "import './style.css';\nconsole.log('boot');\n");

  const builds = [];
  const watcher = await startFrontendWatch({
    rootDir: root,
    logLevel: 'silent',
    onBuild: (result) => builds.push({ errors: result.errors.length }),
  });

  try {
    await waitFor(() => builds.length >= 1, { label: 'initial failed build' });
    assert.ok(builds[0].errors > 0, 'initial build should fail on missing CSS import');
    assert.equal(existsSync(path.join(distDir, 'index.html')), false, 'index.html must not be published before first successful build');
    assert.equal(existsSync(path.join(distDir, 'main.js')), false);
    assert.equal(existsSync(path.join(distDir, 'main.css')), false);

    // Editing src/index.html while the initial build is still broken must not leak dist/index.html.
    const updatedHtml = '<!doctype html><meta name="rev" content="2"><link rel="stylesheet" href="main.css"><script src="main.js"></script>';
    writeFileSync(path.join(srcDir, 'index.html'), updatedHtml);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(existsSync(path.join(distDir, 'index.html')), false);

    // Fix CSS so build succeeds: dist/index.html, dist/main.js, and dist/main.css must all appear.
    const countBeforeFix = builds.length;
    writeFileSync(path.join(srcDir, 'style.css'), 'body { color: green; }\n');
    await waitFor(() => builds.length > countBeforeFix && builds.at(-1).errors === 0, { label: 'recovered build' });

    assert.equal(existsSync(path.join(distDir, 'index.html')), true);
    assert.equal(existsSync(path.join(distDir, 'main.js')), true);
    assert.equal(existsSync(path.join(distDir, 'main.css')), true);
    assert.equal(readFileSync(path.join(distDir, 'index.html'), 'utf8'), updatedHtml);
    assert.match(readFileSync(path.join(distDir, 'main.css'), 'utf8'), /color:\s*green/);
  } finally {
    await watcher.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('watch-frontend syncs subsequent src/index.html edits and recovers cleanly after a mid-session build error', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'theone-watch-sync-'));
  const srcDir = path.join(root, 'src');
  const distDir = path.join(root, 'dist');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(path.join(srcDir, 'index.html'), '<!doctype html><title>v1</title><link rel="stylesheet" href="main.css"><script src="main.js"></script>');
  writeFileSync(path.join(srcDir, 'style.css'), 'body { color: #111; }\n');
  writeFileSync(path.join(srcDir, 'main.js'), "import './style.css';\nwindow.__v = 1;\n");

  const builds = [];
  const watcher = await startFrontendWatch({
    rootDir: root,
    logLevel: 'silent',
    onBuild: (result) => builds.push({ errors: result.errors.length }),
  });

  try {
    await waitFor(() => builds.length >= 1 && builds.at(-1).errors === 0, { label: 'initial successful build' });
    assert.match(readFileSync(path.join(distDir, 'index.html'), 'utf8'), /<title>v1<\/title>/);

    // Editing src/index.html after initial build must sync to dist/index.html automatically.
    writeFileSync(path.join(srcDir, 'index.html'), '<!doctype html><title>v2</title><link rel="stylesheet" href="main.css"><script src="main.js"></script>');
    await waitFor(
      () => readFileSync(path.join(distDir, 'index.html'), 'utf8').includes('<title>v2</title>'),
      { label: 'dist/index.html update' },
    );

    // Mid-session CSS build failure followed by recovery produces fresh CSS and keeps updated HTML.
    const beforeBreak = builds.length;
    writeFileSync(path.join(srcDir, 'style.css'), "@import './broken.css';\nbody { color: #222; }\n");
    await waitFor(() => builds.length > beforeBreak && builds.at(-1).errors > 0, { label: 'mid-session error build' });

    const beforeRecover = builds.length;
    writeFileSync(path.join(srcDir, 'style.css'), 'body { color: #333; }\n');
    await waitFor(() => builds.length > beforeRecover && builds.at(-1).errors === 0, { label: 'mid-session recovery build' });

    assert.match(readFileSync(path.join(distDir, 'main.css'), 'utf8'), /#333/);
    assert.match(readFileSync(path.join(distDir, 'index.html'), 'utf8'), /<title>v2<\/title>/);
  } finally {
    await watcher.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
