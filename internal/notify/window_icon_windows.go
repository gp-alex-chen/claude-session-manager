//go:build windows

package notify

import (
	"context"
	"fmt"
	"image"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	wmSetIcon              = 0x0080
	iconSmall              = 0
	iconBig                = 1
	smCXIcon               = 11
	smCYIcon               = 12
	smCXSmIcon             = 49
	smCYSmIcon             = 50
	regNotifyChangeLastSet = 0x00000004
	personalizeRegPath     = `Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`
)

var (
	winIconSendMessage      = badgeUser32.NewProc("SendMessageW")
	winIconIsWindow         = badgeUser32.NewProc("IsWindow")
	winIconGetSystemMetrics = badgeUser32.NewProc("GetSystemMetrics")
	winIconGetDpiForWindow  = badgeUser32.NewProc("GetDpiForWindow")
)

func readWindowsSystemTheme() SystemTheme {
	key, err := registry.OpenKey(registry.CURRENT_USER, personalizeRegPath, registry.QUERY_VALUE)
	if err != nil {
		return SystemThemeDark
	}
	defer key.Close()

	var systemVal, appsVal *uint32
	if v, _, err := key.GetIntegerValue("SystemUsesLightTheme"); err == nil {
		u := uint32(v)
		systemVal = &u
	}
	if v, _, err := key.GetIntegerValue("AppsUseLightTheme"); err == nil {
		u := uint32(v)
		appsVal = &u
	}
	return parseSystemThemeValues(systemVal, appsVal)
}

func watchWindowsSystemTheme(ctx context.Context) (<-chan struct{}, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	subKey, err := windows.UTF16PtrFromString(personalizeRegPath)
	if err != nil {
		return nil, err
	}
	var hKey windows.Handle
	if err := windows.RegOpenKeyEx(windows.HKEY_CURRENT_USER, subKey, 0, windows.KEY_NOTIFY|windows.KEY_QUERY_VALUE, &hKey); err != nil {
		return nil, err
	}
	notifyEvent, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.RegCloseKey(hKey)
		return nil, err
	}
	if err := windows.RegNotifyChangeKeyValue(hKey, false, regNotifyChangeLastSet, notifyEvent, true); err != nil {
		_ = windows.CloseHandle(notifyEvent)
		_ = windows.RegCloseKey(hKey)
		return nil, err
	}
	cancelEvent, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.RegCloseKey(hKey)
		_ = windows.CloseHandle(notifyEvent)
		return nil, err
	}
	callbackDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		_ = windows.SetEvent(cancelEvent)
		close(callbackDone)
	})
	changes := make(chan struct{}, 1)
	go func() {
		defer close(changes)
		defer func() {
			_ = windows.RegCloseKey(hKey)
			if !stop() {
				<-callbackDone
			}
			_ = windows.CloseHandle(cancelEvent)
			_ = windows.CloseHandle(notifyEvent)
		}()
		for {
			result, err := windows.WaitForMultipleObjects([]windows.Handle{cancelEvent, notifyEvent}, false, windows.INFINITE)
			if err != nil || result != windows.WAIT_OBJECT_0+1 || ctx.Err() != nil {
				return
			}
			if err := windows.ResetEvent(notifyEvent); err != nil {
				return
			}
			if err := windows.RegNotifyChangeKeyValue(hKey, false, regNotifyChangeLastSet, notifyEvent, true); err != nil {
				return
			}
			select {
			case changes <- struct{}{}:
			default:
			}
		}
	}()
	return changes, nil
}

func windowIconSizes(hwnd uintptr) (bigW, bigH, smallW, smallH int) {
	if hwnd != 0 && winIconGetDpiForWindow.Find() == nil {
		if dpi, _, _ := winIconGetDpiForWindow.Call(hwnd); dpi >= 96 {
			big := clampInt(int((32*dpi+48)/96), 16, 128)
			small := clampInt(int((16*dpi+48)/96), 16, 64)
			return big, big, small, small
		}
	}
	bigW = systemMetric(smCXIcon, 32)
	bigH = systemMetric(smCYIcon, 32)
	smallW = systemMetric(smCXSmIcon, 16)
	smallH = systemMetric(smCYSmIcon, 16)
	return bigW, bigH, smallW, smallH
}

