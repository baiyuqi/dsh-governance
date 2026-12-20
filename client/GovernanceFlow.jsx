// 治理拓扑画布：从 store（coremodel 缩减版 + nodes/edges）读数据，用 React Flow + ELK 画
// agent / capability / skill 节点 + 委派边 / 授权边 / skill 边。zinc 暗色主题。
import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ReactFlow, Background, Controls, MarkerType, Handle, Position } from '@xyflow/react';
import flowCss from '@xyflow/react/dist/style.css';
import ELK from 'elkjs/lib/elk.bundled.js';
import { useDgStore } from './store';
import { DgEditor } from './editor/DgEditor.jsx';
import editorCss from './editor/editor.css';
import { t } from './editor/i18n.js';
import { OmPanel } from './om/OmPanel.jsx';

const elk = new ELK();
const h = React.createElement;
const AGENT_SESSIONS_URL = (id) => `http://127.0.0.1:18795/agents/${encodeURIComponent(id)}/sessions`;

const govCss = `
.gov-flow {
  position: relative;
  width: 100%;
  height: 100%;
  --gov-agent: oklch(55% 0.09 230);
  --gov-cap: oklch(60% 0.07 85.875);
  --gov-skill: oklch(60% 0.12 160);
}
.gov-flow .react-flow { background: var(--bg); }
.gov-flow .react-flow__background { color: var(--border); }
.gov-flow .react-flow__controls {
  background: var(--panel-strong); border: 1px solid var(--border); box-shadow: none; border-radius: var(--radius-md); overflow: hidden;
}
.gov-flow .react-flow__controls button {
  background: var(--panel); color: var(--text); border-bottom: 1px solid var(--border);
}
.gov-flow .react-flow__controls button:hover { background: var(--bg-hover); }
.gov-flow .react-flow__minimap { background: var(--panel); border: 1px solid var(--border); }
.gov-node {
  position: relative; min-width: 140px; max-width: 240px;
  padding: 7px 12px; border-radius: var(--radius-md);
  border: 1px solid var(--border); background: var(--panel-strong); color: var(--text);
  font-size: 14px; box-shadow: var(--shadow-md);
}
.gov-node--agent { border-color: var(--gov-agent); }
.gov-node--cap { border-color: var(--gov-cap); }
.gov-node--skill { border-color: var(--gov-skill); }
.gov-node__head { display: flex; align-items: center; gap: 7px; }
.gov-node__dot { width: 8px; height: 8px; border-radius: 50%; flex: none; box-shadow: 0 0 0 3px rgba(0,0,0,.06); }
.gov-node--agent .gov-node__dot { background: var(--gov-agent); }
.gov-node--cap .gov-node__dot { background: var(--gov-cap); }
.gov-node--skill .gov-node__dot { background: var(--gov-skill); }
.gov-node__title { font-weight: 500; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gov-node__sub { font-size: 12px; color: var(--muted); margin-top: 3px; padding-left: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gov-flow .react-flow__handle { width: 7px; height: 7px; border-radius: 50%; border: none; background: var(--muted); }
.gov-flow .react-flow__edge-path { stroke: var(--muted); stroke-width: 1.4; }
.gov-flow .react-flow__edge.gov-edge--allow .react-flow__edge-path { stroke: var(--border-strong); stroke-dasharray: 5 4; }
.gov-flow .react-flow__edge.gov-edge--skill .react-flow__edge-path { stroke: var(--gov-skill); stroke-dasharray: 5 4; }
.gov-flow .react-flow__arrowhead path, .gov-flow .react-flow__arrowhead polyline { stroke: var(--muted); fill: var(--muted); }
.gov-page { width: 100%; height: 100%; }
.gov-commit {
  position: absolute; top: 12px; left: 12px; z-index: 6;
  display: flex; align-items: center; gap: 8px;
}
.gov-commit__btn {
  padding: 5px 12px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--panel); color: var(--text); font-size: 14px; cursor: pointer;
}
.gov-commit__btn:hover:not(:disabled) { background: var(--bg-hover); border-color: var(--border-strong); }
.gov-commit__btn:disabled { opacity: .5; cursor: default; }
.gov-commit__msg { font-size: 14px; color: var(--muted); }
.gov-right {
  position: absolute; top: 12px; right: 12px; bottom: 12px; width: 280px;
  display: flex; flex-direction: column; gap: 8px; z-index: 5;
}
.gov-right__upper { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.gov-right__lower {
  flex: 1; min-height: 0; display: flex; flex-direction: column;
  background: var(--panel-strong); border: 1px solid var(--border); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-md); overflow: hidden;
}
.gov-sessions {
  flex: 1; min-height: 0;
  display: flex; flex-direction: column;
  background: var(--panel-strong); border: 1px solid var(--border); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-md); overflow: hidden;
}
.gov-sessions__head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 12px; border-bottom: 1px solid var(--border);
}
.gov-sessions__title { font-size: 14px; font-weight: 600; color: var(--text-strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gov-sessions__close {
  flex: none; width: 22px; height: 22px; border: none; border-radius: var(--radius-sm);
  background: var(--bg-hover); color: var(--muted); font-size: 14px; line-height: 1; cursor: pointer;
}
.gov-sessions__close:hover { background: var(--border); color: var(--text); }
.gov-sessions__msg { padding: 14px 12px; font-size: 14px; color: var(--muted); }
.gov-sessions__msg--err { color: var(--danger); }
.gov-sessions__list { flex: 1; overflow-y: auto; padding: 6px; }
.gov-session {
  display: block; width: 100%; text-align: left; padding: 8px 10px; margin-bottom: 4px;
  border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--panel); cursor: pointer;
}
.gov-session:hover { border-color: var(--border-strong); background: var(--bg-hover); }
.gov-session__title { display: block; font-size: 14px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gov-session__time { display: block; font-size: 12px; color: var(--muted); margin-top: 3px; }
`;

