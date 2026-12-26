mod manifest;
mod platform;
pub(super) mod service;
mod storage;
#[cfg(test)]
mod tests;

use crate::{menu, preferences};
use manifest::{installer, target, Plan, Pointer, Runtime, Stamp, ORIGIN};
use reqwest::{redirect::Policy, Client, StatusCode};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use storage::Store;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterBuilder, UpdaterExt};

const INTERVAL: u64 = 6 * 60 * 60;
const CURRENT: &str = env!("CARGO_PKG_VERSION");
type Result<T> = std::result::Result<T, Problem>;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Problem {
    Offline,
    Invalid,
    Replay,
    Incompatible,
    Changed,
    Storage,
    Corrupt,
    Platform,
    Busy,
    ServiceBusy,
    ServicePort,
    ServiceUnverified,
    ServiceRolledBack,
    ServiceStartup,
    ServiceRecovery,
    Install,
    Unavailable,
}

impl From<std::io::Error> for Problem {
    fn from(_: std::io::Error) -> Self {
        Self::Storage
    }
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    Status,
    Check,
    Download,
    Install,
    Later,
    AutoOn,
    AutoOff,
    Recover,
    #[serde(skip)]
    Scheduled,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Phase {
    Disabled,
    Idle,
    Checking,
    Current,
    Paused,
    Available,
    Downloading,
    Verifying,
    Ready,
    Installing,
    Failed,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    current: &'static str,
    phase: Phase,
    version: Option<String>,
    proof: Option<String>,
    automatic: bool,
    deferred: bool,
    percent: u8,
    problem: Option<Problem>,
    last_install: Option<bool>,
    service_problem: Option<Problem>,
}

impl View {
    fn new(enabled: bool) -> Self {
        Self {
            current: CURRENT,
            phase: if enabled {
                Phase::Idle
            } else {
                Phase::Disabled
            },
            version: None,
            proof: None,
            automatic: true,
            deferred: false,
            percent: 0,
            problem: None,
            last_install: None,
            service_problem: None,
        }
    }

    fn authorize(&self, action: Action, proof: Option<&str>) -> Result<()> {
        if self.phase == Phase::Disabled {
            return Err(Problem::Unavailable);
        }
        let allowed = match action {
            Action::Download => self.phase == Phase::Available,
            Action::Install => self.phase == Phase::Ready,
            Action::Later => matches!(self.phase, Phase::Available | Phase::Ready),
            _ => return Ok(()),
        };
        if !allowed || proof.is_none() || self.proof.as_deref() != proof {
            return Err(Problem::Changed);
        }
        Ok(())
    }

    fn publish(&mut self, app: &AppHandle, phase: Phase) {
        self.phase = phase;
        *app.state::<Updates>().view.lock().unwrap() = self.clone();
        menu::refresh_update_label(app);
    }
}

struct Updates {
    view: Mutex<View>,
    work: tokio::sync::Mutex<()>,
    startup: tokio::sync::OnceCell<()>,
}

fn now() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Problem::Storage)?
        .as_secs())
}

pub fn label(app: &AppHandle) -> String {
    let updates = app.state::<Updates>();
    let view = updates.view.lock().unwrap();
    let version = view.version.as_deref().unwrap_or_default();
    match view.phase {
        Phase::Checking => "正在检查应用更新…".into(),
        Phase::Downloading | Phase::Verifying => format!("正在准备 Camp {version}…"),
        Phase::Installing => "正在安装应用更新…".into(),
        Phase::Available => format!("Camp {CURRENT} · 新版 {version} 可用…"),
        Phase::Ready => format!("Camp {CURRENT} · 新版 {version} 已就绪…"),
        Phase::Failed => "应用更新未完成 · 重新检查…".into(),
        Phase::Disabled => format!("Camp {CURRENT} · 开发版"),
        _ => format!("检查应用更新…（{CURRENT}）"),
    }
}

