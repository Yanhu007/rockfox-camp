use crate::{allowed, preferences, Portal, RECOVERY};
use serde::Deserialize;
use std::{collections::HashSet, sync::Mutex};
use tauri::{
    ipc::CapabilityBuilder, webview::NewWindowResponse, LogicalPosition, LogicalSize, Manager,
    Rect, Url, Webview, WebviewBuilder, WebviewUrl, WebviewWindow,
};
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
    Ok(format!(
        "({})({}, {}, {});",
        include_str!("../ui/titlebar.js"),
        serde_json::to_string(include_str!("../ui/titlebar.css"))?,
        cfg!(target_os = "macos"),
        custom_caption
    ))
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
    HideSettings,
    CloseSettings,
}

#[derive(Deserialize)]
pub struct Insets {
    left: f64,
    top: f64,
}

fn show_settings(view: &Webview, insets: Insets) -> tauri::Result<()> {
    let window = view.window();
    let size = window
        .inner_size()?
        .to_logical::<f64>(window.scale_factor()?);
    let left = size.width * insets.left.clamp(0.0, 0.5);
    let top = size.height * insets.top.clamp(0.0, 0.5);
    let position = LogicalPosition::new(left, top);
    let size = LogicalSize::new((size.width - left).max(1.0), (size.height - top).max(1.0));
    if let Some(panel) = view.get_webview("desktop-settings") {
        panel.set_bounds(Rect {
            position: position.into(),
            size: size.into(),
        })?;
        return panel.show();
    }
    let panel = WebviewBuilder::new("desktop-settings", WebviewUrl::App("settings.html".into()))
        .incognito(true)
        .initialization_script("window.__campSettingsPanel = true;")
        .on_navigation(preferences::local)
        .on_new_window(|url, _| {
            if url.as_str() == "https://cli.github.com/"
                && open::that_detached(url.as_str()).is_err()
            {
                eprintln!("CAMP_BROWSER_OPEN_FAILED");
            }
            NewWindowResponse::Deny
        })
        .on_download(|_, _| false);
    window.add_child(panel, position, size)?.set_focus()
}

#[tauri::command]
pub async fn window_action(
    view: Webview,
    action: Action,
    insets: Option<Insets>,
) -> Result<Option<bool>, String> {
    if view.label() == "desktop-settings"
        && preferences::trusted(&view)
        && matches!(action, Action::CloseSettings)
    {
        let main = view.get_webview("main").ok_or("NOT_CAMP_WINDOW")?;
        if main
            .url()
            .is_ok_and(|url| allowed(&url, &main.state::<Portal>()))
        {
            main.eval("window.__campCloseSettings?.()")
        } else {
            main.navigate(Url::parse(RECOVERY).unwrap())
        }
        .map_err(|_| "WINDOW_ACTION_FAILED")?;
        return Ok(None);
    }
    // A port authorized earlier in this process may no longer own the active Portal.
    let window = view.window();
    if view.label() != "main" || window.label() != "main" {
        return Err("NOT_CAMP_WINDOW".into());
    }
    if !view
        .url()
        .is_ok_and(|url| allowed(&url, &window.state::<Portal>()))
    {
        if matches!(action, Action::CloseSettings) && view.get_webview("desktop-settings").is_some()
        {
            view.navigate(Url::parse(RECOVERY).unwrap())
                .map_err(|_| "WINDOW_ACTION_FAILED")?;
            return Ok(None);
        }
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
            if !view.url().is_ok_and(|url| url.path() == "/admin") {
                return Err("NOT_CAMP_WINDOW".into());
            }
            show_settings(&view, insets.ok_or("MISSING_SETTINGS_BOUNDS")?)
        }
        Action::HideSettings | Action::CloseSettings => {
            let Some(panel) = view.get_webview("desktop-settings") else {
                return Ok(None);
            };
            if matches!(action, Action::HideSettings) {
                panel.hide()
            } else {
                panel.close()
            }
        }
    }
    .map_err(|_| "WINDOW_ACTION_FAILED")?;
    Ok(None)
}
