use serde_json::{json, Value};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, RwLock},
};
use tauri::{
    image::Image,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

mod menu;
mod preferences;
#[cfg(any(windows, target_os = "macos"))]
mod titlebar;
mod updates;
pub use menu::{handle_menu, notify};

// An installer must not replace the embedded Node while a desktop command is using it.
static RUNTIME_USE: RwLock<()> = RwLock::new(());

struct Endpoint {
    url: Url,
    instance: String,
}

impl Endpoint {
    fn recovery_target(&self, dev: bool, reuse: bool) -> Url {
        let mut target = self.url.clone();
        if dev {
            target.set_fragment(Some("connections"));
        } else if reuse {
            target.set_fragment(Some("overview"));
        }
        target
    }
}

#[derive(Default)]
struct PortalState {
    endpoint: Option<Endpoint>,
    last_fragment: Option<String>,
}

#[derive(Default)]
pub(crate) struct Portal(Mutex<PortalState>);

const PORTAL_VIEWS: &[&str] = &[
    "overview",
    "connections",
    "models",
    "clients",
    "usage",
    "diagnostics",
    "settings",
];

fn valid_portal_fragment(fragment: &str) -> bool {
    let base = fragment.split('?').next().unwrap_or("");
    PORTAL_VIEWS.contains(&base)
        && fragment.len() <= 80
        && fragment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'?' | b'=' | b'&'))
}

impl Portal {
    pub(crate) fn set(&self, endpoint: Endpoint) -> Result<(), String> {
        let mut state = self.0.lock().map_err(|_| "CONTROL_CONNECTION_FAILED")?;
        state.endpoint = Some(endpoint);
        Ok(())
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut state) = self.0.lock() {
            state.endpoint = None;
            state.last_fragment = None;
        }
    }

    pub(crate) fn take_if_instance_changed(&self, instance_id: Option<&String>) -> bool {
        self.0.lock().is_ok_and(|mut state| {
            if state
                .endpoint
                .as_ref()
                .is_some_and(|p| Some(&p.instance) != instance_id)
            {
                state.endpoint = None;
                state.last_fragment = None;
                true
            } else {
                false
            }
        })
    }

    pub(crate) fn endpoint_url(&self) -> Option<Url> {
        self.0
            .lock()
            .ok()
            .and_then(|state| state.endpoint.as_ref().map(|p| p.url.clone()))
    }

    pub(crate) fn remember_from_url(&self, url: &Url) {
        let Ok(mut state) = self.0.lock() else {
            return;
        };
        let Some(endpoint) = state.endpoint.as_ref() else {
            return;
        };
        let mut page = url.clone();
        page.set_fragment(None);
        if page != endpoint.url {
            return;
        }
        state.last_fragment = url
            .fragment()
            .filter(|f| valid_portal_fragment(f))
            .map(ToOwned::to_owned);
    }

    pub(crate) fn target_url(&self, view: Option<&str>) -> Url {
        let Ok(state) = self.0.lock() else {
            return Url::parse(RECOVERY).unwrap();
        };
        let Some(endpoint) = state.endpoint.as_ref() else {
            return Url::parse(RECOVERY).unwrap();
        };
        let mut url = endpoint.url.clone();
        let fragment = view
            .filter(|v| PORTAL_VIEWS.contains(v))
            .or(state.last_fragment.as_deref());
        url.set_fragment(fragment);
        url
    }
}

pub(crate) struct CloseHint {
    path: Option<PathBuf>,
    seen: Mutex<bool>,
}

impl CloseHint {
    fn load(path: Option<PathBuf>) -> Self {
        let seen = path
            .as_deref()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|value| value["seen"] == true);
        Self {
            path,
            seen: Mutex::new(seen),
        }
    }

    pub(crate) fn seen(&self) -> bool {
        self.seen.lock().map(|guard| *guard).unwrap_or(false)
    }

    pub(crate) fn mark_seen(&self) {
        if let Ok(mut guard) = self.seen.lock() {
            if *guard {
                return;
            }
            *guard = true;
        }
        let Some(path) = &self.path else {
            return;
        };
        let Some(parent) = path.parent() else {
            return;
        };
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
        let Ok(mut temp) = tempfile::NamedTempFile::new_in(parent) else {
            return;
        };
        if temp.write_all(br#"{"seen":true}"#).is_ok() && temp.as_file().sync_all().is_ok() {
            let _ = temp.persist(path);
        }
    }
}

