use serde_json::Value;
use std::{path::Path, process::Command, sync::Mutex};
use tauri::{
    webview::NewWindowResponse, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

#[derive(Default)]
struct Portal(Mutex<Option<Url>>);

fn recovery(url: &Url) -> bool {
    let origin = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    matches!(url.as_str().strip_prefix(origin), Some("" | "index.html"))
}

fn allowed(url: &Url, portal: &Portal) -> bool {
    if recovery(url) {
        return true;
    }
    let mut page = url.clone();
    page.set_fragment(None);
    portal
        .0
        .lock()
        .is_ok_and(|allowed| allowed.as_ref() == Some(&page))
}

fn portal_url(reply: &Value) -> Result<Url, String> {
    if reply["version"] != 1 {
        return Err("CONTROL_VERSION_MISMATCH".into());
    }
    if reply["ok"] != true {
        return Err(reply["error"]["code"]
            .as_str()
            .unwrap_or("CONTROL_CONNECTION_FAILED")
            .into());
    }
    let data = &reply["data"];
    match data["status"].as_str() {
        Some("running") => (),
        Some("stopped") => return Err("SERVER_NOT_RUNNING".into()),
        Some("stopping") => return Err("SERVER_BUSY".into()),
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
    Url::parse(&format!("http://127.0.0.1:{port}/admin"))
        .map_err(|_| "CONTROL_IDENTITY_INVALID".into())
}

fn service(runtime: &Path, start: bool) -> Result<Url, String> {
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
    let output = command
        .current_dir(runtime)
        .arg(runtime.join("cli.mjs"))
        .args([
            if start { "start" } else { "status" },
            "--no-input",
            "--json",
        ])
        .output()
        .map_err(|_| "RUNTIME_UNAVAILABLE")?;
    let reply = serde_json::from_slice(&output.stdout).map_err(|_| "RUNTIME_UNAVAILABLE")?;
    let url = portal_url(&reply)?;
    if !output.status.success() {
        return Err("CONTROL_CONNECTION_FAILED".into());
    }
    Ok(url)
}

// Only the embedded recovery page can request a start. Portal pages get no native commands.
#[tauri::command]
async fn connect(window: WebviewWindow, start: bool) -> Result<(), String> {
    if window.label() != "main" || !window.url().is_ok_and(|url| recovery(&url)) {
        return Err("NOT_RECOVERY_PAGE".into());
    }
    let runtime = window
        .path()
        .resource_dir()
        .map_err(|_| "RUNTIME_UNAVAILABLE")?
        .join("runtime");
    let url = tauri::async_runtime::spawn_blocking(move || service(&runtime, start))
        .await
        .map_err(|_| "RUNTIME_UNAVAILABLE")??;
    *window
        .state::<Portal>()
        .0
        .lock()
        .map_err(|_| "CONTROL_CONNECTION_FAILED")? = Some(url.clone());
    window
        .navigate(url)
        .map_err(|_| "PORTAL_UNAVAILABLE".into())
}

pub fn build() -> tauri::Result<tauri::App> {
    tauri::Builder::default()
        .manage(Portal::default())
        .invoke_handler(tauri::generate_handler![connect])
        .setup(|app| {
            let handle = app.handle().clone();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Rockfox Camp")
                .inner_size(1160.0, 780.0)
                .min_inner_size(390.0, 480.0)
                .center()
                .incognito(true)
                .zoom_hotkeys_enabled(true)
                .on_navigation(move |url| allowed(url, &handle.state::<Portal>()))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn navigation_is_limited_to_the_verified_portal_and_recovery() {
        let portal = Portal::default();
        let url = Url::parse("http://127.0.0.1:18189/admin#clients").unwrap();
        assert!(!allowed(&url, &portal));
        let mut reply = json!({"ok":true, "version":1, "data":{
            "status":"running", "protocol":1, "operations":["overview"], "url":"http://127.0.0.1:18189"
        }});
        *portal.0.lock().unwrap() = Some(portal_url(&reply).unwrap());
        assert!(allowed(&url, &portal));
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
        assert_eq!(portal_url(&reply).unwrap_err(), "CONTROL_VERSION_MISMATCH");
    }
}
