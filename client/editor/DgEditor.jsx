// dg 编辑器壳：工具栏（undo/redo/布局/加节点/提交）+ 左侧属性面板 + 右侧画布。
import { useEffect, useRef, useState } from 'react';
import { FlowCanvas } from './FlowCanvas.jsx';
import { PropertyPanel } from './panels.jsx';
import { PropertyDialog } from './PropertyDialog.jsx';
import { useEditorStore } from './store.js';
import { startEditorMcpSync } from './mcp.js';

const LAYER_ITEMS = [
  { layer: 'agent', label: 'Agent' },
  { layer: 'capability', label: 'Capability' },
  { layer: 'skill', label: 'Skill' },
  { layer: 'cron', label: 'Cron' },
  { layer: 'delegation', label: '委派' },
];

const ADD_ITEMS = [
  { type: 'agent', icon: '🤖', label: 'Agent' },
  { type: 'capability', icon: '🔌', label: 'Capability' },
  { type: 'skill', icon: '🧩', label: 'Skill' },
  { type: 'cron', icon: '⏰', label: 'Cron' },
];

export function DgEditor({ onClose }) {
  const canvasRef = useRef(null);
  const [selectedId, setSelectedId] = useState(null);
  const [editingNode, setEditingNode] = useState(null);
  const [layoutAlgo, setLayoutAlgo] = useState('layered-right');
  const [committing, setCommitting] = useState(false);
  const [commitMsg, setCommitMsg] = useState(null);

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

  const selected = nodes.find((n) => n.id === selectedId) ?? null;

  const doCommit = async () => {
    setCommitting(true);
    setCommitMsg(null);
    try {
      await commitModel();
      setCommitMsg('已提交并恢复');
    } catch (e) {
      setCommitMsg(`提交失败：${e?.message ?? e}`);
    } finally {
      setCommitting(false);
    }
  };

  return (
    <>
      <div className="cme-backdrop" onClick={onClose} />
      <div className="cme-dialog cme-dialog--main">
        <div className="cme-modal-head">
          <h3 className="cme-modal-title">组织编辑器</h3>
          <button className="cme-modal-close" onClick={onClose} aria-label="关闭">✕</button>
        </div>

        <div className="cme-editor">
          <div className="cme-editor__side">
            <div className="cme-panel">
              <div className="cme-panel__title">添加节点</div>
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
              <div className="cme-panel__title">图层</div>
              <div className="cme-panel__rows">
                {LAYER_ITEMS.map((it) => {
                  const on = layers[it.layer];
                  const locked = it.layer === 'agent';
                  return (
                    <button
                      key={it.layer}
                      className={`cme-layer${on ? '' : ' is-off'}`}
                      disabled={locked}
                      onClick={() => toggleLayer(it.layer)}
                      title={locked ? 'agent 恒显' : undefined}
                    >
                      <span className={`cme-layer__dot cme-layer__dot--${it.layer}`} />
                      <span className="cme-layer__name">{it.label}</span>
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
              <div className="cme-state"><span className="cme-spinner" /><span className="cme-muted">加载中…</span></div>
            ) : error ? (
              <div className="cme-err">{error}</div>
            ) : (
              <>
                <div className="cme-canvasbar">
                  <button className="cme-toolbtn" onClick={undo} title="撤销">↩</button>
                  <button className="cme-toolbtn" onClick={redo} title="重做">↪</button>
                  <button className="cme-toolbtn" onClick={() => autoLayout(layoutAlgo)} title="自动布局">▦</button>
                  <select className="cme-layout-select" value={layoutAlgo} onChange={(e) => { const v = e.target.value; setLayoutAlgo(v); autoLayout(v); }}>
                    <option value="layered-right">横向层次</option>
                    <option value="layered-down">纵向层次</option>
                    <option value="force">力导向</option>
                    <option value="radial">径向</option>
                  </select>
                  <div style={{ flex: 1 }} />
                  {commitMsg && <span className="cme-small cme-muted">{commitMsg}</span>}
                  <button className="cme-btn-primary" onClick={doCommit} disabled={committing}>
                    {committing ? '提交中…' : '提交'}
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
        </div>

        {editingNode && <PropertyDialog node={editingNode} onClose={() => setEditingNode(null)} />}
      </div>
    </>
  );
}