fn development(app: &AppHandle) -> bool {
    app.config().identifier.starts_with("com.rockfox.camp.dev.")
}

fn app_title(app: &AppHandle) -> &str {
    app.config()
        .product_name
        .as_deref()
        .unwrap_or("Rockfox Camp")
}

const RECOVERY: &str = if cfg!(windows) {
    "http://tauri.localhost"
} else {
    "tauri://localhost"
};

fn recovery(url: &Url) -> bool {
    // WKWebView keeps an empty path for the custom protocol's index document.
    matches!(
        url.as_str().strip_prefix(RECOVERY),
        Some("" | "/" | "/index.html")
    )
}

fn allowed(url: &Url, portal: &Portal) -> bool {
    if recovery(url) || preferences::local(url) {
        return true;
    }
    let mut page = url.clone();
    page.set_fragment(None);
    portal.0.lock().is_ok_and(|state| {
        state
            .endpoint
            .as_ref()
            .is_some_and(|endpoint| endpoint.url == page)
    })
}

fn portal_url(reply: &Value) -> Result<Endpoint, String> {
    let data = &reply["data"];
    match data["status"].as_str() {
        Some("running") => (),
        Some("stopped") => return Err("SERVER_NOT_RUNNING".into()),
        Some("stopping" | "validating") => return Err("SERVER_BUSY".into()),
        _ => return Err("CONTROL_INVALID_REPLY".into()),
    }
    if data["protocol"] != 1
        || !data["operations"]
            .as_array()
            .is_some_and(|ops| ops.iter().any(|op| op == "overview"))
    {
        return Err("CONTROL_VERSION_MISMATCH".into());
    }
    let port = data["url"]
        .as_str()
        .and_then(|url| url.strip_prefix("http://127.0.0.1:"))
        .and_then(|port| port.parse::<u16>().ok())
        .filter(|port| *port != 0)
        .ok_or("CONTROL_IDENTITY_INVALID")?;
    let instance = data["instanceId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("CONTROL_IDENTITY_INVALID")?;
    let url = Url::parse(&format!("http://127.0.0.1:{port}/admin"))
        .map_err(|_| "CONTROL_IDENTITY_INVALID")?;
    Ok(Endpoint {
        url,
        instance: instance.into(),
    })
}

pub fn node(runtime: &Path) -> Command {
    let mut command = Command::new(runtime.join(if cfg!(windows) { "node.exe" } else { "node" }));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    for key in [
        "NODE_OPTIONS",
        "NODE_PATH",
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GATEWAY_API_KEY",
    ] {
        command.env_remove(key);
    }
    command.current_dir(runtime);
    command
}

fn cli(runtime: &Path, args: &[&str]) -> Result<Value, String> {
    let _runtime = RUNTIME_USE
        .try_read()
        .map_err(|_| "SERVER_BUSY".to_owned())?;
    let output = node(runtime)
        .arg(runtime.join("cli.mjs"))
        .args(args)
        .args(["--no-input", "--json"])
        .output()
        .map_err(|_| "RUNTIME_UNAVAILABLE")?;
    let reply: Value = serde_json::from_slice(&output.stdout).map_err(|_| "RUNTIME_UNAVAILABLE")?;
    if reply["version"] != 1 {
        return Err("CONTROL_VERSION_MISMATCH".into());
    }
    if reply["ok"] != true || !output.status.success() {
        return Err(reply["error"]["code"]
            .as_str()
            .unwrap_or("CONTROL_CONNECTION_FAILED")
            .into());
    }
    Ok(reply)
}

const CURRENT: &str = env!("CARGO_PKG_VERSION");

fn valid_plan_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn needs_service_update(reply: &Value, current: &str) -> bool {
    reply["data"]["version"]
        .as_str()
        .is_some_and(|version| !version.is_empty() && version != current)
}

fn service_update_offer(plan_reply: &Value) -> Option<Value> {
    let data = &plan_reply["data"];
    if data["unchanged"] == true {
        return None;
    }
    let plan_id = data["planId"].as_str().filter(|id| valid_plan_id(id))?;
    let from = data["from"]["version"].as_str().filter(|v| !v.is_empty())?;
    let to = data["to"]["version"].as_str().filter(|v| !v.is_empty())?;
    let port = data["port"].as_u64().filter(|p| *p > 0 && *p <= 65535)?;
    Some(json!({
        "kind": "update",
        "planId": plan_id,
        "from": from,
        "to": to,
        "port": port,
    }))
}

// Only the embedded recovery page can request a start.
#[tauri::command]
async fn connect(
    window: WebviewWindow,
    start: bool,
    proof: Option<String>,
    action: Option<String>,
) -> Result<Option<Value>, String> {
    if window.label() != "main" || !window.url().is_ok_and(|url| recovery(&url)) {
        return Err("NOT_RECOVERY_PAGE".into());
    }
    let reuse = action.as_deref() == Some("open");
    if reuse && (start || proof.is_some()) {
        return Err("RUNTIME_PLAN_CHANGED".into());
    }
    let dev = development(window.app_handle());
    if dev && start {
        return Err("DEV_SERVER_REQUIRED".into());
    }
    updates::ready(window.app_handle()).await;
    let runtime = window
        .path()
        .resource_dir()
        .map_err(|_| "RUNTIME_UNAVAILABLE")?
        .join("runtime");
    let runtime_dir = runtime.clone();
    let preview = start && proof.is_none();
    let reply = tauri::async_runtime::spawn_blocking(move || {
        if let Some(id) = proof {
            if !start {
                return Err("RUNTIME_PLAN_CHANGED".to_owned());
            }
            if action.as_deref() == Some("update") {
                if !valid_plan_id(&id) {
                    return Err("RUNTIME_PLAN_CHANGED".to_owned());
                }
                cli(&runtime_dir, &["service", "update", "--apply", &id])?;
            } else {
                updates::service::legacy(&runtime_dir, Some(&id))?;
            }
        }
        cli(&runtime_dir, &[if preview { "start" } else { "status" }])
    })
    .await
    .map_err(|_| "RUNTIME_UNAVAILABLE")?;
    if preview && matches!(&reply, Err(code) if code == "SERVER_PORT_IN_USE") {
        return tauri::async_runtime::spawn_blocking(move || {
            updates::service::legacy(&runtime, None)
        })
        .await
        .map_err(|_| "RUNTIME_UNAVAILABLE")?;
    }
    let value = match reply {
        Err(code) if dev && code == "SERVER_NOT_RUNNING" => {
            return Err("DEV_SERVER_REQUIRED".into())
        }
        result => result?,
    };
    let endpoint = match portal_url(&value) {
        Err(code) if dev && code == "SERVER_NOT_RUNNING" => {
            return Err("DEV_SERVER_REQUIRED".into())
        }
        result => result?,
    };
    if !dev && !reuse && needs_service_update(&value, CURRENT) {
        let offer = tauri::async_runtime::spawn_blocking(move || {
            cli(&runtime, &["service", "update", "--plan"])
                .ok()
                .and_then(|plan| service_update_offer(&plan))
        })
        .await
        .map_err(|_| "RUNTIME_UNAVAILABLE")?;
        if let Some(offer) = offer {
            return Ok(Some(offer));
        }
    }
    if dev && std::env::var("CAMP_DEV_INSTANCE").as_deref() != Ok(endpoint.instance.as_str()) {
        return Err("DEV_SERVER_REQUIRED".into());
    }
    let url = endpoint.recovery_target(dev, reuse);
    #[cfg(any(windows, target_os = "macos"))]
    titlebar::authorize(&window, &url)?;
    window.state::<Portal>().set(endpoint)?;
    window.navigate(url).map_err(|_| "PORTAL_UNAVAILABLE")?;
    Ok(None)
}

fn show_main(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible()?;
        let minimized = window.is_minimized()?;
        if visible && !minimized && window.is_focused()? {
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        {
            app.set_activation_policy(tauri::ActivationPolicy::Regular)?;
            app.show()?;
        }
        if !visible && recovery(&window.url()?) {
            window.navigate(Url::parse(RECOVERY).unwrap())?;
        }
        if minimized {
            window.unminimize()?;
        }
        if !visible {
            window.show()?;
        }
        window.set_focus()?;
    }
    Ok(())
}

pub(crate) fn hide_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.hide().is_err() {
            eprintln!("CAMP_WINDOW_HIDE_FAILED");
        }
    }
    #[cfg(target_os = "macos")]
    if app
        .set_activation_policy(tauri::ActivationPolicy::Accessory)
        .is_err()
    {
        eprintln!("CAMP_ACTIVATION_POLICY_FAILED");
    }
}