pub fn initialize(app: &AppHandle) {
    let enabled = !cfg!(debug_assertions)
        && app.config().identifier == "com.rockfox.camp"
        && std::env::var_os("CAMP_TEST_NO_UPDATES").is_none();
    app.manage(Updates {
        view: Mutex::new(View::new(enabled)),
        work: tokio::sync::Mutex::new(()),
        startup: tokio::sync::OnceCell::new(),
    });
}

fn local_runtime(app: &AppHandle) -> Result<(Store, Runtime, PathBuf)> {
    let store = Store::open(
        app.path()
            .app_local_data_dir()
            .map_err(|_| Problem::Storage)?
            .join("updates"),
    )?;
    let local: Runtime = serde_json::from_str(include_str!("../../gen/runtime/package.json"))
        .map_err(|_| Problem::Incompatible)?;
    if local.version != CURRENT || app.package_info().version.to_string() != CURRENT {
        return Err(Problem::Incompatible);
    }
    let root = app
        .path()
        .resource_dir()
        .map_err(|_| Problem::Storage)?
        .join("runtime");
    Ok((store, local, root))
}

// Finish an interrupted installer handoff once, before the first portal connection or network check.
pub async fn ready(app: &AppHandle) {
    let updates = app.state::<Updates>();
    updates
        .startup
        .get_or_init(|| async {
            if updates.view.lock().unwrap().phase == Phase::Disabled {
                return;
            }
            let handle = app.clone();
            let result = tauri::async_runtime::spawn_blocking(move || {
                let (mut store, local, root) = local_runtime(&handle)?;
                let _exclusive = crate::RUNTIME_USE.try_write().map_err(|_| Problem::Busy)?;
                store.reconcile(&local, &root, |restart, installed| {
                    service::finish(&root, restart, installed)
                })
            })
            .await
            .unwrap_or(Err(Problem::ServiceRecovery));
            let mut view = updates.view.lock().unwrap();
            let message = match result {
                Ok(None) => return,
                Ok(Some((installed, problem))) => {
                    view.last_install = Some(installed);
                    view.service_problem = problem;
                    match (installed, problem) {
                        (true, None) => "Rockfox Camp 已更新。",
                        (true, Some(_)) => "桌面应用已更新，本机服务需要处理。请查看桌面设置。",
                        (false, _) => "未能确认上次更新，请打开桌面设置检查。",
                    }
                }
                Err(error) => {
                    eprintln!("CAMP_UPDATE_RECOVERY: {error:?}");
                    view.phase = Phase::Failed;
                    view.problem = Some(error);
                    "无法核对本机更新状态，请打开桌面设置检查。"
                }
            };
            drop(view);
            menu::feedback(app, message);
        })
        .await;
}

pub fn start(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        ready(&app).await;
        menu::watch(&app);
        if app.state::<Updates>().view.lock().unwrap().phase == Phase::Disabled {
            return;
        }
        loop {
            if let Err(error) = perform(&app, Action::Scheduled, None).await {
                eprintln!("CAMP_UPDATE_CHECK: {error:?}");
            }
            tokio::time::sleep(Duration::from_secs(INTERVAL + fastrand::u64(0..900))).await;
        }
    });
}

pub fn check_from_menu(app: &AppHandle) {
    let phase = app.state::<Updates>().view.lock().unwrap().phase;
    if matches!(
        phase,
        Phase::Idle | Phase::Current | Phase::Paused | Phase::Failed
    ) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = perform(&app, Action::Check, None).await {
                eprintln!("CAMP_UPDATE_CHECK: {error:?}");
            }
        });
    }
}

#[tauri::command]
pub async fn desktop_update(
    window: WebviewWindow,
    action: Action,
    proof: Option<String>,
) -> Result<View> {
    if window.label() != "main" || !window.url().is_ok_and(|url| preferences::local(&url)) {
        return Err(Problem::Unavailable);
    }
    perform(window.app_handle(), action, proof.as_deref()).await
}

