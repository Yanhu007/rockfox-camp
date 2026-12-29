use std::{
    io::{self, Write},
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::{menu::Menu, Manager, WebviewWindow, Wry};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn wait_for(window: &WebviewWindow, condition: &str) -> Result<()> {
    wait_until(window, condition, Duration::from_millis(100))
}

fn wait_until(window: &WebviewWindow, condition: &str, interval: Duration) -> Result<()> {
    wait_view(
        &window.get_webview("main").ok_or("Missing main view")?,
        condition,
        interval,
    )
}

fn wait_view(window: &tauri::Webview, condition: &str, interval: Duration) -> Result<()> {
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
            let (tx, rx) = mpsc::channel();
            window.eval_with_callback(
                "[document.readyState, location.protocol, typeof window.__TAURI__, document.querySelector('h1')?.textContent, document.querySelector('#drawerTitle')?.textContent, document.querySelector('#drawerBody [role=progressbar]')?.getAttribute('aria-valuenow')]",
                move |value| { let _ = tx.send(value); },
            )?;
            eprintln!(
                "Fixture state: {:?}",
                rx.recv_timeout(Duration::from_secs(2))
            );
            return Err(format!("WebView did not reach: {condition}").into());
        }
        thread::sleep(interval);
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

#[cfg(target_os = "macos")]
fn wait_dock_visible(window: &WebviewWindow, expected: bool) -> Result<()> {
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
    use objc2_foundation::MainThreadMarker;
    let target = if expected {
        NSApplicationActivationPolicy::Regular
    } else {
        NSApplicationActivationPolicy::Accessory
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let (tx, rx) = mpsc::channel();
        window.with_webview(move |_| {
            let mtm = MainThreadMarker::new().expect("with_webview runs on main thread");
            let policy = NSApplication::sharedApplication(mtm).activationPolicy();
            let _ = tx.send(policy == target);
        })?;
        if rx.recv_timeout(Duration::from_secs(3))? {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!("Dock visibility did not reach {expected}").into());
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn trigger_close(window: &WebviewWindow) -> Result<()> {
    #[cfg(windows)]
    window.eval("document.querySelector('[data-caption=close]').click()")?;
    #[cfg(not(windows))]
    window.close()?;
    Ok(())
}

fn check_caption(window: &WebviewWindow) -> Result<()> {
    #[cfg(not(any(windows, target_os = "macos")))]
    return wait_for(window, "!document.querySelector('#campTitlebar')");
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSView, NSWindow, NSWindowButton};
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut centers;
        loop {
            let (tx, rx) = mpsc::channel();
            window.with_webview(move |webview| {
                // Both frames are converted to AppKit window coordinates on its main thread.
                let (window, view) = unsafe {
                    (
                        &*webview.ns_window().cast::<NSWindow>(),
                        &*webview.inner().cast::<NSView>(),
                    )
                };
                let web = view.convertRect_toView(view.bounds(), None);
                let centers = [
                    NSWindowButton::CloseButton,
                    NSWindowButton::MiniaturizeButton,
                    NSWindowButton::ZoomButton,
                ]
                .map(|kind| {
                    let button = window.standardWindowButton(kind)?;
                    let frame = button.convertRect_toView(button.bounds(), None);
                    Some(web.origin.y + web.size.height - frame.origin.y - frame.size.height / 2.0)
                });
                let _ = tx.send(centers);
            })?;
            centers = rx.recv_timeout(Duration::from_secs(3))?;
            if centers
                .iter()
                .all(|center| center.is_some_and(|y| (y - 24.0).abs() <= 1.0))
            {
                break;
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "Expected native traffic lights at the center of the 48 px caption, got {centers:?}"
                )
                .into());
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(window.is_decorated()?);
        wait_for(
            window,
            r#"(() => {
              const bar = document.querySelector('#campTitlebar[data-macos]');
              if (bar?.offsetHeight !== 48 || document.querySelector('#campWindowControls')) return false;
              const controls = [...bar.querySelectorAll('img, button, .console-host, .topbar-actions'),
                ...document.querySelectorAll('#pageContent .page-header h1')];
              return controls.every(el => {
                const r = el.getBoundingClientRect();
                return !r.width || (r.left >= 88 && Math.abs(r.top + r.height / 2 - 24) <= 1);
              });
            })()"#,
        )
    }
    #[cfg(windows)]
    {
        assert!(!window.is_decorated()?);
        wait_for(
            window,
            r#"(() => {
          const bar = document.querySelector('#campTitlebar');
          const buttons = document.querySelectorAll('#campWindowControls button');
          const region = el => getComputedStyle(el).getPropertyValue('app-region')
            || getComputedStyle(el).getPropertyValue('-webkit-app-region');
          return bar?.offsetHeight === 48 && region(bar) === 'drag'
            && buttons.length === 4 && [...buttons].every(button => {
              const r = button.getBoundingClientRect();
              return button.ariaLabel && region(button) === 'no-drag' && r.right <= innerWidth
                && button.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
            }) && buttons[2].dataset.maximized === 'false';
        })()"#,
        )
    }
}

