use crate::{cli, RECOVERY};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{Manager, Url, Webview};
use tauri_plugin_autostart::ManagerExt;

pub fn local(url: &Url) -> bool {
    url.as_str().strip_prefix(RECOVERY) == Some("/settings.html")
}

pub fn trusted(view: &Webview) -> bool {
    view.window().label() == "main"
        && matches!(view.label(), "main" | "desktop-settings")
        && view.url().is_ok_and(|url| local(&url))
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    Menu,
    MenuOn,
    MenuOff,
    Service,
    ServiceOn,
    ServiceOff,
    Doctor,
    Stop,
    Repair,
    Update,
    Rollback,
}

#[tauri::command]
pub async fn settings_action(
    window: Webview,
    action: Action,
    proof: Option<String>,
) -> Result<Value, String> {
    if !trusted(&window) {
        return Err("NOT_SETTINGS_PAGE".into());
    }
    if crate::development(window.app_handle()) {
        return Err("INSTALLED_APP_REQUIRED".into());
    }
    crate::updates::ready(window.app_handle()).await;
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = window.path().resource_dir().map_err(|_| "RUNTIME_UNAVAILABLE")?.join("runtime");
        let command = |args: &[&str]| cli(&runtime, args).map(|mut reply| reply["data"].take());
        match action {
            Action::Menu | Action::MenuOn | Action::MenuOff => {
                if cfg!(debug_assertions) {
                    return Err("INSTALLED_APP_REQUIRED".into());
                }
                let menu = window.autolaunch();
                let requested = match action {
                    Action::MenuOn => Some(true),
                    Action::MenuOff => Some(false),
                    _ => None,
                };
                if let Some(enable) = requested {
                    if enable { menu.enable() } else { menu.disable() }.map_err(|_| "MENU_STARTUP_FAILED")?;
                }
                let enabled = menu.is_enabled().map_err(|_| "MENU_STARTUP_FAILED")?;
                if requested.is_some_and(|value| value != enabled) {
                    return Err("MENU_STARTUP_FAILED".into());
                }
                Ok(json!({ "enabled": enabled }))
            }
            Action::Doctor => {
                let info = command(&["doctor"])?;
                Ok(json!({ "dependencies": info["dependencies"], "node": info["node"], "platform": info["platform"],
                    "version": info["cli"], "serverVersion": info["server"]["version"],
                    "status": info["server"]["status"], "instance": info["server"]["instanceId"],
                    "active": info["server"]["active"] }))
            }
            Action::Service => command(&["service", "startup"]),
            Action::ServiceOn => command(&["service", "startup", "--set", "on", "--confirm"]),
            Action::ServiceOff => command(&["service", "startup", "--set", "off", "--confirm"]),
            Action::Stop => {
                let id = proof.as_deref().ok_or("SERVER_INSTANCE_CHANGED")?;
                if id.len() != 36 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
                    return Err("SERVER_INSTANCE_CHANGED".into());
                }
                command(&["stop", "--instance", id, "--confirm"])
            }
            action => {
                let verb = match action {
                    Action::Repair => "repair",
                    Action::Update => "update",
                    Action::Rollback => "rollback",
                    _ => unreachable!(),
                };
                if let Some(id) = proof {
                    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err("RUNTIME_PLAN_CHANGED".into());
                    }
                    command(&["service", verb, "--apply", &id])
                } else {
                    command(&["service", verb, "--plan"])
                }
            }
        }
    }).await.map_err(|_| "RUNTIME_UNAVAILABLE".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_bundled_settings_document_can_invoke_native_settings() {
        assert!(local(
            &Url::parse(&format!("{RECOVERY}/settings.html")).unwrap()
        ));
        for url in [
            RECOVERY,
            "http://127.0.0.1:18189/admin#settings",
            "https://example.invalid/settings.html",
        ] {
            assert!(!local(&Url::parse(url).unwrap()));
        }
    }
}
