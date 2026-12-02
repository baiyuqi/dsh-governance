// OM 部署向导（弹出）：提交按钮触发，取到组织用到的所有 om，走三步。
// ① 部署（进池）→ ② 授权 → ③ 部署（commitmodel）。
// r5：前两步在 dsh 之外（注册进 storage.mcps + SDK auth 换 token）；第三步调现有 commitmodel。
import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';

const h = React.createElement;
const OM_DEPLOY_URL = 'http://127.0.0.1:18795/om/deploy';
const OM_URL = 'http://127.0.0.1:18795/om';
const OM_AUTHORIZE_URL = 'http://127.0.0.1:18795/om/authorize';

const wizardCss = `
.gov-om-wizard { position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.5); }
.gov-om-wizard__box { width: 460px; max-width: 90vw; background: var(--panel-strong); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow-md); overflow: hidden; }
.gov-om-wizard__head { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px; border-bottom: 1px solid var(--border); }
.gov-om-wizard__title { font-size: 15px; font-weight: 600; color: var(--text-strong); }
.gov-om-wizard__close { width: 24px; height: 24px; border: none; border-radius: var(--radius-sm); background: var(--bg-hover); color: var(--muted); font-size: 15px; line-height: 1; cursor: pointer; }
.gov-om-wizard__body { padding: 16px; }
.gov-om-wizard__step { font-size: 12px; color: var(--muted); margin-bottom: 12px; }
.gov-om-wizard__list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
.gov-om-wizard__row { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--panel); }
.gov-om-wizard__row-name { flex: 1; font-size: 13px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gov-om-wizard__row-state { flex: none; font-size: 12px; color: var(--muted); }
.gov-om-wizard__row-btn { flex: none; padding: 3px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--panel); color: var(--text); font-size: 13px; cursor: pointer; }
.gov-om-wizard__row-btn:hover:not(:disabled) { background: var(--bg-hover); }
.gov-om-wizard__row-btn:disabled { opacity: .5; cursor: default; }
.gov-om-wizard__err { padding: 8px 10px; margin-bottom: 12px; border-radius: var(--radius-sm); background: rgba(248,113,113,.12); color: var(--danger); font-size: 13px; }
.gov-om-wizard__actions { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid var(--border); }
.gov-om-wizard__btn { padding: 6px 14px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--panel); color: var(--text); font-size: 14px; cursor: pointer; }
.gov-om-wizard__btn:hover:not(:disabled) { background: var(--bg-hover); }
.gov-om-wizard__btn--primary { background: var(--alias-button-primary-fill, #111); color: var(--alias-label-primary-foreground, #fff); border-color: transparent; }
.gov-om-wizard__btn--primary:hover:not(:disabled) { opacity: .85; }
.gov-om-wizard__btn:disabled { opacity: .5; cursor: default; }
`;

function injectWizardCss() {
  if (document.getElementById('dsh-gov-om-wizard')) return;
  const style = document.createElement('style');
  style.id = 'dsh-gov-om-wizard';
  style.textContent = wizardCss;
  document.head.appendChild(style);
}

