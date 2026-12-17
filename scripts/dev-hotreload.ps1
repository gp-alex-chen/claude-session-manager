param(
  [switch]$Rebuild,
  [switch]$GoRun
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$frontendDir = Join-Path $repoRoot 'frontend'
$distDir = Join-Path $frontendDir 'dist'
$buildDir = Join-Path $repoRoot '.codex-build'
$exePath = Join-Path $buildDir 'TheOne-hotdev.exe'

function Stop-ProcessTree {
  param([System.Diagnostics.Process]$Proc)
  if ($null -eq $Proc) { return }
  try {
    if (-not $Proc.HasExited) {
      & taskkill.exe /PID $Proc.Id /T /F 2>$null | Out-Null
    }
  } catch {
    # Ignore race when process already exited.
  }
}

function Test-DistReady {
  param([string]$Dir)
  foreach ($name in @('index.html', 'main.js', 'main.css')) {
    $file = Join-Path $Dir $name
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $file).Length -le 0) { return $false }
  }
  return $true
}

function Test-GoRebuildNeeded {
  param([string]$Root, [string]$TargetExe, [bool]$Force)
  if ($Force -or -not (Test-Path -LiteralPath $TargetExe -PathType Leaf)) {
    return $true
  }
  $exeTime = (Get-Item -LiteralPath $TargetExe).LastWriteTimeUtc
  $staticFiles = @('main.go', 'go.mod', 'go.sum', 'rsrc_windows_amd64.syso')
  foreach ($rel in $staticFiles) {
    $p = Join-Path $Root $rel
    if ((Test-Path -LiteralPath $p -PathType Leaf) -and ((Get-Item -LiteralPath $p).LastWriteTimeUtc -gt $exeTime)) {
      return $true
    }
  }
  $internalDir = Join-Path $Root 'internal'
  if (Test-Path -LiteralPath $internalDir -PathType Container) {
    $newer = Get-ChildItem -LiteralPath $internalDir -Recurse -File -Filter '*.go' |
      Where-Object { $_.LastWriteTimeUtc -gt $exeTime } |
      Select-Object -First 1
    if ($null -ne $newer) { return $true }
  }
  return $false
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error '未找到 node，请确认 Node.js 已安装并加入 PATH。'
  exit 1
}
if (-not (Test-Path -LiteralPath (Join-Path $frontendDir 'node_modules') -PathType Container)) {
  Write-Error '缺少 frontend\node_modules，请先在 frontend 目录执行 npm ci。'
  exit 1
}

$watchProc = $null
$appProc = $null
$prevFrontendDir = $env:THEONE_FRONTEND_DIR
$pushed = $false

try {
  Write-Host '[hotdev] 启动前端监听 (scripts/watch-frontend.js)...' -ForegroundColor Cyan
  $watchProc = Start-Process -FilePath 'node' `
    -ArgumentList 'scripts/watch-frontend.js' `
    -WorkingDirectory $frontendDir `
    -NoNewWindow `
    -PassThru

  $deadline = (Get-Date).AddSeconds(30)
  while (-not (Test-DistReady -Dir $distDir)) {
    if ($watchProc.HasExited) {
      throw "前端监听提前退出（退出码 $($watchProc.ExitCode)），请检查上方构建错误。"
    }
    if ((Get-Date) -gt $deadline) {
      throw "等待前端产物就绪超时：$distDir（请检查上方是否有构建报错）。"
    }
    Start-Sleep -Milliseconds 150
  }
  Start-Sleep -Milliseconds 150
  if ($watchProc.HasExited) {
    throw "前端监听启动失败（退出码 $($watchProc.ExitCode)）。"
  }

  $env:THEONE_FRONTEND_DIR = $distDir
  Push-Location -LiteralPath $repoRoot
  $pushed = $true

  if ($GoRun) {
    if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
      throw '未找到 go，请确认 Go 已安装并加入 PATH。'
    }
    Write-Host "[hotdev] 外置目录: $distDir" -ForegroundColor Green
    Write-Host '[hotdev] 改 CSS 自动无刷新热替换，改 JS/HTML 自动受控重载；Ctrl+Shift+F12 打开 DevTools；关闭窗口或 Ctrl+C 退出。' -ForegroundColor DarkGray
    & go run -tags 'webview2 production devtools' .
    if ($LASTEXITCODE -ne 0) {
      exit $LASTEXITCODE
    }
  } else {
    if (Test-GoRebuildNeeded -Root $repoRoot -TargetExe $exePath -Force:$Rebuild.IsPresent) {
      if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
        throw '需要编译开发版 exe，但未在 PATH 中找到 go。'
      }
      Write-Host '[hotdev] 检测到 Go 代码变更或 exe 缺失，正在编译 .codex-build\TheOne-hotdev.exe...' -ForegroundColor Cyan
      New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
      $prevGOOS = $env:GOOS; $prevGOARCH = $env:GOARCH; $prevCGO = $env:CGO_ENABLED
      try {
        $env:GOOS = 'windows'; $env:GOARCH = 'amd64'; $env:CGO_ENABLED = '0'
        & go build -tags 'webview2 production devtools' `
          -ldflags '-s -w -H windowsgui -X github.com/gp-alex-chen/claude-session-manager/internal/app.Version=dev' `
          -o $exePath .
        if ($LASTEXITCODE -ne 0) {
          throw "go build 失败（退出码 $LASTEXITCODE）。"
        }
      } finally {
        $env:GOOS = $prevGOOS; $env:GOARCH = $prevGOARCH; $env:CGO_ENABLED = $prevCGO
      }
    } else {
      Write-Host '[hotdev] 复用已有 .codex-build\TheOne-hotdev.exe（传 -Rebuild 可强制重编）。' -ForegroundColor DarkGray
    }

    Write-Host "[hotdev] 启动 TheOne（外置热更新目录: $distDir）" -ForegroundColor Green
    Write-Host '[hotdev] 改 CSS 自动无刷新热替换，改 JS/HTML 自动受控重载；Ctrl+Shift+F12 打开 DevTools；关闭窗口或 Ctrl+C 自动结束监听。' -ForegroundColor DarkGray
    $appProc = Start-Process -FilePath $exePath -WorkingDirectory $repoRoot -PassThru

    $watchWarned = $false
    while (-not $appProc.HasExited) {
      if (-not $watchWarned -and $watchProc.HasExited) {
        Write-Warning "[hotdev] 前端监听已退出（退出码 $($watchProc.ExitCode)），后续 CSS 改动将不再自动构建。"
        $watchWarned = $true
      }
      Start-Sleep -Milliseconds 250
    }
  }
} finally {
  if ($pushed) { Pop-Location }
  $env:THEONE_FRONTEND_DIR = $prevFrontendDir
  Stop-ProcessTree -Proc $appProc
  Stop-ProcessTree -Proc $watchProc
  Write-Host '[hotdev] 已清理前端监听并退出。' -ForegroundColor DarkGray
}
