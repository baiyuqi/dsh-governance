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
import { existsSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const PROFILE = process.env.DSH_PROFILE ?? 'web'
const PATCH_PATH = join(DSH_HOME, 'profiles', PROFILE, 'cordis.patch.yml')

function readPatch() {
  if (!existsSync(PATCH_PATH)) return []
  return YAML.parse(readFileSync(PATCH_PATH, 'utf8')) ?? []
}

function writePatch(patch) {
  writeFileSync(PATCH_PATH, YAML.stringify(patch), 'utf8')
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

// ---- agent-loop 的 config.agents 读写（常驻 agent = config 声明）----

function readAgents() {
  const patch = readPatch()
  for (const entry of patch) {
    if (entry && entry.id === 'agent-loop') return entry.config?.agents ?? []
  }
  return []
}

function writeAgents(agents) {
  const patch = readPatch()
  let entry = patch.find((e) => e && e.id === 'agent-loop')
  if (!entry) {
    entry = { id: 'agent-loop', config: {} }
    patch.push(entry)
  }
  entry.config = entry.config ?? {}
  entry.config.agents = agents
  writePatch(patch)
}

function agentConfig(id, model, cwd) {
  return {
    id,
    sessionId: id,
    provider: 'deepseek-account',
    model: model ?? 'deepseek-flash',
    maxTokens: 8192,
    // Windows 的 process.cwd() 返回反斜杠，dsh web UI 对反斜杠路径匹配失败（拿 / 当
    // 分隔符），导致新建的 agent 不显示；统一转正斜杠。
    cwd: cwd ?? join(process.cwd().replace(/\\/g, '/'), 'workspaces', id),
  }
}

export class Governance {
  constructor(ctx) {
    this.ctx = ctx
    this.handles = new Map() // agentId -> AgentHandle（常驻，插件持有）
    this.restrictions = new Map() // agentId -> { allow, deny, un }
    this.delegation = [] // 委派目标态 [{ from, to }]
    this.a2a = { inbound: [], outbound: {}, sendTargets: {} } // A2A 目标态（存储）
    this.crons = new Map() // id -> cron 定义（存储）
    this.skillAllowlist = new Map() // agentId -> [skill names]（白名单，读回用）
    this.skillStore = new Map() // slug -> { name, content, description }（skill 内容）
    this.skillDisposers = new Map() // agentId -> [disposers]（agent 已注册的 skill disposer）
    this.mcps = new Map() // name -> McpServer 定义（存储，dsh 侧加载后续接入）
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

    m = pathname.match(/^\/sessions\/([^/]+)\/prompt$/)
    if (m && method === 'POST') {
      const id = decodeURIComponent(m[1])
      const body = await this.readJson(req)
      return this.send(res, 200, await this.prompt(id, body?.text ?? ''))
    }
    m = pathname.match(/^\/sessions\/([^/]+)\/status$/)
    if (m && method === 'GET') return this.send(res, 200, await this.sessionStatus(decodeURIComponent(m[1])))
    m = pathname.match(/^\/sessions\/([^/]+)\/messages$/)
    if (m && method === 'GET') return this.send(res, 200, await this.sessionMessages(decodeURIComponent(m[1])))

    if (pathname === '/skills') {
      if (method === 'GET') return this.send(res, 200, { skills: await this.listSkills() })
      if (method === 'POST') return this.send(res, 201, await this.createSkill(await this.readJson(req)))
    }
    if (pathname === '/skills-allowlist') {
      if (method === 'GET') return this.send(res, 200, { allowlist: Object.fromEntries(this.skillAllowlist) })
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

    if (pathname === '/delegate') {
      if (method === 'POST') return this.send(res, 200, await this.delegate(await this.readJson(req)))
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
    const declared = readAgents()
    return declared.map((a) => ({
      id: a.id,
      status: this.ctx.agents.get(a.id)?.status ?? 'idle',
    }))
  }

  async createAgent(body) {
    const { id, model, cwd } = body ?? {}
    if (!id) throw Object.assign(new Error('missing id'), { status: 400 })
    const agents = readAgents()
    if (agents.some((a) => a.id === id)) {
      return { code: 'already_exists', id }
    }
    agents.push(agentConfig(id, model, cwd))
    writeAgents(agents)
    // 同步等待 HMR reload 完成 + agent 真正出现在 ctx.agents（否则后续 per-agent 操作撞空窗）。
    await this.waitAgentsVisible([id])
    return { code: 'created', id }
  }

  // 写 cordis.patch.yml 会触发 dsh 的 HMR reload，reload 是异步的：期间 agent-loop
  // 重新 apply、把旧 agent dispose 再重建。轮询 ctx.agents 直到目标 id 全部出现，
  // 让「写 config」的 HTTP 操作变成同步（claw-opc 后续 per-agent 操作不会撞上 agent 不存在的间隙）。
  async waitAgentsVisible(ids, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const live = new Set(this.ctx.agents.list().map((a) => a.id))
      if (ids.every((id) => live.has(id))) return true
      await new Promise((r) => setTimeout(r, 200))
    }
    return false
  }

  async updateAgent(id, body) {
    const agents = readAgents()
    const idx = agents.findIndex((a) => a.id === id)
    if (idx < 0) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    const model = body?.model ?? agents[idx].model
    agents[idx] = { ...agents[idx], model }
    writeAgents(agents)
    return { id, model }
  }

  async deleteAgent(id) {
    // 从 config 声明里删
    const agents = readAgents()
    const idx = agents.findIndex((a) => a.id === id)
    let cwd = null
    if (idx >= 0) {
      cwd = agents[idx].cwd ?? null
      agents.splice(idx, 1)
      writeAgents(agents)
    }
    // 清 workspace 目录（agent 的 cwd）。只删独立子目录，不碰 dsh 进程根目录 / dsh 数据目录。
    if (cwd && cwd !== process.cwd() && !cwd.startsWith(DSH_HOME)) {
      rmSync(cwd, { recursive: true, force: true })
    }
    // 清 session 存档（~/.dsh/sessions/<cwd>/<id>），避免重建时恢复旧 cwd / 旧工作目录。
    const sessionsDir = join(DSH_HOME, 'sessions')
    if (existsSync(sessionsDir)) {
      for (const g of readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!g.isDirectory()) continue
        const target = join(sessionsDir, g.name, id)
        if (existsSync(target)) rmSync(target, { recursive: true, force: true })
      }
    }
    // 旧程序式 handle（若有）dispose 掉
    const handle = this.handles.get(id)
    if (handle) {
      await handle.dispose()
      this.handles.delete(id)
    }
    const r = this.restrictions.get(id)
    if (r) r.un()
    this.restrictions.delete(id)
    this.skillAllowlist.delete(id)
    return { id }
  }

  // ---- mcp / tool 授权 ----

  async listAllRestrictions() {
    const out = {}
    for (const [id, r] of this.restrictions) out[id] = { allow: r.allow ?? [], deny: r.deny ?? [] }
    return out
  }

  async listAgentMcp(id) {
    this.requireAgent(id)
    const r = this.restrictions.get(id)
    return { id, allow: r?.allow ?? [], deny: r?.deny ?? [] }
  }

  async setAgentMcp(id, body) {
    const agent = this.requireAgent(id)
    const { allow, deny } = body ?? {}
    const filter = {
      ...(allow ? { allow } : {}),
      ...(deny ? { deny } : {}),
    }
    const disposer = agent.ctx ? agent.ctx.tools.restrict(filter) : this.ctx.tools.restrict(filter)
    const prev = this.restrictions.get(id)
    if (prev) prev.un()
    this.restrictions.set(id, { allow: allow ?? [], deny: deny ?? [], un: disposer })
    return { id, allow: allow ?? [], deny: deny ?? [] }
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
    const agent = this.requireAgent(id)
    const list = await this.ctx.skills.list({ scope: agent })
    return { id, skills: list.map((s) => s.name) }
  }

  async createSkill(body) {
    const { slug, content, description } = body ?? {}
    if (!slug) throw Object.assign(new Error('missing slug'), { status: 400 })
    this.skillStore.set(slug, { name: slug, content: content ?? '', description: description ?? '' })
    return { slug }
  }

  async setAgentSkills(id, body) {
    const agent = this.requireAgent(id)
    const list = body?.skills ?? []
    // 先释放旧的 skill 注册（agent scope 层）
    const old = this.skillDisposers.get(id) ?? []
    for (const d of old) d()
    this.skillDisposers.delete(id)
    // 用 agent scope 注册（agent 层可见）：agent.ctx 上 inject skills 服务再 register。
    const disposers = []
    for (const slug of list) {
      const skill = this.skillStore.get(slug)
      if (!skill) continue
      let disposer = null
      agent.ctx.inject(['skills'], (skillCtx) => {
        disposer = skillCtx.skills.register({
          name: skill.name,
          description: skill.description,
          content: skill.content,
          source: 'opc-governance',
        })
      })
      if (disposer) disposers.push(disposer)
    }
    this.skillDisposers.set(id, disposers)
    this.skillAllowlist.set(id, list)
    return { id, skills: list }
  }

  // ---- 委派 + A2A ----

  async setDelegation(body) {
    this.delegation = body?.delegation ?? []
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

  // ---- 委派执行（真实逻辑：白名单校验 + followup 投目标 agent 的 Inbox）----

  async delegate(body) {
    const { from, to, message } = body ?? {}
    if (!from || !to || !message) throw Object.assign(new Error('missing from/to/message'), { status: 400 })
    const targets = this.a2a.sendTargets?.[from] ?? []
    if (!targets.includes(to)) {
      throw Object.assign(new Error(`delegation denied: ${from} cannot delegate to ${to}`), { status: 403 })
    }
    const targetAgent = this.requireAgent(to)
    targetAgent.followup({
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text: message }],
      source: { kind: 'coordinator', senderSessionId: from },
    })
    return { from, to, accepted: true }
  }

  // 委派工具执行体（模型调用 send_agent_message 时触发）：from 取当前调用 agent。
  async delegateForTool(exec, args) {
    const from = exec?.agent?.id
    const to = args?.target
    const message = args?.message
    if (!from || !to || !message) return { ok: false, reason: 'missing from/target/message' }
    const targets = this.a2a.sendTargets?.[from] ?? []
    if (!targets.includes(to)) {
      return { ok: false, reason: `delegation denied: ${from} cannot delegate to ${to}` }
    }
    const targetAgent = this.requireAgent(to)
    targetAgent.followup({
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text: message }],
      source: { kind: 'coordinator', senderSessionId: from },
    })
    return { ok: true, reason: `已委派给 ${to}` }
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
    const entryId = `mcp-${name}`
    const patch = readPatch()
    let insertEntry = null
    for (const e of patch) {
      if (e && e.insert && Array.isArray(e.insert)) {
        if (e.insert.some((x) => x && x.id === entryId)) {
          insertEntry = e
          break
        }
      }
    }
    if (remove) {
      if (insertEntry) {
        insertEntry.insert = insertEntry.insert.filter((x) => !(x && x.id === entryId))
      }
    } else {
      const entry = {
        id: entryId,
        name: '@deepseek-ai/dsh-mcp-client',
        config: mcpConfig(name, server),
      }
      if (insertEntry) {
        const idx = insertEntry.insert.findIndex((x) => x && x.id === entryId)
        insertEntry.insert[idx] = entry
      } else {
        patch.push({ insert: [entry] })
      }
    }
    // 清理空 insert 条目
    const cleaned = patch.filter(
      (e) => !(e && e.insert && Array.isArray(e.insert) && e.insert.length === 0),
    )
    writePatch(cleaned)
    if (remove) this.mcps.delete(name)
    else this.mcps.set(name, server ?? {})
    // 注册/移除 MCP 也会触发 HMR reload、重建 agent，等所有 config agent 恢复再返回。
    await this.waitAgentsVisible(readAgents().map((a) => a.id))
    return { name, remove: !!remove }
  }

  // ---- agent 文件（workspace 读写，ctx.fs）----

  async agentCwd(id) {
    const agent = this.requireAgent(id)
    return agent.session?.header?.cwd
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
    // 列真实全局工具名（含 mcp-client 注册的 `mcp__<server>__<tool>`）。dsh 的
    // `tools.restrict()` 只认精确工具名，claw-opc 侧需要这份真实名单做 `{name}__*` 展开。
    const names = new Set()
    const view = this.ctx.tools.view(undefined)
    for (const n of view.restrictableNames ?? []) names.add(n)
    for (const r of this.restrictions.values()) {
      for (const n of [...(r.allow ?? []), ...(r.deny ?? [])]) names.add(n)
    }
    return [...names].sort()
  }

  // ---- 执行面 ----

  async prompt(sessionId, text) {
    const agent = this.requireAgent(sessionId)
    const msg = {
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: randomUUID() },
    }
    agent.followup(msg)
    return { sessionId, runId: String(Date.now()) }
  }

  async sessionStatus(sessionId) {
    const agent = this.requireAgent(sessionId)
    return { sessionId, status: agent.status }
  }

  async sessionMessages(sessionId) {
    const agent = this.requireAgent(sessionId)
    const messages = agent.session.deriveMessages()
    return {
      sessionId,
      messages: messages.map((m) => ({
        role: m.role,
        content: (m.content ?? []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join(''),
      })),
    }
  }

  requireAgent(id) {
    const agent = this.ctx.agents.get(id)
    if (!agent) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    return agent
  }
}
