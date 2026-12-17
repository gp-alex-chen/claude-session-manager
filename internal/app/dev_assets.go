package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/winwatch"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
)

const (
	// FrontendDirEnv points to a local built frontend directory (e.g. frontend/dist)
	// to override the embedded Wails assets during UI development.
	FrontendDirEnv = "THEONE_FRONTEND_DIR"

	// DevCSSUpdatedEvent is emitted when only main.css changes in the external
	// frontend directory so the UI can hot-swap styles without reloading.
	DevCSSUpdatedEvent = "dev:css-updated"

	// DevReloadEvent is emitted when main.js or index.html content changes in
	// the external frontend directory so the UI can perform a controlled reload.
	DevReloadEvent = "dev:reload"

	devCSSDebounce   = 75 * time.Millisecond
	devCSSWatchRetry = 2 * time.Second
)

type devWatchOpen func(context.Context, string, func(string) bool, ...winwatch.Options) (<-chan struct{}, error)
type devDirStat func(string) (os.FileInfo, error)

// ResolveFrontendAssets returns Wails AssetServer options backed by rawDir when
// it points to a valid directory containing a readable index.html and all local
// script/stylesheet assets referenced by it; otherwise it falls back to
// embedded assets. The second return value is the resolved external directory
// path (empty when embedded assets are used), and the third is a human-readable
// status or fallback warning when rawDir was non-empty.
func ResolveFrontendAssets(embedded fs.FS, rawDir string, logFn func(string)) (*assetserver.Options, string, string) {
	fallback := &assetserver.Options{Assets: embedded}
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" {
		return fallback, "", ""
	}
	dir, err := filepath.Abs(trimmed)
	if err != nil {
		msg := "THEONE_FRONTEND_DIR 解析失败，已回退到内置前端资源: " + err.Error()
		logDevFrontend(logFn, msg)
		return fallback, "", msg
	}
	info, err := os.Stat(dir)
	if err != nil {
		msg := "THEONE_FRONTEND_DIR 不可访问，已回退到内置前端资源: " + err.Error()
		logDevFrontend(logFn, msg)
		return fallback, "", msg
	}
	if !info.IsDir() {
		msg := "THEONE_FRONTEND_DIR 不是目录，已回退到内置前端资源: " + dir
		logDevFrontend(logFn, msg)
		return fallback, "", msg
	}
	indexPath := filepath.Join(dir, "index.html")
	indexInfo, err := os.Stat(indexPath)
	if err != nil || indexInfo.IsDir() {
		msg := "THEONE_FRONTEND_DIR 缺少 index.html，已回退到内置前端资源（请先运行 npm run build 或 npm run watch）: " + dir
		logDevFrontend(logFn, msg)
		return fallback, "", msg
	}
	indexHTML, err := os.ReadFile(indexPath)
	if err != nil {
		msg := "THEONE_FRONTEND_DIR 无法读取 index.html，已回退到内置前端资源: " + err.Error()
		logDevFrontend(logFn, msg)
		return fallback, "", msg
	}
	if missing := validateFrontendEntryAssets(dir, indexHTML); len(missing) > 0 {
		msg := "THEONE_FRONTEND_DIR 入口 index.html 缺少或无法读取依赖资源 (" + strings.Join(missing, ", ") + ")，已回退到内置前端资源（请等待前端构建完成后重启应用）: " + dir
		logDevFrontend(logFn, msg)
		return fallback, "", msg
	}
	msg := "已启用外置前端热更新目录: " + dir
	logDevFrontend(logFn, msg)
	// Serve through Handler rather than Assets=os.DirFS so Wails v2 does not
	// leak an unclosed root directory handle from NewAssetHandler's Open("."),
	// while still performing /wails/runtime.js and /wails/ipc.js HTML injection.
	return &assetserver.Options{
		Handler: newDevFrontendHandler(dir),
	}, dir, msg
}

