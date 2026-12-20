// MCP 编辑命令 → store 动作的翻译层。前端唯一权威：MCP edit 收到后经 SSE 转发到这里，
// 翻译成与 UI 完全相同的 store 动作。dg 版：无 domain / organization / matrix / llm。
import { useEditorStore } from './store.js';
import { edgeLayerVisible, edgeTypeFor, skillNodeId } from './mapping.js';

const PERSONA_FILES = ['AGENTS.md', 'IDENTITY.md', 'SOUL.md', 'USER.md'];

// 把一条 MCP 编辑命令（单 key 对象）翻译成 store 动作。返回 null 表示成功，否则返回错误文本。
export function applyEditToStore(edit) {
  const st = useEditorStore.getState();
  const { nodes, edges } = st;

  const keys = Object.keys(edit ?? {});
  if (keys.length !== 1) return '无效编辑命令';
  const key = keys[0];
  const v = edit[key] ?? {};

  const nodeById = (id) => nodes.find((n) => n.id === id);
  const capabilityByName = (name) =>
    nodes.find((n) => n.type === 'capability' && n.data?.name === name);

  // coremodel 标识 → 前端节点：agent/skill/cron 按 data.id，capability 按 data.name。
  const resolveNode = (id) =>
    nodes.find((n) => n.type === 'agent' && n.data?.id === id) ??
    nodes.find((n) => n.type === 'skill' && n.data?.id === id) ??
    nodes.find((n) => n.type === 'capability' && n.data?.name === id) ??
    nodes.find((n) => n.type === 'cron' && n.data?.id === id);

  switch (key) {
    case 'addAgent': {
      const id = String(v.id ?? '').trim();
      if (!id) return 'agent id 不能为空';
      const name = String(v.name ?? '').trim();
      if (!name) return 'agent name 不能为空';
      if (nodes.some((n) => n.type === 'agent' && n.data?.id === id)) return `agent id 已存在：${id}`;
      const nid = st.addNode('agent', { id });
      if (!nid) return '无法新建 agent';
      const files = PERSONA_FILES.map((fname) => ({ name: fname, content: '' }));
      for (const f of Array.isArray(v.files) ? v.files : []) {
        if (!f?.name) continue;
        const slot = files.find((b) => b.name === f.name);
        if (slot) slot.content = f.content ?? '';
        else files.push({ name: f.name, content: f.content ?? '' });
      }
      st.updateNodeData(nid, { name, model: v.model ?? 'deepseek-flash', files });
      return null;
    }

    case 'addCapability': {
      const name = String(v.name ?? '').trim();
      if (!name) return 'capability name 不能为空';
      if (nodes.some((n) => n.type === 'capability' && n.data?.name === name)) return `capability 已存在：${name}`;
      const id = st.addNode('capability', { id: name });
      if (!id) return 'capability 层未开启';
      const command = v.command ?? null;
      st.updateNodeData(id, {
        name,
        url: v.url ?? null,
        transport: v.transport ?? (command ? 'stdio' : 'streamable-http'),
        command,
        args: Array.isArray(v.args) ? v.args : [],
        env: (v.env && typeof v.env === 'object' && !Array.isArray(v.env)) ? v.env : {},
        cwd: v.cwd ?? null,
      });
      return null;
    }

    case 'addSkill': {
      const name = String(v.name ?? '').trim();
      if (!name) return 'skill name 不能为空';
      if (nodes.some((n) => n.id === skillNodeId(name))) return `skill 已存在：${name}`;
      const id = st.addNode('skill', { id: name });
      if (!id) return 'skill 层未开启';
      st.updateNodeData(id, { content: v.content ?? '' });
      return null;
    }

    case 'removeNode': {
      const id = String(v.id ?? '').trim();
      const node = resolveNode(id);
      if (!node) return `节点不存在：${id}`;
      st.removeNodes([node.id]);
      return null;
    }

    case 'connect': {
      const source = String(v.source ?? '').trim();
      const target = String(v.target ?? '').trim();
      if (source === target) return 'source 与 target 不能相同';
      const srcNode = resolveNode(source);
      const tgtNode = resolveNode(target);
      if (!srcNode) return `source 不存在：${source}`;
      if (!tgtNode) return `target 不存在：${target}`;
      const srcId = srcNode.id;
      const tgtId = tgtNode.id;
      const type = edgeTypeFor({ source: srcId, target: tgtId }, nodes);
      if (!type) return `不允许的连接：${source} → ${target}`;
      if (!edgeLayerVisible(type, st.layers)) return `图层未开启：${type}`;
      if (edges.some((e) => e.source === srcId && e.target === tgtId && e.type === type)) return '边已存在';
      st.onConnect({ source: srcId, target: tgtId, sourceHandle: null, targetHandle: null });
      return null;
    }

    case 'disconnect': {
      const source = String(v.source ?? '').trim();
      const target = String(v.target ?? '').trim();
      const srcNode = resolveNode(source);
      const tgtNode = resolveNode(target);
      if (!srcNode || !tgtNode) return `边不存在：${source} → ${target}`;
      const e = edges.find((x) => x.source === srcNode.id && x.target === tgtNode.id);
      if (!e) return `边不存在：${source} → ${target}`;
      st.removeEdges([e.id]);
      return null;
    }

    case 'setAgentFiles': {
      const agentId = String(v.agentId ?? '').trim();
      const node = resolveNode(agentId);
      if (!node || node.type !== 'agent') return `agent 不存在：${agentId}`;
      st.updateNodeData(node.id, { files: (v.files ?? []) });
      return null;
    }

    case 'setSkillContent': {
      const skillId = String(v.skillId ?? '').trim();
      const node = resolveNode(skillId);
      if (!node || node.type !== 'skill') return `skill 不存在：${skillId}`;
      st.updateNodeData(node.id, { content: v.content ?? '' });
      return null;
    }

    case 'setCapabilityUrl': {
      const name = String(v.name ?? '').trim();
      const p = capabilityByName(name);
      if (!p) return `capability 不存在：${name}`;
      const url = String(v.url ?? '').trim();
      st.updateNodeData(p.id, { url: url || null });
      return null;
    }

    case 'renameNode': {
      const name = String(v.name ?? '').trim();
      if (!name) return 'name 不能为空';
      const id = String(v.id ?? '').trim();
      const node = resolveNode(id);
      if (!node) return `节点不存在：${id}`;
      if (node.type === 'skill') {
        if (nodes.some((n) => n.id === skillNodeId(name))) return `skill 已存在：${name}`;
        st.renameSkill(node.id, name);
      } else if (node.type === 'capability') {
        if (nodes.some((n) => n.type === 'capability' && n.id !== node.id && n.data?.name === name)) {
          return `capability 已存在：${name}`;
        }
        st.renameCapability(node.id, name);
      } else {
        st.updateNodeData(node.id, { name });
      }
      return null;
    }

    case 'setNodePosition': {
      const id = String(v.id ?? '').trim();
      if (!nodeById(id)) return `节点不存在：${id}`;
      st.setNodePosition(id, Number(v.x), Number(v.y));
      return null;
    }

    case 'addCron': {
      const declarationKey = String(v.declarationKey ?? '').trim();
      if (!declarationKey) return 'cron declarationKey 不能为空';
      const agentId = String(v.agentId ?? '').trim();
      if (!agentId) return 'cron 必须归属 agent';
      const agentNode = resolveNode(agentId);
      if (!agentNode || agentNode.type !== 'agent') return `agent 不存在：${agentId}`;
      const nid = `cron:${declarationKey}`;
      if (nodes.some((n) => n.id === nid)) return `cron declarationKey 已存在：${declarationKey}`;
      const name = (v.name != null ? String(v.name).trim() : '') || declarationKey;
      const cronExpr = (v.cronExpr != null ? String(v.cronExpr).trim() : '') || '* * * * *';
      const message = v.message != null ? String(v.message).trim() : '';
      const enabled = v.enabled != null ? Boolean(v.enabled) : true;
      const created = st.addNode('cron', { id: declarationKey, agentId: agentNode.id });
      if (!created) return 'cron 层未开启';
      st.updateNodeData(nid, { name, cronExpr, message, enabled });
      return null;
    }

    case 'setCron': {
      const declarationKey = String(v.declarationKey ?? '').trim();
      const nid = `cron:${declarationKey}`;
      if (!nodes.some((n) => n.id === nid && n.type === 'cron')) return `cron 不存在：${declarationKey}`;
      const patch = {};
      if (v.name != null) { const n = String(v.name).trim(); if (n) patch.name = n; }
      if (v.cronExpr != null) { const e = String(v.cronExpr).trim(); if (e) patch.cronExpr = e; }
      if (v.message != null) patch.message = String(v.message);
      if (v.enabled != null) patch.enabled = Boolean(v.enabled);
      st.updateNodeData(nid, patch);
      return null;
    }

    case 'addAgentSkill': {
      const agentId = String(v.agentId ?? '').trim();
      const node = resolveNode(agentId);
      if (!node || node.type !== 'agent') return `agent 不存在：${agentId}`;
      const name = String(v.name ?? '').trim();
      if (!name) return 'skill name 不能为空';
      const content = String(v.content ?? '').trim();
      if (!content) return 'skill content 不能为空';
      const skills = node.data?.skills ?? [];
      if (skills.some((s) => s.name === name)) return `agent skill 已存在：${name}`;
      st.updateNodeData(node.id, { skills: [...skills, { name, content }] });
      return null;
    }

    case 'removeAgentSkill': {
      const agentId = String(v.agentId ?? '').trim();
      const node = resolveNode(agentId);
      if (!node || node.type !== 'agent') return `agent 不存在：${agentId}`;
      const name = String(v.name ?? '').trim();
      const skills = node.data?.skills ?? [];
      st.updateNodeData(node.id, { skills: skills.filter((s) => s.name !== name) });
      return null;
    }

    default:
      return `未知编辑命令：${key}`;
  }
}
