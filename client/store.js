// dg 前端 store：从后端 /getmodel 拿到 state json（= coremodel 缩减版，无损），
// 直接持有，再由 coremodelToFlow 转成 React Flow 画布，供 GovernanceFlow 渲染。
import { create } from 'zustand';

const GETMODEL_URL = 'http://127.0.0.1:18795/getmodel';
const COMMITMODEL_URL = 'http://127.0.0.1:18795/commitmodel';

// 从 AGENTS.md 第一行标题提取中文名。
function extractName(agentsMd) {
  if (!agentsMd) return null;
  const m = agentsMd.match(/^#\s*([^\n（(]+)/);
  return m ? m[1].trim() : null;
}

// coremodel（完整 state）→ 画布 nodes/edges。节点/边 id 对齐 claw-opc 的约定。
export function coremodelToFlow(cm) {
  const nodes = [];
  for (const [id, info] of Object.entries(cm.agents ?? {})) {
    nodes.push({
      id: `agent:${id}`, type: 'agent', position: { x: 0, y: 0 },
      data: { label: extractName(cm.provision?.[id]?.['AGENTS.md']) ?? id, model: info?.model ?? null },
    });
  }
  for (const name of Object.keys(cm.mcps ?? {})) {
    nodes.push({
      id: `capability:mcp:${name}`, type: 'capability', position: { x: 0, y: 0 },
      data: { label: name },
    });
  }
  for (const id of Object.keys(cm.skills ?? {})) {
    nodes.push({
      id: `skill:${id}`, type: 'skill', position: { x: 0, y: 0 },
      data: { label: id },
    });
  }

  const edges = [];
  let n = 0;
  const eid = () => `cme-e${n++}`;
  for (const d of cm.delegation ?? []) {
    edges.push({ id: eid(), source: `agent:${d.from}`, target: `agent:${d.to}`, type: 'delegation' });
  }
  for (const name of Object.keys(cm.mcps ?? {})) {
    for (const [aid, vis] of Object.entries(cm.visibility ?? {})) {
      if ((vis?.mcp ?? []).includes(name)) {
        edges.push({
          id: eid(), source: `capability:mcp:${name}`, target: `agent:${aid}`,
          type: 'capabilityAllow', className: 'gov-edge--allow',
        });
      }
    }
  }
  for (const id of Object.keys(cm.skills ?? {})) {
    for (const [aid, vis] of Object.entries(cm.visibility ?? {})) {
      if ((vis?.skills ?? []).includes(id)) {
        edges.push({
          id: eid(), source: `skill:${id}`, target: `agent:${aid}`,
          type: 'skillAllow', className: 'gov-edge--skill',
        });
      }
    }
  }

  return { nodes, edges };
}

export const useDgStore = create((set, get) => ({
  coremodel: null,
  nodes: [],
  edges: [],
  loading: false,
  error: null,
  async load() {
    set({ loading: true, error: null });
    try {
      const resp = await fetch(GETMODEL_URL);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const cm = await resp.json();
      const { nodes, edges } = coremodelToFlow(cm);
      set({ coremodel: cm, nodes, edges, loading: false });
    } catch (e) {
      set({ error: String(e?.message ?? e), loading: false });
    }
  },
  // 提交未经编辑的 cm 到后端（commitmodel = reset → 存 cm → construct），提交后刷新。
  async commit() {
    const cm = get().coremodel;
    if (!cm) throw new Error('no coremodel');
    const resp = await fetch(COMMITMODEL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cm),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    await get().load();
  },
}));
