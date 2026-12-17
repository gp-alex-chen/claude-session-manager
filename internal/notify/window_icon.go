package notify

import (
	"bytes"
	"context"
	_ "embed"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"math"
	"sync"
	"time"
)

//go:embed icons/one-night.png
var oneNightIconPNG []byte

//go:embed icons/one-white.png
var oneWhiteIconPNG []byte

// SystemTheme represents the Windows shell/taskbar light or dark appearance.
type SystemTheme string

const (
	SystemThemeDark  SystemTheme = "dark"
	SystemThemeLight SystemTheme = "light"
)

type appliedWindowIcons struct {
	big   uintptr
	small uintptr
}

func (i appliedWindowIcons) empty() bool {
	return i.big == 0 && i.small == 0
}

func parseSystemThemeValues(systemUsesLight, appsUseLight *uint32) SystemTheme {
	if systemUsesLight != nil {
		if *systemUsesLight != 0 {
			return SystemThemeLight
		}
		return SystemThemeDark
	}
	if appsUseLight != nil {
		if *appsUseLight != 0 {
			return SystemThemeLight
		}
		return SystemThemeDark
	}
	return SystemThemeDark
}

var (
	nightIconOnce sync.Once
	nightIconRGBA *image.RGBA
	nightIconErr  error

	whiteIconOnce sync.Once
	whiteIconRGBA *image.RGBA
	whiteIconErr  error
)

func themeIconRGBA(theme SystemTheme) (*image.RGBA, error) {
	if theme == SystemThemeLight {
		whiteIconOnce.Do(func() {
			whiteIconRGBA, whiteIconErr = decodeIconPNG(oneWhiteIconPNG)
		})
		return whiteIconRGBA, whiteIconErr
	}
	nightIconOnce.Do(func() {
		nightIconRGBA, nightIconErr = decodeIconPNG(oneNightIconPNG)
	})
	return nightIconRGBA, nightIconErr
}

func decodeIconPNG(data []byte) (*image.RGBA, error) {
	decoded, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("解码图标 PNG 失败: %w", err)
	}
	bounds := decoded.Bounds()
	if bounds.Empty() {
		return nil, fmt.Errorf("图标尺寸无效")
	}
	rgba := image.NewRGBA(image.Rect(0, 0, bounds.Dx(), bounds.Dy()))
	draw.Draw(rgba, rgba.Bounds(), decoded, bounds.Min, draw.Src)
	return rgba, nil
}

// resizeRGBA downscales or scales a premultiplied RGBA icon using area
// averaging so taskbar and caption icons stay sharp without edge halos.
func resizeRGBA(src *image.RGBA, dstW, dstH int) *image.RGBA {
	if src == nil || dstW <= 0 || dstH <= 0 {
		return image.NewRGBA(image.Rect(0, 0, max(dstW, 1), max(dstH, 1)))
	}
	srcBounds := src.Bounds()
	srcW, srcH := srcBounds.Dx(), srcBounds.Dy()
	if srcW == dstW && srcH == dstH {
		clone := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
		copy(clone.Pix, src.Pix)
		return clone
	}
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)
	for dy := 0; dy < dstH; dy++ {
		sy0 := float64(dy) * scaleY
		sy1 := float64(dy+1) * scaleY
		yStart := int(math.Floor(sy0))
		yEnd := int(math.Ceil(sy1))
		if yEnd > srcH {
			yEnd = srcH
		}
		for dx := 0; dx < dstW; dx++ {
			sx0 := float64(dx) * scaleX
			sx1 := float64(dx+1) * scaleX
			xStart := int(math.Floor(sx0))
			xEnd := int(math.Ceil(sx1))
			if xEnd > srcW {
				xEnd = srcW
			}
			var rSum, gSum, bSum, aSum, weightSum float64
			for sy := yStart; sy < yEnd; sy++ {
				wy := math.Min(float64(sy+1), sy1) - math.Max(float64(sy), sy0)
				if wy <= 0 {
					continue
				}
				rowOff := sy * src.Stride
				for sx := xStart; sx < xEnd; sx++ {
					wx := math.Min(float64(sx+1), sx1) - math.Max(float64(sx), sx0)
					if wx <= 0 {
						continue
					}
					w := wx * wy
					off := rowOff + sx*4
					rSum += float64(src.Pix[off+0]) * w
					gSum += float64(src.Pix[off+1]) * w
					bSum += float64(src.Pix[off+2]) * w
					aSum += float64(src.Pix[off+3]) * w
					weightSum += w
				}
			}
			if weightSum > 0 {
				off := dy*dst.Stride + dx*4
				dst.Pix[off+0] = clampByte(rSum / weightSum)
				dst.Pix[off+1] = clampByte(gSum / weightSum)
				dst.Pix[off+2] = clampByte(bSum / weightSum)
				dst.Pix[off+3] = clampByte(aSum / weightSum)
			}
		}
	}
	return dst
}

