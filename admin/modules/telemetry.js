import { codeBlock, errorMessage, ERROR_LABELS, esc } from './format.js';

export function createTelemetryUI({ store, post, render, offline }) {
  let lastDay;
  let changing = false;
  let feedback = '';
  let revision = 0;

  function interaction(event) {
    if (event.isTrusted && !document.hidden && !event.repeat
      && !event.target.closest?.('.telemetry-panel, [data-caption="menu"]')) void activity();
  }

  async function activity() {
    // Another entry may have changed the preference while this page was hidden.
    if (store.snapshot?.telemetry?.available === false || changing || offline()) return;
    const day = new Date().toISOString().slice(0, 10);
    if (day === lastDay) return;
    const build = window.__campDesktop;
    if (build === null || (window.__TAURI__ && !build)) return;
    const sentAt = revision;
    lastDay = day;
    try {
      const result = await post('/admin/api/telemetry/activity', build
        ? { entry: 'desktop', version: build.version, arch: build.arch } : { entry: 'portal' });
      if (!result.enabled) lastDay = null;
      const current = store.snapshot?.telemetry;
      if (current && revision === sentAt && current.enabled !== result.enabled) {
        revision++;
        store.snapshot.telemetry = { ...current, ...result };
        feedback = '';
        if (store.view === 'settings') render();
      }
    } catch (error) {
      lastDay = null;
      if (!changing && !feedback) feedback = errorMessage(error);
    }
  }

  async function toggle() {
    const current = store.snapshot.telemetry;
    if (!current.available || changing || offline()) return;
    changing = true;
    feedback = '';
    revision++;
    render();
    try {
      const result = await post('/admin/api/telemetry', { enabled: !current.enabled });
      store.snapshot.telemetry = result;
      feedback = result.enabled ? '已开启，不补报关闭期间的数据。' : '已关闭，待发送的统计已清空。';
    } catch (error) {
      feedback = errorMessage(error);
    } finally {
      changing = false;
      revision++;
      if (store.view === 'settings') render();
    }
  }

  function panel() {
    if (!store.snapshot.telemetry) return '';
    const { available, enabled, issue, example } = store.snapshot.telemetry;
    return `<section class="panel telemetry-panel" aria-labelledby="privacyHeading">
      <header class="panel-header compact"><div class="panel-title"><h2 id="privacyHeading">隐私与数据</h2></div></header>
      <dl class="setting-list"><div class="setting-row">
        <dt>发送 Camp 基础使用统计<small id="telemetryHint">每天最多一份，统计启用、活跃、系统和版本。不发送账户、对话、模型调用或设备标识。</small></dt>
        <dd>${available ? `<button class="startup-switch" id="basicTelemetry" data-action="change-telemetry" role="switch"
          aria-label="发送 Camp 基础使用统计" aria-describedby="telemetryHint" aria-checked="${enabled}" aria-disabled="${changing}">
          ${enabled ? '已开启' : '已关闭'}<span aria-hidden="true"></span></button>` : '未启用'}</dd>
      </div></dl>
      <div class="startup-feedback" role="status">${esc(feedback || ERROR_LABELS[issue])}</div>
      <details id="telemetrySample"><summary>查看上报示例</summary><div class="panel-body">
        <p>这是示例，不是你的数据。随机编号只用于同一份报告重试，下一份会更换。关闭后清空待发报告，不影响本机用量统计。</p>
        ${codeBlock(JSON.stringify(example, null, 2))}
      </div></details>
    </section>`;
  }

  return {
    panel, toggle,
    get revision() { return revision; },
    reconcile(next, previousRevision) {
      if (changing || revision !== previousRevision) next.telemetry = store.snapshot.telemetry;
      else {
        revision++;
        feedback = '';
      }
    },
    bind() {
      document.addEventListener('click', interaction, true);
      document.addEventListener('keydown', interaction, true);
      // An explicit native Open is authoritative even before the WebView's first visible frame.
      if (window.__campDesktop) {
        window.__campOpened = activity;
        // Native menu navigation from Settings replaces the document. Automatic startup has no target view.
        if (location.hash.slice(1).split('?')[0] === store.view
          && performance.getEntriesByType('navigation')[0]?.type === 'navigate') void activity();
      }
    },
  };
}
