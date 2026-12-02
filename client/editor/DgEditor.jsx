// dg 编辑器壳：工具栏（undo/redo/布局/加节点/提交）+ 左侧属性面板 + 右侧画布。支持 zh/en + light/dark。
import { useEffect, useRef, useState } from 'react';
import { FlowCanvas } from './FlowCanvas.jsx';
import { PropertyPanel } from './panels.jsx';
import { PropertyDialog } from './PropertyDialog.jsx';
import { useEditorStore } from './store.js';
import { startEditorMcpSync } from './mcp.js';
import { t } from './i18n.js';
import { OmWizard } from '../om/OmWizard.jsx';

const LAYER_ITEMS = [
  { layer: 'agent', label: 'Agent' },
  { layer: 'capability', label: 'Capability' },
  { layer: 'skill', label: 'Skill' },
  { layer: 'cron', label: 'Cron' },
  { layer: 'delegation', label: 'delegation' },
];

const ADD_ITEMS = [
  { type: 'agent', icon: '🤖', label: 'Agent' },
  { type: 'capability', icon: '🔌', label: 'Capability' },
  { type: 'skill', icon: '🧩', label: 'Skill' },
  { type: 'cron', icon: '⏰', label: 'Cron' },
];

export function DgEditor({ onClose, sessionService, renderSlot, SessionProvider }) {
  const canvasRef = useRef(null);
  const [selectedId, setSelectedId] = useState(null);
  const [editingNode, setEditingNode] = useState(null);
  const [layoutAlgo, setLayoutAlgo] = useState('layered-right');
  const [committing, setCommitting] = useState(false);
  const [commitMsg, setCommitMsg] = useState(null);
  const [wizardOms, setWizardOms] = useState(null);
  const [chatRef, setChatRef] = useState(null);
  const [chatOpen, setChatOpen] = useState(true);
  const [chatWidth, setChatWidth] = useState(380);

  const nodes = useEditorStore((s) => s.nodes);
  const loading = useEditorStore((s) => s.loading);
  const error = useEditorStore((s) => s.error);
  const layers = useEditorStore((s) => s.layers);
  const load = useEditorStore((s) => s.load);
  const commitModel = useEditorStore((s) => s.commitModel);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const autoLayout = useEditorStore((s) => s.autoLayout);
  const addNode = useEditorStore((s) => s.addNode);
  const toggleLayer = useEditorStore((s) => s.toggleLayer);

  useEffect(() => { load(); }, [load]);

  // 启动 editor MCP 同步（SSE 收 edit 命令 + store 变化 debounce 回写 mirror）。
  useEffect(() => {
    const stop = startEditorMcpSync();
    return stop;
  }, []);

  // 打开编辑器时创建/复用编辑器助手 session，并 retain 供 SessionProvider 绑 session 域。
  useEffect(() => {
    if (!sessionService) return undefined;
    let disposed = false;
    let ref = null;
    (async () => {
      try {
        // host 端已用固定 id 建好 editor-assistant 会话，这里直接 retain 复用（自动带历史）。
        ref = sessionService.retain('editor-assistant', { source: 'dsh-governance' });
        if (!disposed) setChatRef(ref);
      } catch (e) {
        console.error('[dg] open editor assistant session failed', e);
      }
    })();
    return () => {
      disposed = true;
      if (ref) ref.release();
    };
  }, [sessionService]);

  const selected = nodes.find((n) => n.id === selectedId) ?? null;

  const doCommitNow = async () => {
    setCommitting(true);
    setCommitMsg(null);
    try {
      await commitModel();
      setCommitMsg(t('editor.committed'));
    } catch (e) {
      setCommitMsg(t('editor.commitFailed', { msg: e?.message ?? e }));
    } finally {
      setCommitting(false);
    }
  };

  // 提交：取组织用到的 om（oauth 类型 capability），有则弹向导（进池→授权→commitmodel），无则直接提交。
  const doCommit = () => {
    const oms = nodes
      .filter((n) => n.type === 'capability' && n.data?.transport === 'oauth')
      .map((n) => ({ name: n.data.name, url: n.data.url }));
    if (oms.length > 0) {
      setWizardOms(oms);
    } else {
      doCommitNow();
    }
  };

  // 自动布局后自动 fitView（等 React 把新 position 提交到画布再适配）。
  const doAutoLayout = async (algo) => {
    await autoLayout(algo);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    canvasRef.current?.fitView();
  };

  // 拖动聊天面板与画布之间的分隔条，调整聊天宽度（280~700px）。
  const startChatResize = (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = chatWidth;
    const onMove = (ev) => {
      setChatWidth(Math.max(280, Math.min(700, startWidth - (ev.clientX - startX))));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <>
      <div className="cme-backdrop" onClick={onClose} />
      <div className="cme-dialog cme-dialog--main">
        <div className="cme-modal-head">
          <h3 className="cme-modal-title">{t('editor.title')}</h3>
          <button className="cme-modal-close" onClick={onClose} aria-label={t('editor.close')}>✕</button>
        </div>

        <div className="cme-editor">
          <div className="cme-editor__side">
            <div className="cme-panel">
              <div className="cme-panel__title">{t('editor.addNode')}</div>
              <div className="cme-add">
                {ADD_ITEMS.map((it) => (
                  <button key={it.type} className={`cme-add__item cme-add--${it.type}`} onClick={() => addNode(it.type)}>
                    <span className="cme-add__icon">{it.icon}</span>
                    <span className="cme-add__label">{it.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="cme-panel">
              <div className="cme-panel__title">{t('editor.layers')}</div>
              <div className="cme-panel__rows">
                {LAYER_ITEMS.map((it) => {
                  const on = layers[it.layer];
                  const locked = it.layer === 'agent';
                  const label = it.layer === 'delegation' ? t('editor.delegation') : it.label;
                  return (
                    <button
                      key={it.layer}
                      className={`cme-layer${on ? '' : ' is-off'}`}
                      disabled={locked}
                      onClick={() => toggleLayer(it.layer)}
                      title={locked ? t('editor.agentAlways') : undefined}
                    >
                      <span className={`cme-layer__dot cme-layer__dot--${it.layer}`} />
                      <span className="cme-layer__name">{label}</span>
                      <span className="cme-layer__toggle">{locked ? '🔒' : on ? '👁' : '—'}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <PropertyPanel selected={selected} />
          </div>

          <div className="cme-editor__canvas">
            {loading ? (
              <div className="cme-state"><span className="cme-spinner" /><span className="cme-muted">{t('editor.loading')}</span></div>
            ) : error ? (
              <div className="cme-err">{error}</div>
            ) : (
              <>
                <div className="cme-canvasbar">
                  <button className="cme-toolbtn" onClick={undo} title={t('editor.undo')}>↩</button>
                  <button className="cme-toolbtn" onClick={redo} title={t('editor.redo')}>↪</button>
                  <button className="cme-toolbtn" onClick={() => doAutoLayout(layoutAlgo)} title={t('editor.autoLayout')}>▦</button>
                  <select className="cme-layout-select" value={layoutAlgo} onChange={(e) => { const v = e.target.value; setLayoutAlgo(v); doAutoLayout(v); }}>
                    <option value="layered-right">{t('editor.layoutH')}</option>
                    <option value="layered-down">{t('editor.layoutV')}</option>
                    <option value="force">{t('editor.layoutForce')}</option>
                    <option value="radial">{t('editor.layoutRadial')}</option>
                  </select>
                  <div style={{ flex: 1 }} />
                  {commitMsg && <span className="cme-small cme-muted">{commitMsg}</span>}
                  <button className="cme-btn-primary" onClick={doCommit} disabled={committing}>
                    {committing ? t('editor.committing') : t('editor.commit')}
                  </button>
                </div>
                <FlowCanvas
                  ref={canvasRef}
                  onSelectionChange={({ nodes: sel }) => setSelectedId(sel.length === 1 ? sel[0].id : null)}
                  onNodeDoubleClick={(node) => setEditingNode(node)}
                />
              </>
            )}
          </div>

          <div className={`cme-chat-resizer${chatOpen ? '' : ' is-hidden'}`} onMouseDown={startChatResize} />
          <div className="cme-editor__chat" style={{ width: chatOpen ? chatWidth : 0 }}>
            <div className="cme-chat-head">
              <span className="cme-chat-title">{t('editor.assistant')}</span>
              <button className="cme-chat-collapse" onClick={() => setChatOpen(false)} title={t('editor.collapseChat')} aria-label={t('editor.collapseChat')}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.5 3h-11A2.5 2.5 0 0 0 4 5.5v13A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-13A2.5 2.5 0 0 0 17.5 3Zm-1.5 1.5v15H7a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1h9Z"/></svg>
              </button>
            </div>
            <div className="cme-chat-body">
              {chatRef && SessionProvider && renderSlot ? (
                <SessionProvider session={chatRef}>
                  {renderSlot('dsh-governance.chat', {})}
                </SessionProvider>
              ) : (
                <div className="cme-state"><span className="cme-muted">{t('editor.loadingChat')}</span></div>
              )}
            </div>
          </div>
          <button className={`cme-chat-expand${chatOpen ? ' is-hidden' : ''}`} onClick={() => setChatOpen(true)} title={t('editor.expandChat')} aria-label={t('editor.expandChat')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.5 3h-11A2.5 2.5 0 0 0 4 5.5v13A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-13A2.5 2.5 0 0 0 17.5 3Zm-1.5 1.5v15H7a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1h9Z"/></svg>
          </button>
        </div>

        {editingNode && <PropertyDialog node={editingNode} onClose={() => setEditingNode(null)} />}
        {wizardOms && <OmWizard oms={wizardOms} commitModel={commitModel} onClose={() => setWizardOms(null)} onDone={() => { setWizardOms(null); setCommitMsg(t('editor.committed')); }} />}
      </div>
    </>
  );
}