#[cfg(any(windows, target_os = "macos"))]
fn check_portal_caption(window: &WebviewWindow) -> Result<()> {
    check_caption(window)?;
    window.eval(
        r#"Promise.allSettled([
          window.__TAURI__.core.invoke('connect', { start: false }),
          window.__TAURI__.core.invoke('settings_action', { action: 'doctor' }),
          window.__TAURI__.core.invoke('desktop_update', { action: 'check' })
        ]).then(results => {
          window.localCommandsBlocked = results.every(r =>
            r.status === 'rejected' && String(r.reason).includes('not allowed'));
        })"#,
    )?;
    wait_for(window, "window.localCommandsBlocked === true")?;
    let layout = r#"(() => {
      const title = document.querySelector('#pageContent h1').getBoundingClientRect();
      const refresh = document.querySelector('#refreshButton');
      const r = refresh.getBoundingClientRect();
      return title.top === 0 && title.bottom <= 48 && title.width > 0 && title.right <= r.left
        && refresh.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })()"#;
    wait_for(window, layout)?;
    #[cfg(windows)]
    check_windows_maximize(window)?;
    #[cfg(target_os = "macos")]
    {
        let initial_size = window.inner_size()?;
        window.set_size(tauri::LogicalSize::new(640.0, 480.0))?;
        wait_for(window, "innerWidth <= 660")?;
        for maximized in [true, false] {
            window.eval("document.querySelector('#campTitlebar').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: 2 }))")?;
            let deadline = Instant::now() + Duration::from_secs(5);
            while window.is_maximized()? != maximized {
                if Instant::now() >= deadline {
                    return Err("Titlebar double-click did not toggle zoom".into());
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
        window.set_size(initial_size)?;
        wait_for(window, "innerWidth > 660")?;
    }
    let size = window.inner_size()?;
    window.set_size(tauri::LogicalSize::new(390.0, 640.0))?;
    wait_for(window, "innerWidth <= 392")?;
    check_caption(window)?;
    wait_for(window, layout)?;
    window.set_size(size)?;
    wait_for(window, "innerWidth > 392")?;
    Ok(())
}

#[cfg(windows)]
fn check_windows_maximize(window: &WebviewWindow) -> Result<()> {
    let toggle = "document.querySelector('[data-caption=toggle-maximize]').click()";
    window.eval(toggle)?;
    wait_for(
        window,
        "document.querySelector('[data-maximized=true]')?.ariaLabel === '还原'",
    )?;
    assert!(window.is_maximized()?);
    window.eval(toggle)?;
    wait_for(
        window,
        "document.querySelector('[data-maximized=false]')?.ariaLabel === '最大化'",
    )?;
    assert!(!window.is_maximized()?);
    window.maximize()?;
    wait_for(window, "!!document.querySelector('[data-maximized=true]')")?;
    window.unmaximize()?;
    wait_for(window, "!!document.querySelector('[data-maximized=false]')")?;
    Ok(())
}

fn wait_menu(window: &WebviewWindow, prefix: &str, label: &str) -> Result<String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        let menu = window.state::<Mutex<Menu<Wry>>>().lock().unwrap().clone();
        let mut items = menu.items()?;
        if let Some(group) = menu.get("camp.members") {
            items.extend(group.as_submenu().ok_or("Missing submenu")?.items()?);
        }
        for item in items {
            if let Some(item) = item.as_menuitem() {
                let id = item.id().as_ref();
                if id.starts_with(prefix) && item.text()?.contains(label) {
                    return Ok(id.to_owned());
                }
            }
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err(format!("Missing menu item: {prefix} {label}").into())
}

fn measure_warm_window(window: &WebviewWindow) -> Result<()> {
    let pages = [
        (
            wait_menu(window, "camp.diagnostics", "请求诊断")?,
            "diagnostics",
        ),
        (wait_menu(window, "camp.settings", "系统信息")?, "settings"),
    ];
    let open = wait_menu(window, "camp.open", "打开 Rockfox Camp")?;
    // Keep the observer in this document: a reload must not count as a warm restore.
    wait_for(
        window,
        r#"(() => {
        let requested, painted;
        window.campFrameReady = (view, sample) => {
            const button = document.querySelector('#refreshButton');
            if (document.hidden || !button || button.disabled || !document.querySelector('#gatewayOffline').hidden
                || document.querySelector('#pageContent')?.dataset.view !== view
                || document.querySelector('.nav-item[aria-current=page]')?.dataset.view !== view
                || !document.querySelector('#pageContent h1')?.getClientRects().length
                || document.querySelector('#pageContent .loading-shell')) return false;
            const rect = button.getBoundingClientRect();
            if (!button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))) return false;
            if (requested !== sample) {
                requested = sample;
                requestAnimationFrame(() => requestAnimationFrame(() => { painted = sample; }));
            }
            return painted === sample;
        };
        return true;
    })()"#,
    )?;
    let measure = |action: &str, view: &str, index: usize| -> Result<(f64, f64)> {
        let ready = format!("window.campFrameReady?.('{view}', {index}) === true");
        let start = Instant::now();
        rockfox_camp::handle_menu(window.app_handle(), action);
        let dispatched = start.elapsed().as_secs_f64() * 1000.0;
        wait_until(window, &ready, Duration::from_millis(4))?;
        if !window.is_visible()? || window.is_minimized()? {
            return Err("The ready WebView is not visible".into());
        }
        Ok((dispatched, start.elapsed().as_secs_f64() * 1000.0))
    };
    for i in 0..22 {
        let (action, view) = &pages[i % pages.len()];
        let (dispatch, menu) = measure(action, view, 2 * i)?;
        thread::sleep(Duration::from_millis(500));
        window.close()?;
        wait_visible(window, false)?;
        thread::sleep(Duration::from_millis(350));
        let (_, restore) = measure(&open, view, 2 * i + 1)?;
        if i >= 2 {
            println!("timing:{{\"dispatch\":{dispatch},\"menu\":{menu},\"restore\":{restore}}}");
        }
    }
    Ok(())
}

