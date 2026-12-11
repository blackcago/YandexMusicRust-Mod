use serde_json::{json, Value};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_DISCORD_APP_ID: &str = "1124055337234858005";

pub struct DiscordRpc {
    pipe: Option<File>,
    client_id: String,
    connected: bool,
    last_track_key: Option<String>,
    last_start_ms: Option<i64>,
}

impl DiscordRpc {
    pub fn new() -> Self {
        Self {
            pipe: None,
            client_id: DEFAULT_DISCORD_APP_ID.to_string(),
            connected: false,
            last_track_key: None,
            last_start_ms: None,
        }
    }

    pub fn is_connected(&self) -> bool {
        self.connected
    }

    pub fn set_client_id(&mut self, client_id: &str) {
        let trimmed = client_id.trim();
        let target = if trimmed.is_empty() {
            DEFAULT_DISCORD_APP_ID
        } else {
            trimmed
        };
        if self.client_id != target {
            self.disconnect();
            self.client_id = target.to_string();
        }
    }

    pub fn connect(&mut self) -> bool {
        if self.connected && self.pipe.is_some() {
            return true;
        }
        self.disconnect();

        for i in 0..10 {
            let pipe_path = format!(r"\\.\pipe\discord-ipc-{}", i);
            if let Ok(mut file) = OpenOptions::new().read(true).write(true).open(&pipe_path) {
                let handshake = json!({
                    "v": 1,
                    "client_id": self.client_id
                });
                if write_frame(&mut file, 0, &handshake.to_string()).is_ok()
                    && read_frame(&mut file).is_ok()
                {
                    self.pipe = Some(file);
                    self.connected = true;
                    self.last_track_key = None;
                    self.last_start_ms = None;
                    return true;
                }
            }
        }
        false
    }

    pub fn disconnect(&mut self) {
        self.pipe = None;
        self.connected = false;
        self.last_track_key = None;
        self.last_start_ms = None;
    }

    pub fn clear_activity(&mut self) {
        if !self.connected {
            return;
        }
        if self.last_track_key.is_none() {
            return;
        }
        let payload = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": std::process::id(),
                "activity": Value::Null
            },
            "nonce": nonce()
        });
        if let Some(ref mut pipe) = self.pipe {
            if write_frame(pipe, 1, &payload.to_string()).is_err() || read_frame(pipe).is_err() {
                self.disconnect();
            } else {
                self.last_track_key = None;
                self.last_start_ms = None;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_listening(
        &mut self,
        title: &str,
        artist: &str,
        cover_url: Option<&str>,
        position_sec: f64,
        duration_sec: f64,
        is_playing: bool,
        show_when_paused: bool,
        show_timestamps: bool,
    ) -> bool {
        if !is_playing && !show_when_paused {
            self.clear_activity();
            return self.connected;
        }
        if !self.connect() {
            return false;
        }

        let details = truncate_discord(title, 128);
        let state = if artist.trim().is_empty() {
            "Яндекс Музыка".to_string()
        } else {
            truncate_discord(artist, 128)
        };

        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let pos_ms = (position_sec.max(0.0) * 1000.0) as i64;
        let dur_ms = (duration_sec.max(0.0) * 1000.0) as i64;
        let start_ms = now_ms - pos_ms;
        let end_ms = start_ms + dur_ms;

        // Only send SET_ACTIVITY if track/play-state/options changed OR user seeked (> 2.5s drift)
        let track_key = format!(
            "{}|{}|{:?}|{}|{}|{}",
            details, state, cover_url, is_playing, show_timestamps, dur_ms / 1000
        );
        let same_track = self.last_track_key.as_deref() == Some(&track_key);
        let small_drift = match self.last_start_ms {
            Some(prev_start) if is_playing && show_timestamps && dur_ms > 1000 => {
                (start_ms - prev_start).abs() < 2500
            }
            _ => true,
        };
        if same_track && small_drift {
            return true;
        }

        let mut activity = json!({
            "type": 2,
            "details": details,
            "state": state,
        });

        if is_playing && show_timestamps && duration_sec > 1.0 {
            activity["timestamps"] = json!({
                "start": start_ms,
                "end": end_ms
            });
        }

        let mut assets = json!({
            "large_text": details
        });
        if let Some(url) = cover_url {
            if url.starts_with("http://") || url.starts_with("https://") {
                assets["large_image"] = json!(url);
            }
        }
        activity["assets"] = assets;

        let payload = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": std::process::id(),
                "activity": activity
            },
            "nonce": nonce()
        });

        if let Some(ref mut pipe) = self.pipe {
            if write_frame(pipe, 1, &payload.to_string()).is_ok() && read_frame(pipe).is_ok() {
                self.last_track_key = Some(track_key);
                self.last_start_ms = Some(start_ms);
                return true;
            } else {
                self.disconnect();
            }
        }
        false
    }
}

fn truncate_discord(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        if trimmed.len() < 2 {
            format!("{} ", trimmed)
        } else {
            trimmed.to_string()
        }
    } else {
        let mut out: String = trimmed.chars().take(max_chars - 1).collect();
        out.push('…');
        out
    }
}

fn nonce() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("ym-{}", nanos)
}

fn write_frame(file: &mut File, opcode: u32, payload: &str) -> std::io::Result<()> {
    let bytes = payload.as_bytes();
    let mut header = [0u8; 8];
    header[0..4].copy_from_slice(&opcode.to_le_bytes());
    header[4..8].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
    file.write_all(&header)?;
    file.write_all(bytes)?;
    file.flush()
}

fn read_frame(file: &mut File) -> std::io::Result<String> {
    let mut header = [0u8; 8];
    file.read_exact(&mut header)?;
    let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if len > 1024 * 1024 {
        return Err(std::io::Error::new(
            std::io::Error::new(std::io::ErrorKind::InvalidData, "Discord IPC frame too large")
                .kind(),
            "Discord IPC frame too large",
        ));
    }
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).to_string())
}
