use super::*;
use lastfm::protect;
use std::io::Write;
use std::process::Stdio;

const AUTH: &str = "Проверьте токен ListenBrainz";
const STORAGE: &str = "Не удалось открыть хранилище ListenBrainz";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Serialize, Deserialize)]
struct Account {
    name: String,
    token: String,
}

fn request(token: Uuid, body: Option<Value>) -> Result<Value> {
    let endpoint = if body.is_some() {
        "submit-listens"
    } else {
        "validate-token"
    };
    let err = "ListenBrainz недоступен";
    let root = std::env::var_os("SystemRoot").ok_or(err)?;
    // Send credentials on stdin only. The token must be a UUID.
    let mut config = format!("header = \"Authorization: Token {token}\"\n");
    if let Some(data) = body {
        config.push_str("header = \"Content-Type: application/json\"\n");
        let escaped = data.to_string().replace('\\', "\\\\").replace('"', "\\\"");
        config.push_str(&format!("data-binary = \"{escaped}\"\n"));
    }
    let mut child = Command::new(PathBuf::from(root).join("System32").join("curl.exe"))
        .creation_flags(CREATE_NO_WINDOW)
        .args(["-q", "-s", "--max-time", "15", "--config", "-"])
        .arg(format!("https://api.listenbrainz.org/1/{endpoint}"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| err)?;
    child
        .stdin
        .take()
        .ok_or(err)?
        .write_all(config.as_bytes())
        .map_err(|_| err)?;
    let out = child.wait_with_output().map_err(|_| err)?;
    if !out.status.success() {
        return Err(err);
    }
    let result: Value = serde_json::from_slice(&out.stdout).map_err(|_| err)?;
    match result["code"].as_u64() {
        Some(401 | 403) => Err(AUTH),
        Some(429) => Err("Лимит запросов ListenBrainz"),
        _ => Ok(result),
    }
}

pub fn handle(payload: Value) -> Result<Value> {
    let path = data_dir().join("listenbrainz.bin");
    let action = payload["action"].as_str().ok_or(AUTH)?;
    if action == "disconnect" {
        if path.exists() {
            fs::remove_file(path).map_err(|_| STORAGE)?;
        }
        return Ok(json!({}));
    }
    if action == "status" && !path.exists() {
        return Ok(json!({}));
    }
    let account: Account = if action == "connect" {
        let token =
            Uuid::parse_str(payload["token"].as_str().ok_or(AUTH)?.trim()).map_err(|_| AUTH)?;
        let result = request(token, None)?;
        if result["valid"] != true {
            return Err(AUTH);
        }
        let name = result["user_name"].as_str().ok_or(AUTH)?.to_owned();
        let account = Account {
            name,
            token: token.to_string(),
        };
        let encrypted = protect(serde_json::to_vec(&account).map_err(|_| STORAGE)?, true)?;
        fs::write(path, encrypted).map_err(|_| STORAGE)?;
        account
    } else {
        serde_json::from_slice(&protect(fs::read(path).map_err(|_| AUTH)?, false)?)
            .map_err(|_| STORAGE)?
    };
    if action == "scrobble" {
        let invalid = "Некорректные данные трека";
        let time = payload["timestamp"]
            .as_str()
            .ok_or(invalid)?
            .parse::<u64>()
            .map_err(|_| invalid)?;
        let body = json!({"listen_type":"single","payload":[{
            "listened_at":time,
            "track_metadata":{
                "artist_name":payload["artist"].as_str().ok_or(invalid)?,
                "track_name":payload["track"].as_str().ok_or(invalid)?,
            }
        }]});
        if request(
            Uuid::parse_str(&account.token).map_err(|_| AUTH)?,
            Some(body),
        )?["status"]
            != "ok"
        {
            return Err("ListenBrainz не принял трек");
        }
    }
    Ok(json!({"name":account.name}))
}
