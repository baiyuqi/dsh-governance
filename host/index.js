// dsh-governance host 插件入口。
// 组装三层：Storage（数据）+ ContextService（dsh 交互/拦截监听）+ Controller（HTTP），
// 再挂 no-auth（loopback 免认证）。起一个 HTTP 无状态治理 server，供 claw-opc 治理调用。
import { Storage } from './components/storage.js'
import { ContextService } from './components/context-service.js'
import { BatchService } from './components/batch-service.js'
import { EditorMcp } from './components/editor-mcp.js'
import { EditorPreset } from './components/editor-preset.js'
import { Controller } from './components/controller.js'
import { applyNoAuth } from './components/no-auth.js'

export const name = 'dsh-governance'
export const inject = ['agents', 'tools', 'skills', 'sessions', 'fs', 'sessionQuery', 'agentPresets', 'connection', 'workingDirectory', 'subagents']

export function apply(ctx) {
  applyNoAuth(ctx)

  // 组装：Storage（数据）→ ContextService（dsh 交互/拦截监听，持有 ctx）→
  // BatchService（拆线/接线）→ Controller（HTTP）。拦截监听由 ContextService 内部注册。
  const storage = new Storage()
  const context = new ContextService(ctx, storage)
  const batch = new BatchService(storage, context)
  // editor MCP server（独立组件）：HTTP MCP（snapshot/edit）+ mirror + SSE 推前端。
  const editorMcp = new EditorMcp()
  const controller = new Controller(storage, context, batch, editorMcp)
  // 组织编辑器助手 preset：挂 editor MCP + mcp-search，注册专用 preset 供编辑器右侧聊天驱动。
  const editorPreset = new EditorPreset(ctx)

  controller.start(ctx)
  editorMcp.start(ctx)
  editorPreset.start()
}