// ConfigureDevFrontend configures external frontend serving and arms live CSS
// watching on a without adding exported Wails RPC bindings to App.
func ConfigureDevFrontend(a *App, embedded fs.FS, rawDir string) (*assetserver.Options, string) {
	var logFn func(string)
	if a != nil {
		logFn = a.log
	}
	opts, dir, notice := ResolveFrontendAssets(embedded, rawDir, logFn)
	if a != nil {
		a.lifecycle.mu.Lock()
		a.devFrontendDir = dir
		a.lifecycle.mu.Unlock()
	}
	return opts, notice
}

func logDevFrontend(logFn func(string), msg string) {
	if logFn != nil {
		logFn(msg)
	}
}

func validateFrontendEntryAssets(dir string, indexHTML []byte) []string {
	refs := extractLocalEntryAssets(indexHTML)
	if len(refs) == 0 {
		return nil
	}
	rootFS := os.DirFS(dir)
	var missing []string
	for _, asset := range refs {
		if !fs.ValidPath(asset) {
			missing = append(missing, asset)
			continue
		}
		info, err := fs.Stat(rootFS, asset)
		if err != nil || info.IsDir() || info.Size() == 0 {
			missing = append(missing, asset)
			continue
		}
		f, err := rootFS.Open(asset)
		if err != nil {
			missing = append(missing, asset)
			continue
		}
		_ = f.Close()
	}
	return missing
}

func extractLocalEntryAssets(htmlBytes []byte) []string {
	var refs []string
	seen := make(map[string]struct{})
	add := func(raw string) {
		normalized, ok := normalizeLocalAssetRef(raw)
		if !ok {
			return
		}
		if _, dup := seen[normalized]; dup {
			return
		}
		seen[normalized] = struct{}{}
		refs = append(refs, normalized)
	}

	n := len(htmlBytes)
	for i := 0; i < n; {
		lt := bytes.IndexByte(htmlBytes[i:], '<')
		if lt < 0 {
			break
		}
		i += lt
		if i+4 <= n && bytes.Equal(htmlBytes[i:i+4], []byte("<!--")) {
			end := bytes.Index(htmlBytes[i+4:], []byte("-->"))
			if end < 0 {
				break
			}
			i = i + 4 + end + 3
			continue
		}
		if i+1 >= n || !isASCIIAlpha(htmlBytes[i+1]) {
			i++
			continue
		}
		nameStart := i + 1
		j := nameStart
		for j < n && (isASCIIAlpha(htmlBytes[j]) || (htmlBytes[j] >= '0' && htmlBytes[j] <= '9') || htmlBytes[j] == '-') {
			j++
		}
		tagName := strings.ToLower(string(htmlBytes[nameStart:j]))
		attrs, tagEnd, selfClosing := parseHTMLTagAttributes(htmlBytes, j)
		i = tagEnd

		switch tagName {
		case "script":
			if src, ok := attrs["src"]; ok {
				add(src)
			}
			if !selfClosing {
				i = skipHTMLRawText(htmlBytes, i, "script")
			}
		case "style":
			if !selfClosing {
				i = skipHTMLRawText(htmlBytes, i, "style")
			}
		case "link":
			if hasStylesheetRel(attrs["rel"]) {
				if href, ok := attrs["href"]; ok {
					add(href)
				}
			}
		}
	}
	return refs
}

func parseHTMLTagAttributes(src []byte, pos int) (map[string]string, int, bool) {
	attrs := make(map[string]string)
	n := len(src)
	selfClosing := false
	for pos < n {
		for pos < n && isHTMLSpace(src[pos]) {
			pos++
		}
		if pos >= n {
			break
		}
		if src[pos] == '>' {
			pos++
			break
		}
		if src[pos] == '/' {
			if pos+1 < n && src[pos+1] == '>' {
				selfClosing = true
				pos += 2
				break
			}
			pos++
			continue
		}
		keyStart := pos
		for pos < n && !isHTMLSpace(src[pos]) && src[pos] != '=' && src[pos] != '>' && src[pos] != '/' {
			pos++
		}
		key := strings.ToLower(string(src[keyStart:pos]))
		for pos < n && isHTMLSpace(src[pos]) {
			pos++
		}
		val := ""
		if pos < n && src[pos] == '=' {
			pos++
			for pos < n && isHTMLSpace(src[pos]) {
				pos++
			}
			if pos < n && (src[pos] == '"' || src[pos] == '\'') {
				quote := src[pos]
				pos++
				valStart := pos
				for pos < n && src[pos] != quote {
					pos++
				}
				val = string(src[valStart:pos])
				if pos < n {
					pos++
				}
			} else {
				valStart := pos
				for pos < n && !isHTMLSpace(src[pos]) && src[pos] != '>' {
					pos++
				}
				val = string(src[valStart:pos])
			}
		}
		if key != "" {
			attrs[key] = val
		}
	}
	return attrs, pos, selfClosing
}

