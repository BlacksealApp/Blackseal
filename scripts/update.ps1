$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host "Pulling latest changes..."
git pull --ff-only
if ($LASTEXITCODE -ne 0) { throw "git pull failed." }

Write-Host "Building Blackseal service..."
cargo build --release --locked -p blackseal --target-dir target
if ($LASTEXITCODE -ne 0) { throw "blackseal service build failed." }

New-Item -ItemType Directory -Force build | Out-Null
Copy-Item "target\release\blackseal.exe" "build\blackseal-x86_64-pc-windows-msvc.exe" -Force
Copy-Item "target\release\blackseal.exe" "build\blackseal.exe" -Force

Write-Host "Preparing web assets..."
if (-not (Test-Path "node_modules")) {
  npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
}
$env:SKIP_CARGO = "1"
try {
  node scripts/prepare.cjs
  if ($LASTEXITCODE -ne 0) { throw "Web asset preparation failed." }
} finally {
  Remove-Item Env:SKIP_CARGO -ErrorAction SilentlyContinue
}

New-Item -ItemType Directory -Force "crates\app\dist" | Out-Null

Write-Host "Building Blackseal desktop app..."
Push-Location "crates\app"
try {
  $env:RUSTFLAGS = "--cap-lints warn"
  npx --yes @tauri-apps/cli@2 build --config tauri.windows.conf.json --no-sign --bundles nsis
  if ($LASTEXITCODE -ne 0) { throw "Tauri installer build failed." }
} finally {
  Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
  Pop-Location
}

$installer = Get-ChildItem "target\release\bundle\nsis\*-setup.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $installer) {
  throw "Installer not found in target\release\bundle\nsis"
}

Write-Host "Installing $($installer.Name)..."
Stop-Process -Name "blackseal-app" -ErrorAction SilentlyContinue
Get-Process -Name "blackseal" -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*\Blackseal\*" } | Stop-Process -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 800
Start-Process -FilePath $installer.FullName -ArgumentList "/S" -Wait

$installedExe = @(
  (Join-Path $env:LOCALAPPDATA "Blackseal\blackseal-app.exe"),
  (Join-Path $env:LOCALAPPDATA "Programs\Blackseal\blackseal-app.exe"),
  (Join-Path $env:ProgramFiles "Blackseal\blackseal-app.exe")
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($installedExe) {
  Write-Host "Launching updated Blackseal..."
  Start-Process -FilePath $installedExe
} else {
  Write-Host "Update installed."
}
