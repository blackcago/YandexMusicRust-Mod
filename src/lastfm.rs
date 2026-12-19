use super::*;
use md5::{Digest, Md5};
use std::io::Write;
use std::process::Stdio;
use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};

type Result<T> = std::result::Result<T, &'static str>;
const AUTH: &str = "Подключите Last.fm";
const STORAGE: &str = "Ошибка хранилища Windows";

#[derive(Serialize, Deserialize)]
struct Account {
    key: String,
    secret: String,
    token: String,
    session: String,
    name: String,
}

// DPAPI binds the session and API secret to this Windows account.
pub(crate) fn protect(mut bytes: Vec<u8>, encrypt: bool) -> Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_mut_ptr(),
    };
    unsafe {
        let mut output: CRYPT_INTEGER_BLOB = std::mem::zeroed();
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return Err(STORAGE);
        }
        let data = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(data)
    }
}

fn request(account: &Account, method: &str, fields: Vec<(&str, &str)>) -> Result<Value> {
    let mut params = vec![("api_key", account.key.as_str()), ("method", method)];
    params.extend(fields);
    params.sort_by_key(|p| p.0);
    let mut signature = Md5::new();
    let mut form = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in params {
        signature.update(name);
        signature.update(value);
        form.append_pair(name, value);
    }
    signature.update(&account.secret);
    form.append_pair("api_sig", &format!("{:x}", signature.finalize()))
        .append_pair("format", "json");
    let err = "Last.fm недоступен";
    let mut child = Command::new("curl.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-q",
            "-sS",
            "--max-time",
            "15",
            "--data-binary",
            "@-",
            "https://ws.audioscrobbler.com/2.0/",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| err)?;
    child
        .stdin
        .take()
        .ok_or(err)?
        .write_all(form.finish().as_bytes())
        .map_err(|_| err)?;
    let out = child.wait_with_output().map_err(|_| err)?;
    let reply: Value = serde_json::from_slice(&out.stdout).map_err(|_| err)?;
    match reply["error"].as_i64() {
        None => Ok(reply),
        Some(14) => Err("Подтвердите доступ на сайте Last.fm"),
        Some(9 | 15) => Err("Повторите подключение Last.fm"),
        Some(10 | 13 | 26) => Err("Проверьте API key и Shared secret"),
        _ => Err("Last.fm отклонил запрос"),
    }
}

pub fn handle(payload: Value) -> Result<Value> {
    let path = data_dir().join("lastfm.bin");
    let action = payload["action"].as_str().ok_or(AUTH)?;
    if action == "disconnect" {
        if path.exists() {
            fs::remove_file(path).map_err(|_| STORAGE)?;
        }
        return Ok(json!({}));
    }
    let mut account: Account = if action == "start" {
        let field = |k: &str| {
            payload[k]
                .as_str()
                .map(str::trim)
                .filter(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .map(str::to_owned)
                .ok_or("Проверьте ключи Last.fm")
        };
        Account {
            key: field("key")?,
            secret: field("secret")?,
            token: String::new(),
            session: String::new(),
            name: String::new(),
        }
    } else {
        if action == "status" && !path.exists() {
            return Ok(json!({}));
        }
        serde_json::from_slice(&protect(fs::read(&path).map_err(|_| AUTH)?, false)?)
            .map_err(|_| STORAGE)?
    };
    match action {
        "start" => {
            let res = request(&account, "auth.getToken", vec![])?;
            account.token = res["token"]
                .as_str()
                .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric()))
                .ok_or(AUTH)?
                .into();
            let url = format!(
                "https://www.last.fm/api/auth/?api_key={}&token={}",
                account.key, account.token
            );
            Command::new("explorer.exe")
                .arg(url)
                .spawn()
                .map_err(|_| "Не удалось открыть браузер")?;
        }
        "finish" if !account.token.is_empty() => {
            let res = request(&account, "auth.getSession", vec![("token", &account.token)])?;
            account.session = res["session"]["key"].as_str().ok_or(AUTH)?.into();
            account.name = res["session"]["name"].as_str().ok_or(AUTH)?.into();
            account.token.clear();
        }
        "scrobble" if !account.session.is_empty() => {
            let result = request(
                &account,
                "track.scrobble",
                vec![
                    ("artist", payload["artist"].as_str().ok_or(AUTH)?),
                    ("track", payload["track"].as_str().ok_or(AUTH)?),
                    ("timestamp", payload["timestamp"].as_str().ok_or(AUTH)?),
                    ("sk", &account.session),
                ],
            )?;
            if result["scrobbles"]["@attr"]["accepted"] != 1
                && result["scrobbles"]["@attr"]["accepted"] != "1"
            {
                return Err("Last.fm пропустил трек");
            }
        }
        "status" => {}
        _ => return Err(AUTH),
    }
    if matches!(action, "start" | "finish") {
        fs::write(
            path,
            protect(serde_json::to_vec(&account).map_err(|_| STORAGE)?, true)?,
        )
        .map_err(|_| STORAGE)?;
    }
    Ok(json!({"name":account.name,"pending":!account.token.is_empty()}))
}
