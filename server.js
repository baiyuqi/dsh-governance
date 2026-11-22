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
import { join, basename } from 'node:path'
import YAML from 'yaml'

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
// Windows 的 homedir/DSH_HOME 是反斜杠，dsh web UI / ctx.fs 拿 / 当分隔符匹配会失败；
// opc 自己的工作目录（workspaces/skills）统一用正斜杠形态。
const DSH_HOME_FWD = DSH_HOME.replace(/\\/g, '/')
const PROFILE = process.env.DSH_PROFILE ?? 'web'
const PATCH_PATH = join(DSH_HOME, 'profiles', PROFILE, 'cordis.patch.yml')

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
// + 委派工具（tool-subagent，allowedAgentPresets = 该 agent 可委派给的 preset 白名单）。
// mcp 与 skill 是全局注册的（顶层 insert），不进 preset。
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
    ...(allow.length > 0
      ? [{ id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent', allowedAgentPresets: allow } }]
      : []),
  ]
}

// 全局 skill 插件（顶层 insert 一次，所有 agent 共享）：注册表 + filesystem 提供方 + skill 工具。
function globalSkillPlugins(skillDir) {
  return [
    { id: 'skill', name: '@deepseek-ai/dsh-skill' },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { customSkillDirs: [skillDir] } },
    { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
  ]
}

// 全局 skill 目录（所有 agent 共享的 skill 根）。固定在 DSH_HOME 下，不随 dsh 启动目录漂移。
function globalSkillDir() {
  return join(DSH_HOME_FWD, 'skills')
}

function readPatch() {
  if (!existsSync(PATCH_PATH)) return []
  return YAML.parse(readFileSync(PATCH_PATH, 'utf8'), YAML_OPTS) ?? []
}

function writePatch(patch) {
  writeFileSync(PATCH_PATH, YAML.stringify(patch, YAML_OPTS), 'utf8')
}

