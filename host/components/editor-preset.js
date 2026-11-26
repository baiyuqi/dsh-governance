// 组织编辑器助手 preset：把 editor MCP（coremodel.*）+ mcp-search 装进一个专用 preset，
// 供 dg editor 右侧聊天窗口用自然语言驱动组织编辑（加 agent / capability / skill / cron / 关系）。
// 独立模块：MCP 全局挂（复用 context-service 的 mcpConfig），preset 用标准工具 + persona。
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import { presetPlugins, mcpConfig } from './context-service.js'

export const EDITOR_PRESET_ID = 'opc-editor'

const EDITOR_PERSONA = [
  '你是「组织编辑器助手」，用 coremodel.* 工具（mcp__opc-editor__*）编辑组织拓扑。',
  '编辑对象是 agent / capability(MCP) / skill / cron / 委派与授权关系。',
  '用 mcp__mcp-search__search_mcp 搜索可用 MCP，再 coremodel.add_capability 接入。',
  '每次只做用户明确要求的改动，改完用 coremodel.snapshot 确认结果。',
].join('\n')

export class EditorPreset {
  constructor(ctx) {
    this.ctx = ctx
    this.disposer = null
  }

  // 编辑器 MCP 的 streamable-http 端点（EditorMcp 组件，18793）。
  editorMcpUrl() {
    const port = process.env.DSH_OPC_EDITOR_MCP_PORT ?? 18793
    const host = process.env.DSH_OPC_EDITOR_MCP_HOST ?? '127.0.0.1'
    return `http://${host}:${port}/mcp`
  }

  // mcp-search 的 streamable-http 端点（claw-opc mcp-search 应用，18794）。
  mcpSearchUrl() {
    const port = process.env.MCP_SEARCH_PORT ?? 18794
    return `http://127.0.0.1:${port}/mcp`
  }

  async start() {
    // 并行挂两个 MCP：连不上（mcp-search 没起）也不阻塞，startupTimeoutMs 兜底。
    await Promise.all([
      this.mountMcp('opc-editor', { transport: 'streamable-http', url: this.editorMcpUrl() }),
      this.mountMcp('mcp-search', { transport: 'streamable-http', url: this.mcpSearchUrl() }),
    ])
    await this.registerPreset()
  }

  async mountMcp(name, server) {
    try {
      await this.ctx.plugin(mcpClient, mcpConfig(name, server))
    } catch (e) {
      console.error(`[dsh-governance] 挂 editor 助手 MCP ${name} 失败:`, e?.message ?? e)
    }
  }

  // 注册专用 preset（editor 助手不在 agentList，不经过 visibility 白名单，天然拿到全部工具）。
  async registerPreset() {
    if (this.disposer) {
      await this.disposer().catch(() => {})
      this.disposer = null
    }
    this.disposer = await this.ctx.agentPresets.register({
      id: EDITOR_PRESET_ID,
      name: '组织编辑器助手',
      description: '用 coremodel MCP + mcp-search 自然语言编辑组织拓扑',
      plugins: presetPlugins(EDITOR_PRESET_ID, [], [], EDITOR_PERSONA),
    })
  }
}
