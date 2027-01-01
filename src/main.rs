#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_bundle;
mod discord_rpc;
mod update;
mod preferences;
mod lastfm;
mod listenbrainz;
mod activity;

use app_bundle::AppBundle;
use discord_rpc::DiscordRpc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::{Icon, WindowBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use uuid::Uuid;
use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
use webview2_com::{take_pwstr, WebResourceRequestedEventHandler};
use windows::core::{w, HSTRING, PWSTR};
use windows::Win32::Foundation::BOOL;
use wry::http::{header, Request, Response, StatusCode};
use wry::{WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const APP_BRANCH: &str = "r22544793";
const BRIDGE_JS_TEMPLATE: &str = include_str!("bridge.js");
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedConfig {
    uuid: String,
    device_id: String,
}

#[derive(Debug, Clone, Serialize)]
struct DeviceInfo {
    manufacturer: String,
    model: String,
    uuid: String,
    os: String,
    os_version: String,
    device_id: String,
    clid: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    preferences: preferences::Preferences,
    version: String,
    branch: String,
    platform: String,
    device_info: DeviceInfo,
    device_hostname: String,
}

#[derive(Debug, Deserialize)]
struct IpcMessage {
    #[serde(rename = "type")]
    msg_type: String,
    id: Option<u64>,
    channel: String,
    payload: Option<Value>,
}

#[derive(Debug)]
enum UserEvent {
    Ipc(String),
    TrayClick,
    ShowWindow,
    MenuAction(String),
    Navigate(String),
    ResolveIpc(u64, Value),
    DispatchJs(String, Value),
}

fn data_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("YandexMusicRust");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn default_download_dir() -> PathBuf {
    let base = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("Music").join("YandexMusic");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn load_or_create_config(data_dir: &Path) -> PersistedConfig {
    let cfg_path = data_dir.join("config.json");
    if let Ok(raw) = fs::read_to_string(&cfg_path) {
        if let Ok(cfg) = serde_json::from_str::<PersistedConfig>(&raw) {
            return cfg;
        }
    }
    let cfg = PersistedConfig {
        uuid: Uuid::new_v4().to_string(),
        device_id: Uuid::new_v4().simple().to_string(),
    };
    if let Ok(json) = serde_json::to_string_pretty(&cfg) {
        let _ = fs::write(&cfg_path, json);
    }
    cfg
}

fn find_resource_file(name: &str) -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let direct = exe_dir.join(name);
            if direct.is_file() {
                return Some(direct);
            }
            if let Some(parent) = exe_dir.parent().and_then(|p| p.parent()) {
                let dev = parent.join(name);
                if dev.is_file() {
                    return Some(dev);
                }
            }
        }
    }
    let p = PathBuf::from(name);
    p.is_file().then_some(p)
}

fn find_resource_dir(name: &str) -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let direct = exe_dir.join(name);
            if direct.exists() {
                return direct;
            }
            if let Some(parent) = exe_dir.parent().and_then(|p| p.parent()) {
                let dev = parent.join(name);
                if dev.exists() {
                    return dev;
                }
            }
        }
    }
    PathBuf::from(name)
}

fn load_icons(assets_dir: &Path) -> (Option<Icon>, Option<tray_icon::Icon>) {
    let icon_path = assets_dir.join("icons").join("icon_48x48.png");
    let fallback = assets_dir.join("icons").join("icon_32x32.png");
    let path = if icon_path.exists() {
        icon_path
    } else {
        fallback
    };
    let Ok(img) = image::open(&path) else {
        return (None, None);
    };
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let raw = rgba.into_raw();
    let win_icon = Icon::from_rgba(raw.clone(), w, h).ok();
    let tray_icon = tray_icon::Icon::from_rgba(raw, w, h).ok();
    (win_icon, tray_icon)
}

