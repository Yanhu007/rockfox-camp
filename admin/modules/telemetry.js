import { codeBlock, errorMessage, ERROR_LABELS, esc } from './format.js';

export function createTelemetryUI({ store, post, offline }) {
  let lastSignal;

  function interaction(event) {
    if (event.isTrusted && !document.hidden && !event.repeat
      && !event.target.closest?.('.telemetry-panel, [data-caption="menu"]')) void activity();
  }

  async function activity() {
    if (offline() || (store.snapshot && !store.snapshot.telemetry?.available)) return;
    const day = new Date().toISOString().slice(0, 10);
    if (day === lastSignal?.day) return;
    const build = window.__campDesktop;
    if (build === null || (window.__TAURI__ && !build)) return;
    // A late reply can only change its own signal, even after reconnecting on the same day.
    const signal = { day };
    lastSignal = signal;
    try {
      const result = await post('/admin/api/telemetry/activity', build
        ? { entry: 'desktop', version: build.version, arch: build.arch } : { entry: 'portal' });
      if (!result.available) signal.day = null;
    } catch (error) {
      signal.day = null;
      signal.error = errorMessage(error);
    }
  }

  function panel() {
    if (!store.snapshot.telemetry) return '';
    const { available, issue, example } = store.snapshot.telemetry;
    return `<section class="panel telemetry-panel" aria-labelledby="privacyHeading">
      <header class="panel-header compact"><div class="panel-title"><h2 id="privacyHeading">隐私与数据</h2></div></header>
      <dl class="setting-list"><div class="setting-row">
        <dt>Camp 基础使用统计<small>本机服务每天最多生成一份报告，统计启用、活跃、系统和版本。不发送账户、对话、模型调用或设备标识。</small></dt>
        <dd>${available ? '自动统计' : '未运行'}</dd>
      </div></dl>
      <div class="startup-feedback" role="status">${esc(ERROR_LABELS[issue] || lastSignal?.error)}</div>
      <details id="telemetrySample"><summary>查看上报示例</summary><div class="panel-body">
        <p>这是示例，不是你的数据。每份报告使用新的随机编号，重试时沿用该编号。基础统计与本机用量记录相互独立。</p>
        ${codeBlock(JSON.stringify(example, null, 2))}
      </div></details>
    </section>`;
  }

  return {
    panel,
    reconnect() { lastSignal = null; },
    bind() {
      document.addEventListener('click', interaction, true);
      document.addEventListener('keydown', interaction, true);
      // An explicit native Open is authoritative even before the WebView's first visible frame.
      if (window.__campDesktop) {
        window.__campOpened = activity;
        // Explicit opens from Settings or Recovery select a view. Automatic startup has no target.
        if (location.hash.slice(1).split('?')[0] === store.view
          && performance.getEntriesByType('navigation')[0]?.type === 'navigate') void activity();
      }
    },
  };
}
