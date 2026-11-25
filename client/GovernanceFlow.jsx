// 治理拓扑画布：轮询 host 侧 GET /topology，用 React Flow + ELK 画
// agent / capability 节点 + 委派边 + 授权边。zinc 暗色主题。
import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { ReactFlow, Background, Controls, MarkerType, Handle, Position } from '@xyflow/react';
import flowCss from '@xyflow/react/dist/style.css';
import ELK from 'elkjs/lib/elk.bundled.js';

const elk = new ELK();
const h = React.createElement;
const TOPOLOGY_URL = 'http://127.0.0.1:18795/topology';

const govCss = `
.gov-flow {
  width: 100%;
  height: 100%;
  --gov-agent: #60a5fa;
  --gov-cap: #fbbf24;
}
.gov-flow .react-flow { background: #18181b; }
.gov-flow .react-flow__background { color: #2d2d33; }
.gov-flow .react-flow__controls {
  background: #18181b; border: 1px solid #3f3f46; box-shadow: none; border-radius: 8px; overflow: hidden;
}
.gov-flow .react-flow__controls button {
  background: #27272a; color: #d4d4d8; border-bottom: 1px solid #3f3f46;
}
.gov-flow .react-flow__controls button:hover { background: #3f3f46; }
.gov-flow .react-flow__minimap { background: #18181b; border: 1px solid #3f3f46; }
.gov-node {
  position: relative; min-width: 140px; max-width: 240px;
  padding: 7px 12px; border-radius: 9px;
  border: 1px solid #3f3f46; background: #27272a; color: #e4e4e7;
  font-size: 12px; box-shadow: 0 2px 8px rgba(0,0,0,.45);
}
.gov-node--agent { border-color: var(--gov-agent); }
.gov-node--cap { border-color: var(--gov-cap); }
.gov-node__head { display: flex; align-items: center; gap: 7px; }
.gov-node__dot { width: 8px; height: 8px; border-radius: 50%; flex: none; box-shadow: 0 0 0 3px rgba(255,255,255,.06); }
.gov-node--agent .gov-node__dot { background: var(--gov-agent); }
.gov-node--cap .gov-node__dot { background: var(--gov-cap); }
.gov-node__title { font-weight: 500; color: #f4f4f5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gov-node__sub { font-size: 10px; color: #a1a1aa; margin-top: 3px; padding-left: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gov-flow .react-flow__handle { width: 7px; height: 7px; border-radius: 50%; border: none; background: #71717a; }
.gov-flow .react-flow__edge-path { stroke: #71717a; stroke-width: 1.4; }
.gov-flow .react-flow__edge.gov-edge--allow .react-flow__edge-path { stroke: #52525b; stroke-dasharray: 5 4; }
.gov-flow .react-flow__arrowhead path, .gov-flow .react-flow__arrowhead polyline { stroke: #71717a; fill: #71717a; }
.gov-page { width: 100%; height: 100%; }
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
    h('div', { className: 'gov-node__head' },
      h('span', { className: 'gov-node__dot' }),
      h('span', { className: 'gov-node__title' }, data.label)),
    h('div', { className: 'gov-node__sub' }, 'mcp'),
  );
}

const nodeTypes = { agent: AgentNode, capability: CapabilityNode };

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

export function GovernanceFlow() {
  const [nodes, setNodes] = useState([]);
  const [edges, setEdges] = useState([]);
  const [error, setError] = useState(null);

  // 注入 React Flow 自带样式 + 本画布样式。
  useEffect(() => {
    for (const [id, css] of [['dsh-gov-flow', flowCss], ['dsh-gov-theme', govCss]]) {
      if (document.getElementById(id)) continue;
      const style = document.createElement('style');
      style.id = id;
      style.textContent = css;
      document.head.appendChild(style);
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const resp = await fetch(TOPOLOGY_URL);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const topo = await resp.json();
      const agents = (topo.agents ?? []).map((a) => ({
        id: `agent:${a.id}`, type: 'agent', data: { label: a.id, model: a.model },
      }));
      const caps = (topo.capabilities ?? []).map((c) => ({
        id: `cap:${c.id}`, type: 'capability', data: { label: c.id },
      }));
      const allNodes = [...agents, ...caps];
      const delEdges = (topo.delegation ?? []).map((d, i) => ({
        id: `del:${i}`, source: `agent:${d.from}`, target: `agent:${d.to}`,
      }));
      const allowEdges = (topo.capabilityAllow ?? []).map((a, i) => ({
        id: `allow:${i}`, source: `agent:${a.agent}`, target: `cap:${a.capability}`,
        className: 'gov-edge--allow',
      }));
      const allEdges = [...delEdges, ...allowEdges];
      const { nodes: ns, edges: es } = await layout(allNodes, allEdges);
      setNodes(ns);
      setEdges(es);
      setError(null);
    } catch (e) {
      setError(String(e?.message ?? e));
    }
  }, []);

  useEffect(() => {
    load();
    const onChanged = () => load();
    window.addEventListener('dsh-governance:topology-changed', onChanged);
    // 轮询兜底：dsh 里 host 自定义 ctx.emit 不自动推到 client，事件可能不通。
    const timer = setInterval(load, 2000);
    return () => {
      window.removeEventListener('dsh-governance:topology-changed', onChanged);
      clearInterval(timer);
    };
  }, [load]);

  if (error) {
    return h('div', { className: 'gov-flow gov-flow--error', style: { padding: 16, color: '#f87171' } },
      `加载失败：${error}`);
  }

  return h('div', { className: 'gov-flow' },
    h(ReactFlow, {
      nodes, edges, nodeTypes, fitView: true,
      defaultEdgeOptions: { markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12 } },
    },
      h(Background, { variant: 'dots', gap: 20, size: 1 }),
      h(Controls),
    ),
  );
}
