package main

import (
	"embed"
	"fmt"
	"log"
	"os"
	"path/filepath"

	"github.com/gp-alex-chen/claude-session-manager/internal/app"
	"github.com/gp-alex-chen/claude-session-manager/internal/notify"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/antigravity"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewtool"
	"github.com/gp-alex-chen/claude-session-manager/internal/state"
	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

//go:embed all:frontend/dist
var assets embed.FS

func main() {
	// CLI callbacks must exit before any GUI, updater or user-state startup.
	if len(os.Args) >= 2 && os.Args[1] == "review" {
		os.Exit(reviewtool.RunCLI(os.Args[2:]))
	}
	if len(os.Args) == 2 && os.Args[1] == "--internal-antigravity-completion" {
		// A prerelease observer, if previously installed by a preview build,
		// must not launch the GUI. Report delivery no longer uses this hook.
		fmt.Println("{}")
		return
	}
	if len(os.Args) == 2 && os.Args[1] == antigravity.HelperFlag {
		if err := antigravity.WriteSnapshot(os.Stdin, os.Getenv("THEONE_AGY_SNAPSHOT")); err != nil {
			fmt.Fprintln(os.Stderr, "TheOne Antigravity status:", err)
			os.Exit(1)
		}
		return
	}
	app.CleanupUpdateArtifacts()
	dataDir := state.DefaultDir()
	if dataDir == "" {
		log.Fatal("无法确定 LocalAppData 应用数据目录")
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		log.Fatal("无法创建应用数据目录: ", err)
	}
	webviewPath := filepath.Join(dataDir, "WebView2")
	a := app.NewApp()
	assetOpts, devNotice := app.ConfigureDevFrontend(a, assets, os.Getenv(app.FrontendDirEnv))
	if devNotice != "" {
		log.Println(devNotice)
	}
	if err := wails.Run(&options.App{
		Title:            "TheOne",
		Frameless:        true,
		Width:            1180,
		Height:           800,
		MinWidth:         800,
		MinHeight:        560,
		AssetServer:      assetOpts,
		Windows:          &windows.Options{WebviewUserDataPath: webviewPath, WindowClassName: notify.WindowClassName},
		BackgroundColour: &options.RGBA{R: 15, G: 15, B: 15, A: 255},
		OnStartup:        a.Startup,
		OnShutdown:       a.Shutdown,
		Bind:             []interface{}{a},
	}); err != nil {
		log.Fatal(err)
	}
}
