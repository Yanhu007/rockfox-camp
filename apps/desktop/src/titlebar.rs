use crate::{allowed, Portal};
use serde::Deserialize;
use std::{collections::HashSet, sync::Mutex};
use tauri::{ipc::CapabilityBuilder, menu::Menu, Manager, Url, WebviewWindow, Wry};

// WebView2 123 introduced the native app-region handling enabled by Wry.
pub fn supported() -> bool {
    tauri::webview_version()
        .ok()
        .and_then(|version| version.split('.').next()?.parse::<u32>().ok())
        .is_some_and(|major| major >= 123)
}

pub fn script() -> serde_json::Result<String> {
    Ok(format!(
        "({})({});",
        include_str!("../ui/titlebar.js"),
        serde_json::to_string(include_str!("../ui/titlebar.css"))?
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
    Maximized,
    Menu,
    Minimize,
    ToggleMaximize,
    Close,
}

#[tauri::command]
pub async fn window_action(window: WebviewWindow, action: Action) -> Result<Option<bool>, String> {
    // A port authorized earlier in this process may no longer own the active Portal.
    if window.label() != "main"
        || !window
            .url()
            .is_ok_and(|url| allowed(&url, &window.state::<Portal>()))
    {
        return Err("NOT_CAMP_WINDOW".into());
    }
    let maximized = || window.is_maximized().map_err(|_| "WINDOW_STATE_FAILED");
    match action {
        Action::Maximized => return Ok(Some(maximized()?)),
        Action::Menu => {
            let menu = window
                .state::<Mutex<Menu<Wry>>>()
                .lock()
                .map_err(|_| "CAMP_MENU_UNAVAILABLE")?
                .clone();
            window.popup_menu(&menu)
        }
        Action::Minimize => window.minimize(),
        Action::ToggleMaximize if maximized()? => window.unmaximize(),
        Action::ToggleMaximize => window.maximize(),
        Action::Close => window.close(),
    }
    .map_err(|_| "WINDOW_ACTION_FAILED")?;
    Ok(None)
}
