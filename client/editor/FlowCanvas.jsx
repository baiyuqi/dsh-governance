// dg 画布封装：React Flow + 节点/边 + typed ports 连接校验 + undo/redo 快捷键。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { ReactFlow, Background, Controls, MarkerType } from '@xyflow/react';
import { AgentNode, CapabilityNode, SkillNode, CronNode } from './nodes.jsx';
import { CmeConnectionLine, CmeEdge } from './edges.jsx';
import { edgeLayerVisible, edgeTypeFor, visibleEdges, visibleNodes } from './mapping.js';
import { useEditorStore } from './store.js';

const nodeTypes = { agent: AgentNode, capability: CapabilityNode, skill: SkillNode, cron: CronNode };
const edgeTypes = { delegation: CmeEdge, capabilityAllow: CmeEdge, skillAllow: CmeEdge };
const defaultEdgeOptions = { markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12 } };

export const FlowCanvas = forwardRef(function FlowCanvas(
  { onSelectionChange, onNodeDoubleClick, onEdgeDoubleClick },
  ref,
) {
  const rfRef = useRef(null);
  const nodes = useEditorStore((s) => s.nodes);
  const edges = useEditorStore((s) => s.edges);
  const layers = useEditorStore((s) => s.layers);
  const onNodesChange = useEditorStore((s) => s.onNodesChange);
  const onEdgesChange = useEditorStore((s) => s.onEdgesChange);
  const onConnect = useEditorStore((s) => s.onConnect);
  const onNodeDragStop = useEditorStore((s) => s.onNodeDragStop);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);

  const visible = visibleNodes(nodes, layers);
  const visibleEs = visibleEdges(edges, layers);

  const fitView = useCallback(() => {
    rfRef.current?.fitView({ padding: 0.2, duration: 300 });
  }, []);
  useImperativeHandle(ref, () => ({ fitView }), [fitView]);

  // load 是异步的，ReactFlow 初始 fitView 时 nodes 还没加载；首次 nodes 非空时补一次 fitView。
  const firstFit = useRef(true);
  useEffect(() => {
    if (nodes.length > 0 && firstFit.current) {
      firstFit.current = false;
      const t = setTimeout(() => fitView(), 200);
      return () => clearTimeout(t);
    }
  }, [nodes, fitView]);

  const isValidConnection = useCallback((conn) => {
    const state = useEditorStore.getState();
    const type = edgeTypeFor(conn, state.nodes);
    if (!type || !edgeLayerVisible(type, state.layers)) return false;
    return !state.edges.some((e) => e.source === conn.source && e.target === conn.target && e.type === type);
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && e.shiftKey) { e.preventDefault(); redo(); }
      else if (k === 'z') { e.preventDefault(); undo(); }
      else if (k === 'y') { e.preventDefault(); redo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo]);

  return (
    <div className="cme-flow">
      <ReactFlow
        nodes={visible}
        edges={visibleEs}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeDragStop={onNodeDragStop}
        onSelectionChange={onSelectionChange}
        onNodeDoubleClick={(_, node) => onNodeDoubleClick?.(node)}
        onEdgeDoubleClick={(_, edge) => onEdgeDoubleClick?.(edge)}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        defaultEdgeOptions={defaultEdgeOptions}
        connectionLineComponent={CmeConnectionLine}
        isValidConnection={isValidConnection}
        connectionRadius={160}
        deleteKeyCode={['Backspace', 'Delete']}
        onInit={(inst) => { rfRef.current = inst; }}
        // 无 domain 的宽布局（如 layered-down 横排 13 agent ≈3100px）fitView 需缩到 ~0.45，
        // React Flow 默认 minZoom=0.5 会卡住导致横向出框；fitView 的 minZoom/maxZoom 只从组件 props 读，传参无效。
        minZoom={0.1}
        fitView
        fitViewOptions={{ padding: 0.2 }}
      >
        <Background />
        <Controls />
      </ReactFlow>
    </div>
  );
});