fn request_close(app: &AppHandle) {
    let hint = app.state::<CloseHint>();
    if hint.seen() {
        hide_main(app);
        return;
    }
    #[cfg(any(windows, target_os = "macos"))]
    if app.try_state::<titlebar::Origins>().is_some() {
        if let Some(window) = app.get_webview_window("main") {
            if window.eval("window.__campShowCloseHint?.()").is_ok() {
                return;
            }
        }
    }
    hint.mark_seen();
    hide_main(app);
    menu::feedback(
        app,
        if cfg!(target_os = "macos") {
            "Rockfox Camp 已隐藏到屏幕顶部菜单栏，点击菜单栏图标可重新打开。"
        } else {
            "Rockfox Camp 已隐藏到右下角系统托盘，点击托盘图标可重新打开。"
        },
    );
}

fn activate(app: &AppHandle) {
    if show_main(app).is_err() {
        eprintln!("CAMP_WINDOW_ACTIVATION_FAILED");
    } else if let Some(window) = app.get_webview_window("main") {
        if window.eval("window.__campOpened?.()").is_err() {
            eprintln!("CAMP_OPEN_SIGNAL_FAILED");
        }
    }
}

// tray-icon scales custom macOS status bar icons down to 22pt (44px @2x).
// Center the 36px artwork in a 44x44 transparent canvas so the visible mark
// lands near ~16.5-17pt and stays crisp at 2x Retina.
#[cfg(any(target_os = "macos", test))]
const MACOS_TRAY_CANVAS: u32 = 44;

