//go:build !windows

package notify

import "context"

func readWindowsSystemTheme() SystemTheme { return SystemThemeDark }

func watchWindowsSystemTheme(context.Context) (<-chan struct{}, error) { return nil, nil }

func applyWindowThemeIcons(uintptr, SystemTheme) (appliedWindowIcons, error) {
	return appliedWindowIcons{}, nil
}

func clearWindowThemeIcons(uintptr) {}

func destroyWindowIcons(appliedWindowIcons) {}