func skipHTMLRawText(src []byte, pos int, tag string) int {
	needle := "</" + tag
	n := len(src)
	for pos < n {
		lt := bytes.IndexByte(src[pos:], '<')
		if lt < 0 {
			return n
		}
		pos += lt
		if pos+len(needle) <= n && strings.EqualFold(string(src[pos:pos+len(needle)]), needle) {
			after := pos + len(needle)
			if after == n || isHTMLSpace(src[after]) || src[after] == '>' || src[after] == '/' {
				gt := bytes.IndexByte(src[after:], '>')
				if gt < 0 {
					return n
				}
				return after + gt + 1
			}
		}
		pos++
	}
	return n
}

func hasStylesheetRel(rel string) bool {
	for _, token := range strings.Fields(strings.ToLower(rel)) {
		if token == "stylesheet" {
			return true
		}
	}
	return false
}

func normalizeLocalAssetRef(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "?") || strings.HasPrefix(trimmed, "//") {
		return "", false
	}
	if cut := strings.IndexAny(trimmed, "?#"); cut >= 0 {
		trimmed = strings.TrimSpace(trimmed[:cut])
	}
	if trimmed == "" {
		return "", false
	}
	if colon := strings.IndexByte(trimmed, ':'); colon > 0 {
		if slash := strings.IndexByte(trimmed, '/'); slash < 0 || colon < slash {
			return "", false
		}
	}
	trimmed = strings.ReplaceAll(trimmed, "\\", "/")
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "/wails/") || strings.HasPrefix(lower, "wails/") {
		return "", false
	}
	rel := strings.TrimPrefix(trimmed, "/")
	cleaned := path.Clean(rel)
	if cleaned == "." || cleaned == "" {
		return "", false
	}
	return cleaned, true
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isHTMLSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f'
}

func newDevFrontendHandler(dir string) http.Handler {
	rootFS := os.DirFS(dir)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
		w.Header().Set("Pragma", "no-cache")
		w.Header().Set("Expires", "0")

		cleanPath := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if cleanPath == "" || cleanPath == "." {
			cleanPath = "index.html"
		}
		if !fs.ValidPath(cleanPath) {
			http.NotFound(w, r)
			return
		}
		data, resolvedName, err := readDevAsset(rootFS, cleanPath)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				http.NotFound(w, r)
				return
			}
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", devAssetContentType(resolvedName, data))
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(data)
		}
	})
}

func readDevAsset(rootFS fs.FS, name string) ([]byte, string, error) {
	info, err := fs.Stat(rootFS, name)
	if err != nil {
		return nil, "", err
	}
	if info.IsDir() {
		name = path.Join(name, "index.html")
	}
	data, err := fs.ReadFile(rootFS, name)
	if err != nil {
		return nil, "", err
	}
	return data, name, nil
}

func devAssetContentType(name string, data []byte) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".json", ".map":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".ico":
		return "image/x-icon"
	case ".woff":
		return "font/woff"
	case ".woff2":
		return "font/woff2"
	}
	if extType := mime.TypeByExtension(path.Ext(name)); extType != "" {
		return extType
	}
	return http.DetectContentType(data)
}

func matchDevFrontendFile(filename string) bool {
	normalized := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(filename), "\\", "/"), "./")
	return strings.EqualFold(normalized, "main.css") ||
		strings.EqualFold(normalized, "main.js") ||
		strings.EqualFold(normalized, "index.html")
}

func matchDevDirName(targetBase string) func(string) bool {
	return func(filename string) bool {
		normalized := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(filename), "\\", "/"), "./")
		return strings.EqualFold(normalized, targetBase)
	}
}

