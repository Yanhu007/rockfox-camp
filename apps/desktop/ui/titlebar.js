// Installed by the desktop shell at document start, including on an older Server's Portal.
function installTitlebar(css, macOS, customCaption = true) {
  if (window !== window.top) return;
  if (customCaption) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets.push(sheet);
  } else {
    const hintCss = css.indexOf('body[data-camp-settings]');
    if (hintCss >= 0) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css.slice(hintCss));
      document.adoptedStyleSheets.push(sheet);
    }
  }

  function label(button, text) {
    button.title = text;
    button.setAttribute('aria-label', text);
  }

  let pendingCloseHint = false;
  let closeHintLayer = null;
  let reportFailed = null;
  const invokeWindowAction = (action, insets) => window.__TAURI__.core.invoke('window_action', { action, insets });

  function showCloseHint() {
    if (!document.body) {
      pendingCloseHint = true;
      return;
    }
    if (closeHintLayer?.isConnected) {
      closeHintLayer.querySelector('[data-close-hint="confirm"]')?.click();
      return;
    }
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const layer = document.createElement('div');
    layer.id = 'campCloseHint';
    layer.setAttribute('role', 'presentation');
    const dialog = document.createElement('div');
    dialog.className = 'camp-close-hint-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'campCloseHintTitle');
    dialog.setAttribute('aria-describedby', 'campCloseHintDesc');

    const title = document.createElement('h2');
    title.id = 'campCloseHintTitle';
    title.textContent = macOS ? '窗口将隐藏到顶部菜单栏' : '窗口将隐藏到系统托盘';

    const desc = document.createElement('p');
    desc.id = 'campCloseHintDesc';
    desc.textContent = macOS
      ? '关闭窗口后，Rockfox Camp 会从程序坞移除，并在屏幕顶部菜单栏继续运行。点击顶部菜单栏中的 Camp 图标可随时重新打开工作台或退出应用。'
      : '关闭窗口后，Rockfox Camp 会在任务栏右下角的系统托盘中继续运行。点击托盘中的 Camp 图标可随时重新打开工作台，右键可打开菜单或退出应用。';

    const actions = document.createElement('div');
    actions.className = 'camp-close-hint-actions';

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'camp-close-hint-cancel';
    cancel.dataset.closeHint = 'cancel';
    cancel.textContent = '留在当前窗口';

    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'camp-close-hint-confirm';
    confirm.dataset.closeHint = 'confirm';
    confirm.textContent = macOS ? '知道了，隐藏到菜单栏' : '知道了，隐藏到系统托盘';

    function dismiss() {
      if (closeHintLayer === layer) closeHintLayer = null;
      document.removeEventListener('keydown', onKeyDown, true);
      layer.remove();
      previousFocus?.focus();
    }

    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    }

    cancel.addEventListener('click', dismiss);
    layer.addEventListener('click', event => {
      if (event.target === layer) dismiss();
    });
    confirm.addEventListener('click', async () => {
      if (confirm.disabled) return;
      confirm.disabled = true;
      dismiss();
      try { await invokeWindowAction('confirm-close'); }
      catch { reportFailed?.(); }
    });

    actions.append(cancel, confirm);
    dialog.append(title, desc, actions);
    layer.append(dialog);
    closeHintLayer = layer;
    document.addEventListener('keydown', onKeyDown, true);
    document.body.append(layer);
    confirm.focus();
  }

  window.__campShowCloseHint = () => showCloseHint();

  function installDesktopNav(invoke, error, failed) {
    const nav = document.querySelector('.sidebar .primary-nav');
    const page = document.querySelector('#pageContent');
    const column = page?.closest('.app-column');
    const bar = document.querySelector('.topbar');
    const tools = bar?.querySelector('.topbar-actions');
    if (!nav || !column || !tools || nav.querySelector('[data-camp-desktop-nav]')) return;
    const heading = document.createElement('p');
    heading.className = 'nav-label';
    heading.dataset.campDesktopNav = '';
    heading.textContent = '桌面应用';
    nav.append(heading);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nav-item';
    button.dataset.campAction = 'desktop-settings';
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg><span>桌面设置</span>';
    nav.append(button);

    let previous;
    let open = false;
    let queue = Promise.resolve();
    function select(active) {
      open = active;
      page.inert = active;
      tools.inert = active;
      document.body.toggleAttribute('data-camp-settings', active);
      button.classList.toggle('active', active);
      button.setAttribute('aria-current', active ? 'page' : 'false');
      previous?.classList.toggle('active', !active);
      previous?.setAttribute('aria-current', active ? 'false' : 'page');
    }
    // Serialize creation, resize and dismissal: the native view sits above the Portal DOM.
    function sync() {
      queue = queue.then(async () => {
        if (!open) return invoke('close-settings');
        if (document.body.classList.contains('sidebar-open') || document.querySelector('#campCloseHint, #drawerLayer:not([hidden])')) {
          return invoke('hide-settings');
        }
        if (!innerWidth || !innerHeight) return;
        return invoke('desktop-settings', {
          left: column.getBoundingClientRect().left / innerWidth,
          top: bar.getBoundingClientRect().bottom / innerHeight,
        });
      }).catch(() => {
        select(false);
        failed();
      });
    }
    function show() {
      error.textContent = '';
      document.body.classList.remove('sidebar-open');
      if (!open) {
        previous = nav.querySelector('[data-view].active');
        select(true);
      }
      sync();
    }
    function close() {
      if (!open) return;
      select(false);
      sync();
      button.focus({ preventScroll: true });
    }
    window.__campOpenSettings = show;
    window.__campCloseSettings = close;
    button.addEventListener('click', show);
    document.addEventListener('click', event => {
      if (event.target.closest('.nav-item[data-view], #sidebarSettings')) close();
    }, true);
    window.addEventListener('hashchange', close);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !document.querySelector('#campCloseHint, .sidebar-open')) close();
    });
    const layout = () => { if (open) sync(); };
    const resize = new ResizeObserver(layout);
    resize.observe(column);
    resize.observe(bar);
    window.addEventListener('resize', layout);
    const overlays = new MutationObserver(layout);
    overlays.observe(document.body, { childList: true, attributes: true, attributeFilter: ['class'] });
    const drawer = document.querySelector('#drawerLayer');
    if (drawer) overlays.observe(drawer, { attributes: true, attributeFilter: ['hidden'] });
    new MutationObserver(() => {
      if (open && previous?.classList.contains('active')) select(true);
    }).observe(nav, { subtree: true, attributes: true, attributeFilter: ['class'] });
  }
  function syncRecoverySettings(bar, invoke) {
    if (!document.querySelector('#start')) return;
    let queue = Promise.resolve();
    const sync = () => {
      queue = queue.then(() => {
        if (document.querySelector('#campCloseHint')) return invoke('hide-settings');
        if (!innerHeight) return;
        return invoke('desktop-settings', { left: 0, top: bar ? bar.getBoundingClientRect().bottom / innerHeight : 0 });
      }).catch(() => {});
    };
    window.addEventListener('resize', sync);
    new MutationObserver(sync).observe(document.body, { childList: true });
    sync();
  }
  function installWindowsControls(bar, invoke, error, failed) {
    const controls = document.createElement('div');
    controls.id = 'campWindowControls';
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', '窗口控制');
    bar.append(controls);

    function button(action, text, icon) {
      const el = document.createElement('button');
      el.type = 'button';
      el.dataset.caption = action;
      label(el, text);
      el.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${icon}</svg>`;
      el.addEventListener('click', async () => {
        error.textContent = '';
        try { await invoke(action); }
        catch { failed(); }
      });
      controls.append(el);
      return el;
    }
    button('menu', '应用菜单', '<path d="M3 8h.1m4.9 0h.1m4.9 0h.1" stroke-width="2.4" stroke-linecap="round"/>')
      .setAttribute('aria-haspopup', 'menu');
    button('minimize', '最小化', '<path d="M3 8.5h10"/>');
    const maximize = button('toggle-maximize', '最大化',
      '<path class="maximize" d="M3.5 3.5h9v9h-9z"/><path class="restore" d="M5.5 5.5v-2h7v7h-2m-7-5h7v7h-7z"/>');
    button('close', '关闭窗口（隐藏到托盘）', '<path d="M3.5 3.5l9 9m0-9-9 9"/>');

    let revision = 0;
    async function syncWindow() {
      const request = ++revision;
      try {
        const maximized = await invoke('maximized');
        if (revision !== request) return;
        maximize.dataset.maximized = String(maximized);
        label(maximize, maximized ? '还原' : '最大化');
      } catch { failed(); }
    }
    window.addEventListener('resize', syncWindow);
    window.addEventListener('focus', syncWindow);
    void syncWindow();
  }

  document.addEventListener('DOMContentLoaded', () => {
    const invoke = invokeWindowAction;
    const error = document.createElement('div');
    error.id = 'campWindowError';
    error.setAttribute('role', 'alert');
    function failed() {
      error.textContent = macOS ? '窗口操作失败，请通过菜单栏重新打开工作台。'
        : '窗口操作失败，请通过系统托盘重新打开工作台。';
    }
    reportFailed = failed;
    if (pendingCloseHint) {
      pendingCloseHint = false;
      showCloseHint();
    }
    if (!customCaption) {
      const topbar = document.querySelector('.topbar');
      if (topbar) topbar.after(error);
      else document.body.prepend(error);
      installDesktopNav(invoke, error, failed);
      syncRecoverySettings(null, invoke);
      return;
    }
    let bar = document.querySelector('.topbar, main > header');
    if (!bar) {
      bar = document.createElement('header');
      bar.textContent = 'Rockfox Camp';
      document.body.prepend(bar);
    }
    bar.id = 'campTitlebar';
    bar.after(error);
    if (macOS) {
      bar.dataset.macos = '';
      // The page heading is rendered outside the bar and replaced on navigation.
      document.addEventListener('mousedown', event => {
        if (event.button !== 0 || event.ctrlKey || event.clientY >= bar.getBoundingClientRect().bottom
          || !event.target.closest('#campTitlebar, #pageContent .page-header')
          || event.target.closest('button, a, input, select, label, textarea, summary, [contenteditable], [role="button"], .page-actions')) return;
        event.preventDefault();
        error.textContent = '';
        invoke(event.detail === 2 ? 'toggle-maximize' : 'drag').catch(failed);
      });
    } else {
      installWindowsControls(bar, invoke, error, failed);
    }
    installDesktopNav(invoke, error, failed);
    syncRecoverySettings(bar, invoke);

    const page = document.querySelector('#pageContent');
    if (!page) return;
    const root = document.documentElement;
    const wide = matchMedia('(width > 900px)');
    const toggle = document.querySelector('#mobileMenu');
    const left = bar.querySelector('.topbar-left');
    const tools = bar.querySelector('.topbar-actions');
    const refresh = document.querySelector('#refreshButton');
    if (!toggle || !left || !tools || !refresh) return;
    const tag = document.querySelector('.sidebar .environment-tag');
    if (tag) left.querySelector('.console-host')?.append(tag);
    toggle.setAttribute('aria-controls', 'sidebar');
    function syncNavigation() {
      const open = wide.matches ? !root.hasAttribute('data-camp-collapsed')
        : document.body.classList.contains('sidebar-open');
      label(toggle, open ? '收起导航' : '展开导航');
      toggle.setAttribute('aria-expanded', String(open));
    }
    toggle.addEventListener('click', event => {
      event.stopImmediatePropagation();
      if (wide.matches) root.toggleAttribute('data-camp-collapsed');
      else document.body.classList.toggle('sidebar-open');
      syncNavigation();
    }, true);
    wide.addEventListener('change', () => {
      document.body.classList.remove('sidebar-open');
      syncNavigation();
    });
    new MutationObserver(syncNavigation).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    syncNavigation();

    // Keep the real heading and actions in the page's event and focus delegation tree.
    const bounds = new ResizeObserver(() => {
      root.style.setProperty('--camp-heading-left', `${left.getBoundingClientRect().right + 8}px`);
      root.style.setProperty('--camp-heading-right', `${innerWidth - tools.getBoundingClientRect().left + 8}px`);
    });
    bounds.observe(left);
    bounds.observe(tools);
    bounds.observe(bar);
    const defaultRefresh = refresh.title;
    function syncPage() {
      page.scrollTop = 0;
      const name = page.querySelector('.page-actions [data-action^="refresh-"]')?.textContent.trim();
      label(refresh, name || defaultRefresh);
    }
    new MutationObserver(changes => {
      if (changes.some(change => change.oldValue !== page.dataset.view)) syncPage();
    }).observe(page, { attributeOldValue: true, attributeFilter: ['data-view'] });
    syncPage();
  }, { once: true });
}