function AgentNode({ data }) {
  return h('div', { className: 'gov-node gov-node--agent', title: data.model ?? '' },
    h(Handle, { type: 'target', position: Position.Left, id: 'in-left' }),
    h(Handle, { type: 'source', position: Position.Right, id: 'out-right' }),
    h('div', { className: 'gov-node__head' },
      h('span', { className: 'gov-node__dot' }),
      h('span', { className: 'gov-node__title' }, data.label)),
    h('div', { className: 'gov-node__sub' }, data.model ?? ''),
  );
}

function CapabilityNode({ data }) {
  return h('div', { className: 'gov-node gov-node--cap', title: data.label },
    h(Handle, { type: 'target', position: Position.Left, id: 'in-left' }),
    h(Handle, { type: 'source', position: Position.Right, id: 'out-right' }),
    h('div', { className: 'gov-node__head' },
      h('span', { className: 'gov-node__dot' }),
      h('span', { className: 'gov-node__title' }, data.label)),
    h('div', { className: 'gov-node__sub' }, 'mcp'),
  );
}

function SkillNode({ data }) {
  return h('div', { className: 'gov-node gov-node--skill', title: data.label },
    h(Handle, { type: 'target', position: Position.Left, id: 'in-left' }),
    h(Handle, { type: 'source', position: Position.Right, id: 'out-right' }),
    h('div', { className: 'gov-node__head' },
      h('span', { className: 'gov-node__dot' }),
      h('span', { className: 'gov-node__title' }, data.label)),
    h('div', { className: 'gov-node__sub' }, 'skill'),
  );
}

const nodeTypes = { agent: AgentNode, capability: CapabilityNode, skill: SkillNode };

async function layout(nodes, edges) {
  const elkNodes = nodes.map((n) => ({ id: n.id, width: 180, height: 56 }));
  const elkEdges = edges.map((e) => ({ id: e.id, sources: [e.source], targets: [e.target] }));
  const graph = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.spacing.nodeNode': '56',
      'elk.layered.spacing.nodeNodeBetweenLayers': '140',
    },
    children: elkNodes,
    edges: elkEdges,
  };
  const result = await elk.layout(graph);
  const positioned = nodes.map((n) => {
    const p = result.children?.find((c) => c.id === n.id);
    return { ...n, position: { x: p?.x ?? 0, y: p?.y ?? 0 } };
  });
  return { nodes: positioned, edges };
}