fn serve_app_request(
    bundle: &AppBundle,
    request: Request<Vec<u8>>,
) -> Response<std::borrow::Cow<'static, [u8]>> {
    let uri_path = request.uri().path();
    let font: Option<&'static [u8]> = match uri_path {
        "/mod-fonts/pressstart.ttf" => Some(include_bytes!("../assets/fonts/pressstart.ttf")),
        "/mod-fonts/russoone.ttf" => Some(include_bytes!("../assets/fonts/russoone.ttf")),
        "/mod-fonts/comfortaa.ttf" => Some(include_bytes!("../assets/fonts/comfortaa.ttf")),
        "/mod-fonts/caveat.ttf" => Some(include_bytes!("../assets/fonts/caveat.ttf")),
        "/mod-fonts/lora.ttf" => Some(include_bytes!("../assets/fonts/lora.ttf")),
        _ => None,
    };
    if let Some(bytes) = font {
        return Response::builder()
            .header(header::CONTENT_TYPE, "font/ttf")
            .body(std::borrow::Cow::Borrowed(bytes))
            .unwrap();
    }

    match bundle.get(uri_path) {
        Some((mime, bytes)) => {
            let cache = if uri_path.starts_with("/_next/static/")
                || uri_path.starts_with("/fonts/")
                || uri_path.starts_with("/icons/")
                || uri_path.starts_with("/media/")
            {
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            };
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime)
                .header(header::CACHE_CONTROL, cache)
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(std::borrow::Cow::Owned(bytes))
                .unwrap()
        }
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(std::borrow::Cow::Borrowed(b"Not Found".as_slice()))
            .unwrap(),
    }
}

fn rewrite_oauth_url(url: &str) -> Option<String> {
    if let Some(rest) = url.strip_prefix("music-application://desktop") {
        return Some(format!("http://music-application.localhost{}", rest));
    }
    if url.contains("music-application.localhost")
        && (url.starts_with("https://passport.yandex.")
            || url.starts_with("https://oauth.yandex.")
            || url.starts_with("https://id.yandex.")
            || url.starts_with("https://sso."))
    {
        let fixed = url
            .replace(
                "http%253A%252F%252Fmusic-application.localhost",
                "music-application%253A%252F%252Fdesktop",
            )
            .replace(
                "http%253a%252f%252fmusic-application.localhost",
                "music-application%253A%252F%252Fdesktop",
            )
            .replace(
                "http%3A%2F%2Fmusic-application.localhost",
                "music-application%3A%2F%2Fdesktop",
            )
            .replace(
                "http%3a%2f%2fmusic-application.localhost",
                "music-application%3A%2F%2Fdesktop",
            )
            .replace(
                "http://music-application.localhost",
                "music-application://desktop",
            );
        if fixed != url {
            return Some(fixed);
        }
    }
    None
}

fn install_origin_rewriter(webview: &WebView) {
    let controller = webview.controller();
    unsafe {
        let Ok(core) = controller.CoreWebView2() else {
            return;
        };
        let _ = core.AddWebResourceRequestedFilter(
            w!("https://api.music.yandex.net/*"),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        );

        let handler = WebResourceRequestedEventHandler::create(Box::new(|_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            if let Ok(req) = args.Request() {
                if let Ok(headers) = req.Headers() {
                    let mut has_origin = BOOL(0);
                    if headers.Contains(w!("Origin"), &mut has_origin).is_ok()
                        && has_origin.as_bool()
                    {
                        let mut origin = PWSTR::null();
                        if headers.GetHeader(w!("Origin"), &mut origin).is_ok() {
                            let val = take_pwstr(origin);
                            if val == "http://music-application.localhost" {
                                let _ = headers
                                    .SetHeader(w!("Origin"), w!("music-application://desktop"));
                            }
                        }
                    }

                    let mut has_ref = BOOL(0);
                    if headers.Contains(w!("Referer"), &mut has_ref).is_ok() && has_ref.as_bool() {
                        let mut referer = PWSTR::null();
                        if headers.GetHeader(w!("Referer"), &mut referer).is_ok() {
                            let val = take_pwstr(referer);
                            if let Some(rest) =
                                val.strip_prefix("http://music-application.localhost")
                            {
                                let new_ref =
                                    HSTRING::from(format!("music-application://desktop{}", rest));
                                let _ = headers.SetHeader(w!("Referer"), &new_ref);
                            }
                        }
                    }
                }
            }
            Ok(())
        }));

        let mut token = std::mem::zeroed();
        let _ = core.add_WebResourceRequested(&handler, &mut token);
    }
}

