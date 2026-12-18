use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf, process::Command};
use uuid::Uuid;

const REPO: &str = "blackcago/YandexMusicRust-Mod";
const SETUP: &str = "YandexMusic-Setup.exe";

struct Update {
    tag: String,
    url: String,
    size: u64,
    digest: String,
}

fn version(s: &str) -> Option<[u32; 3]> {
    let mut parts = s.split('.');
    let mut result = [0; 3];
    for n in &mut result {
        let part = parts.next()?;
        *n = part.parse().ok()?;
        if n.to_string() != part {
            return None;
        }
    }
    parts.next().is_none().then_some(result)
}

fn select(release: &Value, current: &str) -> Result<Option<Update>, &'static str> {
    let bad = "Некорректный релиз GitHub";
    if release["draft"] != false || release["prerelease"] != false {
        return Ok(None);
    }
    let tag = release["tag_name"].as_str().ok_or(bad)?;
    let remote = version(tag.strip_prefix('v').ok_or(bad)?).ok_or(bad)?;
    if remote <= version(current).ok_or(bad)? {
        return Ok(None);
    }
    let url = format!("https://github.com/{REPO}/releases/download/{tag}/{SETUP}");
    let asset = release["assets"]
        .as_array()
        .ok_or(bad)?
        .iter()
        .find(|a| {
            a["name"] == SETUP && a["browser_download_url"] == url && a["state"] == "uploaded"
        })
        .ok_or("Установщик недоступен")?;
    let digest = asset["digest"]
        .as_str()
        .and_then(|d| d.strip_prefix("sha256:"))
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("Нет контрольной суммы")?;
    let size = asset["size"]
        .as_u64()
        .filter(|n| (1..=268435456).contains(n))
        .ok_or(bad)?;
    Ok(Some(Update {
        tag: tag.into(),
        url,
        size,
        digest: digest.into(),
    }))
}

fn curl() -> Command {
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let mut cmd = Command::new(PathBuf::from(root).join("System32").join("curl.exe"));
        cmd.creation_flags(0x08000000);
        cmd
    };
    #[cfg(not(windows))]
    let mut cmd = Command::new("curl");
    cmd.args([
        "-q",
        "-fsSL",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--connect-timeout",
        "6",
        "-A",
        "YandexMusicRust",
    ]);
    cmd
}

fn verify(update: &Update, bytes: &[u8]) -> bool {
    bytes.len() as u64 == update.size
        && bytes.starts_with(b"MZ")
        && format!("{:x}", Sha256::digest(bytes)) == update.digest
}

pub fn installed() -> bool {
    let Some(root) = std::env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let expected = PathBuf::from(root)
        .join("Programs")
        .join("YandexMusicRust")
        .join("yandex-music.exe");
    matches!((expected.canonicalize(), std::env::current_exe().and_then(fs::canonicalize)),
        (Ok(a), Ok(b)) if a == b)
}

pub fn run(current: &str, report: impl Fn(&str)) -> Result<bool, &'static str> {
    let offline = "Не удалось проверить обновления";
    let response = curl()
        .args(["--max-time", "12", "--max-filesize", "2097152"])
        .arg(format!(
            "https://api.github.com/repos/{REPO}/releases/latest"
        ))
        .output()
        .map_err(|_| offline)?;
    if !response.status.success() {
        return Err(offline);
    }
    let release = serde_json::from_slice(&response.stdout).map_err(|_| offline)?;
    let Some(update) = select(&release, current)? else {
        return Ok(false);
    };
    report(&format!("Скачиваем обновление {}", update.tag));
    let dir = std::env::temp_dir().join(format!("YandexMusicRust-{}", Uuid::new_v4()));
    let path = dir.join(SETUP);
    let failed = "Не удалось скачать обновление";
    fs::create_dir(&dir).map_err(|_| failed)?;
    let result = (|| {
        let status = curl()
            .args([
                "--max-time",
                "180",
                "--max-filesize",
                &update.size.to_string(),
                "-o",
            ])
            .arg(&path)
            .arg(&update.url)
            .status()
            .map_err(|_| failed)?;
        if !status.success() {
            return Err(failed);
        }
        report("Проверяем установщик");
        if !verify(&update, &fs::read(&path).map_err(|_| failed)?) {
            return Err("Установщик не прошёл проверку");
        }
        report(&format!(
            "Устанавливаем {} · приложение перезапустится",
            update.tag
        ));
        std::thread::sleep(std::time::Duration::from_millis(900));
        Command::new(&path)
            .arg("--update")
            .arg(std::process::id().to_string())
            .current_dir(&dir)
            .spawn()
            .map_err(|_| "Не удалось запустить установщик")?;
        Ok(true)
    })();
    if result.is_err() {
        let _ = fs::remove_file(path);
        let _ = fs::remove_dir(dir);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn release() -> Value {
        json!({"tag_name":"v5.134.10","draft":false,"prerelease":false,"assets":[{
            "name":SETUP,"size":4,"state":"uploaded","digest":format!("sha256:{:x}",Sha256::digest(b"MZok")),
            "browser_download_url":format!("https://github.com/{REPO}/releases/download/v5.134.10/{SETUP}")}]})
    }
    #[test]
    fn versions() {
        assert!(select(&release(), "5.134.9").unwrap().is_some());
        for v in ["5.134.10", "5.135.0"] {
            assert!(select(&release(), v).unwrap().is_none());
        }
        for v in ["5.1", "5.1.1-beta", "5.1.0/extra"] {
            assert!(version(v).is_none());
        }
    }
    #[test]
    fn rejects_untrusted_assets() {
        for key in ["digest", "browser_download_url", "name", "size", "state"] {
            let mut r = release();
            r["assets"][0][key] = json!("wrong");
            assert!(select(&r, "5.0.0").is_err());
        }
        for key in ["draft", "prerelease"] {
            let mut r = release();
            r[key] = json!(true);
            assert!(select(&r, "5.0.0").unwrap().is_none());
        }
    }
    #[test]
    fn checksum() {
        let u = select(&release(), "5.0.0").unwrap().unwrap();
        assert!(verify(&u, b"MZok"));
        assert!(!verify(&u, b"MZno"));
        assert!(!verify(&u, b"MZ"));
    }
}
