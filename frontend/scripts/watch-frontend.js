import { context } from 'esbuild';
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function startFrontendWatch({
  rootDir = process.cwd(),
  entryPoint = 'src/main.js',
  htmlSrc = 'src/index.html',
  outDir = 'dist',
  logLevel = 'info',
  onBuild,
  onHtmlSynced,
  onError,
} = {}) {
  const absEntry = path.resolve(rootDir, entryPoint);
  const absHtmlSrc = path.resolve(rootDir, htmlSrc);
  const absOutDir = path.resolve(rootDir, outDir);
  const absHtmlDest = path.join(absOutDir, 'index.html');
  const htmlBase = path.basename(absHtmlSrc).toLowerCase();

  let hasSucceededOnce = false;
  let htmlTimer = null;
  let closed = false;

  function syncHtml(force = false) {
    if (closed) return false;
    try {
      const nextBytes = readFileSync(absHtmlSrc);
      if (!force && existsSync(absHtmlDest)) {
        const prevBytes = readFileSync(absHtmlDest);
        if (prevBytes.equals(nextBytes)) return false;
      }
      mkdirSync(absOutDir, { recursive: true });
      writeFileSync(absHtmlDest, nextBytes);
      onHtmlSynced?.(absHtmlDest);
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    }
  }

  const ctx = await context({
    entryPoints: [absEntry],
    bundle: true,
    outfile: path.join(absOutDir, 'main.js'),
    loader: { '.png': 'dataurl' },
    sourcemap: true,
    logLevel,
    plugins: [{
      name: 'sync-entry-html',
      setup(build) {
        build.onEnd((result) => {
          const ok = !result.errors || result.errors.length === 0;
          if (ok) {
            hasSucceededOnce = true;
            syncHtml(false);
          }
          onBuild?.(result);
        });
      },
    }],
  });

  let htmlWatcher = null;
  try {
    htmlWatcher = watch(path.dirname(absHtmlSrc), { persistent: false }, (_eventType, filename) => {
      if (closed || !hasSucceededOnce) return;
      if (filename && path.basename(String(filename)).toLowerCase() !== htmlBase) return;
      if (htmlTimer) clearTimeout(htmlTimer);
      htmlTimer = setTimeout(() => {
        htmlTimer = null;
        if (!closed && hasSucceededOnce) syncHtml(false);
      }, 40);
    });
    htmlWatcher.on('error', (error) => onError?.(error));
  } catch (error) {
    onError?.(error);
  }

  await ctx.watch();

  async function stop() {
    if (closed) return;
    closed = true;
    if (htmlTimer) {
      clearTimeout(htmlTimer);
      htmlTimer = null;
    }
    try {
      htmlWatcher?.close();
    } catch {
      // Ignore watcher close errors during shutdown.
    }
    htmlWatcher = null;
    await ctx.dispose();
  }

  return { stop, syncHtml };
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  let watcher;
  const shutdown = async () => {
    await watcher?.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  watcher = await startFrontendWatch({
    onHtmlSynced: (dest) => console.log(`[watch] synced ${path.relative(process.cwd(), dest)}`),
    onError: (error) => console.error('[watch] html sync error:', error?.message || error),
  });
}
