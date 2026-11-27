// dsh-governance client 插件：治理拓扑可视化（agent + capability + 委派 + 授权 + matrix 状态）。
// 双入口：设置页（settings.section）+ 侧边栏（sidebar.panellist，可显示/隐藏）。
import * as React from 'react';
import { GovernanceFlow } from './GovernanceFlow.jsx';
import { EditorChatPanel } from './editor/EditorChat.jsx';
import { t, setT } from './editor/i18n.js';
import { zh, en, ja, es, fr, de, ru, pt } from './editor/locales.js';

export const name = 'dsh-governance-client';
export const inject = ['slots', 'connection', 'locale', 'sessions'];

const h = React.createElement;
const GOV_MAIN_PANEL_ID = 'dsh-governance';
const VISIBILITY_URL = 'http://127.0.0.1:18795/sidebar-visibility';

function GovIcon() {
  return h('svg', { className: 'gov-sidebarIcon', width: 16, height: 16, viewBox: '0 0 16 16',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h('circle', { cx: 4, cy: 4, r: 2 }),
    h('circle', { cx: 12, cy: 4, r: 2 }),
    h('circle', { cx: 8, cy: 12, r: 2 }),
    h('path', { d: 'M5.8 5l4.4 5M6.2 4.4l4.4-0M10.2 4.4l-1 2.6' }),
  );
}

function GovPage({ renderPanel, renderSlot, SessionProvider }) {
  return h('div', { className: 'gov-page' }, renderPanel({ renderSlot, SessionProvider }));
}

// 注册侧边栏入口 + 主面板，sidebarVisible 控制侧边栏入口是否显示。
// main 槽声明一个 session 域子槽 dsh-governance.chat，供编辑器右侧嵌入 dsh 聊天（renderSlot + SessionProvider）。
function installGovPage(ctx, { renderPanel, sidebarVisible = false }) {
  let visible = sidebarVisible;
  let updateSidebar = null;
  const controller = {
    setSidebarVisible(value) {
      if (typeof value !== 'boolean') return;
      visible = value;
      updateSidebar?.();
    },
  };
  if (typeof ctx.inject !== 'function') return controller;
  ctx.inject(['layout'], (pageCtx) =>
    pageCtx.slots.inject('main', () => {
      const unregisterPage = pageCtx.slots.register({
        name: 'main', key: GOV_MAIN_PANEL_ID,
        locale: 'governance',
        children: { 'dsh-governance.chat': { kind: 'single', scope: 'session' } },
        inject: () => ({ renderPanel }),
      }, GovPage);
      let stopSidebar = null;
      const update = () => {
        if (visible === (stopSidebar !== null)) return;
        if (!visible) {
          const stop = stopSidebar;
          stopSidebar = null;
          stop?.();
          return;
        }
        stopSidebar = pageCtx.slots.inject('sidebar.panellist', () =>
          pageCtx.slots.register({
            name: 'sidebar.panellist', id: GOV_MAIN_PANEL_ID, order: 11,
            label: () => t('plugin.name'),
          }, GovIcon));
      };
      updateSidebar = update;
      update();
      return () => {
        updateSidebar = null;
        stopSidebar?.();
        unregisterPage();
      };
    }));
  return controller;
}

export function apply(ctx) {
  // 注册编辑器 UI 文案（8 语言）+ 把 t 注入给编辑器组件（setT 桥接）。
  if (ctx.locale) {
    ctx.locale.register('governance', { zh, en, ja, es, fr, de, ru, pt });
    setT(ctx.locale.bind('governance'));
  }

  // uiWorkspace.openSession 跳转到 dsh 正常会话窗口（双击 agent → 列 session → 点 session 跳转）。
  let uiWorkspace = null;
  if (typeof ctx.inject === 'function') {
    ctx.inject(['uiWorkspace'], (c) => { uiWorkspace = c?.uiWorkspace ?? null; });
  }
  const openSession = (sessionId) => { uiWorkspace?.openSession?.(sessionId); };
  const sessionService = ctx.sessions;
  // renderPanel 接收 chat 插槽接线（renderSlot + SessionProvider），转发给 GovernanceFlow。
  const renderPanel = (chatProps) => h(GovernanceFlow, { openSession, sessionService, ...chatProps });
  const pluginPage = installGovPage(ctx, { renderPanel });

  // 编辑器右侧聊天：槽声明在 installGovPage 的 main 注册 children 里（scope:session），
  // 这里等声明就绪后把嵌入式聊天面板组件注册进去。
  ctx.slots.inject('dsh-governance.chat', () =>
    ctx.slots.register({ name: 'dsh-governance.chat' }, EditorChatPanel));

  // host 拓扑变化事件 → window 事件 → GovernanceFlow 刷新（事件推送，替代轮询）。
  ctx.on('dsh-governance:topology-changed', () => {
    window.dispatchEvent(new CustomEvent('dsh-governance:topology-changed'));
  });

  // 设置页入口（settings.section）：画布 + 侧边栏显示/隐藏开关。
  ctx.slots.inject('settings.section', () => {
    const unregister = ctx.slots.register({
      name: 'settings.section',
      id: 'dsh-governance',
      order: 22,
      label: () => '治理拓扑',
      inject: () => ({}),
    }, SidebarVisibilitySection);
    return () => unregister();
  });

  // 启动时读 host 的侧边栏可见性，控制侧边栏入口。
  let disposed = false;
  (async () => {
    try {
      const resp = await fetch(VISIBILITY_URL);
      const data = await resp.json();
      if (!disposed) pluginPage.setSidebarVisible(!!data.visible);
    } catch {
      // 读失败保持默认（隐藏）。
    }
  })();
  ctx.effect(() => () => { disposed = true; }, 'dsh-governance-client: visibility');

  function SidebarVisibilitySection() {
    const [visible, setVisible] = React.useState(false);
    React.useEffect(() => {
      fetch(VISIBILITY_URL).then((r) => r.json()).then((d) => setVisible(!!d.visible)).catch(() => {});
    }, []);
    const toggle = async () => {
      const next = !visible;
      setVisible(next);
      pluginPage.setSidebarVisible(next);
      try {
        await fetch(VISIBILITY_URL, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ visible: next }),
        });
      } catch {
        // 保存失败仍保持本地状态。
      }
    };
    return h('section', { className: 'gov-section', 'aria-label': t('plugin.name') },
      h('div', { className: 'gov-head' },
        h('h2', { className: 'gov-title' }, t('plugin.name')),
        h('label', { className: 'gov-toggle' },
          h('input', { type: 'checkbox', checked: visible, onChange: toggle }),
          h('span', { className: 'gov-toggle__text' }, visible ? t('plugin.sidebarShow') : t('plugin.sidebarHide')),
        ),
      ),
      h('div', { style: { height: 480 } }, h(GovernanceFlow)),
    );
  }
}
