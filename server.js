// HTTP 无状态治理 API。每个请求独立处理，不维护连接状态。
//
// 路由契约（claw-opc 调用面）：
//   GET    /health
//   GET    /agents                 列常驻 agent
//   POST   /agents                 新建常驻 agent（插件持有 handle）
//   PUT    /agents/:id             更新 agent（delete + create，改 model）
//   DELETE /agents/:id             删除 agent
//   GET    /agents/mcp             读所有 agent 的工具授权（allow/deny）
//   GET    /agents/:id/mcp         列该 agent 的工具授权
//   PUT    /agents/:id/mcp         设置该 agent 的工具授权（allow/deny）
//   POST   /sessions/:id/prompt    提交 prompt（agent.followup）
//   GET    /sessions/:id/status    查 run 状态
//   GET    /sessions/:id/messages  读会话消息历史
//   GET    /skills                 列 skill
//   GET    /skills/:name           读 skill 定义
//   GET    /skills-allowlist       读所有 agent 的 skill 白名单
//   PUT    /agents/:id/skills      设置该 agent 的 skill 白名单
//   GET    /delegation             列委派关系
//   PUT    /delegation             设置委派关系（allow_agents 目标态）
//   GET    /a2a                    读 A2A 目标态（inbound/outbound/sendTargets）
//   PUT    /a2a                    设置 A2A 目标态（sendTargets 白名单）
//   POST   /delegate               委派执行（sendTargets 白名单校验 + followup 投目标 agent）
//   GET    /crons                  列 cron
//   POST   /crons                  建 cron
//   PUT    /crons/:id              改 cron
//   DELETE /crons/:id              删 cron
//   GET    /tools                  列全局工具名（tools catalog）
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename, normalize } from 'node:path'
import YAML from 'yaml'
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import skillRegistry from '@deepseek-ai/dsh-skill'
import * as toolSubagent from '@deepseek-ai/dsh-tool-subagent'

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
// Windows 的 homedir/DSH_HOME 是反斜杠，dsh web UI / ctx.fs 拿 / 当分隔符匹配会失败；
// opc 自己的工作目录（workspaces/skills）统一用正斜杠形态。
const DSH_HOME_FWD = DSH_HOME.replace(/\\/g, '/')
const PROFILE = process.env.DSH_PROFILE ?? 'web'
const PATCH_PATH = join(DSH_HOME, 'profiles', PROFILE, 'cordis.patch.yml')
// opc 自己的持久化数据（mcp 定义 / agent 清单 / 授权可见性 / 委派）存独立 JSON，
// 不混进 cordis.patch.yml（那里 `- id: X` 是 cordis 的「覆盖已有 entry」语义，会报 entry not found）。
const STATE_PATH = join(DSH_HOME, 'opc-state.json')

// dsh/cordis 用 `!!js` 作为 loader 表达式（如 disabled: !!js process.platform === 'win32'）。
// yaml 库默认不认识这个 tag，会把它降级成普通字符串、序列化时丢掉 `!!js`。这里注册一个
// 原样保留的 tag，让 readPatch/writePatch 不破坏 cordis.patch.yml 里的 !!js。
const jsTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (str) => ({ __js: str }),
  // stringify 只返回「值」，!!js 前缀由 yaml 库按 tag 自动加。
  stringify: (item) => String(item.value?.__js ?? item.value),
}
const YAML_OPTS = { customTags: [jsTag] }

// preset：persona("你是{id}") + agent-instructions（读工作目录下的 provision md）+ 基础工具
// + 委派工具（tool-subagent）+ per-agent skill（skill-filesystem customSkillDirs = 该 agent 的 skill 目录）。
// mcp 全局注册（顶层 insert）不进 preset；skill 每 agent 单独挂（单独设置）。
function presetPlugins(id, delegation = []) {
  const allow = delegation.filter((d) => d && d.from === id).map((d) => d.to).filter(Boolean)
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: `你是 ${id}` } },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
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
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { customSkillDirs: [agentSkillDir(id)] } },
    { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    // tool-subagent 不挂 preset：preset scope 拿不到 spawn provider，工具注册不上。
    // 委派工具全局挂（constructor），per-agent 边界由 guardDelegation 拦截 startActivation 硬校验。
  ]
}

// agent 的 skill 目录（per-agent 单独设置）：skill 文件写这里，preset 的 skill-filesystem 只扫这里。
function agentSkillDir(id) {
  return join(DSH_HOME_FWD, 'skills', id)
}

