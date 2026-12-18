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
Set-ItemProperty -Path $regPath -Name 'DisplayVersion' -Value '5.134.0'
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

fn wait_for_client(pid: u32) -> std::io::Result<()> {
    use windows::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        let handle = match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(handle) => handle,
            Err(e) if e.code() == ERROR_INVALID_PARAMETER.to_hresult() => return Ok(()),
            Err(e) => return Err(std::io::Error::other(e.to_string())),
        };
        let result = WaitForSingleObject(handle, 30_000);
        let _ = CloseHandle(handle);
        if result != WAIT_OBJECT_0 {
            return Err(std::io::Error::other("Закройте Яндекс Музыку и повторите попытку"));
        }
    }
    Ok(())
}

// Only replace shipped files. Keep any user files alongside the app.
fn staged_files(root: &Path, subdir: &Path, files: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for entry in fs::read_dir(root.join(subdir))? {
        let entry = entry?;
        let name = subdir.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            staged_files(root, &name, files)?;
        } else {
            files.push(name);
        }
    }
    Ok(())
}

fn install(dir: &Path, parent: Option<u32>) -> std::io::Result<()> {
    if let Some(pid) = parent {
        wait_for_client(pid)?;
    }
    fs::create_dir_all(dir)?;
    let stage = dir.join(format!(".setup-{}", std::process::id()));
    fs::create_dir(&stage)?;
    let decoder = GzDecoder::new(Cursor::new(PAYLOAD_TAR_GZ));
    if let Err(err) = Archive::new(decoder).unpack(&stage) {
        let _ = fs::remove_dir_all(&stage);
        return Err(err);
    }
    let mut files = Vec::new();
    staged_files(&stage, Path::new(""), &mut files)?;
    let backup = stage.join("previous");
    fs::create_dir(&backup)?;
    let mut changed = Vec::new();
    let exe = dir.join("yandex-music.exe");
    let result = (|| {
        for name in &files {
            let dest = dir.join(name);
            if let Some(folder) = name.parent() {
                fs::create_dir_all(dir.join(folder))?;
                fs::create_dir_all(backup.join(folder))?;
            }
            if dest.exists() {
                fs::rename(&dest, backup.join(name))?;
            }
            changed.push(name);
            fs::rename(stage.join(name), dest)?;
        }
        Command::new(&exe).current_dir(dir).spawn()?;
        Ok(())
    })();
    if result.is_err() {
        for name in changed.into_iter().rev() {
            if dir.join(name).exists() {
                fs::rename(dir.join(name), stage.join(name))?;
            }
            if backup.join(name).exists() {
                fs::rename(backup.join(name), dir.join(name))?;
            }
        }
    } else {
        create_shortcuts_and_uninstall(dir, &exe);
    }
    let _ = fs::remove_dir_all(stage);
    result
}

fn main() {
    let mut args = std::env::args().skip(1);
    let parent = match (args.next().as_deref(), args.next()) {
        (Some("--update"), Some(pid)) => pid.parse::<u32>().ok().filter(|p| *p > 0),
        _ => None,
    };
    if parent.is_none() {
        let answer = msg_box(
            "Установка Яндекс Музыка (Rust)",
            "Установить Яндекс Музыка v5.134.0 в папку пользователя и добавить ярлыки?",
            MB_YESNO | MB_ICONINFORMATION,
        );
        if answer != IDYES.0 {
            return;
        }
    }
    let Some(local_app) = std::env::var_os("LOCALAPPDATA") else {
        msg_box("Ошибка установки", "Не найдена папка LOCALAPPDATA", MB_ICONERROR);
        return;
    };
    let dir = PathBuf::from(local_app).join("Programs").join("YandexMusicRust");
    if let Err(e) = install(&dir, parent) {
        msg_box("Ошибка установки", &format!("Не удалось установить обновление: {}", e), MB_ICONERROR);
    }
}
