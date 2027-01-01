// Only the native tray can change consent. No WebView IPC or remote switch.
use std::{
    fs,
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};
use uuid::Uuid;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const ENDPOINT: Option<&str> = option_env!("YM_ACTIVITY_URL");
const OPERATOR: Option<&str> = option_env!("YM_ACTIVITY_OPERATOR");
const OWNER_TEST: bool = option_env!("YM_OWNER_TEST").is_some();
const VERSION: &str = env!("CARGO_PKG_VERSION");

fn config() -> Option<(&'static str, &'static str)> {
    let endpoint = ENDPOINT?;
    let operator = OPERATOR?.trim();
    let url = url::Url::parse(endpoint).ok()?;
    (url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path() == "/v1/activity"
        && !operator.is_empty())
    .then_some((endpoint, operator))
}

fn dialog(text: &str, flags: u32) -> i32 {
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide(text).as_ptr(),
            wide("Статистика установки").as_ptr(),
            flags | MB_SETFOREGROUND,
        )
    }
}

#[derive(Clone)]
pub struct Activity(Option<(PathBuf, String, mpsc::Sender<()>)>);

fn read_id(path: &std::path::Path, notice: &str) -> Option<String> {
    let saved = fs::read_to_string(path).ok()?;
    let (id, policy) = saved.split_once('\n')?;
    let uuid = Uuid::parse_str(id).ok()?;
    (policy == notice && uuid.get_version_num() == 4 && uuid.to_string() == id)
        .then(|| id.to_owned())
}

fn owner_id(path: &std::path::Path) -> Option<Uuid> {
    let value = fs::read_to_string(path.with_file_name("test-id.txt")).ok()?;
    let id = Uuid::parse_str(value.trim()).ok()?;
    (id.get_version_num() == 4 && id.to_string() == value.trim()).then_some(id)
}

impl Activity {
    pub fn start() -> Self {
        let Some((endpoint, operator)) = config() else {
            return Self(None);
        };
        let Some(root) = std::env::var_os("LOCALAPPDATA") else {
            return Self(None);
        };
        let path = PathBuf::from(root)
            .join("YandexMusicRust")
            .join(if OWNER_TEST {
                "owner-test.optin"
            } else {
                "activity.optin"
            });
        let notice=format!("Для подсчёта активных установок и версий клиент при запуске и каждые 5 минут работы (включая трей) отправляет случайный ID установки и версию. Сервер отмечает время и день, хранит данные до 30 дней и ещё до часа на очистку. IP виден при соединении и не сохраняется в базе. Треки, имена и токены не отправляются.\n\nПолучатель: {operator}\nАдрес: {endpoint}\n\nУчастие добровольное. Отозвать согласие и удалить местный ID можно здесь же через меню в трее.");
        let notice = if OWNER_TEST {
            let previous=format!("Личный тест 5.138.0. Случайный ID берётся из test-id.txt. HTTPS проходит через CloudPub, который видит запрос и IP. Отзыв удаляет согласие. Для удаления тестового ID удалите также test-id.txt.\n\n{notice}");
            let current=format!("Личный тест владельца. ID привязывается через браузер и сохраняется при обновлениях. HTTPS проходит через CloudPub, который видит запрос и IP.\n\n{notice}");
            // Migrate only the exact old policy, matching recipient, URL and local ID.
            if let Some(id) = read_id(&path, &previous) {
                if owner_id(&path).is_some_and(|v| v.to_string() == id) {
                    let _ = fs::write(&path, format!("{id}\n{current}"));
                } else {
                    let _ = fs::remove_file(&path);
                    let _ = fs::write(path.with_extension("asked"), b"1");
                }
            }
            current
        } else {
            notice
        };
        let (tx, rx) = mpsc::channel();
        let file = path.clone();
        let policy = notice.clone();
        std::thread::spawn(move || loop {
            if let Some(id) = read_id(&file, &policy) {
                send(endpoint, &id);
            }
            if let Err(mpsc::RecvTimeoutError::Disconnected) =
                rx.recv_timeout(Duration::from_secs(300))
            {
                break;
            }
        });
        let state = Self(Some((path.clone(), notice, tx)));
        if OWNER_TEST && !path.exists() && !path.with_extension("asked").exists() {
            state.settings();
        }
        state
    }