#[cfg(any(target_os = "macos", test))]
fn macos_tray_icon(icon: Image<'_>) -> Image<'static> {
    let width = icon.width();
    let height = icon.height();
    let canvas = MACOS_TRAY_CANVAS.max(width).max(height);
    let offset_x = (canvas - width) / 2;
    let offset_y = (canvas - height) / 2;
    let src = icon.rgba();
    let mut rgba = vec![0u8; (canvas * canvas * 4) as usize];
    for y in 0..height {
        for x in 0..width {
            let src_idx = ((y * width + x) * 4) as usize;
            let dst_idx = (((y + offset_y) * canvas + (x + offset_x)) * 4) as usize;
            // Template images use alpha only; keep RGB black.
            rgba[dst_idx + 3] = src[src_idx + 3];
        }
    }
    Image::new_owned(rgba, canvas, canvas)
}

fn tray_icon() -> Image<'static> {
    #[cfg(target_os = "macos")]
    {
        macos_tray_icon(tauri::include_image!(
            "../../docs/brand/camp/transparent/camp-36.png"
        ))
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::include_image!("../../docs/brand/camp/transparent/camp-32.png")
    }
}

fn install_tray(app: &tauri::App) -> tauri::Result<()> {
    let menu = menu::initial(app.handle())?;
    app.manage(Mutex::new(menu.clone()));
    TrayIconBuilder::with_id("camp")
        .tooltip(app_title(app.handle()))
        .icon_templated(tray_icon())
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| handle_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if cfg!(windows)
                && matches!(
                    event,
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                )
            {
                activate(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn on_event(_app: &AppHandle, _event: tauri::RunEvent) {
    if matches!(_event, tauri::RunEvent::Exit) {
        menu::disconnect(_app);
    }
    #[cfg(target_os = "macos")]
    if matches!(_event, tauri::RunEvent::Reopen { .. }) {
        activate(_app);
    }
}

pub fn build(
    context: tauri::Context<tauri::Wry>,
    send: fn(&AppHandle, &str),
) -> tauri::Result<tauri::App> {
    let menu_name = format!(
        "{} Menu",
        context
            .config()
            .product_name
            .as_deref()
            .unwrap_or("Rockfox Camp")
    );
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            // A second process can also be launched by an installer or updater.
            if !args.iter().any(|arg| arg == "--menu-only") && show_main(app).is_err() {
                eprintln!("CAMP_WINDOW_ACTIVATION_FAILED");
            }
        }))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name(menu_name)
                .arg("--menu-only")
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(menu::Feedback(send))
        .manage(Portal::default())
        .invoke_handler(tauri::generate_handler![
            connect,
            preferences::settings_action,
            updates::desktop_update,
            #[cfg(any(windows, target_os = "macos"))]
            titlebar::window_action
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                request_close(window.app_handle());
            }
        })
        .setup(|app| {
            let hint_path = app
                .path()
                .app_local_data_dir()
                .ok()
                .map(|dir| dir.join("close-hint.json"));
            app.manage(CloseHint::load(hint_path));
            updates::initialize(app.handle());
            install_tray(app)?;
            let handle = app.handle().clone();
            let links: Vec<String> = serde_json::from_str(include_str!("../gen/links.json"))?;
            let browser = handle.clone();
            let menu_only = std::env::args_os().skip(1).any(|arg| arg == "--menu-only");
            #[cfg(target_os = "macos")]
            if menu_only {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            let url = WebviewUrl::App("index.html".into());
            let builder = WebviewWindowBuilder::new(app, "main", url);
            #[cfg(target_os = "macos")]
            let builder = {
                app.manage(titlebar::Origins::default());
                builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    // Wry offsets the titlebar container, not the button center.
                    .traffic_light_position(tauri::LogicalPosition::new(16.0, 26.0))
                    .initialization_script(titlebar::script(true)?)
            };
            #[cfg(windows)]
            let builder = {
                app.manage(titlebar::Origins::default());
                let custom = titlebar::supported();
                let builder = if custom {
                    builder.decorations(false).shadow(true)
                } else {
                    eprintln!("CAMP_NATIVE_TITLEBAR_FALLBACK");
                    builder
                };
                builder.initialization_script(titlebar::script(custom)?)
            };
            builder
                .title(app_title(app.handle()))
                .visible(!menu_only)
                .focused(!menu_only)
                .inner_size(1160.0, 780.0)
                .min_inner_size(390.0, 480.0)
                .center()
                .incognito(true)
                .zoom_hotkeys_enabled(true)
                .on_navigation(move |url| allowed(url, &handle.state::<Portal>()))
                .on_new_window(move |url, _| {
                    if url.scheme() == "https" && links.iter().any(|link| link == url.as_str()) {
                        if open::that_detached(url.as_str()).is_err() {
                            menu::feedback(&browser, "无法打开系统浏览器，请检查默认浏览器设置。");
                        }
                    } else {
                        menu::feedback(&browser, "此链接不在 Camp 登记的授权或安装页面中。");
                    }
                    NewWindowResponse::Deny
                })
                .on_download(|_, _| false)
                .build()?;
            updates::start(app.handle());
            Ok(())
        })
        .build(context)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recovery_accepts_the_app_index_but_not_other_origins_or_paths() {
        for suffix in ["", "/", "/index.html"] {
            assert!(recovery(
                &Url::parse(&format!("{RECOVERY}{suffix}")).unwrap()
            ));
        }
        for suffix in [".other", ":9000/", "/other.html", "/?start=true"] {
            assert!(!recovery(
                &Url::parse(&format!("{RECOVERY}{suffix}")).unwrap()
            ));
        }
    }

    #[test]
    fn navigation_is_limited_to_the_verified_portal_and_recovery() {
        let portal = Portal::default();
        let url = Url::parse("http://127.0.0.1:18189/admin#clients").unwrap();
        assert!(!allowed(&url, &portal));
        let mut reply = json!({"ok":true, "version":1, "data":{
            "status":"running", "protocol":1, "instanceId":"test", "operations":["overview"], "url":"http://127.0.0.1:18189"
        }});
        let endpoint = portal_url(&reply).unwrap();
        assert_eq!(endpoint.recovery_target(false, false), endpoint.url);
        assert_eq!(
            endpoint.recovery_target(false, true).as_str(),
            "http://127.0.0.1:18189/admin#overview"
        );
        assert_eq!(
            endpoint.recovery_target(true, false).fragment(),
            Some("connections")
        );
        portal.set(endpoint).unwrap();
        assert!(allowed(&url, &portal));
        portal.remember_from_url(&url);
        assert_eq!(
            portal.target_url(None).as_str(),
            "http://127.0.0.1:18189/admin#clients"
        );
        assert_eq!(
            portal.target_url(Some("usage")).as_str(),
            "http://127.0.0.1:18189/admin#usage"
        );
        assert_eq!(
            portal.target_url(Some("javascript:alert(1)")).as_str(),
            "http://127.0.0.1:18189/admin#clients"
        );
        portal.clear();
        assert!(recovery(&portal.target_url(Some("usage"))));
        portal.set(portal_url(&reply).unwrap()).unwrap();
        for other in [
            "http://127.0.0.1:18189/admin/api/state",
            "http://127.0.0.1:18190/admin",
            "https://example.invalid/",
        ] {
            assert!(!allowed(&Url::parse(other).unwrap(), &portal));
        }
        reply["data"]["url"] = json!("http://127.0.0.1:18189@example.invalid");
        assert!(portal_url(&reply).is_err());
        reply["data"]["protocol"] = json!(2);
        assert_eq!(
            portal_url(&reply).err().as_deref(),
            Some("CONTROL_VERSION_MISMATCH")
        );
    }

    #[test]
    fn service_update_detection_and_offer_validation() {
        let older = json!({"data": {"status": "running", "version": "0.1.5"}});
        let same = json!({"data": {"status": "running", "version": "0.1.8"}});
        assert!(needs_service_update(&older, "0.1.8"));
        assert!(!needs_service_update(&same, "0.1.8"));
        assert!(!needs_service_update(&json!({"data": {}}), "0.1.8"));

        let plan_id = "a".repeat(64);
        let plan = json!({
            "data": {
                "unchanged": false,
                "planId": plan_id,
                "port": 18189,
                "from": {"version": "0.1.5"},
                "to": {"version": "0.1.8"}
            }
        });
        assert_eq!(
            service_update_offer(&plan),
            Some(json!({
                "kind": "update",
                "planId": plan_id,
                "from": "0.1.5",
                "to": "0.1.8",
                "port": 18189
            }))
        );
        assert_eq!(
            service_update_offer(&json!({"data": {"unchanged": true, "planId": plan_id, "port": 18189, "from": {"version": "0.1.8"}, "to": {"version": "0.1.8"}}})),
            None
        );
        assert_eq!(
            service_update_offer(&json!({"data": {"unchanged": false, "planId": "short", "port": 18189, "from": {"version": "0.1.5"}, "to": {"version": "0.1.8"}}})),
            None
        );
    }

    #[test]
    fn close_hint_persists_once_and_recovers_from_corrupt_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("close-hint.json");
        let hint = CloseHint::load(Some(path.clone()));
        assert!(!hint.seen());
        hint.mark_seen();
        assert!(hint.seen());

        let reloaded = CloseHint::load(Some(path.clone()));
        assert!(reloaded.seen());

        std::fs::write(&path, b"{not valid json").unwrap();
        let corrupt = CloseHint::load(Some(path));
        assert!(!corrupt.seen());
    }

    #[test]
    fn macos_tray_icon_pads_to_44px_template_canvas() {
        let icon = macos_tray_icon(tauri::include_image!(
            "../../docs/brand/camp/transparent/camp-36.png"
        ));
        assert_eq!((icon.width(), icon.height()), (44, 44));
        let rgba = icon.rgba();
        let mut min_x = 44u32;
        let mut max_x = 0u32;
        let mut min_y = 44u32;
        let mut max_y = 0u32;
        for y in 0..44u32 {
            for x in 0..44u32 {
                let idx = ((y * 44 + x) * 4) as usize;
                assert_eq!(&rgba[idx..idx + 3], &[0, 0, 0]);
                if rgba[idx + 3] > 0 {
                    min_x = min_x.min(x);
                    max_x = max_x.max(x);
                    min_y = min_y.min(y);
                    max_y = max_y.max(y);
                }
            }
        }
        assert!(min_x >= 4 && max_x < 40);
        assert!(min_y >= 4 && max_y < 40);
        assert!(max_y - min_y + 1 <= 36);
    }
}
