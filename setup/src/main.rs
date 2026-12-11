#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use flate2::read::GzDecoder;
use std::fs;
use std::io::Cursor;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use tar::Archive;
use windows::core::HSTRING;
use windows::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDYES, MB_ICONERROR, MB_ICONINFORMATION, MB_YESNO,
};

const PAYLOAD_TAR_GZ: &[u8] = include_bytes!("../payload.tar.gz");
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn msg_box(title: &str, text: &str, flags: windows::Win32::UI::WindowsAndMessaging::MESSAGEBOX_STYLE) -> i32 {
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(text),
            &HSTRING::from(title),
            flags,
        )
        .0
    }
}

fn create_shortcuts_and_uninstall(install_dir: &Path, exe_path: &Path) {
    let install_str = install_dir.to_string_lossy().replace('\'', "''");
    let exe_str = exe_path.to_string_lossy().replace('\'', "''");
    let ico_str = install_dir.join("assets").join("icon.ico").to_string_lossy().replace('\'', "''");

    let ps = format!(
        r#"
$ws = New-Object -ComObject WScript.Shell
$startMenu = [Environment]::GetFolderPath('Programs')
$desktop = [Environment]::GetFolderPath('Desktop')

foreach ($dir in @($startMenu, $desktop)) {{
    $lnkPath = Join-Path $dir 'Яндекс Музыка.lnk'
    $s = $ws.CreateShortcut($lnkPath)
    $s.TargetPath = '{exe}'
    $s.WorkingDirectory = '{dir}'
    $s.IconLocation = '{ico},0'
    $s.Description = 'Яндекс Музыка (Rust)'
    $s.Save()
}}

$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\YandexMusicRust'
New-Item -Path $regPath -Force | Out-Null
Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value 'Яндекс Музыка'
Set-ItemProperty -Path $regPath -Name 'DisplayVersion' -Value '5.131.0'
Set-ItemProperty -Path $regPath -Name 'Publisher' -Value 'Yandex Music Rust Mod'
Set-ItemProperty -Path $regPath -Name 'InstallLocation' -Value '{dir}'
Set-ItemProperty -Path $regPath -Name 'DisplayIcon' -Value '{exe}'
Set-ItemProperty -Path $regPath -Name 'UninstallString' -Value "powershell -NoProfile -WindowStyle Hidden -Command `"Stop-Process -Name yandex-music -Force -ErrorAction SilentlyContinue; Remove-Item -Recurse -Force '{dir}'; Remove-Item '$startMenu\Яндекс Музыка.lnk','$desktop\Яндекс Музыка.lnk' -Force -ErrorAction SilentlyContinue; Remove-Item '$regPath' -Force -ErrorAction SilentlyContinue`""
"#,
        exe = exe_str,
        dir = install_str,
        ico = ico_str
    );

    let _ = Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

fn main() {
    let answer = msg_box(
        "Установка Яндекс Музыка (Rust)",
        "Установить Яндекс Музыка v5.131.0 в папку пользователя и добавить ярлык в меню «Пуск» и Поиск Windows?",
        MB_YESNO | MB_ICONINFORMATION,
    );
    if answer != IDYES.0 {
        return;
    }

    // Close running instance if any
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "yandex-music.exe"])
        .creation_flags(CREATE_NO_WINDOW)
        .status();

    let local_app = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let install_dir = local_app.join("Programs").join("YandexMusicRust");
    if let Err(e) = fs::create_dir_all(&install_dir) {
        msg_box("Ошибка установки", &format!("Не удалось создать папку: {}", e), MB_ICONERROR);
        return;
    }

    let decoder = GzDecoder::new(Cursor::new(PAYLOAD_TAR_GZ));
    let mut archive = Archive::new(decoder);
    if let Err(e) = archive.unpack(&install_dir) {
        msg_box("Ошибка распаковки", &format!("Не удалось распаковать файлы: {}", e), MB_ICONERROR);
        return;
    }

    let exe_path = install_dir.join("yandex-music.exe");
    create_shortcuts_and_uninstall(&install_dir, &exe_path);

    let _ = Command::new(&exe_path).spawn();
}
