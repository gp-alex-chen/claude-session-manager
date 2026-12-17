package notify

import (
	"context"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

func u32Ptr(v uint32) *uint32 { return &v }

func TestParseSystemThemeValues(t *testing.T) {
	if got := parseSystemThemeValues(u32Ptr(0), u32Ptr(1)); got != SystemThemeDark {
		t.Fatalf("SystemUsesLightTheme=0 must prefer dark taskbar icon, got %q", got)
	}
	if got := parseSystemThemeValues(u32Ptr(1), u32Ptr(0)); got != SystemThemeLight {
		t.Fatalf("SystemUsesLightTheme=1 must prefer light taskbar icon, got %q", got)
	}
	if got := parseSystemThemeValues(nil, u32Ptr(1)); got != SystemThemeLight {
		t.Fatalf("missing SystemUsesLightTheme must fall back to AppsUseLightTheme=1, got %q", got)
	}
	if got := parseSystemThemeValues(nil, u32Ptr(0)); got != SystemThemeDark {
		t.Fatalf("missing SystemUsesLightTheme must fall back to AppsUseLightTheme=0, got %q", got)
	}
	if got := parseSystemThemeValues(nil, nil); got != SystemThemeDark {
		t.Fatalf("missing both values must default to dark, got %q", got)
	}
}

func TestEmbeddedThemeIconsDecodeAndResizeCleanly(t *testing.T) {
	night, err := themeIconRGBA(SystemThemeDark)
	if err != nil {
		t.Fatalf("night icon decode failed: %v", err)
	}
	white, err := themeIconRGBA(SystemThemeLight)
	if err != nil {
		t.Fatalf("white icon decode failed: %v", err)
	}
	if night.Bounds().Dx() != 128 || night.Bounds().Dy() != 128 {
		t.Fatalf("night icon bounds = %v, want 128x128", night.Bounds())
	}
	if white.Bounds().Dx() != 128 || white.Bounds().Dy() != 128 {
		t.Fatalf("white icon bounds = %v, want 128x128", white.Bounds())
	}
	if night.RGBAAt(0, 0).A != 0 || white.RGBAAt(0, 0).A != 0 {
		t.Fatalf("expected transparent corners, got night=%v white=%v", night.RGBAAt(0, 0), white.RGBAAt(0, 0))
	}
	// Sample background corner inside the squircle (away from the central glyph).
	nightBg := night.RGBAAt(32, 32)
	whiteBg := white.RGBAAt(32, 32)
	if nightBg.R >= 100 || whiteBg.R <= 180 {
		t.Fatalf("unexpected squircle tones: night=%v white=%v", nightBg, whiteBg)
	}

	for _, size := range []int{64, 48, 32, 24, 16} {
		rn := resizeRGBA(night, size, size)
		rw := resizeRGBA(white, size, size)
		if rn.Bounds().Dx() != size || rn.Bounds().Dy() != size || rw.Bounds().Dx() != size || rw.Bounds().Dy() != size {
			t.Fatalf("resized size mismatch for %d", size)
		}
		if rn.RGBAAt(0, 0).A != 0 || rw.RGBAAt(0, 0).A != 0 {
			t.Fatalf("resized %dx%d lost transparent corner", size, size)
		}
		if rn.RGBAAt(size/4, size/4).R >= rw.RGBAAt(size/4, size/4).R {
			t.Fatalf("resized %dx%d lost dark/light contrast: night=%v white=%v", size, size, rn.RGBAAt(size/4, size/4), rw.RGBAAt(size/4, size/4))
		}
	}
}

func TestWindowIconLifecycleFollowsThemeSwitchesAndReapsHandles(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		var mu sync.Mutex
		var currentWindow uintptr
		currentTheme := SystemThemeDark
		changes := make(chan struct{}, 2)

		var events []string
		var nextHandle uintptr = 100
		appliedIcons := map[uintptr]bool{}

		icon := &WindowIcon{
			retryInterval:    50 * time.Millisecond,
			fallbackInterval: time.Second,
			target: func() badgeTarget {
				mu.Lock()
				defer mu.Unlock()
				return badgeTarget{window: currentWindow}
			},
			readTheme: func() SystemTheme {
				mu.Lock()
				defer mu.Unlock()
				return currentTheme
			},
			watchTheme: func(context.Context) (<-chan struct{}, error) {
				return changes, nil
			},
			apply: func(hwnd uintptr, theme SystemTheme) (appliedWindowIcons, error) {
				mu.Lock()
				defer mu.Unlock()
				big := nextHandle
				nextHandle++
				small := nextHandle
				nextHandle++
				appliedIcons[big] = true
				appliedIcons[small] = true
				events = append(events, "apply:"+string(theme))
				return appliedWindowIcons{big: big, small: small}, nil
			},
			clear: func(hwnd uintptr) {
				mu.Lock()
				defer mu.Unlock()
				events = append(events, "clear")
			},
			destroy: func(icons appliedWindowIcons) {
				mu.Lock()
				defer mu.Unlock()
				delete(appliedIcons, icons.big)
				delete(appliedIcons, icons.small)
				events = append(events, "destroy")
			},
		}

		done := make(chan struct{})
		go func() {
			defer close(done)
			icon.Run(ctx)
		}()

		// Window not ready yet: nothing applied.
		synctest.Wait()
		mu.Lock()
		if len(events) != 0 {
			t.Fatalf("applied before window existed: %v", events)
		}
		currentWindow = 0x1234
		mu.Unlock()

		// Startup retry finds the window and applies initial dark icon.
		<-time.After(50 * time.Millisecond)
		synctest.Wait()
		mu.Lock()
		if len(events) != 1 || events[0] != "apply:dark" || len(appliedIcons) != 2 {
			t.Fatalf("after initial bind: events=%v live=%d", events, len(appliedIcons))
		}
		mu.Unlock()

		// No-op notification with unchanged theme must not reallocate handles.
		changes <- struct{}{}
		synctest.Wait()
		mu.Lock()
		if len(events) != 1 {
			t.Fatalf("unchanged theme should not reapply: %v", events)
		}
		// Switch system to light mode: applies light first, then destroys old dark handles.
		currentTheme = SystemThemeLight
		mu.Unlock()

		changes <- struct{}{}
		synctest.Wait()
		mu.Lock()
		want := []string{"apply:dark", "apply:light", "destroy"}
		if len(events) != len(want) || events[1] != "apply:light" || events[2] != "destroy" || len(appliedIcons) != 2 {
			t.Fatalf("after dark->light switch: events=%v live=%d", events, len(appliedIcons))
		}
		mu.Unlock()

		// Cancel lifecycle: clears window icon and destroys final owned handles.
		cancel()
		close(changes)
		<-done
		icon.Close() // idempotent second close

		mu.Lock()
		defer mu.Unlock()
		if len(appliedIcons) != 0 {
			t.Fatalf("leaked HICON handles after shutdown: %d", len(appliedIcons))
		}
		if len(events) != 5 || events[3] != "clear" || events[4] != "destroy" {
			t.Fatalf("unexpected shutdown sequence: %v", events)
		}
	})
}