export function GovernanceFlow({ openSession, sessionService, renderSlot, SessionProvider }) {
  const nodes = useDgStore((s) => s.nodes);
  const edges = useDgStore((s) => s.edges);
  const error = useDgStore((s) => s.error);
  const load = useDgStore((s) => s.load);
  const saveAs = useDgStore((s) => s.saveAs);
  const loadFile = useDgStore((s) => s.loadFile);
  const newFile = useDgStore((s) => s.newFile);
  const fileInputRef = useRef(null);

  const [laidNodes, setLaidNodes] = useState([]);
  const [selectedAgent, setSelectedAgent] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState(null);
  const [editing, setEditing] = useState(false);

  // 注入 React Flow 自带样式 + 本画布样式。
  useEffect(() => {
    for (const [id, css] of [['dsh-gov-flow', flowCss], ['dsh-gov-theme', govCss], ['dsh-gov-editor', editorCss]]) {
      if (document.getElementById(id)) continue;
      const style = document.createElement('style');
      style.id = id;
      style.textContent = css;
      document.head.appendChild(style);
    }
  }, []);

  // layout：store 的 nodes/edges 变化时重新 ELK 布局，得到带 position 的画布节点。
  useEffect(() => {
    let cancelled = false;
    layout(nodes, edges).then(({ nodes: ns }) => {
      if (!cancelled) setLaidNodes(ns);
    });
    return () => { cancelled = true; };
  }, [nodes, edges]);

  // 单击 agent 节点 → 拉该 agent 的所有 session，右侧面板列出。
  const openSessions = useCallback(async (agentId) => {
    setSelectedAgent(agentId);
    setSessions([]);
    setSessionsLoading(true);
    setSessionsError(null);
    try {
      const resp = await fetch(AGENT_SESSIONS_URL(agentId));
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      setSessions(data.sessions ?? []);
    } catch (e) {
      setSessionsError(String(e?.message ?? e));
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  const onNodeClick = useCallback((_event, node) => {
    if (node.type !== 'agent') return;
    const agentId = node.id.replace(/^agent:/, '');
    openSessions(agentId);
  }, [openSessions]);

  const doSaveAs = useCallback(async () => {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: 'opc-state.json',
        types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
      });
      const name = handle.name;
      await saveAs(name);
      window.alert(t('flow.savedAs', { name }));
    } catch (e) {
      if (e?.name === 'AbortError') return;
      window.alert(t('flow.saveAsFailed', { msg: String(e?.message ?? e) }));
    }
  }, [saveAs]);

  const doNew = useCallback(async () => {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: 'new-org.json',
        types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
      });
      const name = handle.name;
      await newFile(name);
      window.alert(t('flow.created', { name }));
    } catch (e) {
      if (e?.name === 'AbortError') return;
      window.alert(t('flow.createFailed', { msg: String(e?.message ?? e) }));
    }
  }, [newFile]);

  const handleLoadFile = useCallback(async (file) => {
    if (!file) return;
    try {
      await loadFile(file.name);
      window.alert(t('flow.loaded', { name: file.name }));
    } catch (e) {
      window.alert(t('flow.loadBtnFailed', { msg: String(e?.message ?? e) }));
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [loadFile]);

  useEffect(() => {
    load();
    const onChanged = () => load();
    window.addEventListener('dsh-governance:topology-changed', onChanged);
    // 轮询兜底：dsh 里 host 自定义 ctx.emit 不自动推到 client，事件可能不通。
    // 编辑器打开（editing）时停轮询——编辑器自己维护状态，轮询会触发整个重渲染、带动编辑器+chat 一起闪。
    const timer = editing ? null : setInterval(load, 2000);
    return () => {
      window.removeEventListener('dsh-governance:topology-changed', onChanged);
      if (timer) clearInterval(timer);
    };
  }, [load, editing]);

  if (error) {
    return h('div', { className: 'gov-flow gov-flow--error', style: { padding: 16, color: '#f87171' } },
      t('flow.loadFailed', { msg: error }));
  }

  return h('div', { className: 'gov-flow' },
    h(ReactFlow, {
      nodes: laidNodes, edges, nodeTypes, fitView: true,
      onNodeClick,
      defaultEdgeOptions: { markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12 } },
    },
      h(Background, { variant: 'dots', gap: 20, size: 1 }),
      h(Controls),
    ),
    h('div', { className: 'gov-commit' },
      h('button', { className: 'gov-commit__btn', onClick: () => void doNew() }, t('flow.new')),
      h('button', { className: 'gov-commit__btn', onClick: () => setEditing(true) }, t('flow.edit')),
      h('button', { className: 'gov-commit__btn', onClick: () => void doSaveAs() }, t('flow.saveAs')),
      h('button', { className: 'gov-commit__btn', onClick: () => fileInputRef.current?.click() }, t('flow.load')),
      h('input', {
        ref: fileInputRef,
        type: 'file',
        accept: '.json,application/json',
        style: { display: 'none' },
        onChange: (e) => void handleLoadFile(e.target.files?.[0]),
      }),
    ),
    h('div', { className: 'gov-right' },
      h('div', { className: 'gov-right__upper' },
        selectedAgent && h('div', { className: 'gov-sessions' },
          h('div', { className: 'gov-sessions__head' },
            h('span', { className: 'gov-sessions__title' }, t('flow.sessionsOf', { agent: selectedAgent })),
            h('button', { className: 'gov-sessions__close', onClick: () => setSelectedAgent(null) }, '×'),
          ),
          sessionsLoading && h('div', { className: 'gov-sessions__msg' }, t('flow.loading')),
          sessionsError && h('div', { className: 'gov-sessions__msg gov-sessions__msg--err' }, sessionsError),
          !sessionsLoading && !sessionsError && sessions.length === 0 && h('div', { className: 'gov-sessions__msg' }, t('flow.noSessions')),
          h('div', { className: 'gov-sessions__list' },
            sessions.map((s) => h('button', {
              key: s.id,
              className: 'gov-session',
              onClick: () => openSession?.(s.id),
            },
              h('span', { className: 'gov-session__title' }, s.title ?? s.id),
              h('span', { className: 'gov-session__time' }, s.createdAt ? new Date(s.createdAt).toLocaleString() : ''),
            )),
          ),
        ),
      ),
      h('div', { className: 'gov-right__lower' }, h(OmPanel)),
    ),
    editing && h(DgEditor, { onClose: () => setEditing(false), sessionService, renderSlot, SessionProvider }),
  );
}
