// dg 画布节点：Agent / Capability / Skill / Cron。zinc 暗色主题，中文硬编码。
import { memo } from 'react';
import { Handle, NodeResizer, Position, useStore } from '@xyflow/react';

const QUAD = [Position.Left, Position.Right, Position.Top, Position.Bottom];
const SOURCE_OFFSET = 8;

function QuadHandles() {
  return (
    <>
      {QUAD.map((p) => (
        <Handle key={`in-${p}`} id={`in-${p}`} type="target" position={p} className="cme-port cme-port--in" />
      ))}
      {QUAD.map((p) => (
        <Handle
          key={`out-${p}`}
          id={`out-${p}`}
          type="source"
          position={p}
          className="cme-port cme-port--out"
          style={
            p === Position.Top || p === Position.Bottom
              ? { left: `calc(50% + ${SOURCE_OFFSET}px)` }
              : { top: `calc(50% + ${SOURCE_OFFSET}px)` }
          }
        />
      ))}
    </>
  );
}

const ICON = { agent: '🤖', capability: '🔌', skill: '🧩', cron: '⏰' };

export const AgentNode = memo(function AgentNode({ id, data, selected }) {
  const d = data ?? {};
  const label = d.name || d.id || 'agent';
  const hasChildren = useStore((s) => {
    for (const n of s.nodeLookup.values()) if (n.parentId === id) return true;
    return false;
  });
  return (
    <div
      className={`cme-node cme-node--agent${hasChildren ? ' cme-node--group' : ''}${selected ? ' is-selected' : ''}`}
      style={hasChildren ? { width: '100%', height: '100%' } : undefined}
    >
      {hasChildren && <NodeResizer minWidth={180} minHeight={64} isVisible={selected} />}
      <QuadHandles />
      <div className="cme-node__head">
        <span className="cme-node__icon">{ICON.agent}</span>
        <span className="cme-node__title">{label}</span>
      </div>
      {d.model && <div className="cme-node__sub">{d.model}</div>}
    </div>
  );
});

export const CapabilityNode = memo(function CapabilityNode({ data, selected }) {
  const d = data ?? {};
  return (
    <div className={`cme-node cme-node--capability${selected ? ' is-selected' : ''}`} title={d.url ?? d.name}>
      <div className="cme-node__head">
        <span className="cme-node__icon">{ICON.capability}</span>
        <span className="cme-node__title">{d.name}</span>
      </div>
      <div className="cme-node__sub">mcp</div>
      {QUAD.map((p) => (
        <Handle key={`out-${p}`} id={`out-${p}`} type="source" position={p} className="cme-port cme-port--out" />
      ))}
    </div>
  );
});

export const SkillNode = memo(function SkillNode({ data, selected }) {
  const d = data ?? {};
  return (
    <div className={`cme-node cme-node--skill${selected ? ' is-selected' : ''}`} title={d.name}>
      <div className="cme-node__head">
        <span className="cme-node__icon">{ICON.skill}</span>
        <span className="cme-node__title">{d.name}</span>
      </div>
      {QUAD.map((p) => (
        <Handle key={`out-${p}`} id={`out-${p}`} type="source" position={p} className="cme-port cme-port--out" />
      ))}
    </div>
  );
});

export const CronNode = memo(function CronNode({ data, selected }) {
  const d = data ?? {};
  return (
    <div className={`cme-node cme-node--cron${selected ? ' is-selected' : ''}`} title={d.message || d.name}>
      <div className="cme-node__head">
        <span className="cme-node__icon">{ICON.cron}</span>
        <span className="cme-node__title">{d.name || 'cron'}</span>
      </div>
      <div className="cme-node__sub">{d.cronExpr}</div>
    </div>
  );
});