fn get_yandex_cookie(webview: &WebView, name: &str) -> Option<String> {
    for url in [
        "https://yandex.ru",
        "https://passport.yandex.ru",
        "https://music.yandex.ru",
    ] {
        if let Ok(cookies) = webview.cookies_for_url(url) {
            if let Some(c) = cookies.into_iter().find(|c| c.name() == name) {
                let val = c.value().to_string();
                if !val.is_empty() {
                    return Some(val);
                }
            }
        }
    }
    if let Ok(cookies) = webview.cookies() {
        if let Some(c) = cookies.into_iter().find(|c| c.name() == name) {
            let val = c.value().to_string();
            if !val.is_empty() {
                return Some(val);
            }
        }
    }
    None
}

fn resolve_ipc_value(webview: &WebView, id: u64, val: &Value) {
    let js_val = if val.is_null() {
        "undefined".to_string()
    } else {
        serde_json::to_string(val).unwrap_or_else(|_| "undefined".to_string())
    };
    let _ = webview.evaluate_script(&format!(
        "window.__ymResolve && window.__ymResolve({}, {});",
        id, js_val
    ));
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "track".to_string()
    } else {
        trimmed.chars().take(150).collect()
    }
}

fn pick_folder_dialog(initial: &str) -> Option<String> {
    let script = format!(
        "Add-Type -AssemblyName System.Windows.Forms; \
         $d = New-Object System.Windows.Forms.FolderBrowserDialog; \
         $d.Description = 'Выберите папку для сохранения треков'; \
         $d.SelectedPath = '{}'; \
         if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }}",
        initial.replace('\'', "''")
    );
    let out = Command::new("powershell")
        .args(["-NoProfile", "-STA", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        None
    } else {
        Some(path)
    }
}

fn open_external(url: &str) {
    let _ = Command::new("cmd")
        .args(["/C", "start", "", url])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

fn main() -> wry::Result<()> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, WAIT_OBJECT_0},
        System::Threading::{CreateEventW, SetEvent, WaitForSingleObject, INFINITE},
    };
    // A session-local auto-reset event doubles as an atomic instance guard.
    // A launch during startup stays signalled until the UI listener is ready.
    let name: Vec<u16> = r"Local\Blackcago.YandexMusicRust.ShowWindow"
        .encode_utf16().chain(Some(0)).collect();
    let activation = unsafe {
        let handle = CreateEventW(std::ptr::null(), 0, 0, name.as_ptr());
        let error = GetLastError();
        assert!(!handle.is_null(), "CreateEventW failed: {error}");
        if error == ERROR_ALREADY_EXISTS {
            SetEvent(handle);
            CloseHandle(handle);
            return Ok(());
        }
        handle as usize
    };

    let bundle = Arc::new(AppBundle::load(
        find_resource_file("app.dat"),
        find_resource_dir("app"),
    ));
    let assets_dir = find_resource_dir("assets");
    let app_data = data_dir();
    let activity = activity::Activity::start();
    let cfg = load_or_create_config(&app_data);
    let discord = Arc::new(Mutex::new(DiscordRpc::new()));

    let hostname = std::env::var("COMPUTERNAME")
        .unwrap_or_else(|_| "windows-pc".to_string())
        .chars()
        .take(50)
        .collect::<String>();

    let mut prefs = preferences::Preferences::load();
    let lastfm_lock = Arc::new(Mutex::new(()));
    let runtime_info = RuntimeInfo {
        preferences: prefs,
        version: APP_VERSION.to_string(),
        branch: APP_BRANCH.to_string(),
        platform: "win32".to_string(),
        device_hostname: hostname,
        device_info: DeviceInfo {
            manufacturer: String::new(),
            model: String::new(),
            uuid: cfg.uuid,
            os: "win32".to_string(),
            os_version: String::new(),
            device_id: cfg.device_id,
            clid: 0,
        },
    };

    let init_script = BRIDGE_JS_TEMPLATE.replace(
        "__YM_RUNTIME_INFO__",
        &serde_json::to_string(&runtime_info).unwrap_or_else(|_| "{}".to_string()),
    );

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy: EventLoopProxy<UserEvent> = event_loop.create_proxy();
    let show_proxy = proxy.clone();
    std::thread::spawn(move || unsafe {
        let handle = activation as windows_sys::Win32::Foundation::HANDLE;
        while WaitForSingleObject(handle, INFINITE) == WAIT_OBJECT_0 {
            if show_proxy.send_event(UserEvent::ShowWindow).is_err() {
                break;
            }
        }
        CloseHandle(handle);
    });

    let (win_icon, tray_icon_img) = load_icons(&assets_dir);

    let window = WindowBuilder::new()
        .with_title("Яндекс Музыка")
        .with_always_on_top(prefs.always_on_top)
        .with_decorations(false)
        .with_inner_size(LogicalSize::new(1280.0, 800.0))
        .with_min_inner_size(LogicalSize::new(768.0, 650.0))
        .with_window_icon(win_icon)
        .build(&event_loop)
        .expect("Failed to create window");

    // System tray & menu
    let tray_menu = Menu::new();
    let item_show = MenuItem::with_id("show", "Показать / Скрыть", true, None);
    let item_play = MenuItem::with_id("play_pause", "Играть / Пауза", true, None);
    let item_prev = MenuItem::with_id("prev", "Предыдущий трек", true, None);
    let item_next = MenuItem::with_id("next", "Следующий трек", true, None);
    let item_activity = MenuItem::with_id("activity", "Статистика установки…", true, None);
    let item_quit = MenuItem::with_id("quit", "Выход", true, None);
    let _ = tray_menu.append_items(&[
        &item_show,
        &PredefinedMenuItem::separator(),
        &item_play,
        &item_prev,
        &item_next,
        &PredefinedMenuItem::separator(),
        &item_activity,
        &item_quit,
    ]);

    let _tray = tray_icon_img.and_then(|icon| {
        TrayIconBuilder::new()
            .with_menu(Box::new(tray_menu))
            .with_tooltip("Яндекс Музыка (Rust)")
            .with_icon(icon)
            .build()
            .ok()
    });

    let proxy_tray = proxy.clone();
    TrayIconEvent::set_event_handler(Some(move |event: TrayIconEvent| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event
        {
            let _ = proxy_tray.send_event(UserEvent::TrayClick);
        }
    }));

    let proxy_menu = proxy.clone();
    MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
        let _ = proxy_menu.send_event(UserEvent::MenuAction(event.id.0));
    }));

    let webview_data = app_data.join("webview2");
    let _ = fs::create_dir_all(&webview_data);
    let mut web_context = WebContext::new(Some(webview_data));

    let bundle_proto = Arc::clone(&bundle);
    let proxy_ipc = proxy.clone();
    let proxy_nav = proxy.clone();

    let webview = WebViewBuilder::with_web_context(&mut web_context)
        .with_additional_browser_args(if prefs.disable_gpu {
            "--disable-web-security --disable-gpu"
        } else {
            "--disable-web-security"
        })
        .with_devtools(prefs.developer)
        .with_custom_protocol("music-application".into(), move |_webview_id, request| {
            serve_app_request(&bundle_proto, request)
        })
        .with_initialization_script(&init_script)
        .with_ipc_handler(move |req| {
            if req.uri().host() != Some("music-application.localhost") {
                return;
            }
            let _ = proxy_ipc.send_event(UserEvent::Ipc(req.body().to_string()));
        })
        .with_navigation_handler(move |url| {
            if let Some(target) = rewrite_oauth_url(&url) {
                let _ = proxy_nav.send_event(UserEvent::Navigate(target));
                return false;
            }
            true
        })
        .with_new_window_req_handler(|url| {
            if url.starts_with("https://passport.yandex.")
                || url.starts_with("https://oauth.yandex.")
                || url.starts_with("https://id.yandex.")
            {
                true
            } else {
                open_external(&url);
                false
            }
        })
        .with_autoplay(true)
        .with_url("http://music-application.localhost/")
        .build(&window)?;

    install_origin_rewriter(&webview);

    let mut startup_checked = false;
    let updating = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut is_playing = false;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::NewEvents(StartCause::Init) => {}
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if prefs.quit_on_close {
                    *control_flow = ControlFlow::Exit;
                } else {
                    window.set_visible(false);
                }
            }
            Event::UserEvent(UserEvent::Navigate(url)) => {
                let _ = webview.load_url(&url);
            }
            Event::UserEvent(UserEvent::ResolveIpc(id, val)) => {
                resolve_ipc_value(&webview, id, &val);
            }
            Event::UserEvent(UserEvent::DispatchJs(channel, val)) => {
                let json_str = serde_json::to_string(&val).unwrap_or_else(|_| "null".to_string());
                let _ = webview.evaluate_script(&format!(
                    "window.__ymDispatch && window.__ymDispatch({}, {});",
                    serde_json::to_string(&channel).unwrap_or_else(|_| "\"\"".to_string()),
                    json_str
                ));
            }
            Event::UserEvent(UserEvent::ShowWindow) => {
                window.set_visible(true);
                window.set_minimized(false);
                window.set_focus();
            }
            Event::UserEvent(UserEvent::TrayClick) => {
                if window.is_visible() && !window.is_minimized() {
                    window.set_visible(false);
                } else {
                    window.set_visible(true);
                    window.set_minimized(false);
                    window.set_focus();
                }
            }
            Event::UserEvent(UserEvent::MenuAction(id)) => match id.as_str() {
                "activity" => activity.settings(),
                "show" => {
                    if window.is_visible() && !window.is_minimized() {
                        window.set_visible(false);
                    } else {
                        window.set_visible(true);
                        window.set_minimized(false);
                        window.set_focus();
                    }
                }
                "play_pause" => {
                    let action = if is_playing { "PAUSE" } else { "PLAY" };
                    let _ = webview.evaluate_script(&format!(
                        "window.__ymDispatch && window.__ymDispatch('desktop:player:action', '{}');",
                        action
                    ));
                }
                "prev" => {
                    let _ = webview.evaluate_script(
                        "window.__ymDispatch && window.__ymDispatch('desktop:player:action', 'MOVE_BACKWARD');",
                    );
                }
                "next" => {
                    let _ = webview.evaluate_script(
                        "window.__ymDispatch && window.__ymDispatch('desktop:player:action', 'MOVE_FORWARD');",
                    );
                }
                "quit" => {
                    if let Ok(mut rpc) = discord.lock() {
                        rpc.clear_activity();
                        rpc.disconnect();
                    }
                    *control_flow = ControlFlow::Exit;
                }
                _ => {}
            },
            Event::UserEvent(UserEvent::Ipc(body)) => {
                if let Ok(msg) = serde_json::from_str::<IpcMessage>(&body) {
                    match msg.channel.as_str() {
                        "desktop:window:minimize" => window.set_minimized(true),
                        "desktop:window:maximize" => {
                            window.set_maximized(!window.is_maximized());
                        }
                        "desktop:window:drag" => {
                            let _ = window.drag_window();
                        }
                        "desktop:open-external" => {
                            if let Some(url) = msg.payload.and_then(|v| v.as_str().map(String::from))
                            {
                                if url.starts_with("https://") || url.starts_with("http://") {
                                    open_external(&url);
                                }
                            }
                        }
                        "desktop:preferences:get" => {
                            if let Some(id) = msg.id {
                                resolve_ipc_value(&webview, id, &json!(prefs));
                            }
                        }
                        "desktop:preferences" => {
                            if let Some(id) = msg.id {
                                let ok = msg.payload.and_then(|v| serde_json::from_value::<preferences::Preferences>(v).ok())
                                    .filter(|next| next.save(prefs).is_ok());
                                if let Some(next) = ok {
                                    prefs = next;
                                    window.set_always_on_top(prefs.always_on_top);
                                }
                                resolve_ipc_value(&webview, id, &json!({"ok":ok.is_some()}));
                            }
                        }
                        "desktop:config:open" => {
                            let _ = Command::new("notepad.exe").arg(data_dir().join("config.json")).spawn();
                        }
                        "desktop:lastfm" | "desktop:listenbrainz" => {
                            let brainz = msg.channel == "desktop:listenbrainz";
                            if let (Some(id), Some(payload)) = (msg.id, msg.payload) {
                                let events = proxy.clone();
                                let lock = lastfm_lock.clone();
                                std::thread::spawn(move || {
                                    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                                    let result = if brainz { listenbrainz::handle(payload) } else { lastfm::handle(payload) }.unwrap_or_else(|e| json!({"error":e}));
                                    let _ = events.send_event(UserEvent::ResolveIpc(id, result));
                                });
                            }
                        }
                        "desktop:app:update" => {
                            use std::sync::atomic::Ordering;
                            if let Some(id) = msg.id {
                                let startup = msg.payload.as_ref().and_then(|p| p["startup"].as_bool()) == Some(true);
                                if !update::installed() || (startup && (startup_checked || prefs.manual_updates))
                                    || updating.swap(true, Ordering::AcqRel)
                                {
                                    resolve_ipc_value(&webview, id, &json!({"skipped": true}));
                                    return;
                                }
                                startup_checked = true;
                                let busy = updating.clone();
                                let events = proxy.clone();
                                std::thread::spawn(move || {
                                    let result = update::run(APP_VERSION, |message| {
                                        let _ = events.send_event(UserEvent::DispatchJs(
                                            "desktop:update:progress".into(), json!(message),
                                        ));
                                    });
                                    if matches!(result, Ok(true)) {
                                        let _ = events.send_event(UserEvent::MenuAction("quit".into()));
                                    } else {
                                        busy.store(false, Ordering::Release);
                                        let _ = events.send_event(UserEvent::ResolveIpc(
                                            id, json!({"error": result.err()}),
                                        ));
                                    }
                                });
                            }
                        }
                        "desktop:devtools:open" if prefs.developer => unsafe {
                            if let Ok(core) = webview.controller().CoreWebView2() {
                                let _ = core.OpenDevToolsWindow();
                            }
                        },
                        "desktop:window:close" | "desktop:common:window:close" => {
                            if prefs.quit_on_close {
                                *control_flow = ControlFlow::Exit;
                            } else {
                                window.set_visible(false);
                            }
                        }
                        "desktop:player:state" => {
                            if let Some(Value::Object(map)) = msg.payload {
                                if let Some(Value::Bool(playing)) = map.get("isPlaying") {
                                    is_playing = *playing;
                                    item_play.set_text(if is_playing { "Пауза" } else { "Играть" });
                                }
                                if let Some(Value::Bool(can_prev)) = map.get("canMoveBackward") {
                                    item_prev.set_enabled(*can_prev);
                                }
                                if let Some(Value::Bool(can_next)) = map.get("canMoveForward") {
                                    item_next.set_enabled(*can_next);
                                }
                            }
                        }
                        "desktop:authorization:get-passport-login" => {
                            if let Some(id) = msg.id {
                                let login = get_yandex_cookie(&webview, "yandex_login");
                                resolve_ipc_value(
                                    &webview,
                                    id,
                                    &login.map(Value::String).unwrap_or(Value::Null),
                                );
                            }
                        }
                        "desktop:authorization:get-yandex-uid" => {
                            if let Some(id) = msg.id {
                                let uid = get_yandex_cookie(&webview, "yandexuid");
                                resolve_ipc_value(
                                    &webview,
                                    id,
                                    &uid.map(Value::String).unwrap_or(Value::Null),
                                );
                            }
                        }
                        // --- Mod Panel IPC ---
                        "desktop:mod:get-default-dir" => {
                            if let Some(id) = msg.id {
                                let dir = default_download_dir().to_string_lossy().to_string();
                                resolve_ipc_value(&webview, id, &Value::String(dir));
                            }
                        }
                        "desktop:mod:open-folder" => {
                            if let Some(dir) = msg.payload.and_then(|v| v.as_str().map(String::from))
                            {
                                let _ = fs::create_dir_all(&dir);
                                let _ = Command::new("explorer.exe").arg(&dir).spawn();
                            }
                        }
                        "desktop:mod:pick-folder" => {
                            if let Some(id) = msg.id {
                                let initial = msg
                                    .payload
                                    .and_then(|v| v.as_str().map(String::from))
                                    .unwrap_or_else(|| {
                                        default_download_dir().to_string_lossy().to_string()
                                    });
                                let proxy_bg = proxy.clone();
                                std::thread::spawn(move || {
                                    let chosen = pick_folder_dialog(&initial)
                                        .map(Value::String)
                                        .unwrap_or(Value::Null);
                                    let _ = proxy_bg.send_event(UserEvent::ResolveIpc(id, chosen));
                                });
                            }
                        }
                        "desktop:mod:download-url" => {
                            if let Some(id) = msg.id {
                                let payload = msg.payload.unwrap_or(Value::Null);
                                let url = payload
                                    .get("url")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let dir = payload
                                    .get("dir")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let filename = payload
                                    .get("filename")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("track.mp3")
                                    .to_string();
                                let proxy_bg = proxy.clone();
                                std::thread::spawn(move || {
                                    let target_dir = if dir.trim().is_empty() {
                                        default_download_dir()
                                    } else {
                                        PathBuf::from(&dir)
                                    };
                                    let _ = fs::create_dir_all(&target_dir);
                                    let safe_name = sanitize_filename(&filename);
                                    let out_path = target_dir.join(&safe_name);
                                    let status = Command::new("curl.exe")
                                        .args([
                                            "-s",
                                            "-L",
                                            "--fail",
                                            "-o",
                                            &out_path.to_string_lossy(),
                                            &url,
                                        ])
                                        .creation_flags(CREATE_NO_WINDOW)
                                        .status();
                                    let res = match status {
                                        Ok(s) if s.success() => json!({
                                            "ok": true,
                                            "path": out_path.to_string_lossy().to_string()
                                        }),
                                        Ok(s) => json!({
                                            "ok": false,
                                            "error": format!("curl exit code {:?}", s.code())
                                        }),
                                        Err(e) => json!({
                                            "ok": false,
                                            "error": e.to_string()
                                        }),
                                    };
                                    let _ = proxy_bg.send_event(UserEvent::ResolveIpc(id, res));
                                });
                            }
                        }
                        // --- Discord RPC IPC ---
                        "desktop:discord:update" => {
                            let payload = msg.payload.unwrap_or(Value::Null);
                            let discord_bg = Arc::clone(&discord);
                            let proxy_bg = proxy.clone();
                            let req_id = msg.id;
                            std::thread::spawn(move || {
                                let enabled = payload
                                    .get("enabled")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                let connected = if let Ok(mut rpc) = discord_bg.lock() {
                                    if !enabled {
                                        rpc.clear_activity();
                                        rpc.disconnect();
                                        false
                                    } else {
                                        let title = payload
                                            .get("title")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        if title.trim().is_empty() {
                                            rpc.connect()
                                        } else {
                                            let artist = payload
                                                .get("artist")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("");
                                            let cover = payload
                                                .get("coverUrl")
                                                .and_then(|v| v.as_str());
                                            let pos = payload
                                                .get("position")
                                                .and_then(|v| v.as_f64())
                                                .unwrap_or(0.0);
                                            let dur = payload
                                                .get("duration")
                                                .and_then(|v| v.as_f64())
                                                .unwrap_or(0.0);
                                            let playing = payload
                                                .get("isPlaying")
                                                .and_then(|v| v.as_bool())
                                                .unwrap_or(false);
                                            let show_paused = payload
                                                .get("showWhenPaused")
                                                .and_then(|v| v.as_bool())
                                                .unwrap_or(false);
                                            let show_ts = payload
                                                .get("showTimestamps")
                                                .and_then(|v| v.as_bool())
                                                .unwrap_or(true);
                                            rpc.update_listening(
                                                title,
                                                artist,
                                                cover,
                                                pos,
                                                dur,
                                                playing,
                                                show_paused,
                                                show_ts,
                                            )
                                        }
                                    }
                                } else {
                                    false
                                };
                                let status = json!({ "connected": connected });
                                if let Some(id) = req_id {
                                    let _ =
                                        proxy_bg.send_event(UserEvent::ResolveIpc(id, status.clone()));
                                }
                                let _ = proxy_bg.send_event(UserEvent::DispatchJs(
                                    "desktop:discord:status".to_string(),
                                    status,
                                ));
                            });
                        }
                        "desktop:discord:status" => {
                            if let Some(id) = msg.id {
                                let connected =
                                    discord.lock().map(|r| r.is_connected()).unwrap_or(false);
                                resolve_ipc_value(&webview, id, &json!({ "connected": connected }));
                            }
                        }
                        _ => {
                            if msg.msg_type == "invoke" {
                                if let Some(id) = msg.id {
                                    resolve_ipc_value(&webview, id, &Value::Null);
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    });
}
