use crate::{activate, node, updates, Portal, RECOVERY};
use serde::Deserialize;
use std::{
    io::{BufRead, BufReader},
    process::{ChildStdin, Stdio},
    sync::{Condvar, Mutex},
    thread,
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuBuilder, SubmenuBuilder},
    AppHandle, Manager, Url, Wry,
};
use tauri_plugin_notification::{NotificationExt, PermissionState};

#[derive(Deserialize, PartialEq)]
struct Shortcut {
    id: String,
    name: String,
    action: String,
}

#[derive(Deserialize)]
struct Job {
    id: String,
    label: String,
    active: bool,
    failed: bool,
    phase: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    status: String,
    instance_id: Option<String>,
    version: Option<String>,
    #[serde(default)]
    members: Vec<Shortcut>,
    #[serde(default)]
    authorization_required: bool,
    job: Option<Job>,
}

pub struct Feedback(pub fn(&AppHandle, &str));

pub fn notify(app: &AppHandle, text: &str) {
    let notifications = app.notification();
    if matches!(
        notifications.permission_state(),
        Ok(PermissionState::Granted)
    ) && notifications
        .builder()
        .title("Rockfox Camp")
        .body(text)
        .show()
        .is_err()
    {
        eprintln!("CAMP_NOTIFICATION_FAILED");
    }
}

pub fn feedback(app: &AppHandle, text: &str) {
    (app.state::<Feedback>().0)(app, text);
}

fn build_menu(app: &AppHandle, state: &Snapshot) -> tauri::Result<Menu<Wry>> {
    let status = match state.status.as_str() {
        "running" => "本机服务运行中",
        "stopped" => "本机服务已停止 · 查看恢复选项",
        "stopping" => "本机服务正在停止",
        "validating" => "本机服务正在验证新版本",
        "upgrade" => "更新服务后可使用快捷操作",
        "unavailable" => "无法连接本机服务 · 重新检测",
        "menu_error" => "无法读取快捷操作 · 查看工作台",
        _ => "正在检测本机服务…",
    };
    let status = match state.version.as_deref() {
        Some(version) if state.status == "running" => format!("{status} · {version}"),
        _ => status.to_owned(),
    };
    let mut menu = MenuBuilder::new(app)
        .text("camp.status", status)
        .separator()
        .text("camp.open", format!("打开 {}", crate::app_title(app)));
    let dev = crate::development(app);
    if state.status == "running" {
        if state.authorization_required {
            menu = menu.text("camp.connections", "有账户需要重新授权…");
        } else if dev {
            menu = menu.text("camp.connections", "供应商连接 · Agnes");
        }
        if let Some(job) = &state.job {
            menu = menu.text(format!("job:{}", job.id), &job.label);
        }
        let mut clients = SubmenuBuilder::with_id(app, "camp.members", "我的客户端");
        for member in &state.members {
            let action = match member.action.as_str() {
                "start" => "启动",
                "open" => "打开",
                "session" => "新建会话",
                "restart" => "重启…",
                _ => "查看",
            };
            clients = clients.text(
                format!("client:{}:{}", member.action, member.id),
                format!("{} · {action}", member.name),
            );
        }
        if !state.members.is_empty() {
            clients = clients.separator();
        }
        let clients = clients.text("camp.clients", "管理客户端…").build()?;
        menu = menu
            .item(&clients)
            .text("camp.add", "添加客户端…")
            .text("camp.usage", "用量与配额")
            .text("camp.diagnostics", "请求诊断")
            .separator();
        if !dev {
            menu = menu.text("camp.browser", "在浏览器中打开");
        }
        menu = menu.text("camp.settings", "系统信息");
    }
    if dev {
        return menu
            .separator()
            .text("camp.quit", "退出 Rockfox Camp Dev")
            .build();
    }
    menu.text("camp.updates", updates::label(app))
        .text("camp.preferences", "桌面设置…")
        .separator()
        .text("camp.quit", "退出桌面应用")
        .build()
}

pub fn initial(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    app.manage(Monitor::default());
    build_menu(app, &Snapshot::default())
}

pub fn refresh_update_label(app: &AppHandle) {
    let menu = app.state::<Mutex<Menu<Wry>>>().lock().unwrap().clone();
    if let Some(item) = menu.get("camp.updates") {
        if let Some(item) = item.as_menuitem() {
            if item.set_text(updates::label(app)).is_err() {
                eprintln!("CAMP_UPDATE_LABEL_FAILED");
            }
        }
    }
}

