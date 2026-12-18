use super::*;
use std::io;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Preferences {
    pub always_on_top: bool,
    pub quit_on_close: bool,
    pub disable_gpu: bool,
    pub developer: bool,
    pub manual_updates: bool,
    pub autostart: bool,
}

impl Preferences {
    pub fn load() -> Self {
        fs::read(data_dir().join("preferences.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, previous: Self) -> io::Result<()> {
        let path = data_dir().join("preferences.json");
        let temp = path.with_extension("tmp");
        fs::write(&temp, serde_json::to_vec_pretty(self)?)?;
        let changed = self.autostart != previous.autostart;
        if changed {
            startup(self.autostart)?;
        }
        if let Err(e) = fs::rename(temp, path) {
            if changed {
                let _ = startup(previous.autostart);
            }
            return Err(e);
        }
        Ok(())
    }
}

fn startup(enable: bool) -> io::Result<()> {
    let exe = std::env::current_exe()?;
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    let mut reg = Command::new("reg.exe");
    if enable {
        reg.args(["add", key, "/v", "YandexMusicRust", "/t", "REG_SZ", "/d"])
            .arg(format!(r#""{}""#, exe.display()))
            .arg("/f");
    } else {
        reg.args(["delete", key, "/v", "YandexMusicRust", "/f"]);
    }
    if reg.creation_flags(CREATE_NO_WINDOW).status()?.success() {
        Ok(())
    } else {
        Err(io::Error::other("Startup setting unavailable"))
    }
}
