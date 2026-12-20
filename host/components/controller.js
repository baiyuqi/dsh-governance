// HTTP 无状态治理 API（面向 claw-opc 的 controller）。每个请求独立处理，不维护连接状态。
// 只碰 HTTP + 协调 Storage（数据）+ ContextService（dsh），不直接碰 ctx。
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { copyFileSync, readdirSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import {
  readState, writeState, readMcpDefs, writeMcpDefs, writeAgentList, writeVisibility, DSH_HOME,
} from './storage.js'

// 校验 profile 名称，防止路径穿越，限定在 DSH_HOME 下的 .json 文件。
function resolveProfilePath(rawName) {
  if (typeof rawName !== 'string') {
    throw Object.assign(new Error('missing name'), { status: 400 })
  }
  const name = rawName.trim()
  if (!name) throw Object.assign(new Error('missing name'), { status: 400 })
  if (
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    name.includes('\0') ||
    isAbsolute(name) ||
    /^[a-zA-Z]:/.test(name)
  ) {
    throw Object.assign(new Error('invalid profile name'), { status: 400 })
  }
  const fileName = name.endsWith('.json') ? name : `${name}.json`
  const baseDir = resolve(DSH_HOME)
  const target = resolve(baseDir, fileName)
  const rel = relative(baseDir, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !target.endsWith('.json')) {
    throw Object.assign(new Error('invalid profile name'), { status: 400 })
  }
  return target
}

// 安全卸载 MCP fiber（兼容 Fiber 对象与 Promise<Fiber>）。
async function disposeMcpFiber(fiber) {
  if (!fiber) return
  try {
    const target = typeof fiber.dispose === 'function' ? fiber : await fiber
    await target?.dispose?.()
  } catch { /* noop */ }
}

export class Controller {
  constructor(storage, context, batch, editorMcp, omLifecycle) {
    this.storage = storage
    this.context = context
    this.batch = batch
    this.editorMcp = editorMcp
    this.omLifecycle = omLifecycle
  }

  // 起 HTTP server 并监听。ctx 只用于生命周期（卸载时关 server）+ 日志。
  start(ctx) {
    const port = Number(process.env.DSH_OPC_GOVERNANCE_PORT ?? 18795)
    const host = process.env.DSH_OPC_GOVERNANCE_HOST ?? '127.0.0.1'
    const server = createServer((req, res) => this.handle(req, res))
    server.listen(port, host, () => {
      ctx.logger?.info?.(`[dsh-governance] http listening on http://${host}:${port}`)
    })
    ctx.effect(() => () => server.close(), 'dsh-governance: http server')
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
    const agents = Object.keys(this.storage.agentList).map((id) => ({
      id,
      model: this.storage.agentList[id]?.model,
      matrixSessionId: `matrix-${id}`,
    }))
    const capabilities = [...this.storage.mcps.keys()].map((name) => ({ id: name, kind: 'mcp' }))
    const delegation = this.storage.delegation.map((d) => ({ from: d.from, to: d.to }))
    const capabilityAllow = []
    for (const [agentId, vis] of this.storage.visibility) {
      for (const mcp of vis.mcp ?? []) {
        capabilityAllow.push({ agent: agentId, capability: mcp })
      }
    }
    return { agents, capabilities, delegation, capabilityAllow }
  }

  // commitmodel：reset（拆线+清空）→ 存储 cm → construct（接线）。
  async commitmodel(body) {
    await this.batch.reset()
    writeState(body, this.storage.currentStatePath)
    await this.batch.construct()
    return { ok: true }
  }

  // 另存为：把当前 state 文件复制到 ~/.dsh/<name>（改名字存个备份）。
  async saveAsProfile(body) {
    const target = resolveProfilePath(body?.name)
    copyFileSync(this.storage.currentStatePath, target)
    return { ok: true, path: target }
  }

  // 加载：切换到指定 state 文件 → reset（拆旧清内存，不写文件）→ construct（从它读重建）。
  async loadProfile(body) {
    const file = resolveProfilePath(body?.name)
    this.storage.setStatePath(file)
    await this.batch.reset()
    await this.batch.construct()
    return { ok: true, path: file }
  }

  // 新建：创建空 state 文件（空组织）并切换到它。
  async newProfile(body) {
    const file = resolveProfilePath(body?.name)
    writeState({}, file)
    this.storage.setStatePath(file)
    await this.batch.reset()
    await this.batch.construct()
    return { ok: true, path: file }
  }

  // 列出 ~/.dsh 下的 .json state 文件（供 load 选择）。
  async listProfiles() {
    const names = readdirSync(DSH_HOME, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.json'))
      .map((d) => d.name)
      .sort()
    return { profiles: names }
  }

  // 侧边栏入口可见性（client 插件读/写）。
  getSidebarVisible() {
    return { visible: this.storage.sidebarVisible }
  }

  setSidebarVisible(body) {
    this.storage.sidebarVisible = !!body?.visible
    const state = readState(this.storage.currentStatePath)
    state.sidebarVisible = this.storage.sidebarVisible
    writeState(state, this.storage.currentStatePath)
    return { visible: this.storage.sidebarVisible }
  }

  async route(method, pathname, req, res) {
    if (pathname === '/health') return this.send(res, 200, { ok: true, v: 'reloaded-2' })

    if (pathname === '/topology') {
      if (method === 'GET') return this.send(res, 200, await this.topology())
    }

    // 原样读 opc-state.json 交给前端，coremodel 缩减版由前端构建。
    if (pathname === '/getmodel') {
      if (method === 'GET') return this.send(res, 200, readState(this.storage.currentStatePath))
    }

    // commitmodel：reset → 存储 cm → construct。
    if (pathname === '/commitmodel') {
      if (method === 'POST') return this.send(res, 200, await this.commitmodel(await this.readJson(req)))
    }

    // saveas：复制当前 state 文件备份。
    if (pathname === '/saveas') {
      if (method === 'POST') return this.send(res, 200, await this.saveAsProfile(await this.readJson(req)))
    }

    // load：读指定 json 加载组织（切换当前 state 文件 + 重建）。
    if (pathname === '/load') {
      if (method === 'POST') return this.send(res, 200, await this.loadProfile(await this.readJson(req)))
    }

    // new：创建空 state 文件并切换。
    if (pathname === '/new') {
      if (method === 'POST') return this.send(res, 200, await this.newProfile(await this.readJson(req)))
    }

    // profiles：列出 ~/.dsh 下的 json state 文件。
    if (pathname === '/profiles') {
      if (method === 'GET') return this.send(res, 200, await this.listProfiles())
    }

    // editor MCP 前端同步（复用 18795）：SSE 收 edit 命令 + mirror 回写 + 回执。
    if (pathname === '/editor/events' && method === 'GET') return this.editorMcp.attachSse(req, res)
    if (pathname === '/editor/mirror' && method === 'POST') return this.send(res, 200, this.editorMcp.setMirrorFromJson(await this.readJson(req)))
    if (pathname === '/editor/complete' && method === 'POST') return this.send(res, 200, this.editorMcp.completeFromJson(await this.readJson(req)))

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
    m = pathname.match(/^\/agents\/([^/]+)\/tools$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'GET') return this.send(res, 200, await this.listAgentTools(id))
      if (method === 'PUT') return this.send(res, 200, await this.setAgentTools(id, await this.readJson(req)))
    }
    m = pathname.match(/^\/agents\/([^/]+)\/sessions$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'GET') return this.send(res, 200, await this.context.listAgentSessions(id))
      if (method === 'POST') return this.send(res, 201, await this.openSession(id))
    }
    m = pathname.match(/^\/agents\/([^/]+)\/files\/(.+)$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      const name = decodeURIComponent(m[2])
      if (method === 'GET') return this.send(res, 200, await this.context.readAgentFile(id, name))
      if (method === 'PUT') return this.send(res, 200, await this.context.writeAgentFile(id, name, await this.readJson(req)))
    }
    m = pathname.match(/^\/agents\/([^/]+)\/files$/)
    if (m && method === 'GET') return this.send(res, 200, await this.context.listAgentFiles(decodeURIComponent(m[1])))

    m = pathname.match(/^\/agents\/([^/]+)$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'DELETE') return this.send(res, 200, await this.deleteAgent(id))
      if (method === 'PUT') return this.send(res, 200, await this.updateAgent(id, await this.readJson(req)))
    }

    if (pathname === '/skills') {
      if (method === 'GET') return this.send(res, 200, { skills: await this.context.listSkills() })
      if (method === 'POST') return this.send(res, 201, await this.createSkill(await this.readJson(req)))
    }
    if (pathname === '/skills-allowlist') {
      if (method === 'GET') return this.send(res, 200, { allowlist: Object.fromEntries([...this.storage.visibility].map(([id, v]) => [id, v.skills ?? []])) })
    }
    m = pathname.match(/^\/skills\/([^/]+)$/)
    if (m && method === 'GET') return this.send(res, 200, await this.context.readSkill(decodeURIComponent(m[1])))

    if (pathname === '/delegation') {
      if (method === 'GET') return this.send(res, 200, { delegation: this.storage.delegation })
      if (method === 'PUT') return this.send(res, 200, { delegation: await this.setDelegation(await this.readJson(req)) })
    }

    if (pathname === '/a2a') {
      if (method === 'GET') return this.send(res, 200, this.storage.a2a)
      if (method === 'PUT') return this.send(res, 200, await this.setA2a(await this.readJson(req)))
    }

    if (pathname === '/crons') {
      if (method === 'GET') return this.send(res, 200, { crons: [...this.storage.crons.values()] })
      if (method === 'POST') return this.send(res, 201, await this.createCron(await this.readJson(req)))
    }
    m = pathname.match(/^\/crons\/([^/]+)$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (method === 'PUT') return this.send(res, 200, await this.updateCron(id, await this.readJson(req)))
      if (method === 'DELETE') return this.send(res, 200, await this.deleteCron(id))
    }

    if (pathname === '/tools') {
      if (method === 'GET') return this.send(res, 200, { tools: await this.context.listTools() })
    }

    if (pathname === '/debug/sessions') {
      if (method === 'GET') return this.send(res, 200, { sessions: await this.context.debugSessions() })
    }
    if (pathname === '/debug/presets') {
      if (method === 'GET') return this.send(res, 200, { presets: this.context.debugPresets() })
    }
    if (pathname === '/debug/subagents') {
      if (method === 'GET') return this.send(res, 200, this.context.debugSubagents())
    }
    if (pathname === '/debug/preset-list') {
      if (method === 'GET') return this.send(res, 200, { presets: await this.context.listPresets() })
    }
    m = pathname.match(/^\/debug\/session\/([^/]+)\/tools$/)
    if (m && method === 'GET') {
      const sid = decodeURIComponent(m[1])
      const out = await this.context.debugSessionTools(sid)
      if (!out) return this.send(res, 404, { error: 'agent not found' })
      return this.send(res, 200, out)
    }

    if (pathname === '/mcp') {
      if (method === 'GET') return this.send(res, 200, { mcps: Object.fromEntries(this.storage.mcps) })
      if (method === 'PUT') return this.send(res, 200, await this.setMcp(await this.readJson(req)))
    }

    // OM（OAuth MCP）生命周期：部署进池 + 状态列表 + 授权触发。只管理当前组织的 OAuth MCP。
    if (pathname === '/om/deploy') {
      if (method === 'POST') return this.send(res, 200, await this.omLifecycle.deploy((await this.readJson(req))?.oms))
    }
    if (pathname === '/om') {
      if (method === 'GET') return this.send(res, 200, { oms: await this.omLifecycle.list() })
    }
    if (pathname === '/om/authorize') {
      if (method === 'POST') return this.send(res, 200, await this.omLifecycle.authorize((await this.readJson(req))?.name))
    }
    if (pathname === '/om/clear') {
      if (method === 'POST') return this.send(res, 200, await this.omLifecycle.clear((await this.readJson(req))?.name))
    }
    {
      const m = pathname.match(/^\/om\/detail\/([^/]+)$/)
      if (m && method === 'GET') return this.send(res, 200, await this.omLifecycle.detail(decodeURIComponent(m[1])))
    }

    this.send(res, 404, { error: 'not found' })
  }

  // ---- agent ----

  async listAgents() {
    return Object.keys(this.storage.agentList).map((id) => ({
      id,
      status: this.context.agentStatus(id),
    }))
  }

  async createAgent(body) {
    const { id, model, sandbox } = body ?? {}
    if (!id) throw Object.assign(new Error('missing id'), { status: 400 })
    if (this.storage.agentList[id]) return { code: 'already_exists', id }

    // 先存 agent 清单（sandbox 要先落盘，registerPreset 读它决定工具面）
    this.storage.agentList[id] = { model: model ?? 'deepseek-flash', sandbox: sandbox ?? true }
    writeAgentList(this.storage.agentList, this.storage.currentStatePath)
    // 建 preset（persona 完整内容进 persona 插件 prefix）
    await this.context.registerPreset(id)
    // 授权可见性（初始无授权 mcp/skill）
    this.storage.visibility.set(id, { mcp: [], skills: [], tools: [] })
    this.context.emitTopology()
    return { code: 'created', id }
  }

  // 开 session：用 preset + 工作目录创建 agent 实例。一个 agent（清单）可开多个 session。
  async openSession(id, sessionId) {
    await this.context.restoreRuntimePromise // 等 mcp 工具全部同步完再开 session
    const info = this.storage.agentList[id]
    if (!info) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    const sid = sessionId ?? `${id}-${randomUUID()}`
    const handle = await this.context.createSession(id, sid, info)
    this.storage.handles.set(sid, handle)
    return { sessionId: sid }
  }

  // 开专门 matrix session + 绑定（provision 时一次完成）。账号持久化进 state.matrix，
  // 供 BatchService.construct 重新 inject（dg 只 inject，不负责开户）。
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
      await this.context.injectMatrix(sid, acct)
    } catch (e) {
      console.error(`[dsh-governance] provision matrix ${agentId} 失败:`, e?.message ?? e)
    }
    this.storage.matrix.set(agentId, acct)
    const state = readState(this.storage.currentStatePath)
    state.matrix = Object.fromEntries(this.storage.matrix)
    writeState(state, this.storage.currentStatePath)
    this.context.emitTopology()
    return { agentId, sessionId: sid, ...acct }
  }

  // 无状态：不再维护 opc 侧 matrix 账号状态，恒视为「未 provision」。
  getMatrixAccount(_agentId) {
    return null
  }

  async updateAgent(id, body) {
    const info = this.storage.agentList[id]
    if (!info) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    const sandboxChanged = body?.sandbox !== undefined && body.sandbox !== (info.sandbox ?? true)
    info.model = body?.model ?? info.model
    if (body?.sandbox !== undefined) info.sandbox = body.sandbox
    this.storage.agentList[id] = info
    writeAgentList(this.storage.agentList, this.storage.currentStatePath)
    // sandbox 决定 preset 工具面，变了要重建 preset（registerPreset 内部先拆旧再建新）。
    if (sandboxChanged) {
      await this.context.registerPreset(id)
    }
    return { id, model: info.model, sandbox: info.sandbox ?? true }
  }

  async deleteAgent(id) {
    const info = this.storage.agentList[id]
    // 1. 拆除该 agent 的所有 session
    for (const [sid, aid] of [...this.storage.sessionAgent]) {
      if (aid !== id) continue
      const handle = this.storage.handles.get(sid)
      if (handle) await handle.dispose()
      this.storage.handles.delete(sid)
      const rs = this.storage.restrictDisposers.get(sid) ?? []
      for (const r of rs) { try { r() } catch { /* noop */ } }
      this.storage.restrictDisposers.delete(sid)
      this.storage.sessionAgent.delete(sid)
    }
    // 清理该 agent 的 matrix 接入（删 bot + 拆线），按专门 session 拆线。
    await this.context.deleteMatrix(`matrix-${id}`)
    // 2. 拆 preset disposer
    const pd = this.storage.presetDisposers.get(id)
    if (pd) {
      await pd().catch(() => {})
      this.storage.presetDisposers.delete(id)
    }
    // 3. 删可见性 + agent 清单 + persona 内容（provisionStore）+ matrix 账号 + 归属 cron
    this.storage.visibility.delete(id)
    writeVisibility(this.storage.visibility, this.storage.currentStatePath)
    if (info) {
      delete this.storage.agentList[id]
      writeAgentList(this.storage.agentList, this.storage.currentStatePath)
    }
    this.storage.provisionStore.delete(id)
    this.storage.matrix.delete(id)
    for (const [cid, cron] of [...this.storage.crons]) {
      if (cron?.agentId === id) this.storage.crons.delete(cid)
    }
    const state = readState(this.storage.currentStatePath)
    state.provision = Object.fromEntries(this.storage.provisionStore)
    state.matrix = Object.fromEntries(this.storage.matrix)
    state.crons = Object.fromEntries(this.storage.crons)
    writeState(state, this.storage.currentStatePath)
    this.context.emitTopology()
    return { id }
  }

  // ---- mcp / tool 授权 ----

  async listAllRestrictions() {
    const out = {}
    for (const [id, vis] of this.storage.visibility) out[id] = { allow: (vis.mcp ?? []).map((n) => `${n}__*`) }
    return out
  }

  async listAgentMcp(id) {
    const names = this.storage.visibility.get(id)?.mcp ?? []
    return { id, allow: names.map((n) => `${n}__*`) }
  }

  async setAgentMcp(id, body) {
    if (!this.storage.agentList[id]) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    // allow 是 opc 的 mcp 授权规则：`{server}__*` 通配或精确 server 名；只认 mcps 里有定义的。
    const allow = body?.allow ?? []
    const names = allow
      .map((r) => (typeof r === 'string' && r.endsWith('__*') ? r.slice(0, -3) : r))
      .filter((n) => this.storage.mcps.has(n))
    const vis = this.storage.visibility.get(id) ?? { mcp: [], skills: [], tools: [] }
    vis.mcp = names
    this.storage.visibility.set(id, vis)
    writeVisibility(this.storage.visibility, this.storage.currentStatePath)
    this.restrictAgentSessions(id)
    this.context.emitTopology()
    return { id, mcp: names }
  }

  // 对该 agent 的所有已开 session 重新应用可见性。
  restrictAgentSessions(agentId) {
    for (const [sid, aid] of this.storage.sessionAgent) {
      if (aid !== agentId) continue
      const handle = this.storage.handles.get(sid)
      if (handle) this.context.applyVisibility(handle.agent.ctx, sid, agentId)
    }
  }

  // ---- skill ----

  async listAgentSkills(id) {
    const skills = this.storage.visibility.get(id)?.skills ?? []
    return { id, skills }
  }

  async createSkill(body) {
    const { slug, content, description } = body ?? {}
    if (!slug) throw Object.assign(new Error('missing slug'), { status: 400 })
    this.storage.skillStore.set(slug, { name: slug, content: content ?? '', description: description ?? '' })
    // 持久化 skill 内容库（独立 JSON）。
    const state = readState(this.storage.currentStatePath)
    state.skills = Object.fromEntries(this.storage.skillStore)
    writeState(state, this.storage.currentStatePath)
    return { slug }
  }

  async setAgentSkills(id, body) {
    if (!this.storage.agentList[id]) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    const list = body?.skills ?? []
    // 只登记授权名单；skill 内容在 store，preset 挂 skill-register 按名单注册。
    const vis = this.storage.visibility.get(id) ?? { mcp: [], skills: [], tools: [] }
    vis.skills = list
    this.storage.visibility.set(id, vis)
    writeVisibility(this.storage.visibility, this.storage.currentStatePath)
    // skill 名单变了，刷新 preset（skill-register 的 config.skills 跟着变）。
    await this.context.registerPreset(id)
    return { id, skills: list }
  }

  async listAgentTools(id) {
    const tools = this.storage.visibility.get(id)?.tools ?? []
    return { id, tools }
  }

  async setAgentTools(id, body) {
    if (!this.storage.agentList[id]) throw Object.assign(new Error(`agent ${id} not found`), { status: 404 })
    const list = body?.tools ?? []
    // 只登记授权名单；tool 定义硬编码在 catalog、全局注册，这里只改 allow 白名单。
    const vis = this.storage.visibility.get(id) ?? { mcp: [], skills: [], tools: [] }
    vis.tools = list
    this.storage.visibility.set(id, vis)
    writeVisibility(this.storage.visibility, this.storage.currentStatePath)
    this.restrictAgentSessions(id)
    return { id, tools: list }
  }

  // ---- 委派 + A2A ----

  async setDelegation(body) {
    this.storage.delegation = body?.delegation ?? []
    const state = readState(this.storage.currentStatePath)
    state.delegation = this.storage.delegation
    writeState(state, this.storage.currentStatePath)
    // 委派白名单变了，重建所有 preset（tool-subagent 的 allowedAgentPresets 跟着变）。
    for (const id of Object.keys(this.storage.agentList)) {
      await this.context.registerPreset(id)
    }
    this.context.emitTopology()
    return this.storage.delegation
  }

  async setA2a(body) {
    this.storage.a2a = {
      inbound: body?.inbound ?? [],
      outbound: body?.outbound ?? {},
      sendTargets: body?.sendTargets ?? {},
    }
    const state = readState(this.storage.currentStatePath)
    state.a2a = this.storage.a2a
    writeState(state, this.storage.currentStatePath)
    return this.storage.a2a
  }

  // ---- cron（存储，dsh 侧执行后续接入）----

  persistCrons() {
    const state = readState(this.storage.currentStatePath)
    state.crons = Object.fromEntries(this.storage.crons)
    writeState(state, this.storage.currentStatePath)
  }

  async createCron(body) {
    const id = body?.id ?? randomUUID()
    this.storage.crons.set(id, { id, ...body })
    this.persistCrons()
    return { id }
  }

  async updateCron(id, body) {
    if (!this.storage.crons.has(id)) throw Object.assign(new Error(`cron ${id} not found`), { status: 404 })
    this.storage.crons.set(id, { ...this.storage.crons.get(id), ...body, id })
    this.persistCrons()
    return { id }
  }

  async deleteCron(id) {
    this.storage.crons.delete(id)
    this.persistCrons()
    return { id }
  }

  // ---- mcp servers（存储 + 读回 + 挂/卸 mcp-client）----

  async setMcp(body) {
    const { name, server, remove } = body ?? {}
    if (!name) throw Object.assign(new Error('missing name'), { status: 400 })
    const servers = readMcpDefs(this.storage.currentStatePath)
    if (remove) {
      delete servers[name]
      // 卸载 mcp-client（ctx.plugin 的 fiber dispose）
      const fiber = this.storage.mcpFibers.get(name)
      if (fiber) {
        await disposeMcpFiber(fiber)
        this.storage.mcpFibers.delete(name)
      }
    } else {
      // 更新同名 MCP 时先释放旧 fiber，防止连接泄漏
      const old = this.storage.mcpFibers.get(name)
      if (old) {
        await disposeMcpFiber(old)
        this.storage.mcpFibers.delete(name)
      }
      servers[name] = server ?? {}
      // 挂 mcp-client（ctx.plugin 程序化，不写 cordis.patch.yml）
      const fiber = this.context.mountMcpClient(name, server)
      if (fiber) this.storage.mcpFibers.set(name, fiber)
    }
    writeMcpDefs(servers, this.storage.currentStatePath)
    this.storage.mcps = new Map(Object.entries(servers))
    // mcp 增删后，所有已开 session 的可见性白名单重算。
    for (const [sid, aid] of this.storage.sessionAgent) {
      const handle = this.storage.handles.get(sid)
      if (handle) this.context.applyVisibility(handle.agent.ctx, sid, aid)
    }
    this.context.emitTopology()
    return { name, remove: !!remove }
  }

  // ---- agent 文件（provisionStore 读写，委托 ContextService）----
}
