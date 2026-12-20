// coremodel（= dg 无损 state）↔ 画布 nodes/edges 的双向转换。无 domain。
// 节点 id 前缀避免与其它类型冲突：agent:<id> / capability:mcp:<name> / skill:<id> / cron:<id>。

const PERSONA_FILES = ['AGENTS.md', 'IDENTITY.md', 'SOUL.md', 'USER.md'];

export function capabilityNodeId(name) {
  return `capability:mcp:${name}`;
}
export function skillNodeId(id) {
  return `skill:${id}`;
}
export function cronNodeId(id) {
  return `cron:${id}`;
}

function extractName(agentsMd) {
  if (!agentsMd) return null;
  const m = agentsMd.match(/^#\s*([^\n（(]+)/);
  return m ? m[1].trim() : null;
}

// 从 SKILL.md frontmatter 提取 description（---\ndescription: xxx\n---）。
// skill 的 description 唯一可靠来源是 frontmatter，dsh 子代理启动要求非空。
function extractSkillDescription(content) {
  const fm = String(content ?? '').match(/^---\s*\n([\s\S]*?)\n---/);
  if (!fm) return '';
  const dm = fm[1].match(/^description:\s*(.+)$/m);
  return dm ? dm[1].trim() : '';
}

// state → 画布 nodes/edges。
export function coremodelToFlow(state) {
  const nodes = [];
  for (const [id, info] of Object.entries(state.agents ?? {})) {
    const provision = state.provision?.[id] ?? {};
    const files = PERSONA_FILES.map((name) => ({ name, content: provision[name] ?? '' }));
    // 私有 skill：该 agent 授权（visibility.skills[id]）的全局 skill，内容从 state.skills 取。
    const authorizedSlugs = state.visibility?.[id]?.skills ?? [];
    const skills = authorizedSlugs.map((slug) => ({
      name: slug,
      content: state.skills?.[slug]?.content ?? '',
    }));
    nodes.push({
      id: `agent:${id}`,
      type: 'agent',
      position: { x: 0, y: 0 },
      data: {
        id,
        name: info?.name || extractName(provision['AGENTS.md']) || id,
        model: info?.model ?? null,
        ...(info?.sandbox !== undefined ? { sandbox: info.sandbox } : {}),
        files,
        skills,
      },
    });
  }
  for (const [name, server] of Object.entries(state.mcps ?? {})) {
    nodes.push({
      id: capabilityNodeId(name),
      type: 'capability',
      position: { x: 0, y: 0 },
      data: {
        name,
        kind: 'mcp',
        url: server?.url ?? null,
        transport: server?.transport ?? (server?.command ? 'stdio' : 'streamable-http'),
        command: server?.command ?? null,
        args: server?.args ?? [],
        env: server?.env ?? {},
        cwd: server?.cwd ?? null,
      },
    });
  }
  for (const [slug, s] of Object.entries(state.skills ?? {})) {
    nodes.push({
      id: skillNodeId(slug),
      type: 'skill',
      position: { x: 0, y: 0 },
      data: {
        id: slug,
        name: s?.name ?? slug,
        content: s?.content ?? '',
        description: s?.description ?? '',
      },
    });
  }
  for (const [id, c] of Object.entries(state.crons ?? {})) {
    nodes.push({
      id: cronNodeId(id),
      type: 'cron',
      position: { x: 0, y: 0 },
      parentId: c?.agentId ? `agent:${c.agentId}` : undefined,
      extent: c?.agentId ? 'parent' : undefined,
      data: {
        id,
        name: c?.name ?? '',
        cronExpr: c?.cronExpr ?? '* * * * *',
        message: c?.message ?? '',
        enabled: c?.enabled ?? true,
      },
    });
  }

  const edges = [];
  let n = 0;
  const eid = () => `cme-e${n++}`;
  for (const d of state.delegation ?? []) {
    edges.push({ id: eid(), source: `agent:${d.from}`, target: `agent:${d.to}`, type: 'delegation' });
  }
  for (const name of Object.keys(state.mcps ?? {})) {
    for (const [aid, vis] of Object.entries(state.visibility ?? {})) {
      if ((vis?.mcp ?? []).includes(name)) {
        edges.push({ id: eid(), source: capabilityNodeId(name), target: `agent:${aid}`, type: 'capabilityAllow' });
      }
    }
  }
  for (const slug of Object.keys(state.skills ?? {})) {
    for (const [aid, vis] of Object.entries(state.visibility ?? {})) {
      if ((vis?.skills ?? []).includes(slug)) {
        edges.push({ id: eid(), source: skillNodeId(slug), target: `agent:${aid}`, type: 'skillAllow' });
      }
    }
  }

  return { nodes, edges };
}

// 画布 nodes/edges → state。matrix/oauth/a2a/sidebarVisible 从 base 透传（编辑不碰）。
export function flowToCoremodel(nodes, edges, base = {}) {
  const agents = {};
  const provision = {};
  const skills = {};
  const agentSkillAllow = {}; // agentId -> [slug]（agent 私有 skill 的授权）
  for (const n of nodes) {
    if (n.type !== 'agent') continue;
    const d = n.data ?? {};
    const id = d.id ?? n.id.slice('agent:'.length);
    const baseAgent = base.agents?.[id] ?? {};
    const sandbox = d.sandbox !== undefined ? d.sandbox : baseAgent.sandbox;
    agents[id] = {
      ...baseAgent,
      name: d.name?.trim() || null,
      model: d.model ?? null,
      ...(sandbox !== undefined ? { sandbox } : {}),
    };
    const files = {};
    for (const f of d.files ?? []) {
      if (f?.name && f.content?.trim()) files[f.name] = f.content;
    }
    provision[id] = files;
    const allow = [];
    for (const s of d.skills ?? []) {
      if (s?.name && s.content?.trim()) {
        skills[s.name] = { name: s.name, content: s.content, description: extractSkillDescription(s.content) };
        allow.push(s.name);
      }
    }
    if (allow.length) agentSkillAllow[id] = allow;
  }

  const mcps = {};
  for (const n of nodes) {
    if (n.type !== 'capability') continue;
    const d = n.data ?? {};
    const name = d.name ?? n.id.slice('capability:mcp:'.length);
    mcps[name] = {
      transport: d.transport ?? (d.command ? 'stdio' : 'streamable-http'),
      url: d.url ?? null,
      command: d.command ?? null,
      args: d.args ?? [],
      env: d.env ?? {},
      cwd: d.cwd ?? null,
    };
  }

  for (const n of nodes) {
    if (n.type !== 'skill') continue;
    const d = n.data ?? {};
    const id = d.id ?? n.id.slice('skill:'.length);
    skills[id] = { name: d.name ?? id, content: d.content ?? '', description: d.description || extractSkillDescription(d.content) };
  }

  const crons = {};
  for (const n of nodes) {
    if (n.type !== 'cron') continue;
    const d = n.data ?? {};
    const id = d.id ?? n.id.slice('cron:'.length);
    const agentId = n.parentId ? n.parentId.slice('agent:'.length) : null;
    crons[id] = {
      agentId,
      name: d.name ?? '',
      scheduleKind: 'cron',
      cronExpr: d.cronExpr ?? '* * * * *',
      message: d.message ?? '',
      enabled: d.enabled ?? true,
    };
  }

  const delegation = edges
    .filter((e) => e.type === 'delegation')
    .map((e) => ({ from: e.source.slice('agent:'.length), to: e.target.slice('agent:'.length) }));

  // visibility：从授权边反推 + agent 私有 skill，初始化所有 agent 的 mcp/skills 名单。
  const visibility = {};
  for (const n of nodes) {
    if (n.type !== 'agent') continue;
    const id = n.data?.id ?? n.id.slice('agent:'.length);
    visibility[id] = {
      mcp: [],
      skills: [...(agentSkillAllow[id] ?? [])],
      tools: [...(base.visibility?.[id]?.tools ?? [])],
    };
  }
  for (const e of edges) {
    if (e.type === 'capabilityAllow') {
      const aid = e.target.slice('agent:'.length);
      const name = e.source.slice('capability:mcp:'.length);
      if (visibility[aid] && !visibility[aid].mcp.includes(name)) visibility[aid].mcp.push(name);
    } else if (e.type === 'skillAllow') {
      const aid = e.target.slice('agent:'.length);
      const slug = e.source.slice('skill:'.length);
      if (visibility[aid] && !visibility[aid].skills.includes(slug)) visibility[aid].skills.push(slug);
    }
  }

  return {
    agents,
    provision,
    skills,
    visibility,
    delegation,
    mcps,
    crons,
    matrix: base.matrix ?? {},
    oauth: base.oauth ?? {},
    a2a: base.a2a ?? { inbound: [], outbound: {}, sendTargets: {} },
    sidebarVisible: base.sidebarVisible ?? false,
  };
}

// 两端节点类型 → 新建边类型（仅三类合法：agent→agent 委派、capability→agent 授权、skill→agent 授权）。
export function edgeTypeFor(conn, nodes) {
  if (!conn || conn.source === conn.target) return null;
  const src = nodes.find((n) => n.id === conn.source);
  const tgt = nodes.find((n) => n.id === conn.target);
  if (!src || !tgt) return null;
  if (src.type === 'agent' && tgt.type === 'agent') return 'delegation';
  if (src.type === 'capability' && tgt.type === 'agent') return 'capabilityAllow';
  if (src.type === 'skill' && tgt.type === 'agent') return 'skillAllow';
  return null;
}

// 图层：agent（恒显）/ capability / skill / cron / delegation。
export const defaultLayers = {
  agent: true,
  capability: true,
  skill: true,
  cron: true,
  delegation: true,
};

export function edgeLayerVisible(type, layers) {
  switch (type) {
    case 'delegation':
      return layers.delegation;
    case 'capabilityAllow':
      return layers.capability;
    case 'skillAllow':
      return layers.skill;
    default:
      return false;
  }
}

export function visibleNodes(nodes, layers) {
  return nodes.filter((n) => {
    if (n.type === 'agent') return true;
    if (n.type === 'capability') return layers.capability;
    if (n.type === 'skill') return layers.skill;
    if (n.type === 'cron') return layers.cron;
    return false;
  });
}

export function visibleEdges(edges, layers) {
  return edges.filter((e) => edgeLayerVisible(e.type, layers));
}
