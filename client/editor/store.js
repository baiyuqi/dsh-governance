// dg 编辑器 store：以画布 {nodes, edges} 为 React Flow 的 source of truth，
// 权威 state 由 flowToCoremodel 派生；提交时 flowToCoremodel 生成完整 state 走 commitmodel。
import { create } from 'zustand';
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  MarkerType,
} from '@xyflow/react';
import {
  coremodelToFlow,
  flowToCoremodel,
  edgeTypeFor,
  edgeLayerVisible,
  defaultLayers,
  visibleNodes,
  visibleEdges,
  capabilityNodeId,
  skillNodeId,
  cronNodeId,
} from './mapping.js';
import { computeFlowLayout, agentSizeFor } from './layout.js';
import { commit, emptyHistory, redo, snapshot, undo } from './history.js';

const GETMODEL_URL = 'http://127.0.0.1:18795/getmodel';
const COMMITMODEL_URL = 'http://127.0.0.1:18795/commitmodel';
const MIRROR_URL = 'http://127.0.0.1:18795/editor/mirror';

const edgeDefaults = { markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12 } };
const PERSONA_FILES = ['AGENTS.md', 'IDENTITY.md', 'SOUL.md', 'USER.md'];

const uid = (prefix) => `${prefix}-${Math.random().toString(36).slice(2, 8)}`;

function placeNode(nodes, n) {
  const maxX = nodes.reduce((m, x) => Math.max(m, x.position.x + (typeof x.width === 'number' ? x.width : 180)), 0);
  return { ...n, position: { x: maxX + 40, y: 60 } };
}

// 按 cron 子节点数同步 agent 尺寸（有 cron 撑高为 cluster，无 cron 恢复紧凑）。
function syncContainerSizes(nodes) {
  const cronCount = new Map();
  for (const n of nodes) {
    if (n.type === 'cron' && n.parentId) cronCount.set(n.parentId, (cronCount.get(n.parentId) ?? 0) + 1);
  }
  return nodes.map((n) => {
    if (n.type !== 'agent') return n;
    const count = cronCount.get(n.id) ?? 0;
    if (count === 0) {
      if (n.width === undefined && n.height === undefined && n.style === undefined) return n;
      const { width, height, style, ...rest } = n;
      return rest;
    }
    const size = agentSizeFor(count);
    return { ...n, width: size.width, height: size.height, style: { width: size.width, height: size.height } };
  });
}