fn page(app: &AppHandle, fragment: &str) -> tauri::Result<()> {
    activate(app);
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    let endpoint = app.state::<Portal>().endpoint_url();
    let mut url = endpoint.unwrap_or_else(|| Url::parse(RECOVERY).unwrap());
    if !crate::recovery(&url) {
        url.set_fragment(Some(fragment));
    }
    window.navigate(url)
}

fn run(app: &AppHandle, client: Option<(&str, &str)>) {
    let app = app.clone();
    let client = client.map(|(id, action)| (id.to_owned(), action.to_owned()));
    thread::spawn(move || {
        let result = app
            .path()
            .resource_dir()
            .map_err(|_| "RUNTIME_UNAVAILABLE".to_owned())
            .and_then(|base| {
                let runtime = base.join("runtime");
                if let Some((id, action)) = &client {
                    crate::cli(&runtime, &["clients", "run", id, "--action", action])
                } else {
                    crate::cli(&runtime, &["portal"])
                }
            });
        if result.is_err() {
            if client.is_some() {
                feedback(&app, "未能打开客户端。请在客户端列表重新检测后再试。");
                if page(&app, "clients").is_err() {
                    eprintln!("CAMP_NAVIGATION_FAILED");
                }
            } else {
                feedback(&app, "未能打开浏览器，请检查本机服务和默认浏览器。");
            }
        }
    });
}

pub fn handle_menu(app: &AppHandle, id: &str) {
    let result = match id {
        "camp.open" => return activate(app),
        "camp.quit" => return app.exit(0),
        "camp.browser" => return run(app, None),
        "camp.status" => page(app, "overview"),
        "camp.connections" => page(app, "connections"),
        "camp.add" => page(app, "clients?add"),
        "camp.clients" => page(app, "clients"),
        "camp.usage" => page(app, "usage"),
        "camp.diagnostics" => page(app, "diagnostics"),
        "camp.settings" => page(app, "settings"),
        "camp.preferences" | "camp.updates" => {
            if id == "camp.updates" {
                updates::check_from_menu(app);
            }
            activate(app);
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            if let Ok(current_url) = window.url() {
                app.state::<Portal>().remember_from_url(&current_url);
            }
            window.navigate(Url::parse(&format!("{RECOVERY}/settings.html")).unwrap())
        }
        _ => {
            let mut parts = id.split(':');
            match (parts.next(), parts.next(), parts.next(), parts.next()) {
                (Some("job"), Some(job), None, None)
                    if job.len() == 36
                        && job.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') =>
                {
                    page(app, &format!("clients?job={job}"))
                }
                (Some("client"), Some(action), Some(client), None)
                    if client.starts_with(|c: char| c.is_ascii_lowercase())
                        && client.bytes().all(|b| b.is_ascii_lowercase() || b == b'-') =>
                {
                    match action {
                        "open" | "start" | "session" => return run(app, Some((client, action))),
                        "restart" => page(app, &format!("clients?restart={client}")),
                        _ => page(app, "clients"),
                    }
                }
                _ => return,
            }
        }
    };
    if result.is_err() {
        feedback(app, "工作台未能打开，请重新检测本机服务。");
    }
}

fn update(app: &AppHandle, old: &Snapshot, state: &Snapshot) -> tauri::Result<()> {
    let lost = app
        .state::<Portal>()
        .take_if_instance_changed(state.instance_id.as_ref());
    let returned =
        !old.status.is_empty() && old.instance_id.is_none() && state.instance_id.is_some();
    if lost || returned {
        if let Some(window) = app.get_webview_window("main") {
            let url = window.url()?;
            if (lost && !crate::preferences::local(&url)) || (returned && crate::recovery(&url)) {
                window.navigate(Url::parse(RECOVERY).unwrap())?;
            }
        }
    }
    if old.instance_id == state.instance_id {
        if let Some(job) = &state.job {
            if !job.active
                && old
                    .job
                    .as_ref()
                    .is_none_or(|prior| prior.id != job.id || prior.active)
            {
                feedback(
                    app,
                    if job.failed {
                        "客户端接入需要处理，请查看任务结果。"
                    } else if job.phase == "cancelled" {
                        "安装任务已取消。"
                    } else {
                        "客户端任务已完成，请查看配置和启动结果。"
                    },
                );
            }
        }
        if state.authorization_required && !old.authorization_required {
            feedback(app, "有账户需要重新授权，请查看供应商连接。");
        }
    }
    let current = app.state::<Mutex<Menu<Wry>>>();
    let menu = current.lock().unwrap().clone();
    // Keep an open menu stable during a download. Update only the progress label.
    if old.status == state.status
        && old.version == state.version
        && old.members == state.members
        && old.authorization_required == state.authorization_required
    {
        if let Some(job) = &state.job {
            if let Some(item) = menu.get(&format!("job:{}", job.id)) {
                if let Some(item) = item.as_menuitem() {
                    return item.set_text(&job.label);
                }
            }
        }
    }
    let menu = build_menu(app, state)?;
    if let Some(tray) = app.tray_by_id("camp") {
        tray.set_menu(Some(menu.clone()))?;
        *current.lock().unwrap() = menu;
    }
    Ok(())
}

