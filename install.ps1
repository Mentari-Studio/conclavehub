# ConclaveHub Windows One-Line Installer & Uninstaller
# Install:   iwr -useb https://raw.githubusercontent.com/Mentari-Studio/conclavehub/main/install.ps1 | iex
# Uninstall: & ([scriptblock]::Create((iwr -useb https://raw.githubusercontent.com/Mentari-Studio/conclavehub/main/install.ps1))) -Uninstall [-Purge]

param(
  [switch]$Uninstall,
  [switch]$Purge
)

$ErrorActionPreference = "Stop"

if ($Uninstall) {
  Write-Host ""
  Write-Host "Uninstalling ConclaveHub..." -ForegroundColor Yellow
  if (Get-Command conclavehub -ErrorAction SilentlyContinue) {
    try { conclavehub uninstall $(if ($Purge) { "--purge" }) } catch { conclavehub service uninstall }
  }
  Get-Process -Name "node" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -match "conclavehub"
  } | Stop-Process -Force -ErrorAction SilentlyContinue
  npm uninstall -g conclavehub
  if ($Purge) {
    foreach ($dir in @(
      (Join-Path $env:LOCALAPPDATA "conclavehub"),
      (Join-Path $HOME ".conclavehub")
    )) {
      if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
    }
  }
  Write-Host "ConclaveHub uninstalled." -ForegroundColor Green
  exit 0
}

Write-Host ""
Write-Host "ConclaveHub Installer for Windows" -ForegroundColor Cyan
Write-Host "=================================" -ForegroundColor Cyan

# Check Windows 10 1809+ (build >= 17763) for ConPTY support
$build = [System.Environment]::OSVersion.Version.Build
if ($build -lt 17763) {
  Write-Error "Windows 10 build 17763 (1809) or newer is required for ConPTY support (current build: $build)."
  exit 1
}

# Ensure Node.js 22+ is available
$nodeOk = $false
if (Get-Command node -ErrorAction SilentlyContinue) {
  $ver = (node -v).TrimStart('v').Split('.')[0]
  if ([int]$ver -ge 22) { $nodeOk = $true }
}

if (-not $nodeOk) {
  Write-Host "Installing Node.js 22 LTS via winget..." -ForegroundColor Yellow
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js 22+ is required and winget was not found. Install Node.js 22 LTS from https://nodejs.org and re-run."
    exit 1
  }
  winget install --id OpenJS.NodeJS.LTS --exact --accept-source-agreements --accept-package-agreements
  $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
}

Write-Host "Installing ConclaveHub globally via npm..." -ForegroundColor Yellow
npm install -g conclavehub

if (-not (Get-Command claude -ErrorAction SilentlyContinue) -and -not (Get-Command codex -ErrorAction SilentlyContinue)) {
  $choice = Read-Host "Install an AI CLI now? [1] Claude Code  [2] Codex  [Enter] Skip"
  if ($choice -eq "1") {
    npm install -g @anthropic-ai/claude-code
  } elseif ($choice -eq "2") {
    npm install -g @openai/codex
  }
}

Write-Host "Registering ConclaveHub logon task..." -ForegroundColor Yellow
conclavehub service install

Write-Host ""
Write-Host "ConclaveHub is installed! Open http://localhost:3155 in your browser." -ForegroundColor Green
Write-Host "To uninstall later: conclavehub service uninstall && npm uninstall -g conclavehub" -ForegroundColor DarkGray
