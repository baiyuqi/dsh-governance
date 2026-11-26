// 自动布局：ELK。无 domain，顶层节点（agent / capability / skill / 游离 cron）按所选算法排布，
// agent 作为 cron 的 cluster，其 cron 成员在 cluster 内纵向堆叠。
import ELK from 'elkjs/lib/elk.bundled.js';

const elk = new ELK();

const AGENT_WIDTH = 220;
const AGENT_HEADER = 36;
const AGENT_PAD = 12;
const CRON_STEP = 64;
const AGENT_MIN_HEIGHT = 76;

export function agentSizeFor(cronCount) {
  return {
    width: AGENT_WIDTH,
    height: Math.max(AGENT_MIN_HEIGHT, AGENT_HEADER + cronCount * CRON_STEP + AGENT_PAD * 2),
  };
}

function nodeSize(n) {
  switch (n.type) {
    case 'agent':
      return { width: 180, height: 44 };
    case 'capability':
      return { width: 180, height: 60 };
    case 'skill':
      return { width: 180, height: 44 };
    case 'cron':
      return { width: 180, height: 60 };
    default:
      return { width: 180, height: 44 };
  }
}

const ALGO_OPTIONS = {
  'layered-right': {
    'elk.algorithm': 'layered',
    'elk.direction': 'RIGHT',
    'elk.spacing.nodeNode': '64',
    'elk.layered.spacing.nodeNodeBetweenLayers': '120',
  },
  'layered-down': {
    'elk.algorithm': 'layered',
    'elk.direction': 'DOWN',
    'elk.spacing.nodeNode': '64',
    'elk.layered.spacing.nodeNodeBetweenLayers': '120',
  },
  force: {
    'elk.algorithm': 'force',
    'elk.spacing.nodeNode': '80',
  },
  radial: {
    'elk.algorithm': 'radial',
    'elk.spacing.nodeNode': '40',
  },
};

export async function computeFlowLayout(nodes, edges, algorithm = 'layered-right') {
  const top = nodes.filter((n) => !n.parentId);
  const nodeIds = new Set(nodes.map((n) => n.id));
  const agentClusterIds = new Set();

  const buildNode = (n) => {
    if (n.type === 'agent') {
      const crons = nodes.filter((m) => m.parentId === n.id);
      if (crons.length === 0) {
        const s = nodeSize(n);
        return { id: n.id, width: s.width, height: s.height };
      }
      agentClusterIds.add(n.id);
      return {
        id: n.id,
        layoutOptions: {
          'elk.algorithm': 'layered',
          'elk.direction': 'DOWN',
          'elk.spacing.nodeNode': '8',
          'elk.padding': `[top=${AGENT_HEADER},left=${AGENT_PAD},bottom=${AGENT_PAD},right=${AGENT_PAD}]`,
        },
        children: crons.map(buildNode),
      };
    }
    const s = nodeSize(n);
    return { id: n.id, width: s.width, height: s.height };
  };

  const children = top.map(buildNode);
  const elkEdges = edges
    .filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target) && e.source !== e.target)
    .map((e) => ({ id: e.id, sources: [e.source], targets: [e.target] }));

  const graph = {
    id: 'root',
    layoutOptions: {
      ...ALGO_OPTIONS[algorithm],
      'elk.spacing.edgeNode': '24',
      'elk.padding': '[top=40,left=40,bottom=40,right=40]',
    },
    children,
    edges: elkEdges,
  };

  const result = await elk.layout(graph);

  const positions = {};
  const agentSizes = {};
  const centers = {};

  const walk = (list, ox, oy) => {
    for (const c of list) {
      const ax = (c.x ?? 0) + ox;
      const ay = (c.y ?? 0) + oy;
      positions[c.id] = { x: c.x ?? 0, y: c.y ?? 0 };
      centers[c.id] = { x: ax + (c.width ?? 0) / 2, y: ay + (c.height ?? 0) / 2 };
      if (agentClusterIds.has(c.id) && c.width !== undefined && c.height !== undefined) {
        agentSizes[c.id] = { width: c.width, height: c.height };
      }
      if (c.children) walk(c.children, ax, ay);
    }
  };
  walk(result.children ?? [], 0, 0);

  const edgeHandles = {};
  for (const e of edges) {
    const s = centers[e.source];
    const t = centers[e.target];
    if (!s || !t) continue;
    const dx = t.x - s.x;
    const dy = t.y - s.y;
    let sourcePos;
    let targetPos;
    if (Math.abs(dx) >= Math.abs(dy)) {
      sourcePos = dx >= 0 ? 'right' : 'left';
      targetPos = dx >= 0 ? 'left' : 'right';
    } else {
      sourcePos = dy >= 0 ? 'bottom' : 'top';
      targetPos = dy >= 0 ? 'top' : 'bottom';
    }
    edgeHandles[e.id] = { sourceHandle: `out-${sourcePos}`, targetHandle: `in-${targetPos}` };
  }

  return { positions, agentSizes, edgeHandles };
}
