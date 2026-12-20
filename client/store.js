// dg 前端 store：从后端 /getmodel 拿到 state json（= coremodel 缩减版，无损），
// 直接持有，再由 coremodelToFlow 转成 React Flow 画布，供 GovernanceFlow 渲染。
import { create } from 'zustand';

const GETMODEL_URL = 'http://127.0.0.1:18795/getmodel';
const COMMITMODEL_URL = 'http://127.0.0.1:18795/commitmodel';
const SAVEAS_URL = 'http://127.0.0.1:18795/saveas';
const LOAD_URL = 'http://127.0.0.1:18795/load';
const NEW_URL = 'http://127.0.0.1:18795/new';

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
      data: { label: info?.name || extractName(cm.provision?.[id]?.['AGENTS.md']) || id, model: info?.model ?? null },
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
    edges.push({ id: eid(), source: `agent:${d.from}`, target: `agent:${d.to}` });
  }
  for (const name of Object.keys(cm.mcps ?? {})) {
    for (const [aid, vis] of Object.entries(cm.visibility ?? {})) {
      if ((vis?.mcp ?? []).includes(name)) {
        edges.push({
          id: eid(), source: `capability:mcp:${name}`, target: `agent:${aid}`,
          className: 'gov-edge--allow',
        });
      }
    }
  }
  for (const id of Object.keys(cm.skills ?? {})) {
    for (const [aid, vis] of Object.entries(cm.visibility ?? {})) {
      if ((vis?.skills ?? []).includes(id)) {
        edges.push({
          id: eid(), source: `skill:${id}`, target: `agent:${aid}`,
          className: 'gov-edge--skill',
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
  error: null,
  async load() {
    const prev = get().coremodel;
    try {
      const resp = await fetch(GETMODEL_URL);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const cm = await resp.json();
      // 数据没变就静默跳过：不重 set、不重布局，避免轮询每 2 秒触发画布闪烁。
      if (prev && JSON.stringify(cm) === JSON.stringify(prev)) {
        if (get().error) set({ error: null });
        return;
      }
      const { nodes, edges } = coremodelToFlow(cm);
      set({ coremodel: cm, nodes, edges, error: null });
    } catch (e) {
      set({ error: String(e?.message ?? e) });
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
  // 另存为：复制 opc-state.json 到新名字（备份）。
  async saveAs(name) {
    const resp = await fetch(SAVEAS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return resp.json();
  },
  // 加载：切换到指定 state 文件（host 端 /load），然后刷新画布。
  async loadFile(name) {
    const resp = await fetch(LOAD_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    await get().load();
    return resp.json();
  },
  // 新建：创建空 state 文件并切换（host /new）。
  async newFile(name) {
    const resp = await fetch(NEW_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    await get().load();
    return resp.json();
  },
}));
