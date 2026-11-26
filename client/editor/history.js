// undo/redo 历史：每个条目是 {nodes, edges} 的深拷贝快照，模型无关，undo 直接回放整份快照。
const cloneNodes = (nodes) =>
  nodes.map((n) => ({ ...n, position: { ...n.position }, data: { ...n.data } }));

const cloneEdges = (edges) =>
  edges.map((e) => ({ ...e, data: e.data ? { ...e.data } : undefined }));

export function snapshot(nodes, edges) {
  return { nodes: cloneNodes(nodes), edges: cloneEdges(edges) };
}

export const emptyHistory = (nodes, edges) => ({
  past: [],
  present: snapshot(nodes, edges),
  future: [],
});

export function commit(history, next, max = 50) {
  const past = [...history.past, history.present];
  if (past.length > max) past.shift();
  return { past, present: next, future: [] };
}

export function undo(history) {
  if (history.past.length === 0) return history;
  const prev = history.past[history.past.length - 1];
  return {
    past: history.past.slice(0, -1),
    present: prev,
    future: [history.present, ...history.future],
  };
}

export function redo(history) {
  if (history.future.length === 0) return history;
  const next = history.future[0];
  return {
    past: [...history.past, history.present],
    present: next,
    future: history.future.slice(1),
  };
}
