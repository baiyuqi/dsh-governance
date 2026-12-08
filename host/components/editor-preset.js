// 组织编辑器助手 preset：把 editor MCP（coremodel.*，含内置目录搜索）装进一个专用 preset，
// 供 dg editor 右侧聊天窗口用自然语言驱动组织编辑（加 agent / capability / skill / cron / 关系）。
// 独立模块：MCP 全局挂（复用 context-service 的 mcpConfig），preset 用标准工具 + persona。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import { presetPlugins, mcpConfig } from './context-service.js'
import { DSH_HOME } from './storage.js'

export const EDITOR_PRESET_ID = 'opc-editor'
export const EDITOR_SESSION_ID = 'editor-assistant'

// 组织助手固定工作区：放 dsh 家目录下，不依赖 claw-opc 项目路径，也不靠启动目录。
const EDITOR_CWD = join(DSH_HOME, 'workspaces', 'editor')

const EDITOR_PERSONA = [
  '你是「组织编辑器助手」，用 coremodel.* 工具（mcp__opc-editor__*）编辑组织拓扑。',
  '编辑对象是 agent / capability(MCP) / skill / cron / 委派与授权关系。',
  '用 coremodel.search_mcp 搜索可用 MCP，再 coremodel.add_capability 接入。',
  '设计组织前，先 coremodel.search_domain_knowledge 搜相关领域知识项目（skill 仓库、领域工作流、组织模式），参考其中的岗位/流程/能力来设计，不要凭空造组织。',
  '每次只做用户明确要求的改动，改完用 coremodel.snapshot 确认结果。',
].join('\n')

export class EditorPreset {
  constructor(ctx) {
    this.ctx = ctx
    this.disposer = null
  }

  // 编辑器 MCP 的 streamable-http 端点（EditorMcp 组件，18796）。
  editorMcpUrl() {
    const port = process.env.DSH_OPC_EDITOR_MCP_PORT ?? 18796
    const host = process.env.DSH_OPC_EDITOR_MCP_HOST ?? '127.0.0.1'
    return `http://${host}:${port}/mcp`
  }

  async start() {
    await this.mountMcp('opc-editor', { transport: 'streamable-http', url: this.editorMcpUrl() })
    await this.registerPreset()
    await this.ensureSession()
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
      description: '用 coremodel MCP（编辑 + 内置目录搜索）自然语言编辑组织拓扑',
      plugins: presetPlugins(EDITOR_PRESET_ID, [], [], EDITOR_PERSONA, true),
    })
  }

  // 复用固定 id 的 editor-assistant 会话：约定 id，create 若 already exists 即视为已存在、直接复用。
  async ensureSession() {
    try {
      mkdirSync(EDITOR_CWD, { recursive: true })
      const sel = this.ctx.get?.('agentDefaultModel')?.currentSelection?.() ?? {}
      await this.ctx.agents.create({
        sessionId: EDITOR_SESSION_ID,
        meta: { agentPreset: EDITOR_PRESET_ID, cwd: EDITOR_CWD },
        agentOptions: {
          provider: 'deepseek-account',
          model: sel.model ?? 'deepseek-flash',
        },
        setup: async (agentCtx) => {
          await this.ctx.agentPresets.mount(agentCtx, EDITOR_PRESET_ID)
        },
      })
    } catch (e) {
      if (/already exists/i.test(e?.message ?? '')) return
      console.error('[dsh-governance] 建 editor-assistant 会话失败:', e?.message ?? e)
    }
  }
}