// oms: [{ name, url }] —— 组织用到的 oauth 类型 capability。
// commitModel: 第三步部署时调用（store 的 commitModel）。
export function OmWizard({ oms, commitModel, onClose, onDone }) {
  const [step, setStep] = useState(0); // 0 部署（进池）/ 1 授权 / 2 部署（commitmodel）
  const [states, setStates] = useState({}); // name -> { authorized, phase }
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    injectWizardCss();
  }, []);

  const omNames = (oms ?? []).map((o) => o.name);

  // 第①步部署（进池）：由 om 池管理模块（host /om/deploy）完成，前端只触发。
  const register = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      const resp = await fetch(OM_DEPLOY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oms: oms ?? [] }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error ?? `HTTP ${resp.status}`);
      setStep(1);
    } catch (e) {
      setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }, [oms]);

  // 第②步授权：列出 om，逐个触发授权（弹浏览器）。轮询 /om 状态刷新授权结果。
  const loadStates = useCallback(async () => {
    try {
      const resp = await fetch(OM_URL);
      const data = await resp.json();
      const map = {};
      for (const om of data.oms ?? []) {
        map[om.name] = { authorized: om.authorized, phase: om.phase };
      }
      setStates(map);
    } catch {
      // 忽略。
    }
  }, []);

  useEffect(() => {
    if (step !== 1) return;
    loadStates();
    const timer = setInterval(loadStates, 2000);
    return () => clearInterval(timer);
  }, [step, loadStates]);

  const authorize = useCallback(async (name) => {
    setErr(null);
    try {
      const resp = await fetch(OM_AUTHORIZE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await resp.json();
      if (data.authorizationUrl) window.open(data.authorizationUrl, '_blank');
    } catch (e) {
      setErr(String(e?.message ?? e));
    }
  }, []);

  const allAuthorized = omNames.length > 0 && omNames.every((n) => states[n]?.authorized);

  // 第③步部署：调现有 commitmodel 接口。
  const deploy = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      await commitModel();
      onDone?.();
    } catch (e) {
      setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }, [commitModel, onDone]);

  return h('div', { className: 'gov-om-wizard', onClick: (e) => { if (e.target === e.currentTarget) onClose?.(); } },
    h('div', { className: 'gov-om-wizard__box' },
      h('div', { className: 'gov-om-wizard__head' },
        h('span', { className: 'gov-om-wizard__title' }, '部署 OAuth MCP'),
        h('button', { className: 'gov-om-wizard__close', onClick: onClose }, '×'),
      ),
      h('div', { className: 'gov-om-wizard__body' },
        h('div', { className: 'gov-om-wizard__step' }, `第 ${step + 1} 步 / 共 3 步`),

        step === 0 && h('div', {},
          h('div', { className: 'gov-om-wizard__list' },
            (oms ?? []).map((om) => h('div', { key: om.name, className: 'gov-om-wizard__row' },
              h('span', { className: 'gov-om-wizard__row-name', title: om.url ?? '' }, om.name),
            )),
          ),
          h('div', { className: 'gov-om-wizard__step' }, '把这些 OAuth MCP 注册进池（等待授权）。'),
        ),

        step === 1 && h('div', {},
          h('div', { className: 'gov-om-wizard__list' },
            (oms ?? []).map((om) => {
              const st = states[om.name];
              const authed = !!st?.authorized;
              return h('div', { key: om.name, className: 'gov-om-wizard__row' },
                h('span', { className: 'gov-om-wizard__row-name', title: om.url ?? '' }, om.name),
                h('span', { className: 'gov-om-wizard__row-state' }, authed ? '已授权' : '未授权'),
                !authed && h('button', { className: 'gov-om-wizard__row-btn', onClick: () => authorize(om.name) }, '授权'),
              );
            }),
          ),
        ),

        step === 2 && h('div', {},
          h('div', { className: 'gov-om-wizard__step' }, '调用 commitmodel 部署组织。'),
        ),

        err && h('div', { className: 'gov-om-wizard__err' }, err),
      ),
      h('div', { className: 'gov-om-wizard__actions' },
        step === 0 && h('button', { className: 'gov-om-wizard__btn gov-om-wizard__btn--primary', disabled: busy, onClick: register }, busy ? '部署中…' : '部署进池'),
        step === 1 && h('button', { className: 'gov-om-wizard__btn gov-om-wizard__btn--primary', disabled: !allAuthorized, onClick: () => setStep(2) }, '下一步'),
        step === 2 && h('button', { className: 'gov-om-wizard__btn gov-om-wizard__btn--primary', disabled: busy, onClick: deploy }, busy ? '部署中…' : '部署'),
      ),
    ),
  );
}
