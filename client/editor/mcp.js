// editor MCP 前端同步：SSE 收 edit 命令 → applyEditToStore → 回执；store 变化 debounce 回写 mirror。
import { useEditorStore } from './store.js';
import { applyEditToStore } from './mcpTranslate.js';
import { flowToCoremodel } from './mapping.js';

const MCP_BASE = 'http://127.0.0.1:18795';

function postJson(path, body) {
  return fetch(`${MCP_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {});
}

// 从 store 派生无损 snapshot（coremodel 缩减版）。
export function deriveSnapshot() {
  const { nodes, edges, coremodel } = useEditorStore.getState();
  return flowToCoremodel(nodes, edges, coremodel ?? {});
}

// 启动编辑器 MCP 同步：返回清理函数。
export function startEditorMcpSync() {
  // 1. SSE 订阅 edit 命令（后端推前端）。
  const es = new EventSource(`${MCP_BASE}/editor/events`);
  es.onmessage = (ev) => {
    try {
      const { type, commandId, edit } = JSON.parse(ev.data);
      if (type !== 'edit') return;
      const err = applyEditToStore(edit);
      if (err) postJson('/editor/complete', { commandId, error: err });
      else postJson('/editor/complete', { commandId, snapshot: deriveSnapshot() });
    } catch (e) {
      console.error('[dg-editor-mcp] SSE 处理失败:', e?.message ?? e);
    }
  };

  // 2. 订阅 store 变化，debounce 回写 mirror（画布改动）。
  let timer = null;
  const unsub = useEditorStore.subscribe((s) => {
    if (!s.coremodel) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => postJson('/editor/mirror', deriveSnapshot()), 300);
  });

  return () => {
    es.close();
    unsub();
    if (timer) clearTimeout(timer);
  };
}