fn check(window: &WebviewWindow) -> Result<()> {
    if std::env::args_os().any(|arg| arg == "--menu-only") {
        wait_visible(window, false)?;
        #[cfg(target_os = "macos")]
        wait_dock_visible(window, false)?;
        rockfox_camp::handle_menu(window.app_handle(), "camp.open");
        wait_visible(window, true)?;
        #[cfg(target_os = "macos")]
        wait_dock_visible(window, true)?;
    }
    let offline = "document.querySelector('h1')?.textContent === '本机服务已停止' && !document.querySelector('#start').hidden";
    wait_for(window, offline)?;
    check_caption(window)?;
    rockfox_camp::handle_menu(
        window.app_handle(),
        &wait_menu(window, "camp.preferences", "桌面设置")?,
    );
    wait_for(window, "document.querySelector('#runtime')?.textContent.includes('Node.js') && document.querySelector('#service')?.disabled")?;
    #[cfg(target_os = "macos")]
    wait_for(
        window,
        "document.querySelector('#broker')?.textContent.includes('Microsoft 365 Copilot 仅在 Windows')",
    )?;
    wait_for(window, "document.querySelector('#appVersion')?.textContent.startsWith('当前桌面应用 ') && document.querySelector('#checkApp').disabled && document.querySelector('#installApp').hidden")?;
    check_caption(window)?;
    window.eval("document.querySelector('#back').click()")?;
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
    #[cfg(any(windows, target_os = "macos"))]
    {
        check_portal_caption(window)?;
        wait_for(
            window,
            r#"!document.querySelector('[data-camp-action="check-updates"]') &&
              document.querySelector('.sidebar [data-camp-action="desktop-settings"]')?.getBoundingClientRect().height > 0"#,
        )?;
        window.eval("window.originalPortal = location.href; document.querySelector('[data-camp-action=\"desktop-settings\"]').click()")?;
        let deadline = Instant::now() + Duration::from_secs(10);
        let panel = loop {
            if let Some(panel) = window.get_webview("desktop-settings") {
                break panel;
            }
            if Instant::now() >= deadline {
                return Err("Missing desktop settings panel".into());
            }
            thread::sleep(Duration::from_millis(50));
        };
        wait_view(
            &panel,
            "document.querySelector('#appVersion')?.textContent.startsWith('当前桌面应用 ') && document.querySelector('#checkApp').textContent === '检查更新' && document.querySelector('#runtime').textContent.includes('Node.js')",
            Duration::from_millis(100),
        )?;
        wait_for(window, "location.href === window.originalPortal && document.querySelector('#pageContent').inert")?;
        let size = window.inner_size()?;
        let offset = panel.position()?.to_logical::<f64>(window.scale_factor()?);
        if offset.x < 100.0 || (offset.y - 48.0).abs() > 1.0 {
            return Err(format!("Settings overlap navigation or caption: {offset:?}").into());
        }
        window.set_size(tauri::LogicalSize::new(390.0, 640.0))?;
        wait_view(
            &panel,
            "innerWidth >= 388 && innerWidth <= 392 && document.documentElement.scrollWidth <= innerWidth",
            Duration::from_millis(100),
        )?;
        window.set_size(size)?;
        wait_view(&panel, "innerWidth > 392", Duration::from_millis(100))?;
        panel.eval("document.querySelector('#back').click()")?;
        wait_for(window, "location.href === window.originalPortal && !document.querySelector('#pageContent').inert")?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while window.get_webview("desktop-settings").is_some() {
            if Instant::now() >= deadline {
                return Err("Settings panel did not close".into());
            }
            thread::sleep(Duration::from_millis(50));
        }
        let menu = window.state::<Mutex<Menu<Wry>>>().lock().unwrap().clone();
        assert!(menu.get("camp.updates").is_none());
        let settings = menu
            .get("camp.preferences")
            .ok_or("Missing desktop settings")?;
        assert_eq!(settings.as_menuitem().unwrap().text()?, "桌面设置…");
        rockfox_camp::handle_menu(window.app_handle(), settings.id().as_ref());
        wait_for(window, "location.href === window.originalPortal && document.querySelector('#pageContent').inert")?;
        window.eval("document.querySelector('.nav-item[data-view=\"overview\"]').click()")?;
        wait_for(window, "!document.querySelector('#pageContent').inert && document.querySelector('.nav-item[data-view=\"overview\"]').classList.contains('active')")?;
    }
    #[cfg(target_os = "macos")]
    {
        window.eval("document.querySelector('[data-view=\"connections\"]').click()")?;
        wait_for(
            window,
            r#"document.querySelector('#addAccountProvider option[value="m365"]:disabled')?.textContent.includes('当前平台不支持')"#,
        )?;
    }
    window.eval("document.querySelector('[data-view=\"settings\"]').click()")?;
    wait_for(
        window,
        "document.querySelector('#serviceHeading')?.textContent === '后台服务' && document.querySelector('.service-panel')?.textContent.includes('Rockfox Camp Server')",
    )?;
    window.eval("document.querySelector('[data-view=\"clients\"]').click()")?;
    wait_for(
        window,
        "document.querySelector('h1')?.textContent.trim() === '客户端接入'",
    )?;
    if window.app_handle().tray_by_id("camp").is_none() {
        return Err("Missing system menu".into());
    }
    trigger_close(window)?;
    #[cfg(target_os = "macos")]
    wait_for(
        window,
        "document.querySelector('#campCloseHintTitle')?.textContent.includes('菜单栏') && document.querySelector('#campCloseHintDesc')?.textContent.includes('程序坞')",
    )?;
    #[cfg(windows)]
    wait_for(
        window,
        "document.querySelector('#campCloseHintTitle')?.textContent.includes('系统托盘')",
    )?;
    window.eval("document.querySelector('[data-close-hint=\"cancel\"]').click()")?;
    wait_for(window, "!document.querySelector('#campCloseHint')")?;
    wait_visible(window, true)?;
    trigger_close(window)?;
    wait_for(
        window,
        "!!document.querySelector('[data-close-hint=\"confirm\"]')",
    )?;
    window.eval("document.querySelector('[data-close-hint=\"confirm\"]').click()")?;
    wait_visible(window, false)?;
    #[cfg(target_os = "macos")]
    wait_dock_visible(window, false)?;
    checkpoint("hidden")?;
    wait_visible(window, true)?;
    #[cfg(target_os = "macos")]
    wait_dock_visible(window, true)?;
    // Subsequent closes skip the first-time hint and hide immediately.
    trigger_close(window)?;
    wait_visible(window, false)?;
    #[cfg(target_os = "macos")]
    wait_dock_visible(window, false)?;
    rockfox_camp::handle_menu(window.app_handle(), "camp.open");
    wait_visible(window, true)?;
    #[cfg(target_os = "macos")]
    wait_dock_visible(window, true)?;
    if window.app_handle().webview_windows().len() != 1 {
        return Err("A second window was created".into());
    }
    checkpoint(window.url()?.as_str())?;
    let app = window.app_handle();
    #[cfg(windows)]
    window.eval("document.querySelector('[data-caption=minimize]').click()")?;
    #[cfg(not(windows))]
    window.minimize()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while !window.is_minimized()? {
        if Instant::now() >= deadline {
            return Err("Window did not minimize".into());
        }
        thread::sleep(Duration::from_millis(50));
    }
    rockfox_camp::handle_menu(app, "camp.open");
    wait_visible(window, true)?;
    wait_for(
        window,
        "location.hash === '#clients' && (window.campInitialWidth = innerWidth) > 0",
    )?;
    window.set_zoom(1.25)?;
    wait_for(window, "innerWidth < window.campInitialWidth && document.documentElement.scrollWidth <= innerWidth + 1")?;
    window.set_zoom(1.0)?;
    wait_for(
        window,
        "Math.abs(innerWidth - window.campInitialWidth) <= 1 && location.hash === '#clients'",
    )?;
    if std::env::args_os().any(|arg| arg == "--timings") {
        measure_warm_window(window)?;
    }
    rockfox_camp::handle_menu(app, &wait_menu(window, "camp.add", "添加客户端")?);
    wait_for(window, "!!document.querySelector('#clientSearch')")?;
    window.eval("document.querySelector('#drawerClose').click()")?;
    rockfox_camp::handle_menu(app, "camp.usage");
    wait_for(
        window,
        "document.querySelector('h1')?.textContent.trim() === '用量与配额'",
    )?;
    #[cfg(any(windows, target_os = "macos"))]
    {
        rockfox_camp::handle_menu(app, "camp.preferences");
        let deadline = Instant::now() + Duration::from_secs(10);
        let panel = loop {
            if let Some(panel) = window.get_webview("desktop-settings") {
                break panel;
            }
            if Instant::now() >= deadline {
                return Err("Missing desktop settings panel before disconnect".into());
            }
            thread::sleep(Duration::from_millis(50));
        };
        wait_view(
            &panel,
            "!!document.querySelector('#back')",
            Duration::from_millis(100),
        )?;
        checkpoint("disconnect")?;
        wait_menu(window, "camp.status", "本机服务已停止")?;
        if window.get_webview("desktop-settings").is_none() {
            return Err("Settings panel was destroyed when service stopped".into());
        }
        let size = window.inner_size()?;
        window.set_size(tauri::LogicalSize::new(640.0, 560.0))?;
        wait_view(
            &panel,
            "innerWidth >= 636 && innerWidth <= 644",
            Duration::from_millis(100),
        )?;
        window.set_size(size)?;
        wait_for(
            window,
            "!document.querySelector('#campWindowError')?.textContent",
        )?;
        panel.eval("document.querySelector('#back').click()")?;
        wait_for(window, offline)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while window.get_webview("desktop-settings").is_some() {
            if Instant::now() >= deadline {
                return Err("Settings panel did not close after returning to recovery".into());
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        checkpoint("disconnect")?;
        wait_for(window, offline)?;
    }
    checkpoint("stopped")?;
    window.eval("document.querySelector('#retry').click()")?;
    wait_for(window, "location.pathname === '/admin' && document.querySelector('h1')?.textContent.trim() === '总览'")?;
    check_caption(window)?;
    wait_menu(window, "camp.add", "添加客户端")?;
    checkpoint("install")?;
    let job = wait_menu(window, "job:", "50%")?;
    rockfox_camp::handle_menu(app, &job);
    wait_for(
        window,
        "document.querySelector('#drawerBody [role=progressbar]')?.getAttribute('aria-valuenow') === '50'",
    )?;
    checkpoint(&job)?;
    wait_for(
        window,
        "document.querySelector('#drawerTitle')?.textContent === '客户端配置完成'",
    )?;
    wait_menu(window, &job, "已完成")?;
    let session = wait_menu(window, "client:session:codex-cli", "新建会话")?;
    rockfox_camp::handle_menu(app, &session);
    checkpoint("session")
}

fn check_service_upgrade_offer(window: &WebviewWindow) -> Result<()> {
    wait_for(
        window,
        "document.querySelector('#start:not([hidden])')?.textContent.startsWith('升级至 ') && document.querySelector('#retry:focus:not([hidden])')?.textContent === '暂不升级，打开工作台'",
    )?;
    window.eval("document.querySelector('#retry').click()")?;
    wait_for(
        window,
        "location.pathname === '/admin' && document.querySelector('h1')?.textContent.trim() === '总览'",
    )
}

fn main() -> Result<()> {
    if std::env::var_os("ROCKFOX_CAMP_HOME").is_none() {
        return Err("Run npm run verify:desktop".into());
    }
    let mut context = tauri::generate_context!();
    let id: u32 = std::env::var("CAMP_WEBVIEW_TEST_ID")?.parse()?;
    context.config_mut().identifier = format!("com.rockfox.camp.test{id}");
    let check = if std::env::args_os().any(|arg| arg == "--service-upgrade-offer") {
        check_service_upgrade_offer
    } else {
        check
    };
    rockfox_camp::build(context, |_, text| println!("notice:{text}"))?.run(move |app, event| {
        if !matches!(event, tauri::RunEvent::Ready) {
            rockfox_camp::on_event(app, event);
            return;
        }
        let window = app.get_webview_window("main").expect("No main window");
        thread::spawn(move || match check(&window) {
            Ok(()) => rockfox_camp::handle_menu(window.app_handle(), "camp.quit"),
            Err(error) => {
                eprintln!("WebView check failed: {error}");
                window.app_handle().exit(1);
            }
        });
    });
    Ok(())
}