async fn perform(app: &AppHandle, action: Action, proof: Option<&str>) -> Result<View> {
    ready(app).await;
    let updates = app.state::<Updates>();
    if action == Action::Status {
        return Ok(updates.view.lock().unwrap().clone());
    }
    let _work = updates.work.try_lock().map_err(|_| Problem::Busy)?;
    let mut view = updates.view.lock().unwrap().clone();
    view.authorize(action, proof)?;
    if action == Action::Recover {
        let name = installer(CURRENT, target()?);
        open::that_detached(format!(
            "https://github.com/Yanhu007/rockfox-camp/releases/download/v{CURRENT}/{name}"
        ))
        .map_err(|_| Problem::Platform)?;
        return Ok(view);
    }
    if let Err(error) = run(app, &mut view, action, proof).await {
        eprintln!("CAMP_UPDATE_FAILED: {error:?}");
        view.problem = Some(error);
        view.proof = None;
        view.publish(app, Phase::Failed);
    }
    Ok(view)
}

async fn fetch(
    client: &Client,
    url: &str,
    limit: usize,
    download: Option<&AppHandle>,
) -> Result<Vec<u8>> {
    let seconds = if download.is_some() { 180 } else { 15 };
    let mut response = client
        .get(url)
        .header("Accept-Encoding", "identity")
        .header("Cache-Control", "no-cache")
        .timeout(Duration::from_secs(seconds))
        .send()
        .await
        .map_err(|_| Problem::Offline)?;
    if response.status().is_redirection() {
        return Err(Problem::Invalid);
    }
    if response.status() != StatusCode::OK {
        return Err(Problem::Offline);
    }
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(Problem::Invalid);
    }
    let mut data = Vec::with_capacity(limit);
    while let Some(chunk) = response.chunk().await.map_err(|_| Problem::Offline)? {
        if chunk.len() > limit - data.len() {
            return Err(Problem::Invalid);
        }
        data.extend_from_slice(&chunk);
        if let Some(app) = download {
            app.state::<Updates>().view.lock().unwrap().percent = (100 * data.len() / limit) as u8;
        }
    }
    Ok(data)
}

async fn latest(client: &Client, key: &str, store: &mut Store) -> Result<(Pointer, Stamp)> {
    let bytes = fetch(client, &format!("{ORIGIN}/latest.json"), 16_384, None).await?;
    let (meta, stamp) = Pointer::verify(&bytes, key)?;
    store.accept(&stamp)?;
    Ok((meta, stamp))
}

fn plugin_update(
    builder: UpdaterBuilder,
    pointer: &Pointer,
    plan: &Plan,
    running: &str,
) -> Result<Update> {
    // Restore only the already authenticated response. Never let the plugin fetch a second manifest.
    let endpoint = pointer
        .url("updater.json")
        .parse()
        .map_err(|_| Problem::Invalid)?;
    let update = builder
        .target(plan.key)
        .endpoints(vec![endpoint])
        .and_then(|builder| builder.build())
        .and_then(|updater| updater.restore_update(plan.catalog.clone()))
        .map_err(|_| Problem::Invalid)?
        .ok_or(Problem::Changed)?;
    if update.version != plan.identity.version
        || update.current_version != running
        || update.download_url.as_str() != plan.package.url
        || update.signature != plan.package.signature
    {
        return Err(Problem::Invalid);
    }
    Ok(update)
}

