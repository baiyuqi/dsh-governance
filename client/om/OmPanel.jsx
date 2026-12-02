// OM（OAuth MCP）维护面板：状态 + 重授权 + 清空 + 点击展示 token 详情。
// 接入（三步向导：注册→授权→部署）在编辑器里做（提交按钮触发），不在这里。
import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';

const h = React.createElement;
const OM_URL = 'http://127.0.0.1:18795/om';
const OM_AUTHORIZE_URL = 'http://127.0.0.1:18795/om/authorize';
const OM_CLEAR_URL = 'http://127.0.0.1:18795/om/clear';
const OM_DETAIL_URL = 'http://127.0.0.1:18795/om/detail';

const omCss = `
.gov-om { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.gov-om__head { display: flex; align-items: center; justify-content: space-between; padding: 9px 12px; border-bottom: 1px solid var(--border); }
.gov-om__title { font-size: 13px; font-weight: 600; color: var(--text-strong); }
.gov-om__list { flex: 1; overflow-y: auto; padding: 6px; }
.gov-om__msg { padding: 12px; font-size: 13px; color: var(--muted); }
.gov-om-item { display: flex; align-items: center; gap: 8px; padding: 8px 10px; margin-bottom: 4px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--panel); }
.gov-om-item__dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.gov-om-item__dot--ok { background: oklch(70% 0.14 160); }
.gov-om-item__dot--expiring { background: oklch(80% 0.14 85); }
.gov-om-item__dot--no { background: var(--danger); }
.gov-om-item__name { flex: 1; font-size: 13px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.gov-om-item__name:hover { text-decoration: underline; }
.gov-om-item__phase { flex: none; font-size: 12px; color: var(--muted); }
.gov-om-item__btn { flex: none; padding: 3px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--panel); color: var(--text); font-size: 13px; cursor: pointer; }
.gov-om-item__btn:hover { background: var(--bg-hover); border-color: var(--border-strong); }
.gov-om-detail { margin: -2px 0 4px; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); font-size: 12px; color: var(--muted); word-break: break-all; }
.gov-om-detail__row { margin-bottom: 4px; }
.gov-om-detail__k { color: var(--text); font-weight: 600; }
`;

function injectOmCss() {
  if (document.getElementById('dsh-gov-om')) return;
  const style = document.createElement('style');
  style.id = 'dsh-gov-om';
  style.textContent = omCss;
  document.head.appendChild(style);
}

// 维护面板：当前组织 OAuth MCP 的状态 + 重授权 + 清空 + 点击展示 token 详情。
export function OmPanel() {
  const [oms, setOms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(null);
  const [detail, setDetail] = useState(null);

  const load = useCallback(async () => {
    try {
      const resp = await fetch(OM_URL);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      setOms(data.oms ?? []);
    } catch {
      // 读失败保持空列表。
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    injectOmCss();
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);

  const authorize = useCallback(async (name) => {
    try {
      const resp = await fetch(OM_AUTHORIZE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await resp.json();
      if (data.authorizationUrl) window.open(data.authorizationUrl, '_blank');
    } catch {
      // 忽略，用户可重试。
    }
  }, []);

  const clearAuth = useCallback(async (name) => {
    try {
      await fetch(OM_CLEAR_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      load();
    } catch {
      // 忽略。
    }
  }, [load]);

  // 点击名称展开/收起 token 详情。
  const toggleDetail = useCallback(async (name) => {
    if (expanded === name) {
      setExpanded(null);
      setDetail(null);
      return;
    }
    setExpanded(name);
    setDetail(null);
    try {
      const resp = await fetch(`${OM_DETAIL_URL}/${encodeURIComponent(name)}`);
      const data = await resp.json();
      if (resp.ok) setDetail(data);
    } catch {
      // 忽略。
    }
  }, [expanded]);

  return h('div', { className: 'gov-om' },
    h('div', { className: 'gov-om__head' },
      h('span', { className: 'gov-om__title' }, 'OAuth MCP 授权'),
    ),
    loading && h('div', { className: 'gov-om__msg' }, '加载中…'),
    !loading && oms.length === 0 && h('div', { className: 'gov-om__msg' }, '无 OAuth MCP'),
    h('div', { className: 'gov-om__list' },
      oms.map((om) => {
        const dotCls = om.phase === 'valid' ? 'gov-om-item__dot--ok' : om.phase === 'expiring' ? 'gov-om-item__dot--expiring' : 'gov-om-item__dot--no';
        const label = om.phase === 'valid' ? '有效' : om.phase === 'expiring' ? '临期' : '失效';
        const needAuth = om.phase === 'expired' || om.phase === 'unauthorized';
        const isOpen = expanded === om.name;
        return h('div', { key: om.name },
          h('div', { className: 'gov-om-item' },
            h('span', { className: `gov-om-item__dot ${dotCls}` }),
            h('span', { className: 'gov-om-item__name', title: om.url ?? '', onClick: () => toggleDetail(om.name) }, om.name),
            h('span', { className: 'gov-om-item__phase' }, label),
            needAuth && h('button', { className: 'gov-om-item__btn', onClick: () => authorize(om.name) }, '授权'),
            h('button', { className: 'gov-om-item__btn', onClick: () => clearAuth(om.name) }, '清空'),
          ),
          isOpen && detail && h('div', { className: 'gov-om-detail' },
            h('div', { className: 'gov-om-detail__row' }, h('span', { className: 'gov-om-detail__k' }, 'Access Token: '), detail.accessToken ?? '—'),
            h('div', { className: 'gov-om-detail__row' }, h('span', { className: 'gov-om-detail__k' }, 'Refresh Token: '), detail.refreshToken ?? '—'),
            h('div', { className: 'gov-om-detail__row' }, h('span', { className: 'gov-om-detail__k' }, 'Expires In: '), detail.expiresIn != null ? `${detail.expiresIn}s` : '—'),
            h('div', { className: 'gov-om-detail__row' }, h('span', { className: 'gov-om-detail__k' }, 'Updated At: '), detail.updatedAt ? new Date(detail.updatedAt).toLocaleString() : '—'),
            h('div', { className: 'gov-om-detail__row' }, h('span', { className: 'gov-om-detail__k' }, 'Token Type: '), detail.tokenType ?? '—'),
            h('div', { className: 'gov-om-detail__row' }, h('span', { className: 'gov-om-detail__k' }, 'Scope: '), detail.scope ?? '—'),
          ),
        );
      }),
    ),
  );
}
