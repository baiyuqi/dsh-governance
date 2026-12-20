// 与 dsh 引擎交互的唯一入口：持有 Cordis ctx + Storage。封装 dsh API 调用 + 拦截监听
// （agent/created、agent-preset/selected、guardDelegation）。不碰 HTTP。
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import skillRegistry from '@deepseek-ai/dsh-skill'
import * as toolSubagent from '@deepseek-ai/dsh-tool-subagent'
import { readState, writeState } from './storage.js'

// mcp-client 连接配置。startupTimeoutMs：一次连接 + 初始工具同步的预算。不设的话连不上的
// server 会挂住 `await connection.ready`，restoreRuntime 卡住、openSession 跟着卡。
export function mcpConfig(name, server) {
  // OAuth 类型（transport='oauth'）：dsh-mcp-client 无感，不挂它，交给 mcp-oauth 组件连接。
  if (server?.transport === 'oauth') return undefined
  const base = { serverName: name, toolCallTimeoutMs: 60000, failOnStartupError: false, startupTimeoutMs: server?.startupTimeoutMs ?? 30000 }
  if (server?.transport === 'stdio') {
    return {
      ...base,
      transport: 'stdio',
      command: server?.command ?? '',
      args: server?.args ?? [],
      env: server?.env ?? {},
      cwd: server?.cwd ?? process.cwd(),
    }
  }
  if (server?.transport === 'sse') {
    return { ...base, transport: 'sse', url: server?.url ?? '', headers: {} }
  }
  return { ...base, transport: 'streamable-http', url: server?.url ?? '', headers: {} }
}

// preset：persona（prefix = 完整 persona 内容，从 provisionStore 拼）+ 基础工具
// + 私有 skill（skill-register 按 config.skills 名单注册，落在 preset scope）。
// mcp 全局注册（顶层 insert）不进 preset。
// 沙箱 = 文件系统隔离：sandbox=true 时过滤文件系统通道（fs/fs-search），
// agent 不能读写文件系统，但保留脚本执行（bash/pwsh，用于互联网搜索等）。
const SANDBOXED_TOOLS = new Set(['tool-fs', 'tool-fs-search'])