// 复刻 dsh session-persistence-jsonl 的 projectKey：cwd → 存档目录名（--<slug>--）。
// 规则：/ \ : → -（连续合并），安全字符保留，其余 → ~XXXX，去开头 -，前后包 --，截 251。
// 这样删 agent 时能按 workspace 精确定位它的存档目录（而不是按 sessionId 前缀瞎猜）。
function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (const ch of cwd) {
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

function readPatch() {
  if (!existsSync(PATCH_PATH)) return []
  return YAML.parse(readFileSync(PATCH_PATH, 'utf8'), YAML_OPTS) ?? []
}

function writePatch(patch) {
  writeFileSync(PATCH_PATH, YAML.stringify(patch, YAML_OPTS), 'utf8')
}

function readState() {
  if (!existsSync(STATE_PATH)) return {}
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8'))
  } catch {
    return {}
  }
}

function writeState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8')
}

function mcpConfig(name, server) {
  // startupTimeoutMs：一次连接 + 初始工具同步的预算。不设的话连不上的 server 会挂住
  // `await connection.ready`，restorePresets 卡住、openSession 跟着卡。5s 够连上正常 server。
  const base = { serverName: name, toolCallTimeoutMs: 60000, failOnStartupError: false, startupTimeoutMs: 5000 }
  if (server?.transport === 'stdio' || server?.command) {
    return {
      ...base,
      transport: 'stdio',
      command: server?.command ?? '',
      args: server?.args ?? [],
      env: {},
      cwd: server?.cwd ?? process.cwd(),
    }
  }
  return { ...base, transport: 'streamable-http', url: server?.url ?? '', headers: {} }
}

// opc 持久化状态存独立 JSON（STATE_PATH），不混进 cordis.patch.yml。
function readMcpDefs() {
  return readState().mcps ?? {}
}

function writeMcpDefs(servers) {
  const state = readState()
  state.mcps = servers
  writeState(state)
}

function readAgentList() {
  return readState().agents ?? {}
}

function writeAgentList(agents) {
  const state = readState()
  state.agents = agents
  writeState(state)
}

function readVisibility() {
  return readState().visibility ?? {}
}

function writeVisibility(vis) {
  const state = readState()
  state.visibility = Object.fromEntries(vis)
  writeState(state)
}

export class Governance {
  constructor(ctx) {
    this.ctx = ctx
    this.handles = new Map() // sessionId -> AgentHandle（编程式 create 持有，保持常驻）
    this.sessionAgent = new Map() // sessionId -> agentId（session 归属哪个 agent）
    this.presetDisposers = new Map() // agentId -> preset disposer（register 的返回值）
    this.restrictDisposers = new Map() // sessionId -> tools.restrict disposer（可见性）
    this.visibility = new Map(Object.entries(readVisibility())) // agentId -> { mcp, skills }（授权可见性，从 cordis.patch.yml 恢复）
    this.delegation = readState().delegation ?? [] // 委派目标态 [{ from, to }]
    this.a2a = { inbound: [], outbound: {}, sendTargets: {} } // A2A 目标态（存储）
    this.crons = new Map() // id -> cron 定义（存储）
    this.skillStore = new Map(Object.entries(readState().skills ?? {})) // slug -> { name, content, description }（skill 内容）
    this.mcps = new Map(Object.entries(readMcpDefs())) // name -> McpServer 定义
    this.agentList = readAgentList() // agentId -> { cwd, model }
    this.sidebarVisible = readState().sidebarVisible ?? false // 治理拓扑侧边栏入口显示/隐藏
    this.dshIm = null // dsh-im Service（ctx.inject(['dshIm']) 就绪后填充）
    this.mcpFibers = new Map() // name -> mcp-client fiber（ctx.plugin 挂载，dispose 卸载）
    this.ctx.plugin(skillRegistry) // 全局挂 skill 注册表（一次，preset 里只挂 provider + tool）
    // 委派工具全局挂（preset scope 挂 tool-subagent 拿不到 spawn provider，只有全局挂能注册 subagent 工具）。
    // allowedAgentPresets = 全部 agent（模型可选白名单），真正的 per-agent 边界在 guardDelegation 里
    // 拦截 startActivation 做硬校验（parent 只能委派给它 delegation 里的 to）。
    this.ctx.plugin(toolSubagent, { provider: 'spawn', toolName: 'subagent', allowedAgentPresets: Object.keys(this.agentList) })
    this.guardDelegation()
    this.restorePromise = this.restorePresets() // 重启后重新挂 mcp-client + 重新注册 preset + 初始化可见性
  }

