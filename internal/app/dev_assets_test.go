package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/winwatch"
	wailsassetserver "github.com/wailsapp/wails/v2/pkg/assetserver"
)

type stubRuntimeAssets struct{}

func (stubRuntimeAssets) DesktopIPC() []byte       { return []byte("/*ipc*/") }
func (stubRuntimeAssets) WebsocketIPC() []byte     { return []byte("/*ws-ipc*/") }
func (stubRuntimeAssets) RuntimeDesktopJS() []byte { return []byte("/*runtime*/") }

func TestResolveFrontendAssetsFallsBackCleanly(t *testing.T) {
	embedded := fstest.MapFS{
		"index.html": {Data: []byte("<html>embedded</html>")},
	}

	t.Run("empty env uses embedded silently", func(t *testing.T) {
		var logs []string
		opts, dir, notice := ResolveFrontendAssets(embedded, "   ", func(msg string) { logs = append(logs, msg) })
		if dir != "" || notice != "" || len(logs) != 0 {
			t.Fatalf("got dir=%q notice=%q logs=%v, want all empty", dir, notice, logs)
		}
		if opts.Assets == nil || opts.Handler != nil {
			t.Fatalf("expected plain embedded options, got %+v", opts)
		}
	})

	t.Run("missing directory falls back with warning", func(t *testing.T) {
		missing := filepath.Join(t.TempDir(), "does-not-exist")
		var logs []string
		opts, dir, notice := ResolveFrontendAssets(embedded, missing, func(msg string) { logs = append(logs, msg) })
		if dir != "" || opts.Handler != nil {
			t.Fatalf("expected embedded fallback, got dir=%q handler=%v", dir, opts.Handler != nil)
		}
		if !strings.Contains(notice, "THEONE_FRONTEND_DIR") || len(logs) != 1 {
			t.Fatalf("expected fallback warning log, got notice=%q logs=%v", notice, logs)
		}
	})

	t.Run("file path instead of directory falls back", func(t *testing.T) {
		filePath := filepath.Join(t.TempDir(), "not-a-dir")
		if err := os.WriteFile(filePath, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		opts, dir, notice := ResolveFrontendAssets(embedded, filePath, nil)
		if dir != "" || opts.Handler != nil || !strings.Contains(notice, "不是目录") {
			t.Fatalf("got dir=%q handler=%v notice=%q", dir, opts.Handler != nil, notice)
		}
	})

	t.Run("directory missing index.html falls back", func(t *testing.T) {
		emptyDir := t.TempDir()
		opts, dir, notice := ResolveFrontendAssets(embedded, emptyDir, nil)
		if dir != "" || opts.Handler != nil || !strings.Contains(notice, "缺少 index.html") {
			t.Fatalf("got dir=%q handler=%v notice=%q", dir, opts.Handler != nil, notice)
		}
	})

	t.Run("first build failure with only index.html falls back then recovers once assets exist", func(t *testing.T) {
		distDir := t.TempDir()
		entryHTML := `<!doctype html><html><head>
			<!-- <script src="commented-missing.js"></script> -->
			<link rel="stylesheet" href="main.css">
			<link rel="stylesheet" href="https://example.com/external.css">
			<link rel="icon" href="missing-favicon.ico">
		</head><body>
			<script>const decoy = '<script src="inline-decoy.js">';</script>
			<script src="/wails/runtime.js"></script>
			<script src="main.js"></script>
		</body></html>`
		if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte(entryHTML), 0o600); err != nil {
			t.Fatal(err)
		}

		// Missing main.css and main.js must fall back with a clear warning.
		var logs []string
		opts, dir, notice := ResolveFrontendAssets(embedded, distDir, func(msg string) { logs = append(logs, msg) })
		if dir != "" || opts.Handler != nil {
			t.Fatalf("expected fallback when entry assets are missing, got dir=%q handler=%v", dir, opts.Handler != nil)
		}
		if !strings.Contains(notice, "main.css") || !strings.Contains(notice, "main.js") || len(logs) != 1 {
			t.Fatalf("expected missing asset names in warning, got notice=%q logs=%v", notice, logs)
		}

		// Empty 0-byte main.js must still fall back.
		if err := os.WriteFile(filepath.Join(distDir, "main.css"), []byte("body{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(distDir, "main.js"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		opts, dir, notice = ResolveFrontendAssets(embedded, distDir, nil)
		if dir != "" || opts.Handler != nil || !strings.Contains(notice, "main.js") {
			t.Fatalf("expected fallback for 0-byte main.js, got dir=%q notice=%q", dir, notice)
		}

		// Once build succeeds and both assets are readable and non-empty, external dir activates.
		if err := os.WriteFile(filepath.Join(distDir, "main.js"), []byte("console.log('ready');"), 0o600); err != nil {
			t.Fatal(err)
		}
		opts, dir, notice = ResolveFrontendAssets(embedded, distDir, nil)
		wantDir, err := filepath.Abs(distDir)
		if err != nil {
			t.Fatal(err)
		}
		if dir != wantDir || opts.Assets != nil || opts.Handler == nil || !strings.Contains(notice, "已启用外置前端热更新目录") {
			t.Fatalf("expected recovery after build completion, got dir=%q handler=%v notice=%q", dir, opts.Handler != nil, notice)
		}
	})

	t.Run("self-contained html without external dependencies activates external dir", func(t *testing.T) {
		distDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte("<html><body><style>body{color:red}</style>disk</body></html>"), 0o600); err != nil {
			t.Fatal(err)
		}
		var logs []string
		opts, dir, notice := ResolveFrontendAssets(embedded, distDir, func(msg string) { logs = append(logs, msg) })
		wantDir, err := filepath.Abs(distDir)
		if err != nil {
			t.Fatal(err)
		}
		if dir != wantDir || opts.Assets != nil || opts.Handler == nil {
			t.Fatalf("got dir=%q assets=%v handler=%v", dir, opts.Assets != nil, opts.Handler != nil)
		}
		if err := opts.Validate(); err != nil {
			t.Fatalf("Wails options.Validate failed: %v", err)
		}
		if !strings.Contains(notice, "已启用外置前端热更新目录") || len(logs) != 1 {
			t.Fatalf("got notice=%q logs=%v", notice, logs)
		}
	})
}

func TestDevFrontendAssetServerServesLiveUpdatesAndInjectsWailsRuntime(t *testing.T) {
	parentDir := t.TempDir()
	distDir := filepath.Join(parentDir, "dist")
	if err := os.MkdirAll(distDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(parentDir, "secret.txt"), []byte("nope"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte("<!doctype html><html><head><link rel=\"stylesheet\" href=\"main.css\"></head><body><script src=\"main.js\"></script></body></html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	cssPath := filepath.Join(distDir, "main.css")
	if err := os.WriteFile(cssPath, []byte("body { color: red; }"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "main.js"), []byte("console.log('ok');"), 0o600); err != nil {
		t.Fatal(err)
	}

	embedded := fstest.MapFS{"index.html": {Data: []byte("<html>embedded</html>")}}
	opts, dir, _ := ResolveFrontendAssets(embedded, distDir, nil)
	if dir == "" {
		t.Fatal("expected external dir to be active")
	}
	server, err := wailsassetserver.NewAssetServer("{}", *opts, false, nil, stubRuntimeAssets{})
	if err != nil {
		t.Fatalf("NewAssetServer failed: %v", err)
	}

	// Root index must inject Wails runtime/IPC scripts and keep no-store headers.
	idxRec := httptest.NewRecorder()
	server.ServeHTTP(idxRec, httptest.NewRequest(http.MethodGet, "/", nil))
	if idxRec.Code != http.StatusOK {
		t.Fatalf("index status = %d, want 200", idxRec.Code)
	}
	if !strings.Contains(idxRec.Header().Get("Cache-Control"), "no-store") {
		t.Fatalf("index Cache-Control = %q, want no-store", idxRec.Header().Get("Cache-Control"))
	}
	idxBody := idxRec.Body.String()
	if !strings.Contains(idxBody, "/wails/runtime.js") || !strings.Contains(idxBody, "/wails/ipc.js") {
		t.Fatalf("index missing Wails runtime injection: %q", idxBody)
	}

	// JS serves with explicit text/javascript MIME regardless of Windows registry.
	jsRec := httptest.NewRecorder()
	server.ServeHTTP(jsRec, httptest.NewRequest(http.MethodGet, "/main.js", nil))
	if jsRec.Code != http.StatusOK || !strings.HasPrefix(jsRec.Header().Get("Content-Type"), "text/javascript") {
		t.Fatalf("js response status=%d type=%q", jsRec.Code, jsRec.Header().Get("Content-Type"))
	}

	// CSS serves live disk bytes and ignores conditional caching headers.
	futureDate := time.Now().UTC().Add(time.Hour).Format(http.TimeFormat)
	req1 := httptest.NewRequest(http.MethodGet, "/main.css?t=100-1", nil)
	req1.Header.Set("If-Modified-Since", futureDate)
	req1.Header.Set("If-None-Match", `"stale-etag"`)
	rec1 := httptest.NewRecorder()
	server.ServeHTTP(rec1, req1)

	if rec1.Code != http.StatusOK {
		t.Fatalf("first CSS status = %d, want 200", rec1.Code)
	}
	if !strings.Contains(rec1.Header().Get("Cache-Control"), "no-store") || rec1.Header().Get("Pragma") != "no-cache" {
		t.Fatalf("unexpected cache headers: %v", rec1.Header())
	}
	if !strings.HasPrefix(rec1.Header().Get("Content-Type"), "text/css") {
		t.Fatalf("CSS Content-Type = %q", rec1.Header().Get("Content-Type"))
	}
	if body := rec1.Body.String(); body != "body { color: red; }" {
		t.Fatalf("first CSS body = %q", body)
	}

	if err := os.WriteFile(cssPath, []byte("body { color: green; }"), 0o600); err != nil {
		t.Fatal(err)
	}
	req2 := httptest.NewRequest(http.MethodGet, "/main.css?t=200-2", nil)
	req2.Header.Set("If-Modified-Since", futureDate)
	rec2 := httptest.NewRecorder()
	server.ServeHTTP(rec2, req2)

	if rec2.Code != http.StatusOK || rec2.Body.String() != "body { color: green; }" {
		t.Fatalf("updated CSS status=%d body=%q", rec2.Code, rec2.Body.String())
	}

	// Path traversal cannot escape distDir.
	escRec := httptest.NewRecorder()
	server.ServeHTTP(escRec, httptest.NewRequest(http.MethodGet, "/../secret.txt", nil))
	if escRec.Code != http.StatusNotFound {
		t.Fatalf("traversal status = %d, want 404", escRec.Code)
	}
}

func TestDevCSSWatchDebouncesTrailingBurstAndMatchesOnlyMainCSS(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		changes := make(chan struct{}, 8)
		registered, done := make(chan struct{}), make(chan struct{})
		updates := make(chan struct{}, 8)
		open := func(_ context.Context, root string, match func(string) bool, opts ...winwatch.Options) (<-chan struct{}, error) {
			if root != "fixture-dist" || len(opts) != 0 {
				t.Errorf("unexpected watch args: root=%q opts=%+v", root, opts)
			}
			if !match("main.css") || !match("MAIN.CSS") || !match("./main.css") {
				t.Error("matcher rejected main.css")
			}
			if match("main.js") || match("main.css.map") || match("index.html") || match("nested\\main.css") {
				t.Error("matcher accepted unrelated file")
			}
			close(registered)
			return changes, nil
		}
		go func() {
			runDevCSSWatch(ctx, "fixture-dist", devCSSDebounce, devCSSWatchRetry, open, nil, func() {
				updates <- struct{}{}
			})
			close(done)
		}()
		<-registered

		// Rapid burst of events resets trailing debounce so esbuild finishes flushing.
		changes <- struct{}{}
		<-time.After(devCSSDebounce - 10*time.Millisecond)
		changes <- struct{}{}
		synctest.Wait()
		if len(updates) != 0 {
			t.Fatal("debounce fired before trailing quiet window")
		}
		<-time.After(devCSSDebounce - 10*time.Millisecond)
		synctest.Wait()
		if len(updates) != 0 {
			t.Fatal("debounce did not reset on second event")
		}
		<-time.After(10 * time.Millisecond)
		synctest.Wait()
		if len(updates) != 1 {
			t.Fatalf("expected 1 coalesced update, got %d", len(updates))
		}
		<-updates

		cancel()
		close(changes)
		<-done
	})
}

func TestDevCSSWatchIgnoresEmptyMainCSSAndRecoversOnValidWrite(t *testing.T) {
	a, _, _, _ := testApp(t)
	distDir := t.TempDir()
	cssPath := filepath.Join(distDir, "main.css")
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte("<html></html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cssPath, []byte("body { color: red; }"), 0o600); err != nil {
		t.Fatal(err)
	}
	opts, _ := ConfigureDevFrontend(a, fstest.MapFS{"index.html": {Data: []byte("<html></html>")}}, distDir)
	if opts.Handler == nil {
		t.Fatal("ConfigureDevFrontend did not activate external dir")
	}

	ctx, cancel := context.WithCancel(context.Background())
	a.lifecycle.mu.Lock()
	a.lifecycle.ctx = ctx
	a.lifecycle.stopping = false
	a.lifecycle.mu.Unlock()

	emitted := make(chan map[string]interface{}, 8)
	a.emitEventFn = func(_ context.Context, name string, args ...interface{}) {
		if name != DevCSSUpdatedEvent {
			return
		}
		payload, _ := args[0].(map[string]interface{})
		emitted <- payload
	}

	registered := make(chan error, 4)
	done := make(chan struct{})
	open := func(wctx context.Context, dir string, match func(string) bool, opts ...winwatch.Options) (<-chan struct{}, error) {
		ch, err := winwatch.WatchDir(wctx, dir, match, opts...)
		if strings.EqualFold(dir, distDir) {
			registered <- err
		}
		return ch, err
	}
	go func() {
		defer close(done)
		a.watchDevCSS(ctx, a.devFrontendDirPath(), open)
	}()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("dev CSS watch did not exit cleanly after cancel")
		}
	}()

	select {
	case err := <-registered:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("dev CSS watch did not register")
	}

	// Truncating main.css to 0 bytes must not emit a stylesheet swap that would clear styles.
	if err := os.WriteFile(cssPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case payload := <-emitted:
		t.Fatalf("unexpected emit for empty main.css: %+v", payload)
	case <-time.After(250 * time.Millisecond):
	}

	// Writing valid CSS again restores emission.
	if err := os.WriteFile(cssPath, []byte("body { color: blue; }"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case payload := <-emitted:
		if payload["file"] != "main.css" {
			t.Fatalf("payload file = %v, want main.css", payload["file"])
		}
	case <-time.After(5 * time.Second):
		t.Fatal("valid main.css write after truncation did not emit dev:css-updated")
	}
}

func TestDevCSSWatchHandlesSingleFileAndWholeDirectoryReplacement(t *testing.T) {
	a, _, _, _ := testApp(t)
	parentDir := t.TempDir()
	distDir := filepath.Join(parentDir, "dist")
	oldDir := filepath.Join(parentDir, "dist-old")
	newDir := filepath.Join(parentDir, "dist-new")

	if err := os.MkdirAll(distDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte("<html></html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "main.css"), []byte("body { color: #111; }"), 0o600); err != nil {
		t.Fatal(err)
	}

	opts, notice := ConfigureDevFrontend(a, fstest.MapFS{"index.html": {Data: []byte("<html></html>")}}, distDir)
	if opts.Handler == nil || !strings.Contains(notice, "已启用") {
		t.Fatalf("ConfigureDevFrontend did not activate external dir: notice=%q", notice)
	}

	ctx, cancel := context.WithCancel(context.Background())
	a.lifecycle.mu.Lock()
	a.lifecycle.ctx = ctx
	a.lifecycle.stopping = false
	a.lifecycle.mu.Unlock()

	emitted := make(chan map[string]interface{}, 8)
	a.emitEventFn = func(_ context.Context, name string, args ...interface{}) {
		if name != DevCSSUpdatedEvent {
			return
		}
		payload, _ := args[0].(map[string]interface{})
		emitted <- payload
	}

	childBound := make(chan string, 8)
	done := make(chan struct{})
	open := func(wctx context.Context, dir string, match func(string) bool, opts ...winwatch.Options) (<-chan struct{}, error) {
		ch, err := winwatch.WatchDir(wctx, dir, match, opts...)
		if err == nil && strings.EqualFold(dir, distDir) {
			childBound <- dir
		}
		return ch, err
	}
	go func() {
		defer close(done)
		a.watchDevCSS(ctx, a.devFrontendDirPath(), open)
	}()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("dev CSS watch did not exit cleanly after cancel")
		}
	}()

	select {
	case <-childBound:
	case <-time.After(5 * time.Second):
		t.Fatal("initial dist watch did not bind")
	}

	// 1. Single-file replacement inside the same directory triggers dev:css-updated.
	if err := os.WriteFile(filepath.Join(distDir, "main.js"), []byte("console.log(1)"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "main.css"), []byte("body { color: #222; }"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case payload := <-emitted:
		if payload["file"] != "main.css" {
			t.Fatalf("payload file = %v, want main.css", payload["file"])
		}
		if updatedAt, _ := payload["updatedAt"].(int64); updatedAt <= 0 {
			t.Fatalf("payload updatedAt = %v, want positive timestamp", payload["updatedAt"])
		}
	case <-time.After(5 * time.Second):
		t.Fatal("single-file main.css write did not emit dev:css-updated")
	}

	// 2. Replace the entire dist directory while keeping the renamed old directory alive.
	if err := os.MkdirAll(newDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(newDir, "index.html"), []byte("<html></html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(newDir, "main.css"), []byte("body { color: #333; }"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(distDir, oldDir); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(newDir, distDir); err != nil {
		t.Fatal(err)
	}

	// Watcher must automatically rebind to the replacement directory and sync its CSS.
	select {
	case <-childBound:
	case <-time.After(5 * time.Second):
		t.Fatal("whole-directory replacement did not rebind dist watcher")
	}
	select {
	case <-emitted:
	case <-time.After(5 * time.Second):
		t.Fatal("whole-directory replacement did not emit sync dev:css-updated")
	}

	// 3. Writes inside the renamed old directory must no longer emit events.
	if err := os.WriteFile(filepath.Join(oldDir, "main.css"), []byte("body { color: #999; }"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case payload := <-emitted:
		t.Fatalf("stale renamed directory still triggered event: %+v", payload)
	case <-time.After(250 * time.Millisecond):
	}

	// 4. Subsequent writes inside the new dist directory must emit events normally.
	if err := os.WriteFile(filepath.Join(distDir, "main.css"), []byte("body { color: #444; }"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case payload := <-emitted:
		if payload["file"] != "main.css" {
			t.Fatalf("post-replacement payload file = %v, want main.css", payload["file"])
		}
	case <-time.After(5 * time.Second):
		t.Fatal("write to replacement dist/main.css did not emit dev:css-updated")
	}
}