async fn run(app: &AppHandle, view: &mut View, action: Action, proof: Option<&str>) -> Result<()> {
    let (mut store, local, root) = local_runtime(app)?;
    view.automatic = store.automatic();
    if action == Action::Later {
        store.defer(now()? + INTERVAL)?;
        view.deferred = true;
        view.publish(app, view.phase);
        return Ok(());
    }
    if matches!(action, Action::AutoOn | Action::AutoOff) {
        store.set_automatic(action == Action::AutoOn)?;
        view.automatic = store.automatic();
        view.publish(app, view.phase);
        if !view.automatic || view.phase != Phase::Available {
            return Ok(());
        }
    }

    view.problem = None;
    view.proof = None;
    view.version = None;
    view.percent = 0;
    view.publish(app, Phase::Checking);
    let key = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v["pubkey"].as_str())
        .ok_or(Problem::Invalid)?;
    let client = Client::builder()
        .https_only(true)
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| Problem::Offline)?;
    let (pointer, stamp) = latest(&client, key, &mut store).await?;
    if pointer.paused || !pointer.newer_than(CURRENT)? {
        store.discard()?;
        view.publish(
            app,
            if pointer.paused {
                Phase::Paused
            } else {
                Phase::Current
            },
        );
        return Ok(());
    }
    if proof.is_some_and(|p| p != stamp.digest) {
        return Err(Problem::Changed);
    }
    let release = fetch(&client, &pointer.url("release.json"), 65_536, None).await?;
    let catalog = fetch(&client, &pointer.url("updater.json"), 65_536, None).await?;
    let plan = pointer.resolve(&release, &catalog, target()?, &local)?;
    let update = plugin_update(app.updater_builder(), &pointer, &plan, &local.version)?;
    view.version = Some(pointer.version.clone());
    view.proof = Some(stamp.digest.clone());
    view.deferred = store.deferred(now()?);
    let cached = match store.cached(plan.package.size) {
        Err(Problem::Corrupt) => {
            store.discard()?;
            return Err(Problem::Corrupt);
        }
        result => result?,
    };
    let was_cached = cached.is_some();
    let bytes = match cached {
        Some(bytes) => bytes,
        None if action == Action::Install => return Err(Problem::Corrupt),
        None if action != Action::Download
            && (!view.automatic || view.deferred || view.last_install == Some(false)) =>
        {
            view.publish(app, Phase::Available);
            if store.should_notify(now()?)? {
                menu::feedback(
                    app,
                    &format!("Camp {} 可用，请在桌面设置中下载。", pointer.version),
                );
            }
            return Ok(());
        }
        None => {
            view.publish(app, Phase::Downloading);
            fetch(&client, &plan.package.url, plan.package.size, Some(app)).await?
        }
    };
    view.publish(app, Phase::Verifying);
    if plan.check_bytes(&bytes).is_err() || update.verify(&bytes).is_err() {
        store.discard()?;
        return Err(Problem::Corrupt);
    }
    platform::verify(&store.directory, &bytes).await?;
    if action != Action::Install {
        if !was_cached {
            store.cache(&bytes)?;
        }
        view.publish(app, Phase::Ready);
        if store.should_notify(now()?)? {
            menu::feedback(
                app,
                &format!(
                    "Camp {} 已准备好，请在桌面设置中确认重启更新。",
                    pointer.version
                ),
            );
        }
        return Ok(());
    }

    let (current, refreshed) = latest(&client, key, &mut store).await?;
    if current.paused || refreshed != stamp {
        return Err(Problem::Changed);
    }
    if !storage::verify_installed(&root, &local)? {
        return Err(Problem::Corrupt);
    }
    view.publish(app, Phase::Installing);
    install(app, store, root, plan.identity, update, bytes).await
}

async fn install(
    app: &AppHandle,
    mut store: Store,
    root: PathBuf,
    identity: manifest::Identity,
    update: Update,
    bytes: Vec<u8>,
) -> Result<()> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _exclusive = crate::RUNTIME_USE.try_write().map_err(|_| Problem::Busy)?;
        menu::stop_for_update(&handle)?;
        let installed = service::install(&root, &mut store, identity, || {
            update.install(bytes).map_err(|_| Problem::Install)
        });
        if let Err(problem) = installed {
            menu::watch(&handle);
            return Err(problem);
        }
        handle.request_restart();
        Ok(())
    })
    .await
    .unwrap_or(Err(Problem::Install))
}