  // 重启恢复：mcp-client 是 ctx.plugin 挂的、preset 是内存 register 的，重启都丢；读清单重建。
  // await mcp-client 的 fiber：mcp-client apply 里 `await connection.ready`（初始连接 + 工具同步），
  // 所以 await 到这里等于等该 server 的工具全部注册完，openSession 时 allow 快照才不会漏。
  async restorePresets() {
    // 并行挂 9 个 mcp-client：串行 await 会把每个 server 的 startup 超时累加（连不上的各等 5s，
    // 9 个串起来就是几十秒）。并行后总耗时 = 最慢那一个，而不是之和。
    await Promise.all([...this.mcps].map(async ([name, server]) => {
      try {
        const fiber = await this.ctx.plugin(mcpClient, mcpConfig(name, server))
        this.mcpFibers.set(name, fiber)
      } catch (e) {
        console.error(`[dsh-governance] 恢复 mcp ${name} 失败:`, e?.message ?? e)
      }
    }))
    for (const id of Object.keys(this.agentList)) {
      try {
        await this.registerPreset(id)
      } catch (e) {
        console.error(`[dsh-governance] 恢复 preset ${id} 失败:`, e?.message ?? e)
      }
      if (!this.visibility.has(id)) this.visibility.set(id, { mcp: [], skills: [] })
    }
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const method = req.method ?? 'GET'
    // CORS：client 插件在 dsh web（3080）跨域读 18795，放开跨域。
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    if (method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    try {
      await this.route(method, url.pathname, req, res)
    } catch (e) {
      this.send(res, e?.status ?? 500, { error: String(e?.message ?? e) })
    }
  }

  send(res, code, body) {
    const data = JSON.stringify(body)
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
    })
    res.end(data)
  }

  async readJson(req) {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    if (!raw) return {}
    try {
      return JSON.parse(raw)
    } catch {
      throw Object.assign(new Error('invalid JSON'), { status: 400 })
    }
  }

  // 治理拓扑（供 UI 可视化）：agent + capability + 委派边 + 授权边 + matrix 专门 session。
  async topology() {
    const agents = Object.keys(this.agentList).map((id) => ({
      id,
      model: this.agentList[id]?.model,
      matrixSessionId: `matrix-${id}`,
    }))
    const capabilities = [...this.mcps.keys()].map((name) => ({ id: name, kind: 'mcp' }))
    const delegation = this.delegation.map((d) => ({ from: d.from, to: d.to }))
    const capabilityAllow = []
    for (const [agentId, vis] of this.visibility) {
      for (const mcp of vis.mcp ?? []) {
        capabilityAllow.push({ agent: agentId, capability: mcp })
      }
    }
    return { agents, capabilities, delegation, capabilityAllow }
  }

  // 拓扑变化时 emit 事件，client 订阅后实时刷新（替代轮询）。
  emitTopology() {
    try { this.ctx?.emit?.('dsh-governance:topology-changed', {}) } catch { /* noop */ }
  }

  // 侧边栏入口可见性（client 插件读/写）。
  getSidebarVisible() {
    return { visible: this.sidebarVisible }
  }

  setSidebarVisible(body) {
    this.sidebarVisible = !!body?.visible
    const state = readState()
    state.sidebarVisible = this.sidebarVisible
    writeState(state)
    return { visible: this.sidebarVisible }
  }

  async route(method, pathname, req, res) {
    if (pathname === '/health') return this.send(res, 200, { ok: true, v: 'reloaded-2' })

    if (pathname === '/topology') {
      if (method === 'GET') return this.send(res, 200, await this.topology())
    }

    if (pathname === '/sidebar-visibility') {
      if (method === 'GET') return this.send(res, 200, this.getSidebarVisible())
      if (method === 'PUT') return this.send(res, 200, this.setSidebarVisible(await this.readJson(req)))
    }

    if (pathname === '/agents') {
      if (method === 'GET') return this.send(res, 200, { agents: await this.listAgents() })
      if (method === 'POST') return this.send(res, 201, await this.createAgent(await this.readJson(req)))
    }
    if (pathname === '/agents/mcp') {
      if (method === 'GET') return this.send(res, 200, await this.listAllRestrictions())
    }

    let m = pathname.match(/^\/agents\/([^/]+)\/mcp$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'GET') return this.send(res, 200, await this.listAgentMcp(id))
      if (method === 'PUT') return this.send(res, 200, await this.setAgentMcp(id, await this.readJson(req)))
    }
    m = pathname.match(/^\/agents\/([^/]+)\/matrix$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'GET') return this.send(res, 200, this.getMatrixAccount(id))
      if (method === 'PUT') return this.send(res, 200, await this.saveMatrixAccount(id, await this.readJson(req)))
    }
    m = pathname.match(/^\/agents\/([^/]+)\/skills$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'GET') return this.send(res, 200, await this.listAgentSkills(id))
      if (method === 'PUT') return this.send(res, 200, await this.setAgentSkills(id, await this.readJson(req)))
    }
    m = pathname.match(/^\/agents\/([^/]+)\/sessions$/)
    if (m && method === 'POST') {
      const id = decodeURIComponent(m[1])
      return this.send(res, 201, await this.openSession(id))
    }
    m = pathname.match(/^\/agents\/([^/]+)\/files\/(.+)$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      const name = decodeURIComponent(m[2])
      if (method === 'GET') return this.send(res, 200, await this.readAgentFile(id, name))
      if (method === 'PUT') return this.send(res, 200, await this.writeAgentFile(id, name, await this.readJson(req)))
    }
    m = pathname.match(/^\/agents\/([^/]+)\/files$/)
    if (m && method === 'GET') return this.send(res, 200, await this.listAgentFiles(decodeURIComponent(m[1])))

    m = pathname.match(/^\/agents\/([^/]+)$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'DELETE') return this.send(res, 200, await this.deleteAgent(id))
      if (method === 'PUT') return this.send(res, 200, await this.updateAgent(id, await this.readJson(req)))
    }

    if (pathname === '/skills') {
      if (method === 'GET') return this.send(res, 200, { skills: await this.listSkills() })
      if (method === 'POST') return this.send(res, 201, await this.createSkill(await this.readJson(req)))
    }
    if (pathname === '/skills-allowlist') {
      if (method === 'GET') return this.send(res, 200, { allowlist: Object.fromEntries([...this.visibility].map(([id, v]) => [id, v.skills ?? []])) })
    }
    m = pathname.match(/^\/skills\/([^/]+)$/)
    if (m && method === 'GET') return this.send(res, 200, await this.readSkill(decodeURIComponent(m[1])))

    if (pathname === '/delegation') {
      if (method === 'GET') return this.send(res, 200, { delegation: this.delegation })
      if (method === 'PUT') return this.send(res, 200, { delegation: await this.setDelegation(await this.readJson(req)) })
    }

    if (pathname === '/a2a') {
      if (method === 'GET') return this.send(res, 200, this.a2a)
      if (method === 'PUT') return this.send(res, 200, await this.setA2a(await this.readJson(req)))
    }


    if (pathname === '/crons') {
      if (method === 'GET') return this.send(res, 200, { crons: [...this.crons.values()] })
      if (method === 'POST') return this.send(res, 201, await this.createCron(await this.readJson(req)))
    }
    m = pathname.match(/^\/crons\/([^/]+)$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'PUT') return this.send(res, 200, await this.updateCron(id, await this.readJson(req)))
      if (method === 'DELETE') return this.send(res, 200, await this.deleteCron(id))
    }

    if (pathname === '/tools') {
      if (method === 'GET') return this.send(res, 200, { tools: await this.listTools() })
    }

    if (pathname === '/debug/sessions') {
      if (method === 'GET') return this.send(res, 200, { sessions: await this.debugSessions() })
    }
    if (pathname === '/debug/presets') {
      if (method === 'GET') return this.send(res, 200, { presets: this.debugPresets() })
    }
    if (pathname === '/debug/subagents') {
      if (method === 'GET') {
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
        return this.send(res, 200, out)
      }
    }
    if (pathname === '/debug/preset-list') {
      if (method === 'GET') {
        const list = await this.ctx.agentPresets.list().catch((e) => [{ error: String(e?.message ?? e) }])
        return this.send(res, 200, { presets: list })
      }
    }
    m = pathname.match(/^\/debug\/session\/([^/]+)\/tools$/)
    if (m && method === 'GET') {
      const sid = decodeURIComponent(m[1])
      const agent = this.ctx.agents.get(sid)
      if (!agent) return this.send(res, 404, { error: 'agent not found' })
      // agent 实例本身就是 scope key（createScope(loopCtx, this) 的 key = this = agent），
      // 不依赖 scopeOf（dsh-governance 的 dsh-scope 与宿主 dsh-scope 是不同物理文件，symbol 不匹配）。
      const view = agent.ctx.tools.view(agent)
      return this.send(res, 200, {
        visible: [...(view.visible?.keys() ?? [])].sort(),
        restrictable: [...(view.restrictableNames ?? [])].sort(),
      })
    }

    if (pathname === '/mcp') {
      if (method === 'GET') return this.send(res, 200, { mcps: Object.fromEntries(this.mcps) })
      if (method === 'PUT') return this.send(res, 200, await this.setMcp(await this.readJson(req)))
    }

    this.send(res, 404, { error: 'not found' })
  }

  // ---- agent ----

  async listAgents() {
    return Object.keys(this.agentList).map((id) => ({
      id,
      status: this.ctx.agents.get(id)?.status ?? 'idle',
    }))
  }

  async createAgent(body) {
    const { id, model, cwd } = body ?? {}
    if (!id) throw Object.assign(new Error('missing id'), { status: 400 })
    if (this.agentList[id]) return { code: 'already_exists', id }

    // 治理两个动作之一：建 preset（persona "你是{id}" + 基础工具）
    await this.registerPreset(id)
    // 治理两个动作之二：建工作目录（provision md 放这里，agent-instructions 读）。
    // 固定在 DSH_HOME 下，不随 dsh 启动目录漂移。
    const dir = cwd ?? join(DSH_HOME_FWD, 'workspaces', id)
    mkdirSync(dir, { recursive: true })
    // 授权可见性（初始无授权 mcp/skill）
    this.visibility.set(id, { mcp: [], skills: [] })
    // 存 agent 清单（preset + 工作目录 的真相源）
    this.agentList[id] = { cwd: dir, model: model ?? 'deepseek-flash' }
    writeAgentList(this.agentList)
    this.emitTopology()
    return { code: 'created', id }
  }

  // 开 session：用 preset + 工作目录 + 可见性 创建 agent 实例。一个 agent（清单）可开多个 session。
  async openSession(id, sessionId) {
    await this.restorePromise // 等 mcp 工具全部同步完再开 session，allow 快照不漏授权 mcp
    const info = this.agentList[id]
    if (!info) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    const sid = sessionId ?? `${id}-${randomUUID()}`
    const handle = await this.ctx.agents.create({
      sessionId: sid,
      agentOptions: { provider: 'deepseek-account', model: info.model },
      meta: { cwd: info.cwd },
      setup: async (agentCtx) => {
        await this.ctx.agentPresets.mount(agentCtx, id)
        this.applyVisibility(agentCtx, sid, id)
      },
    })
    this.handles.set(sid, handle)
    this.sessionAgent.set(sid, id)
    return { sessionId: sid }
  }

  // dsh-im Service 就绪后填充（index.js 里 ctx.inject(['dshIm'], ...) 回调）。
  setDshIm(dshIm) {
    this.dshIm = dshIm
  }

  // 开专门 matrix session + 绑定（provision 时一次完成）。无状态：账号从 body 直接注入，不落 opc 侧状态。
  async saveMatrixAccount(agentId, body) {
    const acct = {
      userId: body?.userId,
      password: body?.password,
      homeserver: body?.homeserver,
    }
    // 专门 matrix session：约定命名（matrix-<agentId>），专供 matrix 聊天，隔离于日常 session。
    const sid = `matrix-${agentId}`
    try {
      await this.openSession(agentId, sid)
      await this.injectMatrix(sid, acct)
    } catch (e) {
      console.error(`[dsh-governance] provision matrix ${agentId} 失败:`, e?.message ?? e)
    }
    this.emitTopology()
    return { agentId, sessionId: sid, ...acct }
  }

  // 无状态：不再维护 opc 侧 matrix 账号状态，恒视为「未 provision」，让实施每次走 provision。
  getMatrixAccount(_agentId) {
    return null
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

  // 注册 preset。preset 已存在时 register 会抛 Duplicate，直接忽略会导致定义（含 tool-subagent
  // 白名单）不更新——setDelegation 之后「重建 preset」就失效了。所以先拆旧的再注册新的。
  async registerPreset(id) {
    const meta = this.readAgentMeta(id)
    const old = this.presetDisposers.get(id)
    if (old) {
      await old().catch(() => {})
      this.presetDisposers.delete(id)
    }
    const disposer = await this.ctx.agentPresets.register({
      id,
      ...(meta.name ? { name: meta.name } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      plugins: presetPlugins(id, this.delegation),
    })
    this.presetDisposers.set(id, disposer)
  }

  // 从 agent 的 AGENTS.md 提取 name（第一行标题中文名）和 description（## 职责 摘要），
  // 供 registerPreset 填进 PresetDefinition，让 subagent 白名单引导带上「谁 + 干嘛」。
  readAgentMeta(id) {
    const cwd = this.agentList[id]?.cwd
    if (!cwd) return { name: '', description: '' }
    const path = join(cwd, 'AGENTS.md')
    if (!existsSync(path)) return { name: '', description: '' }
    const content = readFileSync(path, 'utf8')
    const nameMatch = content.match(/^#\s*([^\n（(]+)/)
    const name = nameMatch ? nameMatch[1].trim() : ''
    const descMatch = content.match(/##\s*职责\s*\n([\s\S]*?)(?=\n##|$)/)
    const description = descMatch ? descMatch[1].trim() : ''
    return { name, description }
  }

  // 应用可见性：用 allow 白名单（fail-closed），不是 deny 黑名单（fail-open）。
  // mcp 工具是 mcp-client 异步连接 server 后「陆续注册」的：deny 快照会漏掉后来才注册的
  // 未授权 mcp，agent 就能看到它们（竞态）；allow 快照则把「不在白名单里」的后注册工具
  // 自动排除，天然 fail-closed。subagent 现在全局挂了（constructor），全局 view 含 subagent。
  applyVisibility(agentCtx, sessionId, agentId) {
    const old = this.restrictDisposers.get(sessionId)
    if (old) old()
    const disposer = agentCtx.tools.restrict({ allow: this.allowedTools(agentId) })
    this.restrictDisposers.set(sessionId, disposer)
  }

  // allow 白名单：非 mcp 工具（含 subagent/基础工具）+ 授权 mcp 工具（mcp__<server>__<tool>）。
  allowedTools(id) {
    const vis = this.visibility.get(id) ?? { mcp: [] }
    const allowedMcp = new Set(vis.mcp)
    const view = this.ctx.tools.view(undefined)
    const all = [...(view.restrictableNames ?? [])]
    return all.filter((t) => {
      if (!t.startsWith('mcp__')) return true
      return allowedMcp.has(t.split('__')[1])
    })
  }

  // 委派硬边界（学 dsh-agent-teams 的 guardSubagentCreation）：wrap ctx.subagents.startActivation，
  // 在 spawn 前校验 parent 的 delegation 关系——parent 只能委派给它 delegation 里的 to。
  // allowedAgentPresets 只是模型可选白名单（全局一套），真正的 per-agent 边界在这里拦截。
  guardDelegation() {
    const runtime = this.ctx.subagents
    if (typeof runtime.startActivation !== 'function') return
    const original = runtime.startActivation.bind(runtime)
    const guarded = async (spec) => {
      const parent = spec?.parent
      const target = spec?.agentPreset
      const provider = spec?.provider
      const parentId = parent ? this.sessionAgent.get(parent.id) : undefined
      // 只对 opc 管理的 agent 校验（父级是 analyst 等 business agent）。
      // 只对 spawn 校验：fork / 外部后端（acp/codex/sdk 等）本来就不带 agentPreset，是合法路径，
      // 一刀切禁「无名」会误伤它们。要堵的空子是「spawn 不带 agent_preset 继承父级分身」。
      if (parentId && this.agentList[parentId] && provider === 'spawn') {
        if (target === undefined) {
          throw new Error(`无名委派禁止: ${parentId} 委派必须带 agent_preset`)
        }
        const allow = this.delegation.filter((d) => d && d.from === parentId).map((d) => d.to)
        if (!allow.includes(target)) {
          throw new Error(`委派越界: ${parentId} 不能委派给 ${target}`)
        }
      }
      return original(spec)
    }
    runtime.startActivation = guarded
  }

  // 固定工作目录：不管 session 从哪条路建出来（dsh web 旁路 or openSession），
  // 一律把 working-directory 钉死到 ~/.dsh/workspaces/<id>，杜绝回落到 dsh 启动目录。
  async fixWorkingDirectory(agent, agentId) {
    const info = this.agentList[agentId]
    if (!info?.cwd) return
    const wd = this.ctx.workingDirectory
    if (!wd) return
    try {
      const current = normalize(wd.get(agent.session))
      const target = normalize(info.cwd)
      if (current !== target) {
        await wd.set(agent, info.cwd)
      }
    } catch (e) {
      console.error(`[dsh-governance] 固定工作目录 ${agentId} 失败:`, e?.message ?? e)
    }
  }

  // agent/created hook：不管 agent 从哪条路建出来（dsh web 旁路 or claw-opc openSession），
  // 在这里统一注入装配——可见性（restrict）是第一步；委派工具后续同样挂这里。
  // await restorePromise：等 mcp 工具同步完再 applyVisibility，allow 快照不漏授权 mcp。
  async onAgentCreated(agent) {
    await this.restorePromise
    const cwd = agent.session?.header?.cwd
    const wsRoot = join(DSH_HOME_FWD, 'workspaces')
    let id = null
    if (cwd && cwd.startsWith(wsRoot)) {
      id = basename(cwd) // openSession：cwd = ~/.dsh/workspaces/<id>
    } else {
      // dsh web 旁路：从 session 挂载的 preset 推断 agent id
      try {
        id = this.ctx.agentPresets.composedPreset?.(agent.ctx) ?? null
      } catch {
        id = null
      }
    }
    if (!id || !this.agentList[id]) return
    const sid = agent.session?.header?.id ?? id
    this.sessionAgent.set(sid, id)
    this.applyVisibility(agent.ctx, sid, id)
    this.fixWorkingDirectory(agent, id)
  }

  // 捕获 blank 阶段切换 preset（agent-preset/selected）：可见性 + 委派跟着新 preset 走。
  async onPresetSelected(session, agentPreset) {
    await this.restorePromise
    if (!agentPreset || !this.agentList[agentPreset]) return
    const sid = session?.header?.id
    const agent = sid ? this.ctx.agents.get(sid) : null
    if (!agent) return
    this.sessionAgent.set(sid, agentPreset)
    this.applyVisibility(agent.ctx, sid, agentPreset)
    this.fixWorkingDirectory(agent, agentPreset)
  }

  async updateAgent(id, body) {
    const info = this.agentList[id]
    if (!info) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    info.model = body?.model ?? info.model
    this.agentList[id] = info
    writeAgentList(this.agentList)
    // 改的是创建时参数，只对下次开 session 生效（已开的 session 保留旧参数）。
    return { id, model: info.model }
  }

  async deleteAgent(id) {
    const info = this.agentList[id]
    // 1. 拆除该 agent 的所有 session
    for (const [sid, aid] of [...this.sessionAgent]) {
      if (aid !== id) continue
      const handle = this.handles.get(sid)
      if (handle) await handle.dispose()
      this.handles.delete(sid)
      const r = this.restrictDisposers.get(sid)
      if (r) r()
      this.restrictDisposers.delete(sid)
      this.sessionAgent.delete(sid)
    }
    // 清理该 agent 的 matrix 接入（删 bot + 拆线），按专门 session 拆线。
    await this.deleteMatrix(`matrix-${id}`)
    // 2. 拆 preset disposer
    const pd = this.presetDisposers.get(id)
    if (pd) {
      await pd().catch(() => {})
      this.presetDisposers.delete(id)
    }
    // 3. 删可见性 + agent 清单
    this.visibility.delete(id)
    writeVisibility(this.visibility)
    if (info) {
      delete this.agentList[id]
      writeAgentList(this.agentList)
      // 清工作目录（provision md 随目录一起删）。只删 opc 自己的工作目录：
      // DSH_HOME/workspaces 下，或用户显式指定、且不在 DSH_HOME 数据区/启动目录的外部目录。
      const cwd = info.cwd
      const wsRoot = join(DSH_HOME_FWD, 'workspaces')
      const safe = cwd && (cwd.startsWith(wsRoot) || (!cwd.startsWith(DSH_HOME_FWD) && cwd !== process.cwd()))
      if (safe) {
        rmSync(cwd, { recursive: true, force: true })
      }
    }
    // 4. 清该 agent 的所有 session 历史存档：按 workspace 的 projectKey 定位存档目录，删整个目录。
    //    不用 handle.dispose（那是停 live agent），也不按 sessionId 前缀瞎猜。
    if (info?.cwd) {
      const projDir = join(DSH_HOME, 'sessions', projectKey(info.cwd))
      if (existsSync(projDir)) {
        rmSync(projDir, { recursive: true, force: true })
      }
    }
    this.emitTopology()
    return { id }
  }

  // ---- mcp / tool 授权 ----

  async listAllRestrictions() {
    const out = {}
    for (const [id, vis] of this.visibility) out[id] = { allow: (vis.mcp ?? []).map((n) => `${n}__*`) }
    return out
  }

  async listAgentMcp(id) {
    const names = this.visibility.get(id)?.mcp ?? []
    return { id, allow: names.map((n) => `${n}__*`) }
  }

  async setAgentMcp(id, body) {
    if (!this.agentList[id]) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    // allow 是 opc 的 mcp 授权规则：`{server}__*` 通配或精确 server 名；提取 server 名，
    // 只认 mcps 里有定义的。可见性由插件维护，改完对该 agent 所有 session 重新 restrict。
    const allow = body?.allow ?? []
    const names = allow
      .map((r) => (typeof r === 'string' && r.endsWith('__*') ? r.slice(0, -3) : r))
      .filter((n) => this.mcps.has(n))
    const vis = this.visibility.get(id) ?? { mcp: [], skills: [] }
    vis.mcp = names
    this.visibility.set(id, vis)
    writeVisibility(this.visibility)
    this.restrictAgentSessions(id)
    this.emitTopology()
    return { id, mcp: names }
  }

  // 对该 agent 的所有已开 session 重新应用可见性。
  restrictAgentSessions(agentId) {
    for (const [sid, aid] of this.sessionAgent) {
      if (aid !== agentId) continue
      const handle = this.handles.get(sid)
      if (handle) this.applyVisibility(handle.agent.ctx, sid, agentId)
    }
  }

  // ---- skill ----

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

  async listAgentSkills(id) {
    const skills = this.visibility.get(id)?.skills ?? []
    return { id, skills }
  }

  async createSkill(body) {
    const { slug, content, description } = body ?? {}
    if (!slug) throw Object.assign(new Error('missing slug'), { status: 400 })
    this.skillStore.set(slug, { name: slug, content: content ?? '', description: description ?? '' })
    // 持久化 skill 内容库（独立 JSON）。
    const state = readState()
    state.skills = Object.fromEntries(this.skillStore)
    writeState(state)
    return { slug }
  }

  async setAgentSkills(id, body) {
    if (!this.agentList[id]) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    const list = body?.skills ?? []
    // skill 文件写进该 agent 自己的 skill 目录（preset 的 skill-filesystem 只扫这里）。
    const dir = agentSkillDir(id)
    mkdirSync(dir, { recursive: true })
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.md')) continue
        const slug = f.slice(0, -3)
        if (!list.includes(slug)) rmSync(join(dir, f), { force: true })
      }
    }
    for (const slug of list) {
      const skill = this.skillStore.get(slug)
      if (!skill) continue
      const front = `---\nname: ${slug}\ndescription: ${skill.description ?? ''}\n---\n`
      writeFileSync(join(dir, `${slug}.md`), front + (skill.content ?? ''), 'utf8')
    }
    const vis = this.visibility.get(id) ?? { mcp: [], skills: [] }
    vis.skills = list
    this.visibility.set(id, vis)
    writeVisibility(this.visibility)
    this.restrictAgentSessions(id)
    return { id, skills: list }
  }

  // ---- 委派 + A2A ----

  async setDelegation(body) {
    this.delegation = body?.delegation ?? []
    const state = readState()
    state.delegation = this.delegation
    writeState(state)
    // 委派白名单变了，重建所有 preset（tool-subagent 的 allowedAgentPresets 跟着变）。
    for (const id of Object.keys(this.agentList)) {
      await this.registerPreset(id)
    }
    this.emitTopology()
    return this.delegation
  }

  async setA2a(body) {
    this.a2a = {
      inbound: body?.inbound ?? [],
      outbound: body?.outbound ?? {},
      sendTargets: body?.sendTargets ?? {},
    }
    return this.a2a
  }


  // ---- cron（存储，dsh 侧执行后续接入）----

  async createCron(body) {
    const id = body?.id ?? randomUUID()
    this.crons.set(id, { id, ...body })
    return { id }
  }

  async updateCron(id, body) {
    if (!this.crons.has(id)) throw Object.assign(new Error(`cron ${id} not found`), { status: 404 })
    this.crons.set(id, { ...this.crons.get(id), ...body, id })
    return { id }
  }

  async deleteCron(id) {
    this.crons.delete(id)
    return { id }
  }

  // ---- mcp servers（存储 + 读回；dsh 侧真正加载待接入 dsh-mcp-client）----

  async setMcp(body) {
    const { name, server, remove } = body ?? {}
    if (!name) throw Object.assign(new Error('missing name'), { status: 400 })
    const servers = readMcpDefs()
    if (remove) {
      delete servers[name]
      // 卸载 mcp-client（ctx.plugin 的 fiber dispose）
      const fiber = this.mcpFibers.get(name)
      if (fiber) {
        fiber.dispose()
        this.mcpFibers.delete(name)
      }
    } else {
      servers[name] = server ?? {}
      // 挂 mcp-client（ctx.plugin 程序化，不写 cordis.patch.yml）
      const fiber = this.ctx.plugin(mcpClient, mcpConfig(name, server))
      this.mcpFibers.set(name, fiber)
    }
    writeMcpDefs(servers)
    this.mcps = new Map(Object.entries(servers))
    // mcp 增删后，所有已开 session 的可见性白名单重算。
    for (const [sid, aid] of this.sessionAgent) {
      const handle = this.handles.get(sid)
      if (handle) this.applyVisibility(handle.agent.ctx, sid, aid)
    }
    this.emitTopology()
    return { name, remove: !!remove }
  }

  // ---- agent 文件（workspace 读写，ctx.fs）----

  async agentCwd(id) {
    return this.agentList[id]?.cwd
  }

  async readAgentFile(id, name) {
    const cwd = await this.agentCwd(id)
    if (!cwd) throw Object.assign(new Error(`agent ${id} has no workspace`), { status: 404 })
    const target = await this.ctx.fs.resolve(name, { cwd })
    const stat = await this.ctx.fs.stat(target)
    if (!stat) throw Object.assign(new Error(`file ${name} not found`), { status: 404 })
    const content = await this.ctx.fs.readText(target)
    return { id, name, content }
  }

  async writeAgentFile(id, name, body) {
    const cwd = await this.agentCwd(id)
    if (!cwd) throw Object.assign(new Error(`agent ${id} has no workspace`), { status: 404 })
    const target = await this.ctx.fs.resolve(name, { cwd })
    // per-call 指定 workspaceRoot = 该 agent 的 cwd（不全局改 sandbox-policy 的 config）。
    await this.ctx.fs.writeText(target, body?.content ?? '', undefined, undefined, {
      mode: 'workspace-write',
      workspaceRoot: cwd,
    })
    // 写 AGENTS.md 后重新注册 preset，让 name/description（职责摘要）带进 subagent 白名单引导。
    if (name === 'AGENTS.md' && this.agentList[id]) {
      await this.registerPreset(id)
    }
    return { id, name }
  }

  async listAgentFiles(id) {
    const cwd = await this.agentCwd(id)
    if (!cwd) return { id, files: [] }
    const target = await this.ctx.fs.resolve('.', { cwd })
    const entries = await this.ctx.fs.listDir(target)
    return { id, files: entries.map((e) => ({ name: e.name, path: e.name })) }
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
    for (const id of Object.keys(this.agentList)) {
      try {
        const insp = this.ctx.agentPresets.inspectCompositions?.() ?? []
        out.push({ id, compositions: insp })
      } catch (e) {
        out.push({ id, error: String(e?.message ?? e) })
      }
    }
    return out
  }

  // ---- tools catalog ----

  async listTools() {
    // 列真实全局工具名（含 mcp-client 注册的 `mcp__<server>__<tool>`）。
    const names = new Set()
    const view = this.ctx.tools.view(undefined)
    for (const n of view.restrictableNames ?? []) names.add(n)
    return [...names].sort()
  }
}