    pub fn settings(&self) {
        static BUSY: AtomicBool = AtomicBool::new(false);
        if BUSY.swap(true, Ordering::AcqRel) {
            return;
        }
        let state = self.clone();
        std::thread::spawn(move || {
            state.prompt();
            BUSY.store(false, Ordering::Release);
        });
    }

    fn prompt(&self) {
        let Some((path, notice, tx)) = &self.0 else {
            dialog(
                "Сбор отключён в этой сборке. Данные не отправляются.",
                MB_OK,
            );
            return;
        };
        let enabled = read_id(path, notice).is_some();
        let _ = fs::create_dir_all(path.parent().unwrap());
        if OWNER_TEST {
            let _ = fs::write(path.with_extension("asked"), b"1");
        }
        let question = if enabled {
            "Отправка включена. Отозвать согласие?"
        } else {
            if OWNER_TEST {
                "Разрешить отправку и открыть привязку в браузере?"
            } else {
                "Разрешить отправку?"
            }
        };
        if dialog(&format!("{notice}\n\n{question}"), MB_YESNO | MB_DEFBUTTON2) != IDYES {
            return;
        }
        let id = if OWNER_TEST && !enabled {
            let Some(id) = pair() else {
                dialog("Привязка не завершена. Проверьте обновление панели и доступ к ней. Повторить можно через меню в трее.",MB_ICONWARNING);
                return;
            };
            Some(id)
        } else {
            None
        };
        let result = if enabled {
            fs::remove_file(path)
        } else {
            fs::create_dir_all(path.parent().unwrap()).and_then(|_| {
                fs::write(
                    path,
                    format!("{}\n{notice}", id.unwrap_or_else(Uuid::new_v4)),
                )
            })
        };
        if result.is_err() {
            dialog("Не удалось сохранить изменение.", MB_ICONERROR);
        } else {
            if OWNER_TEST {
                let _ = fs::remove_file(path.with_file_name("test-id.txt"));
            }
            let _ = tx.send(());
        }
    }
}

fn send(endpoint: &str, id: &str) {
    use std::io::Write;
    let Some(root) = std::env::var_os("SystemRoot") else {
        return;
    };
    let Ok(mut child) = Command::new(PathBuf::from(root).join("System32/curl.exe"))
        .creation_flags(0x08000000)
        .args([
            "-q",
            "--silent",
            "--proto",
            "=https",
            "--max-time",
            "8",
            "--connect-timeout",
            "3",
            "-H",
            "Content-Type: application/json",
            "--data-binary",
            "@-",
            "--url",
            endpoint,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    if let Some(mut input) = child.stdin.take() {
        let _ = input.write_all(
            serde_json::json!({"id":id,"version":VERSION})
                .to_string()
                .as_bytes(),
        );
    }
    let _ = child.wait();
}

// Only a one-time challenge reaches the browser. The admin password stays there.
fn pair() -> Option<Uuid> {
    use sha2::{Digest, Sha256};
    use std::io::Write;
    let base = ENDPOINT?.strip_suffix("/v1/activity")?;
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = format!("{:x}", Sha256::digest(secret.as_bytes()));
    let curl = PathBuf::from(std::env::var_os("SystemRoot")?).join("System32/curl.exe");
    super::open_external(&format!("{base}/pair#{challenge}"));
    let until = std::time::Instant::now() + Duration::from_secs(180);
    let code = challenge[..8].to_owned();
    std::thread::spawn(move || {
        dialog(&format!("Код этого ПК: {code}\nВойдите в панель и подтвердите совпадающий код в течение трёх минут. Пароль вводите только на сайте панели."),MB_OK);
    });
    while std::time::Instant::now() < until {
        std::thread::sleep(Duration::from_secs(3));
        let mut child = Command::new(&curl)
            .creation_flags(0x08000000)
            .args([
                "-q",
                "--silent",
                "--fail",
                "--proto",
                "=https",
                "--max-time",
                "6",
                "--max-filesize",
                "128",
                "-H",
                "Content-Type: text/plain",
                "--data-binary",
                "@-",
                "--url",
                &format!("{base}/v1/pair"),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        child.stdin.take()?.write_all(secret.as_bytes()).ok()?;
        let out = child.wait_with_output().ok()?;
        if out.status.success() {
            if let Ok(id) = Uuid::try_parse_ascii(&out.stdout) {
                if id.get_version_num() == 4 {
                    return Some(id);
                }
            }
        }
    }
    None
}
