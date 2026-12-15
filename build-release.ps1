$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

Write-Host '1. Упаковка и шифрование app -> app.dat...' -ForegroundColor Cyan
if (Test-Path 'app') {
    node pack-app.js
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} elseif (-not (Test-Path 'app.dat')) {
    throw 'Не найдена ни папка app, ни файл app.dat'
}

Write-Host '2. Сборка yandex-music.exe...' -ForegroundColor Cyan
cargo build --release
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$mainExe = 'C:\Users\artem\.cargo-target\yandex-music\release\yandex-music.exe'
if (-not (Test-Path $mainExe)) { $mainExe = 'target\release\yandex-music.exe' }
Copy-Item -Force $mainExe '.\yandex-music.exe'

Write-Host '3. Сборка установщика YandexMusic-Setup.exe...' -ForegroundColor Cyan
$releaseDir = Split-Path -Parent $mainExe
$loader = Get-ChildItem -Path (Join-Path $releaseDir 'build\webview2-com-sys-*\out\x64\WebView2Loader.dll') -File |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $loader) { throw 'Не найден WebView2Loader.dll для x64' }
tar.exe -czhf 'setup\payload.tar.gz' yandex-music.exe app.dat assets -C $loader.DirectoryName WebView2Loader.dll
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Push-Location 'setup'
cargo build --release
$setupCode = $LASTEXITCODE
Pop-Location
if ($setupCode -ne 0) { exit $setupCode }

$setupExe = 'C:\Users\artem\.cargo-target\yandex-music-setup\release\yandex-music-setup.exe'
if (-not (Test-Path $setupExe)) { $setupExe = 'setup\target\release\yandex-music-setup.exe' }
Copy-Item -Force $setupExe '.\YandexMusic-Setup.exe'

Write-Host 'Готово! Собраны yandex-music.exe и YandexMusic-Setup.exe' -ForegroundColor Green
