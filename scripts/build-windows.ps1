$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
$lmBin = $env:LLVM_MINGW_BIN
if (-not $lmBin) {
    $lm = Get-ChildItem "$env:USERPROFILE\Downloads" -Directory -Recurse -Depth 3 -Filter "llvm-mingw-*" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($lm) { $lmBin = "$($lm.FullName)\bin" }
}
$wv = Get-ChildItem "$env:USERPROFILE\.cargo\registry\src\*\webview2-com-sys-*\x64\WebView2Loader.dll" -ErrorAction SilentlyContinue | Select-Object -First 1

$useGnullvm = -not (Get-Command link.exe -ErrorAction SilentlyContinue)
$toolchainArgs = @()
if ($useGnullvm -and $lmBin -and (Test-Path $lmBin)) {
    Write-Host "[MirrorHub] Using portable llvm-mingw + stable-x86_64-pc-windows-gnullvm"
    $env:PATH = "$lmBin;$env:PATH"
    $toolchainArgs = @("+stable-x86_64-pc-windows-gnullvm")
}

Set-Location $root
Write-Host "[MirrorHub] 0/3 Ensuring adb and scrcpy-server binaries..."
node scripts/fetch-binaries.mjs --platform win

Write-Host "[MirrorHub] 1/3 Building frontend (tsc + vite)..."
npm.cmd run build

Write-Host "[MirrorHub] 2/3 Building Rust release binary (embedded frontend)..."
Set-Location "$root\src-tauri"
& cargo @toolchainArgs build --release --features custom-protocol

Write-Host "[MirrorHub] 3/3 Assembling portable Windows package..."
Get-Process MirrorHub -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 300
$outDir = "$root\release-windows"
New-Item -ItemType Directory -Force "$outDir\bin" | Out-Null
Copy-Item "$root\src-tauri\target\release\mirrorhub.exe" "$outDir\MirrorHub.exe" -Force
foreach ($f in @("adb.exe","AdbWinApi.dll","AdbWinUsbApi.dll")) {
    $src = "$root\src-tauri\resources\windows\$f"
    $dst = "$outDir\bin\$f"
    if (-not (Test-Path $dst) -or (Get-Item $src).Length -ne (Get-Item $dst).Length) {
        Copy-Item $src $dst -Force
    }
}
Copy-Item "$root\src-tauri\resources\scrcpy-server" "$outDir\bin\" -Force
if ($wv) {
    Copy-Item $wv.FullName "$outDir\WebView2Loader.dll" -Force
}

Write-Host "[MirrorHub] Done! Portable app ready at: $outDir\MirrorHub.exe"
Get-ChildItem -Recurse $outDir | Select-Object FullName, Length