func clampByte(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(math.Round(v))
}

// WindowIcon keeps the native window/taskbar icon synchronized with the
// Windows system light/dark theme and releases all owned HICONs on Close.
type WindowIcon struct {
	mu               sync.Mutex
	lastTheme        SystemTheme
	lastWindow       uintptr
	owned            appliedWindowIcons
	valid            bool
	closed           bool
	target           func() badgeTarget
	readTheme        func() SystemTheme
	watchTheme       func(context.Context) (<-chan struct{}, error)
	apply            func(hwnd uintptr, theme SystemTheme) (appliedWindowIcons, error)
	clear            func(hwnd uintptr)
	destroy          func(appliedWindowIcons)
	retryInterval    time.Duration
	fallbackInterval time.Duration
}

func NewWindowIcon() *WindowIcon {
	return &WindowIcon{
		target:           findBadgeTarget,
		readTheme:        readWindowsSystemTheme,
		watchTheme:       watchWindowsSystemTheme,
		apply:            applyWindowThemeIcons,
		clear:            clearWindowThemeIcons,
		destroy:          destroyWindowIcons,
		retryInterval:    120 * time.Millisecond,
		fallbackInterval: 5 * time.Second,
	}
}

func (w *WindowIcon) syncOnce() (bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return false, nil
	}
	target := w.target()
	if target.window == 0 {
		return false, nil
	}
	theme := w.readTheme()
	if w.valid && w.lastWindow == target.window && w.lastTheme == theme {
		return true, nil
	}
	nextIcons, err := w.apply(target.window, theme)
	if err != nil {
		return false, err
	}
	prevIcons := w.owned
	w.owned = nextIcons
	w.lastWindow = target.window
	w.lastTheme = theme
	w.valid = true
	if !prevIcons.empty() && w.destroy != nil {
		w.destroy(prevIcons)
	}
	return true, nil
}

// Run applies the initial system-theme window icon as soon as the main HWND is
// available, then reacts instantaneously to Windows theme changes until ctx is
// canceled.
func (w *WindowIcon) Run(ctx context.Context) {
	defer w.Close()
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return
	}
	var themeChanges <-chan struct{}
	if w.watchTheme != nil {
		if ch, err := w.watchTheme(ctx); err == nil {
			themeChanges = ch
		}
	}
	defer func() {
		if themeChanges != nil {
			for range themeChanges {
			}
		}
	}()

	applied, _ := w.syncOnce()
	retryCount := 0
	for {
		var timer *time.Timer
		var tick <-chan time.Time
		if !applied {
			delay := w.retryInterval
			if delay <= 0 {
				delay = 120 * time.Millisecond
			}
			if retryCount >= 25 {
				delay = 2 * time.Second
			}
			timer = time.NewTimer(delay)
			tick = timer.C
		} else if themeChanges == nil {
			delay := w.fallbackInterval
			if delay <= 0 {
				delay = 5 * time.Second
			}
			timer = time.NewTimer(delay)
			tick = timer.C
		}

		select {
		case <-ctx.Done():
			if timer != nil {
				timer.Stop()
			}
			return
		case _, ok := <-themeChanges:
			if timer != nil {
				timer.Stop()
			}
			if !ok {
				themeChanges = nil
				continue
			}
			if okApplied, _ := w.syncOnce(); okApplied {
				applied = true
			}
		case <-tick:
			retryCount++
			if okApplied, _ := w.syncOnce(); okApplied {
				applied = true
			}
		}
	}
}

func (w *WindowIcon) Close() {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	prev := w.owned
	hwnd := w.lastWindow
	w.owned = appliedWindowIcons{}
	w.valid = false
	w.mu.Unlock()

	if !prev.empty() {
		if w.clear != nil {
			w.clear(hwnd)
		}
		if w.destroy != nil {
			w.destroy(prev)
		}
	}
}