export const useEditorStore = create((set, get) => ({
  coremodel: null,
  nodes: [],
  edges: [],
  layers: { ...defaultLayers },
  history: emptyHistory([], []),
  loading: false,
  error: null,
  commitMsg: null,

  async load() {
    set({ loading: true, error: null });
    try {
      const resp = await fetch(GETMODEL_URL);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const state = await resp.json();
      const { nodes, edges } = coremodelToFlow(state);
      const { positions, agentSizes, edgeHandles } = await computeFlowLayout(nodes, edges);
      const routedEdges = edges.map((e) => (edgeHandles[e.id] ? { ...e, ...edgeHandles[e.id] } : e));
      const positioned = nodes.map((n) => ({
        ...n,
        position: positions[n.id] ?? n.position,
        ...(n.type === 'agent' && agentSizes[n.id]
          ? { width: agentSizes[n.id].width, height: agentSizes[n.id].height, style: { width: agentSizes[n.id].width, height: agentSizes[n.id].height } }
          : {}),
      }));
      set({
        coremodel: state,
        nodes: positioned,
        edges: routedEdges,
        history: emptyHistory(positioned, routedEdges),
        loading: false,
      });
      // 回写 editor MCP mirror（一次，初始镜像）。
      fetch(MIRROR_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state),
      }).catch(() => {});
    } catch (e) {
      set({ loading: false, error: String(e?.message ?? e) });
    }
  },

  // 提交：flowToCoremodel 生成完整 state → commitmodel（reset → 存 → construct）。
  // 不重新 load（load 会重跑 ELK 布局导致画布跳变），只回写 coremodel 引用。
  async commitModel() {
    const { nodes, edges, coremodel } = get();
    const cm = flowToCoremodel(nodes, edges, coremodel ?? {});
    const resp = await fetch(COMMITMODEL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cm),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    set({ coremodel: cm });
  },

  onNodesChange(changes) {
    const current = get().nodes;
    const nodes = applyNodeChanges(changes, current);
    const structural = changes.some((c) => c.type === 'remove');
    set((s) => ({
      nodes,
      history: structural ? commit(s.history, snapshot(nodes, s.edges)) : s.history,
    }));
  },

  onEdgesChange(changes) {
    const edges = applyEdgeChanges(changes, get().edges);
    const structural = changes.some((c) => c.type === 'remove');
    set((s) => ({
      edges,
      history: structural ? commit(s.history, snapshot(s.nodes, edges)) : s.history,
    }));
  },

  onConnect(conn) {
    const { nodes, edges, layers } = get();
    const type = edgeTypeFor(conn, nodes);
    if (!type || !edgeLayerVisible(type, layers)) return;
    if (edges.some((e) => e.source === conn.source && e.target === conn.target && e.type === type)) return;
    const next = addEdge({ ...conn, type, ...edgeDefaults }, edges);
    set((s) => ({ edges: next, history: commit(s.history, snapshot(s.nodes, next)) }));
  },

  onNodeDragStop() {
    set((s) => ({ history: commit(s.history, snapshot(s.nodes, s.edges)) }));
  },

  addNode(type, opts) {
    const { nodes, layers } = get();
    if (type === 'capability' && !layers.capability) return null;
    if (type === 'skill' && !layers.skill) return null;
    if (type === 'cron' && !layers.cron) return null;
    const rawId = opts?.id ?? uid(type === 'capability' ? 'mcp' : type);
    const nodeId = type === 'agent' ? `agent:${rawId}`
      : type === 'capability' ? capabilityNodeId(rawId)
      : type === 'skill' ? skillNodeId(rawId)
      : cronNodeId(rawId);
    if (nodes.some((n) => n.id === nodeId)) return null;
    let node;
    if (type === 'agent') {
      node = {
        id: nodeId, type, position: { x: 0, y: 0 },
        data: { id: rawId, name: null, model: 'deepseek-flash', files: PERSONA_FILES.map((name) => ({ name, content: '' })) },
      };
    } else if (type === 'capability') {
      node = {
        id: nodeId, type, position: { x: 0, y: 0 },
        data: { name: rawId, kind: 'mcp', url: null, transport: 'streamable-http', command: null, args: [], env: {}, cwd: null },
      };
    } else if (type === 'skill') {
      node = {
        id: nodeId, type, position: { x: 0, y: 0 },
        data: { id: rawId, name: rawId, content: '', description: '' },
      };
    } else {
      const agentId = opts?.agentId;
      const siblingCount = agentId ? nodes.filter((n) => n.type === 'cron' && n.parentId === agentId).length : 0;
      node = {
        id: nodeId, type,
        position: agentId ? { x: 12, y: 36 + siblingCount * 64 } : { x: 0, y: 0 },
        parentId: agentId ?? undefined,
        extent: agentId ? 'parent' : undefined,
        data: { id: rawId, name: '', cronExpr: '* * * * *', message: '', enabled: true },
      };
    }
    const placed = node.parentId ? node : placeNode(nodes, node);
    const next = syncContainerSizes([...nodes, placed]);
    set((s) => ({ nodes: next, history: commit(s.history, snapshot(next, s.edges)) }));
    return node.id;
  },

  toggleLayer(layer) {
    if (layer === 'agent') return;
    set((s) => ({ layers: { ...s.layers, [layer]: !s.layers[layer] } }));
  },

  setNodePosition(id, x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const { nodes } = get();
    if (!nodes.some((n) => n.id === id)) return;
    const next = nodes.map((n) =>
      n.id === id ? { ...n, position: { x, y } } : n,
    );
    set((s) => ({ nodes: next, history: commit(s.history, snapshot(next, s.edges)) }));
  },

  updateNodeData(id, patch) {
    const next = get().nodes.map((n) =>
      n.id === id ? { ...n, data: { ...n.data, ...patch } } : n,
    );
    set((s) => ({ nodes: next, history: commit(s.history, snapshot(next, s.edges)) }));
  },

  updateEdgeData(id, patch) {
    const next = get().edges.map((e) =>
      e.id === id ? { ...e, data: { ...e.data, ...patch } } : e,
    );
    set((s) => ({ edges: next, history: commit(s.history, snapshot(s.nodes, next)) }));
  },

  removeNodes(ids) {
    const idSet = new Set(ids);
    let changed = true;
    while (changed) {
      changed = false;
      for (const n of get().nodes) {
        if (n.parentId && idSet.has(n.parentId) && !idSet.has(n.id)) {
          idSet.add(n.id);
          changed = true;
        }
      }
    }
    const { nodes, edges } = get();
    const nextNodes = syncContainerSizes(nodes.filter((n) => !idSet.has(n.id)));
    const nextEdges = edges.filter((e) => !idSet.has(e.source) && !idSet.has(e.target));
    set((s) => ({ nodes: nextNodes, edges: nextEdges, history: commit(s.history, snapshot(nextNodes, nextEdges)) }));
  },

  removeEdges(ids) {
    const idSet = new Set(ids);
    const nextEdges = get().edges.filter((e) => !idSet.has(e.id));
    set((s) => ({ edges: nextEdges, history: commit(s.history, snapshot(s.nodes, nextEdges)) }));
  },

  setCronAgent(cronId, agentId) {
    const { nodes } = get();
    let next = nodes.map((n) => {
      if (n.id !== cronId) return n;
      if (!agentId) {
        return { ...n, parentId: undefined, extent: undefined, position: { x: 60, y: 60 } };
      }
      const siblingCount = nodes.filter((m) => m.type === 'cron' && m.parentId === agentId && m.id !== cronId).length;
      return { ...n, parentId: agentId, extent: 'parent', position: { x: 12, y: 36 + siblingCount * 64 } };
    });
    next = syncContainerSizes(next);
    set((s) => ({ nodes: next, history: commit(s.history, snapshot(next, s.edges)) }));
  },

  renameSkill(id, newName) {
    const name = newName.trim();
    const { nodes, edges } = get();
    if (!name) return;
    if (!nodes.some((n) => n.id === id && n.type === 'skill')) return;
    const newId = skillNodeId(name);
    if (newId === id) return;
    if (nodes.some((n) => n.id === newId)) return;
    const next = nodes.map((n) =>
      n.id === id ? { ...n, id: newId, data: { ...n.data, id: name, name } } : n,
    );
    const nextEdges = edges.map((e) => (e.source === id ? { ...e, source: newId } : e));
    set((s) => ({ nodes: next, edges: nextEdges, history: commit(s.history, snapshot(next, nextEdges)) }));
  },

  renameCapability(id, newName) {
    const name = newName.trim();
    const { nodes, edges } = get();
    if (!name) return;
    const node = nodes.find((n) => n.id === id && n.type === 'capability');
    if (!node) return;
    const newId = capabilityNodeId(name);
    if (newId === id) return;
    if (nodes.some((n) => n.id === newId)) return;
    const next = nodes.map((n) =>
      n.id === id ? { ...n, id: newId, data: { ...n.data, name } } : n,
    );
    const nextEdges = edges.map((e) => (e.source === id ? { ...e, source: newId } : e));
    set((s) => ({ nodes: next, edges: nextEdges, history: commit(s.history, snapshot(next, nextEdges)) }));
  },

  undo() {
    const h = undo(get().history);
    set({ history: h, nodes: h.present.nodes, edges: h.present.edges });
  },

  redo() {
    const h = redo(get().history);
    set({ history: h, nodes: h.present.nodes, edges: h.present.edges });
  },

  async autoLayout(algorithm) {
    const { nodes, edges, layers } = get();
    const visNodes = visibleNodes(nodes, layers);
    const visEdges = visibleEdges(edges, layers);
    const { positions, agentSizes, edgeHandles } = await computeFlowLayout(visNodes, visEdges, algorithm);
    const routedEdges = edges.map((e) => (edgeHandles[e.id] ? { ...e, ...edgeHandles[e.id] } : e));
    const positioned = nodes.map((n) => {
      const p = positions[n.id];
      if (!p) return n;
      return {
        ...n,
        position: p,
        ...(n.type === 'agent' && agentSizes[n.id]
          ? { width: agentSizes[n.id].width, height: agentSizes[n.id].height, style: { width: agentSizes[n.id].width, height: agentSizes[n.id].height } }
          : {}),
      };
    });
    set((s) => ({ nodes: positioned, edges: routedEdges, history: commit(s.history, snapshot(positioned, routedEdges)) }));
  },
}));