type devFrontendSnapshot struct {
	indexHash [sha256.Size]byte
	hasIndex  bool
	jsHash    [sha256.Size]byte
	hasJS     bool
	cssHash   [sha256.Size]byte
	hasCSS    bool
}

func captureDevFrontendSnapshot(dir string) (devFrontendSnapshot, bool) {
	var snap devFrontendSnapshot
	indexData, err := os.ReadFile(filepath.Join(dir, "index.html"))
	if err != nil || len(indexData) == 0 {
		return snap, false
	}
	if missing := validateFrontendEntryAssets(dir, indexData); len(missing) > 0 {
		return snap, false
	}
	snap.indexHash = sha256.Sum256(indexData)
	snap.hasIndex = true

	if jsData, err := os.ReadFile(filepath.Join(dir, "main.js")); err == nil && len(jsData) > 0 {
		snap.jsHash = sha256.Sum256(jsData)
		snap.hasJS = true
	}
	if cssData, err := os.ReadFile(filepath.Join(dir, "main.css")); err == nil && len(cssData) > 0 {
		snap.cssHash = sha256.Sum256(cssData)
		snap.hasCSS = true
	}
	return snap, true
}

func diffDevFrontendSnapshot(prev, next devFrontendSnapshot) (string, []string) {
	indexChanged := next.hasIndex && (!prev.hasIndex || prev.indexHash != next.indexHash)
	jsChanged := next.hasJS && (!prev.hasJS || prev.jsHash != next.jsHash)
	cssChanged := next.hasCSS && (!prev.hasCSS || prev.cssHash != next.cssHash)

	if indexChanged || jsChanged {
		var files []string
		if indexChanged {
			files = append(files, "index.html")
		}
		if jsChanged {
			files = append(files, "main.js")
		}
		if cssChanged {
			files = append(files, "main.css")
		}
		return DevReloadEvent, files
	}
	if cssChanged {
		return DevCSSUpdatedEvent, []string{"main.css"}
	}
	return "", nil
}

func statDevDirIdentity(dir string) (os.FileInfo, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return nil, err
	}
	// Force Windows fileStat.loadFileId() eagerly while dir still points to
	// this directory object; otherwise lazy resolution would inspect the
	// replacement directory at the same path after a rename.
	_ = os.SameFile(info, info)
	return info, nil
}

func (a *App) devFrontendDirPath() string {
	a.lifecycle.mu.Lock()
	dir := a.devFrontendDir
	a.lifecycle.mu.Unlock()
	return dir
}

func (a *App) startDevCSSWatch(ctx context.Context) {
	dir := a.devFrontendDirPath()
	if dir == "" {
		return
	}
	go a.watchDevCSS(ctx, dir, winwatch.WatchDir)
}

func (a *App) watchDevCSS(ctx context.Context, dir string, open devWatchOpen) {
	baseline, hasBaseline := captureDevFrontendSnapshot(dir)
	runDevCSSWatch(ctx, dir, devCSSDebounce, devCSSWatchRetry, open, statDevDirIdentity, func() {
		next, ok := captureDevFrontendSnapshot(dir)
		if !ok {
			return
		}
		if !hasBaseline {
			baseline = next
			hasBaseline = true
			if next.hasCSS {
				a.publishProviderEvent(ctx, DevCSSUpdatedEvent, map[string]interface{}{
					"file":      "main.css",
					"updatedAt": time.Now().UnixMilli(),
				})
			}
			return
		}
		eventName, files := diffDevFrontendSnapshot(baseline, next)
		if eventName == "" {
			return
		}
		baseline = next
		nowMs := time.Now().UnixMilli()
		if eventName == DevReloadEvent {
			a.publishProviderEvent(ctx, DevReloadEvent, map[string]interface{}{
				"files":     files,
				"updatedAt": nowMs,
			})
			return
		}
		a.publishProviderEvent(ctx, DevCSSUpdatedEvent, map[string]interface{}{
			"file":      "main.css",
			"updatedAt": nowMs,
		})
	})
}