#[derive(Default)]
struct Monitor {
    worker: Mutex<Worker>,
    stopped: Condvar,
}

#[derive(Default)]
struct Worker {
    input: Option<ChildStdin>,
    running: bool,
    stopping: bool,
    resume: bool,
}

pub fn disconnect(app: &AppHandle) {
    if let Some(monitor) = app.try_state::<Monitor>() {
        let mut worker = monitor.worker.lock().unwrap();
        worker.stopping = true;
        worker.input.take();
    }
}

pub fn stop_for_update(app: &AppHandle) -> Result<(), updates::Problem> {
    let monitor = app.state::<Monitor>();
    disconnect(app);
    let (mut worker, _) = monitor
        .stopped
        .wait_timeout_while(
            monitor.worker.lock().unwrap(),
            Duration::from_secs(10),
            |w| w.running,
        )
        .unwrap();
    if worker.running {
        // A late exit must restore the menu when the installation has been abandoned.
        worker.resume = true;
        return Err(updates::Problem::Busy);
    }
    Ok(())
}

fn monitor(app: &AppHandle) -> Result<(), &'static str> {
    let runtime = app
        .path()
        .resource_dir()
        .map_err(|_| "CAMP_RESOURCE_DIRECTORY_UNAVAILABLE")?
        .join("runtime");
    let mut child = node(&runtime)
        .arg(runtime.join("apps/desktop/monitor.mjs"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "CAMP_MENU_MONITOR_START_FAILED")?;
    {
        let monitor = app.state::<Monitor>();
        let mut worker = monitor.worker.lock().unwrap();
        let input = child.stdin.take();
        if !worker.stopping {
            worker.input = input;
        }
    }
    let mut lines = BufReader::new(child.stdout.take().ok_or("CAMP_MENU_NO_STREAM")?).lines();
    let mut previous = Snapshot::default();
    let result = lines.try_for_each(|line| {
        let state: Snapshot = serde_json::from_str(&line.map_err(|_| "CAMP_MENU_STREAM_FAILED")?)
            .map_err(|_| "CAMP_MENU_INVALID_REPLY")?;
        update(app, &previous, &state).map_err(|_| "CAMP_MENU_UPDATE_FAILED")?;
        previous = state;
        Ok(())
    });
    disconnect(app);
    if !child.wait().map_err(|_| "CAMP_MENU_WAIT_FAILED")?.success() {
        return Err("CAMP_MENU_MONITOR_FAILED");
    }
    result
}

pub fn watch(app: &AppHandle) {
    {
        let monitor = app.state::<Monitor>();
        let mut worker = monitor.worker.lock().unwrap();
        if worker.running {
            return;
        }
        worker.running = true;
        worker.stopping = false;
    }
    let app = app.clone();
    thread::spawn(move || loop {
        if let Err(code) = monitor(&app) {
            disconnect(&app);
            eprintln!("{code}");
            let unavailable = Snapshot {
                status: "menu_error".into(),
                ..Default::default()
            };
            if update(&app, &Snapshot::default(), &unavailable).is_err() {
                eprintln!("CAMP_MENU_UPDATE_FAILED");
            }
        }
        let monitor = app.state::<Monitor>();
        let mut worker = monitor.worker.lock().unwrap();
        if std::mem::take(&mut worker.resume) {
            worker.stopping = false;
            continue;
        }
        worker.running = false;
        monitor.stopped.notify_all();
        break;
    });
}