func systemMetric(index uintptr, fallback int) int {
	v, _, _ := winIconGetSystemMetrics.Call(index)
	if int(v) <= 0 {
		return fallback
	}
	return clampInt(int(v), 16, 128)
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func createIconFromRGBA(pixels *image.RGBA) (uintptr, error) {
	if pixels == nil || pixels.Bounds().Empty() {
		return 0, fmt.Errorf("窗口图标位图为空")
	}
	w, h := pixels.Bounds().Dx(), pixels.Bounds().Dy()
	type bitmapHeader struct {
		Size                   uint32
		Width, Height          int32
		Planes, BitCount       uint16
		Compression, SizeImage uint32
		XPels, YPels           int32
		ClrUsed, ClrImportant  uint32
	}
	header := bitmapHeader{Size: 40, Width: int32(w), Height: -int32(h), Planes: 1, BitCount: 32}
	var bits unsafe.Pointer
	bitmap, _, err := badgeCreateDIB.Call(0, uintptr(unsafe.Pointer(&header)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if bitmap == 0 {
		return 0, fmt.Errorf("创建窗口图标位图失败: %w", err)
	}
	defer badgeDeleteObject.Call(bitmap)

	data := unsafe.Slice((*byte)(bits), w*h*4)
	for y := 0; y < h; y++ {
		srcRow := y * pixels.Stride
		dstRow := y * w * 4
		for x := 0; x < w; x++ {
			so := srcRow + x*4
			do := dstRow + x*4
			data[do+0] = pixels.Pix[so+2]
			data[do+1] = pixels.Pix[so+1]
			data[do+2] = pixels.Pix[so+0]
			data[do+3] = pixels.Pix[so+3]
		}
	}

	mask, _, err := badgeCreateBitmap.Call(uintptr(w), uintptr(h), 1, 1, 0)
	if mask == 0 {
		return 0, fmt.Errorf("创建窗口图标遮罩失败: %w", err)
	}
	defer badgeDeleteObject.Call(mask)

	type iconInfo struct {
		IsIcon, XHotspot, YHotspot uint32
		Mask, Color                uintptr
	}
	info := iconInfo{IsIcon: 1, Mask: mask, Color: bitmap}
	icon, _, err := badgeCreateIcon.Call(uintptr(unsafe.Pointer(&info)))
	if icon == 0 {
		return 0, fmt.Errorf("创建窗口图标句柄失败: %w", err)
	}
	return icon, nil
}

func applyWindowThemeIcons(hwnd uintptr, theme SystemTheme) (appliedWindowIcons, error) {
	if hwnd == 0 {
		return appliedWindowIcons{}, fmt.Errorf("主窗口尚未就绪")
	}
	src, err := themeIconRGBA(theme)
	if err != nil {
		return appliedWindowIcons{}, err
	}
	bigW, bigH, smallW, smallH := windowIconSizes(hwnd)
	bigHandle, err := createIconFromRGBA(resizeRGBA(src, bigW, bigH))
	if err != nil {
		return appliedWindowIcons{}, err
	}
	smallHandle, err := createIconFromRGBA(resizeRGBA(src, smallW, smallH))
	if err != nil {
		badgeDestroyIcon.Call(bigHandle)
		return appliedWindowIcons{}, err
	}
	winIconSendMessage.Call(hwnd, wmSetIcon, iconBig, bigHandle)
	winIconSendMessage.Call(hwnd, wmSetIcon, iconSmall, smallHandle)
	return appliedWindowIcons{big: bigHandle, small: smallHandle}, nil
}

func clearWindowThemeIcons(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	if valid, _, _ := winIconIsWindow.Call(hwnd); valid != 0 {
		winIconSendMessage.Call(hwnd, wmSetIcon, iconBig, 0)
		winIconSendMessage.Call(hwnd, wmSetIcon, iconSmall, 0)
	}
}

func destroyWindowIcons(icons appliedWindowIcons) {
	if icons.big != 0 {
		badgeDestroyIcon.Call(icons.big)
	}
	if icons.small != 0 {
		badgeDestroyIcon.Call(icons.small)
	}
}
