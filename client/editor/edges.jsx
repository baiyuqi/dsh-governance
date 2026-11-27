// dg 画布边：1px bezier + 中点常驻 × 删除按钮。
import { useState } from 'react';
import { t } from './i18n.js';
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getStraightPath,
  useReactFlow,
} from '@xyflow/react';

export function CmeEdge(props) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected, markerEnd, style } = props;
  const { deleteElements } = useReactFlow();
  const [hovered, setHovered] = useState(false);
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });

  return (
    <>
      <g onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
        <BaseEdge id={id} path={path} markerEnd={markerEnd} style={{ strokeWidth: selected ? 2 : 1.5, ...style }} />
      </g>
      <EdgeLabelRenderer>
        <button
          className="cme-edge-del"
          style={{ position: 'absolute', transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, opacity: hovered || selected ? 1 : 0 }}
          title={t('pd.delete')}
          onClick={(e) => {
            e.stopPropagation();
            deleteElements({ edges: [{ id }] });
          }}
        >
          ×
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

export function CmeConnectionLine({ fromX, fromY, toX, toY }) {
  const [path] = getStraightPath({ sourceX: fromX, sourceY: fromY, targetX: toX, targetY: toY });
  return (
    <g>
      <path d={path} fill="none" stroke="var(--muted, #71717a)" strokeWidth={1} />
      <circle cx={toX} cy={toY} r={2} fill="var(--muted, #71717a)" />
    </g>
  );
}
