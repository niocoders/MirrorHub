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
if ($useGnullvm -and $lmBin -and (Test-Path $lmBin)) {
    $env:PATH = "$lmBin;$env:PATH"
    $env:RUSTUP_TOOLCHAIN = "stable-x86_64-pc-windows-gnullvm"
}
if ($wv) {
    $env:PATH = "$($wv.DirectoryName);$env:PATH"
}

Set-Location $root
node scripts/fetch-binaries.mjs --platform win
.\node_modules\.bin\tauri.cmd dev