func runDevCSSWatch(ctx context.Context, dir string, debounce, retryInterval time.Duration, open devWatchOpen, statDir devDirStat, onChange func()) {
	if dir == "" || open == nil || onChange == nil {
		return
	}
	if debounce <= 0 {
		debounce = devCSSDebounce
	}
	if retryInterval <= 0 {
		retryInterval = devCSSWatchRetry
	}

	parentDir := filepath.Dir(dir)
	dirBase := filepath.Base(dir)
	canWatchParent := statDir != nil && parentDir != "" && dirBase != "" && !strings.EqualFold(parentDir, dir)
	var parentChanges <-chan struct{}
	openParent := func() {
		if !canWatchParent || parentChanges != nil || ctx.Err() != nil {
			return
		}
		if ch, err := open(ctx, parentDir, matchDevDirName(dirBase), winwatch.Options{DirNames: true}); err == nil && ch != nil {
			parentChanges = ch
		}
	}
	openParent()
	defer func() {
		if parentChanges != nil {
			// Drain until winwatch closes the channel after reaping its Windows handle.
			for range parentChanges {
			}
		}
	}()

	rebound := false
	for ctx.Err() == nil {
		openParent()
		var boundInfo os.FileInfo
		if statDir != nil {
			if info, err := statDir(dir); err == nil && info.IsDir() {
				boundInfo = info
			}
		}
		watchCtx, watchCancel := context.WithCancel(ctx)
		changes, err := open(watchCtx, dir, matchDevFrontendFile)
		if err == nil && changes != nil {
			replacedBeforeBind := false
			if statDir != nil && boundInfo != nil {
				if afterInfo, statErr := statDir(dir); statErr != nil || !afterInfo.IsDir() || !os.SameFile(boundInfo, afterInfo) {
					replacedBeforeBind = true
				}
			}
			if replacedBeforeBind {
				watchCancel()
				for range changes {
				}
				rebound = true
				continue
			}
			syncOnStart := rebound
			rebound = true
			dirChanged, parentClosed := consumeDevCSSWatch(
				ctx, watchCancel, changes, parentChanges, dir, boundInfo, statDir, debounce, syncOnStart, onChange,
			)
			watchCancel()
			for range changes {
			}
			if parentClosed {
				parentChanges = nil
			}
			if ctx.Err() != nil {
				return
			}
			if dirChanged {
				continue
			}
		} else {
			watchCancel()
			rebound = true
		}
		if ctx.Err() != nil {
			return
		}
		timer := time.NewTimer(retryInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case _, ok := <-parentChanges:
			timer.Stop()
			if !ok {
				parentChanges = nil
			}
		case <-timer.C:
		}
	}
}

func consumeDevCSSWatch(
	ctx context.Context,
	watchCancel context.CancelFunc,
	changes <-chan struct{},
	parentChanges <-chan struct{},
	dir string,
	boundInfo os.FileInfo,
	statDir devDirStat,
	debounce time.Duration,
	syncOnStart bool,
	onChange func(),
) (dirChanged bool, parentClosed bool) {
	var timer *time.Timer
	var due <-chan time.Time
	stopTimer := func() {
		if timer != nil {
			timer.Stop()
			timer = nil
			due = nil
		}
	}
	defer stopTimer()
	if syncOnStart {
		timer = time.NewTimer(debounce)
		due = timer.C
	}
	for {
		select {
		case <-ctx.Done():
			return false, false
		case _, ok := <-parentChanges:
			if !ok {
				return false, true
			}
			if statDir == nil || boundInfo == nil {
				continue
			}
			nextInfo, err := statDir(dir)
			if err != nil || !nextInfo.IsDir() || !os.SameFile(boundInfo, nextInfo) {
				watchCancel()
				return true, false
			}
		case _, ok := <-changes:
			if !ok {
				if due != nil && ctx.Err() == nil {
					onChange()
				}
				return false, false
			}
			stopTimer()
			timer = time.NewTimer(debounce)
			due = timer.C
		case <-due:
			timer = nil
			due = nil
			if ctx.Err() == nil {
				onChange()
			}
		}
	}
}
