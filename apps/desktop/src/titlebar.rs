use crate::{allowed, Portal, RECOVERY};
use serde::Deserialize;
use std::{collections::HashSet, sync::Mutex};
use tauri::{ipc::CapabilityBuilder, Manager, Url, WebviewWindow};
#[cfg(windows)]
use tauri::{menu::Menu, Wry};

// WebView2 123 introduced the native app-region handling enabled by Wry.
#[cfg(windows)]
pub fn supported() -> bool {
    tauri::webview_version()
        .ok()
        .and_then(|version| version.split('.').next()?.parse::<u32>().ok())
        .is_some_and(|major| major >= 123)
}

pub fn script(custom_caption: bool) -> serde_json::Result<String> {
    // The active Server can belong to another release. Trust only this shell's staged payload.
    let released = !cfg!(debug_assertions)
        && ["CI", "GITHUB_ACTIONS", "CAMP_TEST_NO_UPDATES"]
            .iter()
            .all(|key| std::env::var_os(key).is_none())
        && include_str!("../gen/runtime/packages/server/telemetry.mjs")
            .lines()
            .any(|line| line == "const releaseEnabled = true;");
    let build = released.then(|| {
        serde_json::json!({
            "version": crate::CURRENT,
            "arch": match std::env::consts::ARCH {
                "aarch64" => "arm64",
                "x86_64" => "x64",
                _ => "unknown",
            }
        })
    });
    Ok(format!(
        "({})({}, {}, {}, {});",
        include_str!("../ui/titlebar.js"),
        serde_json::to_string(include_str!("../ui/titlebar.css"))?,
        cfg!(target_os = "macos"),
        custom_caption,
        serde_json::to_string(&build)?
    ))
}

#[test]
fn validation_shell_omits_activity_metadata() {
    for caption in [true, false] {
        assert!(script(caption).unwrap().ends_with(", null);"));
    }
}

#[derive(Default)]
pub struct Origins(Mutex<HashSet<String>>);

// Grant only the caption command, only after the private control handshake.
pub fn authorize(window: &WebviewWindow, url: &Url) -> Result<(), String> {
    let Some(state) = window.try_state::<Origins>() else {
        return Ok(());
    };
    let origin = url.origin().ascii_serialization();
    let mut origins = state.0.lock().map_err(|_| "TITLEBAR_UNAVAILABLE")?;
    if !origins.contains(&origin) {
        window
            .add_capability(
                CapabilityBuilder::new("portal-caption")
                    .window("main")
                    .local(false)
                    .remote(origin.clone())
                    .permission("window-caption"),
            )
            .map_err(|_| "TITLEBAR_UNAVAILABLE")?;
        origins.insert(origin);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    #[cfg(target_os = "macos")]
    Drag,
    #[cfg(windows)]
    Maximized,
    #[cfg(windows)]
    Menu,
    #[cfg(windows)]
    Minimize,
    ToggleMaximize,
    ConfirmClose,
    #[cfg(windows)]
    Close,
    DesktopSettings,
    CheckUpdates,
    OpenPortal,
}

#[tauri::command]
pub async fn window_action(
    window: WebviewWindow,
    action: Action,
    view: Option<String>,
) -> Result<Option<bool>, String> {
    // A port authorized earlier in this process may no longer own the active Portal.
    let current_url = window.url().map_err(|_| "NOT_CAMP_WINDOW")?;
    let portal = window.state::<Portal>();
    if window.label() != "main" || !allowed(&current_url, &portal) {
        return Err("NOT_CAMP_WINDOW".into());
    }
    let maximized = || window.is_maximized().map_err(|_| "WINDOW_STATE_FAILED");
    match action {
        #[cfg(target_os = "macos")]
        Action::Drag => window.start_dragging(),
        #[cfg(windows)]
        Action::Maximized => return Ok(Some(maximized()?)),
        #[cfg(windows)]
        Action::Menu => {
            let menu = window
                .state::<Mutex<Menu<Wry>>>()
                .lock()
                .map_err(|_| "CAMP_MENU_UNAVAILABLE")?
                .clone();
            window.popup_menu(&menu)
        }
        #[cfg(windows)]
        Action::Minimize => window.minimize(),
        Action::ToggleMaximize if maximized()? => window.unmaximize(),
        Action::ToggleMaximize => window.maximize(),
        Action::ConfirmClose => {
            let app = window.app_handle();
            app.state::<crate::CloseHint>().mark_seen();
            crate::hide_main(app);
            return Ok(None);
        }
        #[cfg(windows)]
        Action::Close => window.close(),
        Action::DesktopSettings => {
            portal.remember_from_url(&current_url);
            window.navigate(Url::parse(&format!("{RECOVERY}/settings.html")).unwrap())
        }
        Action::CheckUpdates => {
            portal.remember_from_url(&current_url);
            crate::updates::check_from_menu(window.app_handle());
            window.navigate(Url::parse(&format!("{RECOVERY}/settings.html")).unwrap())
        }
        Action::OpenPortal => {
            let target = portal.target_url(view.as_deref());
            window.navigate(target)
        }
    }
    .map_err(|_| "WINDOW_ACTION_FAILED")?;
    Ok(None)
}