export function presetPlugins(id, delegation = [], skills = [], persona = '', sandbox = false) {
  const allow = delegation.filter((d) => d && d.from === id).map((d) => d.to).filter(Boolean)
  const plugins = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: persona || `你是 ${id}` } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: process.platform === 'win32' },
    { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: process.platform !== 'win32' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
    { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
    { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
    { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    { id: 'skill-register', name: 'dsh-governance/skill-register', config: { skills } },
    // 压缩：isolate 组里挂 compaction-basic + command-compact，compaction 服务 realm 内私有。
    // 直接平铺挂会泄漏到 root（"Preset services require isolate realms: compaction"）。
    { id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true }, config: [
      { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
      { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
    ] },
    // tool-subagent 不挂 preset：preset scope 拿不到 spawn provider，工具注册不上。
    // 委派工具全局挂（constructor），per-agent 边界由 guardDelegation 拦截 startActivation 硬校验。
  ]
  return sandbox ? plugins.filter((p) => !SANDBOXED_TOOLS.has(p.id)) : plugins
}

export class ContextService {
  constructor(ctx, storage) {
    this.ctx = ctx
    this.storage = storage
    this.dshIm = null // dsh-im Service（ctx.inject(['dshIm']) 就绪后填充）
    this.ctx.plugin(skillRegistry) // 全局挂 skill 注册表（一次，preset 里只挂 provider + tool）
    // 委派工具在 restoreRuntime 里统一挂/重挂（allowedAgentPresets 要跟 agentList 实时同步，提交后枚举刷新）。
    this.subagentFiber = null
    this.guardDelegation()
    this.guardToolVisibility()
    // 拦截监听：dsh 事件 → 装配，全部在内部注册，index.js 不散着挂。
    this.ctx.on('agent/error', (payload) => {
      const err = payload?.error
      console.error('[agent-error]', err?.message ?? err?.failure ?? JSON.stringify(err))
    })
    this.ctx.on('agent/created', ({ agent }) => {
      this.onAgentCreated(agent)
    })
    // OM 工具注册回来（重授权）→ 对没 allow 它的 agent 追加 deny。r5 由 mcp-oauth 触发，0.2.3 换 dsh 事件，逻辑不变。
    this.ctx.on('dsh-governance:mcp-tools-registered', ({ name }) => {
      this.denyMcpForSessions(name)
    })
    this.ctx.on('session/event', (session, event) => {
      if (event?.type === 'agent-preset/selected') {
        this.onPresetSelected(session, event.data?.agentPreset)
      }
    })
    // dsh-im 可选依赖：装了才注入，就绪后把 dshIm Service 存下来（供 injectMatrix 调 inject）。
    // 没装 di 时 inject 可能抛「service not found」，这里吞掉，dg 照常工作、跳过 bot 部署。
    if (typeof this.ctx.inject === 'function') {
      try {
        this.ctx.inject(['dshIm'], (dshImCtx) => {
          console.log('[dsh-governance] dshIm 就绪:', typeof dshImCtx.dshIm, 'inject=', typeof dshImCtx.dshIm?.inject, 'delete=', typeof dshImCtx.dshIm?.delete)
          this.setDshIm(dshImCtx.dshIm)
        })
      } catch (e) {
        console.warn('[dsh-governance] dshIm 不可用，跳过矩阵 bot 部署:', e?.message ?? e)
      }
    }
    // 启动时恢复失败只日志，不阻断插件；commit 路径（construct 里再次调 restoreRuntime）才会把错误抛给前端。
    this.restoreRuntimePromise = this.restoreRuntime().catch((e) => {
      console.error('[dsh-governance] 启动恢复 preset 失败:', e?.message ?? e)
    })
  }

  // dsh-im Service 就绪后填充（index.js 里 ctx.inject(['dshIm'], ...) 回调）。
  setDshIm(dshIm) {
    this.dshIm = dshIm
  }

  // di（dsh-im）是否可用。不可用时跳过矩阵 bot 自动部署，其余逻辑照常。
  hasDshIm() {
    return !!(this.dshIm && typeof this.dshIm.inject === 'function')
  }

  // 重启恢复：mcp-client 是 ctx.plugin 挂的、preset 是内存 register 的，重启都丢；读清单重建。
  // await mcp-client 的 fiber：mcp-client apply 里 `await connection.ready`（初始连接 + 工具同步），
  // 所以 await 到这里等于等该 server 的工具全部注册完，openSession 时 allow 快照才不会漏。
  async restoreRuntime() {
    // 重挂委派工具：allowedAgentPresets 用当前 agentList 重算（提交后枚举刷新，不用重启）
    this.subagentFiber?.dispose?.()
    this.subagentFiber = await this.ctx.plugin(toolSubagent, { provider: 'spawn', toolName: 'subagent', allowedAgentPresets: Object.keys(this.storage.agentList) })
    // 并行挂 mcp-client：串行 await 会把每个 server 的 startup 超时累加（连不上的各等 5s）。
    await Promise.all([...this.storage.mcps].map(async ([name, server]) => {
      const config = mcpConfig(name, server)
      if (!config) return // OAuth 类型：dsh-mcp-client 不挂，交给 mcp-oauth
      try {
        const old = this.storage.mcpFibers.get(name)
        if (old) await old.dispose?.().catch(() => {})
        const fiber = await this.ctx.plugin(mcpClient, config)
        this.storage.mcpFibers.set(name, fiber)
      } catch (e) {
        console.error(`[dsh-governance] 恢复 mcp ${name} 失败:`, e?.message ?? e)
      }
    }))
    const errors = []
    for (const id of Object.keys(this.storage.agentList)) {
      try {
        await this.registerPreset(id)
      } catch (e) {
        const msg = e?.message ?? e
        console.error(`[dsh-governance] 恢复 preset ${id} 失败:`, msg)
        errors.push(`${id}: ${msg}`)
      }
      if (!this.storage.visibility.has(id)) this.storage.visibility.set(id, { mcp: [], skills: [], tools: [] })
    }
    // 程序化 register 不触发 dsh 远端 preset roster 的同步，commit 后下拉会漏；
    // 注册完手动 emit tools/change 通知 dsh 重拉 roster。
    this.emitToolsChange()
    // 有 broken preset 就抛出，让 commit 返回错误给前端，别静默吞掉。
    if (errors.length) throw new Error(`preset 恢复失败: ${errors.join('; ')}`)
  }

  // 挂 mcp-client（ctx.plugin 程序化，不写 cordis.patch.yml）。返回 fiber（可能是 Promise）。
  mountMcpClient(name, server) {
    const config = mcpConfig(name, server)
    if (!config) return undefined // OAuth 类型：不挂 dsh-mcp-client
    return this.ctx.plugin(mcpClient, config)
  }

  // 注册 preset。preset 已存在时 register 会抛 Duplicate，直接忽略会导致定义（含 tool-subagent
  // 白名单）不更新——setDelegation 之后「重建 preset」就失效了。所以先拆旧的再注册新的。
  async registerPreset(id) {
    const meta = this.storage.readAgentMeta(id)
    const old = this.storage.presetDisposers.get(id)
    if (old) {
      await old().catch(() => {})
      this.storage.presetDisposers.delete(id)
    }
    // 从 store 按授权名单取 skill 完整定义（含 content），动态传给 skill-register。
    const skillNames = this.storage.visibility.get(id)?.skills ?? []
    const skills = skillNames.map((name) => this.storage.skillStore.get(name)).filter(Boolean)
    // persona 完整内容从 provisionStore 拼成 prefix。
    const persona = this.storage.personaPrefix(id)
    const sandbox = this.storage.agentList[id]?.sandbox ?? true
    const disposer = await this.ctx.agentPresets.register({
      id,
      ...(meta.name ? { name: meta.name } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      plugins: presetPlugins(id, this.storage.delegation, skills, persona, sandbox),
    })
    this.storage.presetDisposers.set(id, disposer)
    // dsh 的 register 激活失败只标记 broken 不抛错，会静默吞掉（下拉看不到、日志也不报）；
    // 这里主动查 broken 并抛出，让调用方（restoreRuntime）打印出真实原因。
    const list = await this.ctx.agentPresets.list().catch(() => [])
    const mine = list.find((p) => p.id === id)
    if (mine?.broken) throw new Error(`preset ${id} 激活失败: ${mine.broken}`)
  }

  // 用 preset 创建 agent 实例（编程式 create 持有 handle）。不指定 cwd，保持 dsh 原始语义。
  // meta.agentPreset 写进 session header，持久化后 listAgentSessions 才能按 preset 归属过滤。
  async createSession(id, sid, info) {
    return this.ctx.agents.create({
      sessionId: sid,
      meta: { agentPreset: id },
      agentOptions: { provider: 'deepseek-account', model: info.model },
      setup: async (agentCtx) => {
        await this.ctx.agentPresets.mount(agentCtx, id)
      },
    })
  }

  // 应用可见性：dispose 旧 restrict，按当前 allow 重算完整 deny 快照（替换语义）。
  // 追加（deny 并集）走 denyMcpForSessions，两者都记录 disposer，重新 apply 时一起清。
  applyVisibility(agentCtx, sessionId, agentId) {
    const olds = this.storage.restrictDisposers.get(sessionId) ?? []
    for (const d of olds) { try { d() } catch { /* noop */ } }
    const disposer = agentCtx.tools.restrict({ deny: this.deniedTools(agentId) })
    this.storage.restrictDisposers.set(sessionId, [disposer])
  }

  // 追加 deny（并集，不 dispose 旧的）：重授权后 OM 工具注册回来，对没 allow 它的 agent 追加一次 deny，fail-closed。
  // 版本无关：r5 靠 mcp-oauth registerTools 触发，0.2.3 靠 dsh 工具恢复事件触发，逻辑同一份。
  denyMcpForSessions(mcpName) {
    const tools = this.mcpToolNames(mcpName)
    if (tools.length === 0) return
    for (const [sid, aid] of this.storage.sessionAgent) {
      const vis = this.storage.visibility.get(aid) ?? { mcp: [] }
      if ((vis.mcp ?? []).includes(mcpName)) continue
      const handle = this.storage.handles.get(sid)
      if (!handle?.agent?.ctx) continue
      const disposer = handle.agent.ctx.tools.restrict({ deny: tools })
      const arr = this.storage.restrictDisposers.get(sid) ?? []
      arr.push(disposer)
      this.storage.restrictDisposers.set(sid, arr)
    }
  }

  // 某个 mcp 的已注册工具名（mcp__<mcpName>__<tool>）。
  mcpToolNames(mcpName) {
    const view = this.ctx.tools.view(undefined)
    return [...(view.knownNames ?? [])].filter((t) => t.startsWith(`mcp__${mcpName}__`))
  }

  // 第二层防护：工具调用时按 visibility 动态拦截，兜底 restrict deny 快照的 fail-open。
  // 拦所有 managed mcp 工具（不只 OM）：agent 没 allow 的 server，调用时拒绝。
  guardToolVisibility() {
    this.ctx.tools.guard((exec) => {
      const name = exec.name
      if (!name.startsWith('mcp__')) return undefined
      const server = name.split('__')[1]
      if (!this.storage.mcps.has(server)) return undefined // 非 managed mcp（别的插件），dg 不管
      const sid = exec.agent?.session?.header?.id
      const agentId = sid ? this.storage.sessionAgent.get(sid) : undefined
      if (!agentId) return `无权访问 MCP "${server}"` // 非 dg 的 agent，拒绝（我们的工具只给我们的 preset）
      const vis = this.storage.visibility.get(agentId) ?? { mcp: [] }
      if ((vis.mcp ?? []).includes(server)) return undefined
      return `无权访问 MCP "${server}"`
    })
  }

  // deny 黑名单：deny = OPC 管理的 mcp 全集 − 这个 agent 的 allow，用精确工具名（restrict 不接受通配符）。
  // 只管我们注册的 mcp（storage.mcps），opc-editor / dsh 内置 / 别的插件不碰。
  deniedTools(id) {
    const vis = this.storage.visibility.get(id) ?? { mcp: [] }
    const allowedMcp = new Set(vis.mcp)
    const managed = new Set(this.storage.mcps.keys())
    const view = this.ctx.tools.view(undefined)
    return [...(view.knownNames ?? [])].filter((t) => {
      if (!t.startsWith('mcp__')) return false
      const server = t.split('__')[1]
      return managed.has(server) && !allowedMcp.has(server)
    })
  }

  // 委派硬边界（学 dsh-agent-teams 的 guardSubagentCreation）：wrap ctx.subagents.startActivation，
  // 在 spawn 前校验 parent 的 delegation 关系——parent 只能委派给它 delegation 里的 to。
  guardDelegation() {
    const runtime = this.ctx.subagents
    if (typeof runtime.startActivation !== 'function') return
    const original = runtime.startActivation.bind(runtime)
    const guarded = async (spec) => {
      const parent = spec?.parent
      const target = spec?.agentPreset
      const provider = spec?.provider
      const parentId = parent ? this.storage.sessionAgent.get(parent.id) : undefined
      // 只对 opc 管理的 agent 校验（父级是 analyst 等 business agent）。
      // 只对 spawn 校验：fork / 外部后端（acp/codex/sdk 等）本来就不带 agentPreset，是合法路径。
      if (parentId && this.storage.agentList[parentId] && provider === 'spawn') {
        if (target === undefined) {
          throw new Error(`无名委派禁止: ${parentId} 委派必须带 agent_preset`)
        }
        const allow = this.storage.delegation.filter((d) => d && d.from === parentId).map((d) => d.to)
        if (!allow.includes(target)) {
          throw new Error(`委派越界: ${parentId} 不能委派给 ${target}`)
        }
      }
      return original(spec)
    }
    runtime.startActivation = guarded
  }

  // 统一装配入口：不管 agent 从哪条路建出来（mount 或 select），可见性 + session→agent 映射
  // 都在这收口。onAgentCreated / onPresetSelected 都调它。不再动 cwd。
  assemble(agent, id) {
    const sid = agent.session?.header?.id ?? id
    this.storage.sessionAgent.set(sid, id)
    this.applyVisibility(agent.ctx, sid, id)
  }

  // agent/created hook：不管 agent 从哪条路建出来（dsh web 旁路 or claw-opc openSession），
  // 在这里统一触发装配。agent id = 它挂的 preset（composedPreset），不靠 cwd 推断。
  async onAgentCreated(agent) {
    await this.restoreRuntimePromise
    let id = null
    try {
      id = this.ctx.agentPresets.composedPreset?.(agent.ctx) ?? null
    } catch {
      id = null
    }
    if (!id || !this.storage.agentList[id]) return
    this.assemble(agent, id)
  }

  // 捕获 blank 阶段切换 preset（agent-preset/selected）：可见性 + 委派跟着新 preset 走。
  async onPresetSelected(session, agentPreset) {
    await this.restoreRuntimePromise
    if (!agentPreset || !this.storage.agentList[agentPreset]) return
    const sid = session?.header?.id
    const agent = sid ? this.ctx.agents.get(sid) : null
    if (!agent) return
    this.assemble(agent, agentPreset)
  }

  // 用账号调 dsh-im inject，把账号绑到专门 session（sid）。
  async injectMatrix(sid, acct) {
    if (!this.dshIm || typeof this.dshIm.inject !== 'function') return
    try {
      await this.dshIm.inject(sid, 'matrix', {
        homeserver: acct.homeserver,
        userId: acct.userId,
        password: acct.password,
      })
    } catch (e) {
      console.error(`[dsh-governance] inject matrix session ${sid} 失败:`, e?.message ?? e)
    }
  }

  // 清理 matrix 接入（删 bot + 拆线），删 agent 时调用。按专门 session 拆线。
  async deleteMatrix(sid) {
    if (!this.dshIm || typeof this.dshIm.delete !== 'function') {
      console.log('[dsh-governance] deleteMatrix 跳过: dshIm=', typeof this.dshIm, 'delete=', typeof this.dshIm?.delete)
      return
    }
    try {
      const r = await this.dshIm.delete(sid, 'matrix')
      console.log('[dsh-governance] deleteMatrix', sid, '结果:', JSON.stringify(r))
    } catch (e) {
      console.error(`[dsh-governance] delete matrix session ${sid} 失败:`, e?.message ?? e)
    }
  }

  async listSkills() {
    const list = await this.ctx.skills.list()
    return list.map((s) => ({
      name: s.name,
      description: s.description,
      source: s.source,
      modelInvocable: s.invocation?.modelInvocable,
      userInvocable: s.invocation?.userInvocable,
    }))
  }

  async readSkill(name) {
    const skill = await this.ctx.skills.get(name)
    if (!skill) throw Object.assign(new Error(`skill ${name} not found`), { status: 404 })
    return { name: skill.name, description: skill.description, content: skill.content }
  }

  async readAgentFile(id, name) {
    const content = this.storage.provisionStore.get(id)?.[name]
    if (content === undefined) throw Object.assign(new Error(`file ${name} not found`), { status: 404 })
    return { id, name, content }
  }

  async writeAgentFile(id, name, body) {
    if (!this.storage.agentList[id]) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    // persona 内容写 provisionStore（store），不写 workspace/cwd。
    const files = { ...(this.storage.provisionStore.get(id) ?? {}), [name]: body?.content ?? '' }
    this.storage.provisionStore.set(id, files)
    const state = readState(this.storage.currentStatePath)
    state.provision = Object.fromEntries(this.storage.provisionStore)
    writeState(state, this.storage.currentStatePath)
    // 任何 provision 调用都刷新 preset（persona 内容进 persona 插件 prefix）。
    await this.registerPreset(id)
    return { id, name }
  }

  async listAgentFiles(id) {
    const files = this.storage.provisionStore.get(id) ?? {}
    return { id, files: Object.keys(files).map((name) => ({ name, path: name })) }
  }

  // 列某 agent 的所有 session，供 UI 单击 agent 跳转到 dsh 会话窗口。
  // 归属判断：内存 sessionAgent（实时准确）优先，其次 header.agentPreset（持久化）。
  async listAgentSessions(agentId) {
    const sessions = await this.ctx.sessionQuery.listSessions()
    const out = []
    for (const s of sessions) {
      const sid = s.header.id
      const owner = this.storage.sessionAgent.get(sid) ?? s.header?.agentPreset ?? null
      if (owner !== agentId) continue
      let title
      try {
        title = (await this.ctx.sessionQuery.readTitle(sid))?.title
      } catch {
        title = undefined
      }
      out.push({
        id: sid,
        createdAt: s.header.createdAt ?? null,
        live: s.live,
        persisted: s.persisted,
        title: title ?? null,
      })
    }
    out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return { agentId, sessions: out }
  }

  async debugSessions() {
    const liveIds = this.ctx.agents.list().map((a) => a.id)
    const sessions = await this.ctx.sessionQuery.listSessions()
    return {
      liveAgents: liveIds,
      sessions: sessions.map((s) => ({
        id: s.header?.id ?? '?',
        live: s.live,
        persisted: s.persisted,
        cwd: s.header?.cwd ?? null,
        agentPreset: s.header?.agentPreset ?? null,
      })),
    }
  }

  // 调试：列每个 preset 挂的模块（看 tool-subagent 是否挂上）。
  debugPresets() {
    const out = []
    for (const id of Object.keys(this.storage.agentList)) {
      try {
        const insp = this.ctx.agentPresets.inspectCompositions?.() ?? []
        out.push({ id, compositions: insp })
      } catch (e) {
        out.push({ id, error: String(e?.message ?? e) })
      }
    }
    return out
  }

  async listTools() {
    // 列真实全局工具名（含 mcp-client 注册的 `mcp__<server>__<tool>`）。
    const names = new Set()
    const view = this.ctx.tools.view(undefined)
    for (const n of view.restrictableNames ?? []) names.add(n)
    return [...names].sort()
  }

  // 查 agent 运行时状态（listAgents 用）。
  agentStatus(id) {
    return this.ctx.agents.get(id)?.status ?? 'idle'
  }

  // 查 dsh 引擎里这个 session（agent 实例）是否存在。
  hasSession(sid) {
    return !!this.ctx.agents.get(sid)
  }

  // 拓扑变化时 emit 事件，client 订阅后实时刷新（替代轮询）。
  emitTopology() {
    try { this.ctx?.emit?.('dsh-governance:topology-changed', {}) } catch { /* noop */ }
  }

  // 通知 dsh 重拉 preset roster（程序化 register 不自动同步，commit 后下拉会漏新 preset）。
  emitToolsChange() {
    try { this.ctx?.emit?.('tools/change') } catch { /* noop */ }
  }

  // debug：subagents provider / 全局 subagent 类工具名。
  debugSubagents() {
    const out = {}
    try {
      const sp = this.ctx.subagents?.getProvider?.('spawn')
      out.spawnProvider = sp ? { name: sp.name } : null
    } catch (e) {
      out.spawnProviderError = String(e?.message ?? e)
    }
    const view = this.ctx.tools.view(undefined)
    out.globalSubagentLike = [...(view.restrictableNames ?? [])].filter((t) => t.includes('subagent'))
    out.knownSubagentLike = [...(view.knownNames ?? [])].filter((t) => t.includes('subagent'))
    return out
  }

  // debug：列 dsh 侧已注册的 preset。
  async listPresets() {
    return await this.ctx.agentPresets.list().catch((e) => [{ error: String(e?.message ?? e) }])
  }

  // debug：列某 session 的可见工具（visible + restrictable）。
  async debugSessionTools(sid) {
    const agent = this.ctx.agents.get(sid)
    if (!agent) return null
    // agent 实例本身就是 scope key（createScope(loopCtx, this) 的 key = this = agent），
    // 不依赖 scopeOf（dsh-governance 的 dsh-scope 与宿主 dsh-scope 是不同物理文件，symbol 不匹配）。
    const view = agent.ctx.tools.view(agent)
    return {
      visible: [...(view.visible?.keys() ?? [])].sort(),
      restrictable: [...(view.restrictableNames ?? [])].sort(),
    }
  }
}
