use std::{
    io::{self, Write},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn wait_for(window: &WebviewWindow, condition: &str) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let (tx, rx) = mpsc::channel();
        window.eval_with_callback(condition, move |value| {
            let _ = tx.send(value);
        })?;
        // WKWebView may queue a script without a callback during the initial navigation.
        if rx.recv_timeout(Duration::from_secs(3)).as_deref() == Ok("true") {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!("WebView did not reach: {condition}").into());
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn checkpoint(stage: &str) -> Result<()> {
    println!("camp:{stage}");
    io::stdout().flush()?;
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    if line.trim() != "continue" {
        return Err("Missing test fixture".into());
    }
    Ok(())
}

fn wait_visible(window: &WebviewWindow, visible: bool) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(5);
    while window.is_visible()? != visible || (visible && window.is_minimized()?) {
        if Instant::now() >= deadline {
            return Err("Window visibility did not change".into());
        }
        thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

fn check(window: &WebviewWindow) -> Result<()> {
    let offline = "document.querySelector('h1')?.textContent === '本机服务已停止' && !document.querySelector('#start').hidden";
    wait_for(window, offline)?;
    checkpoint("offline")?;
    window.eval("document.querySelector('#retry').click()")?;
    wait_for(window, "document.querySelector('h1')?.textContent === '服务版本不兼容' && document.querySelector('#start').hidden")?;
    checkpoint("incompatible")?;
    window.eval("document.querySelector('#retry').click()")?;
    wait_for(window, offline)?;
    checkpoint("ready")?;
    window.eval("document.querySelector('#start').click()")?;
    wait_for(window, "location.pathname === '/admin' && document.querySelector('h1')?.textContent.trim() === '总览'")?;
    window.eval("document.querySelector('[data-view=\"clients\"]').click()")?;
    wait_for(
        window,
        "document.querySelector('h1')?.textContent.trim() === '客户端接入'",
    )?;
    if window.app_handle().tray_by_id("camp").is_none() {
        return Err("Missing system menu".into());
    }
    window.close()?;
    wait_visible(window, false)?;
    checkpoint("hidden")?;
    wait_visible(window, true)?;
    if window.app_handle().webview_windows().len() != 1 {
        return Err("A second window was created".into());
    }
    checkpoint(window.url()?.as_str())
}

fn main() -> Result<()> {
    if std::env::var_os("COPILOT_PROXY_HOME").is_none() {
        return Err("Run npm run verify:desktop".into());
    }
    let mut context = tauri::generate_context!();
    let id: u32 = std::env::var("CAMP_WEBVIEW_TEST_ID")?.parse()?;
    context.config_mut().identifier = format!("com.rockfox.camp.test{id}");
    rockfox_camp::build(context)?.run(|app, event| {
        if !matches!(event, tauri::RunEvent::Ready) {
            rockfox_camp::on_event(app, event);
            return;
        }
        let window = app.get_webview_window("main").expect("No main window");
        thread::spawn(move || {
            let code = match check(&window) {
                Ok(()) => 0,
                Err(error) => {
                    eprintln!("WebView check failed: {error}");
                    1
                }
            };
            window.app_handle().exit(code);
        });
    });
    Ok(())
}