function mcpConfig(name, server) {
  const base = { serverName: name, toolCallTimeoutMs: 60000, failOnStartupError: false }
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

// mcp server 定义库持久化在 cordis.patch.yml 的 `opc-mcp` 条目（config.servers = name -> server）。
function readMcpDefs() {
  const patch = readPatch()
  for (const entry of patch) {
    if (entry && entry.id === 'opc-mcp') return entry.config?.servers ?? {}
  }
  return {}
}

function writeMcpDefs(servers) {
  const patch = readPatch()
  let entry = patch.find((e) => e && e.id === 'opc-mcp')
  if (!entry) {
    entry = { id: 'opc-mcp', config: {} }
    patch.push(entry)
  }
  entry.config = { servers }
  writePatch(patch)
}

// agent 清单持久化在 cordis.patch.yml 的 `opc-agent` 条目（config.agents = agentId -> { cwd, model }）。
function readAgentList() {
  const patch = readPatch()
  for (const entry of patch) {
    if (entry && entry.id === 'opc-agent') return entry.config?.agents ?? {}
  }
  return {}
}

function writeAgentList(agents) {
  const patch = readPatch()
  let entry = patch.find((e) => e && e.id === 'opc-agent')
  if (!entry) {
    entry = { id: 'opc-agent', config: {} }
    patch.push(entry)
  }
  entry.config = { agents }
  writePatch(patch)
}

// 授权可见性持久化在 cordis.patch.yml 的 `opc-visibility` 条目（config.agents = agentId -> { mcp, skills }）。
function readVisibility() {
  const patch = readPatch()
  for (const entry of patch) {
    if (entry && entry.id === 'opc-visibility') return entry.config?.agents ?? {}
  }
  return {}
}

function writeVisibility(vis) {
  const patch = readPatch()
  let entry = patch.find((e) => e && e.id === 'opc-visibility')
  if (!entry) {
    entry = { id: 'opc-visibility', config: {} }
    patch.push(entry)
  }
  entry.config = { agents: Object.fromEntries(vis) }
  writePatch(patch)
}

export class Governance {
  constructor(ctx) {
    this.ctx = ctx
    this.handles = new Map() // sessionId -> AgentHandle（编程式 create 持有，保持常驻）
    this.sessionAgent = new Map() // sessionId -> agentId（session 归属哪个 agent）
    this.presetDisposers = new Map() // agentId -> preset disposer（register 的返回值）
    this.restrictDisposers = new Map() // sessionId -> tools.restrict disposer（可见性）
    this.visibility = new Map(Object.entries(readVisibility())) // agentId -> { mcp, skills }（授权可见性，从 cordis.patch.yml 恢复）
    this.delegation = [] // 委派目标态 [{ from, to }]
    this.a2a = { inbound: [], outbound: {}, sendTargets: {} } // A2A 目标态（存储）
    this.crons = new Map() // id -> cron 定义（存储）
    this.skillStore = new Map() // slug -> { name, content, description }（skill 内容）
    this.mcps = new Map(Object.entries(readMcpDefs())) // name -> McpServer 定义（从 cordis.patch.yml 恢复）
    this.agentList = readAgentList() // agentId -> { cwd, model }（从 cordis.patch.yml 恢复）
    this.ensureWorkspaceRoot() // 覆盖 fs-sandbox 工作区根 = DSH_HOME/workspaces
    this.ensureGlobalSkill() // 全局 skill 注册（写一次 cordis.patch.yml）
    this.restorePresets() // 重启后重新注册 preset + 初始化可见性
  }

  // 重启恢复：preset 是内存 register 的，重启丢失；读 agentList 重新注册 + 初始化可见性。
  async restorePresets() {
    for (const id of Object.keys(this.agentList)) {
      try {
        await this.registerPreset(id)
      } catch (e) {
        console.error(`[opc-governance] 恢复 preset ${id} 失败:`, e?.message ?? e)
      }
      if (!this.visibility.has(id)) this.visibility.set(id, { mcp: [], skills: [] })
    }
  }

  // 确保全局 skill 插件（skill + skill-filesystem + tool-skill）已顶层 insert（所有 agent 共享）。
  ensureGlobalSkill() {
    const dir = globalSkillDir()
    mkdirSync(dir, { recursive: true })
    const patch = readPatch()
    const has = patch.some(
      (e) => e && e.insert && Array.isArray(e.insert) && e.insert.some((x) => x && x.id === 'skill-filesystem'),
    )
    if (!has) {
      patch.push({ insert: globalSkillPlugins(dir) })
      writePatch(patch)
    }
  }

  // 覆盖 sandbox-policy 的 mode + workspaceRoot。dsh 默认 workspaceRoot 是 process.cwd()
  // （启动目录），writeAgentFile 在无 session 上下文下回退到部署默认，写 ~/.dsh 会被
  // workspace-write 沙箱拒绝；且覆盖 config 时 mode 字段必须一起写，否则丢回默认 read-only。
  ensureWorkspaceRoot() {
    const root = join(DSH_HOME_FWD, 'workspaces')
    mkdirSync(root, { recursive: true })
    const patch = readPatch()
    let entry = patch.find((e) => e && e.id === 'sandbox-policy')
    if (!entry) {
      entry = { id: 'sandbox-policy', config: {} }
      patch.push(entry)
    }
    entry.config = { ...(entry.config ?? {}), mode: 'workspace-write', workspaceRoot: root }
    writePatch(patch)
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const method = req.method ?? 'GET'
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

  async route(method, pathname, req, res) {
    if (pathname === '/health') return this.send(res, 200, { ok: true, v: 'reloaded-2' })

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
    return { code: 'created', id }
  }

  // 开 session：用 preset + 工作目录 + 可见性 创建 agent 实例。一个 agent（清单）可开多个 session。
  async openSession(id, sessionId) {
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

  // 注册（或复用已注册的）preset。restart 后内存空、重新注册；重复注册直接忽略。
  async registerPreset(id) {
    try {
      const disposer = await this.ctx.agentPresets.register({ id, plugins: presetPlugins(id, this.delegation) })
      this.presetDisposers.set(id, disposer)
    } catch (e) {
      if (!String(e?.message ?? e).includes('Duplicate')) throw e
    }
  }

  // 应用可见性：白名单 = 全部工具 - 未授权 mcp 的工具（mcp__<server>__*）。
  applyVisibility(agentCtx, sessionId, agentId) {
    const old = this.restrictDisposers.get(sessionId)
    if (old) old()
    const disposer = agentCtx.tools.restrict({ allow: this.visibleTools(agentId) })
    this.restrictDisposers.set(sessionId, disposer)
  }

  visibleTools(id) {
    const vis = this.visibility.get(id) ?? { mcp: [] }
    const view = this.ctx.tools.view(undefined)
    const all = [...(view.restrictableNames ?? [])]
    const denied = [...this.mcps.keys()].filter((m) => !vis.mcp.includes(m))
    return all.filter((t) => !denied.some((m) => t.startsWith(`mcp__${m}__`)))
  }

  // agent/created hook：不管 agent 从哪条路建出来（dsh web 旁路 or claw-opc openSession），
  // 在这里统一注入装配——可见性（restrict）是第一步；委派工具后续同样挂这里。
  onAgentCreated(agent) {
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
    // 4. 清 session 存档（sessionId 以 `{id}-` 开头或等于 id）
    const sessionsDir = join(DSH_HOME, 'sessions')
    if (existsSync(sessionsDir)) {
      for (const g of readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!g.isDirectory()) continue
        const subdir = join(sessionsDir, g.name)
        let subs = []
        try {
          subs = readdirSync(subdir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const f of subs) {
          if (!f.isDirectory()) continue
          if (f.name === id || f.name.startsWith(`${id}-`)) {
            rmSync(join(subdir, f.name), { recursive: true, force: true })
          }
        }
      }
    }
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
    // 写全局 skill 目录（所有 agent 共享）。
    const dir = globalSkillDir()
    mkdirSync(dir, { recursive: true })
    const front = `---\nname: ${slug}\ndescription: ${description ?? ''}\n---\n`
    writeFileSync(join(dir, `${slug}.md`), front + (content ?? ''), 'utf8')
    return { slug }
  }

  async setAgentSkills(id, body) {
    if (!this.agentList[id]) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    const list = body?.skills ?? []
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
    // 委派白名单变了，重建所有 preset（tool-subagent 的 allowedAgentPresets 跟着变）。
    for (const id of Object.keys(this.agentList)) {
      await this.registerPreset(id)
    }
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
    if (remove) delete servers[name]
    else servers[name] = server ?? {}
    writeMcpDefs(servers)
    this.mcps = new Map(Object.entries(servers))
    // 全局注册/移除 mcp-client 行（cordis.patch.yml 顶层 insert，所有 agent 共享底层注册）。
    this.writeGlobalMcp(name, server, remove)
    // mcp 增删后，所有已开 session 的可见性白名单重算。
    for (const [sid, aid] of this.sessionAgent) {
      const handle = this.handles.get(sid)
      if (handle) this.applyVisibility(handle.agent.ctx, sid, aid)
    }
    return { name, remove: !!remove }
  }

  // 写/删 cordis.patch.yml 顶层 insert 的 dsh-mcp-client 行（全局注册）。
  writeGlobalMcp(name, server, remove) {
    const entryId = `mcp-${name}`
    const patch = readPatch()
    const idx = patch.findIndex(
      (e) => e && e.insert && Array.isArray(e.insert) && e.insert.some((x) => x && x.id === entryId),
    )
    if (remove) {
      if (idx >= 0) {
        patch[idx].insert = patch[idx].insert.filter((x) => !(x && x.id === entryId))
        if (patch[idx].insert.length === 0) patch.splice(idx, 1)
        writePatch(patch)
      }
    } else {
      const entry = { id: entryId, name: '@deepseek-ai/dsh-mcp-client', config: mcpConfig(name, server) }
      if (idx >= 0) {
        const i = patch[idx].insert.findIndex((x) => x && x.id === entryId)
        patch[idx].insert[i] = entry
      } else {
        patch.push({ insert: [entry] })
      }
      writePatch(patch)
    }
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
    await this.ctx.fs.writeText(target, body?.content ?? '')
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
      })),
    }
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
