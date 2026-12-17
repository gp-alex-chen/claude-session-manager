//go:build windows

package notify

import (
	"context"
	"testing"
	"time"
)

func TestCreateIconFromRGBAAndRegistryWatchCancelWindows(t *testing.T) {
	for _, theme := range []SystemTheme{SystemThemeDark, SystemThemeLight} {
		src, err := themeIconRGBA(theme)
		if err != nil {
			t.Fatalf("themeIconRGBA(%q) failed: %v", theme, err)
		}
		for _, size := range []int{32, 16} {
			h, err := createIconFromRGBA(resizeRGBA(src, size, size))
			if err != nil || h == 0 {
				t.Fatalf("createIconFromRGBA(%q, %d) failed: handle=%x err=%v", theme, size, h, err)
			}
			destroyWindowIcons(appliedWindowIcons{big: h})
		}
	}

	gotTheme := readWindowsSystemTheme()
	if gotTheme != SystemThemeDark && gotTheme != SystemThemeLight {
		t.Fatalf("unexpected readWindowsSystemTheme() = %q", gotTheme)
	}

	ctx, cancel := context.WithCancel(context.Background())
	changes, err := watchWindowsSystemTheme(ctx)
	if err != nil {
		cancel()
		t.Skipf("registry theme watch unavailable in this environment: %v", err)
	}
	cancel()
	select {
	case _, ok := <-changes:
		if ok {
			for range changes {
			}
		}
	case <-time.After(5 * time.Second):
		t.Fatal("watchWindowsSystemTheme did not close promptly after cancel")
	}
}
