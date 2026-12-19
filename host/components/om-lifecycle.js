// OM（OAuth MCP）生命周期管理：独立组件，不堆进现有模块。
// 读 OM 授权状态（按 expires_in 算剩余时间）、按 expires_in 主动刷新、触发授权/重授权。
// 只管理当前组织的 OAuth MCP（storage.mcps 里 transport === 'oauth' 的），不碰普通 MCP。
// OAuth 连接/刷新本身由 mcp-oauth.js 负责，这里只做「状态 + 定时刷新 + 授权触发 + 部署门禁」。
import { readMcpDefs, writeMcpDefs } from './storage.js'

// 剩余时间阈值：< 5 分钟视为「临期」，触发主动刷新；< 0 视为「失效」，需重新授权。
const EXPIRING_MS = 5 * 60 * 1000
// 定时刷新间隔：每 60s 扫一遍，临期的 OM 触发 refreshToken。
const TICK_MS = 60 * 1000

export class OmLifecycle {
  constructor(storage, mcpOauth) {
    this.storage = storage
    this.mcpOauth = mcpOauth
  }

  // 主动刷新定时器：每 TICK_MS 扫一遍，临期的 OM 触发 refreshToken（用 refresh_token 换新 access_token）。
  // 之前误判 setInterval/ctx.effect 会卡启动——真正原因是 18795 端口 EADDRINUSE，与此无关，恢复定时刷新。
  start(ctx) {
    ctx.effect(() => {
      const timer = setInterval(() => this.tick(), TICK_MS)
      return () => clearInterval(timer)
    }, 'om-lifecycle: refresh timer')
  }

  async tick() {
    for (const om of await this.list()) {
      if (om.phase === 'expiring') {
        await this.mcpOauth.refreshToken(om.name).catch(() => {})
      }
    }
  }

  // 部署进池（向导第①步）：把组织用到的 om 注册进 storage.mcps（transport: oauth），不碰 token。
  // 授权在第②步 authorize 做。前两步逻辑收敛在本模块，前端只触发、不塞实现。
  async deploy(oms) {
    if (!Array.isArray(oms) || oms.length === 0) {
      throw Object.assign(new Error('missing oms'), { status: 400 })
    }
    const servers = readMcpDefs(this.storage.currentStatePath)
    for (const om of oms) {
      if (!om?.name) continue
      servers[om.name] = { transport: 'oauth', url: om?.url ?? null, command: null, args: [], env: {}, cwd: null }
    }
    writeMcpDefs(servers, this.storage.currentStatePath)
    this.storage.mcps = new Map(Object.entries(servers))
    return { deployed: oms.map((o) => o.name) }
  }

  // 当前组织的所有 OAuth MCP + 授权状态。
  async list() {
    const out = []
    for (const [name, server] of this.storage.mcps) {
      if (server?.transport !== 'oauth') continue
      out.push({ name, url: server?.url ?? null, ...(await this.status(name)) })
    }
    return out
  }

  // 读单个 OM 的授权状态。phase：valid / expiring / expired / unauthorized。
  async status(name) {
    const stored = await this.mcpOauth.load(name).catch(() => undefined)
    const tokens = stored?.tokens
    if (!tokens?.access_token) {
      return { authorized: false, refreshValid: false, phase: 'unauthorized', remainingMs: 0 }
    }
    const updatedAt = tokens.updated_at ?? 0
    const expiresInMs = (tokens.expires_in ?? 0) * 1000
    const remainingMs = updatedAt + expiresInMs - Date.now()
    let phase = 'valid'
    if (remainingMs <= 0) phase = 'expired'
    else if (remainingMs <= EXPIRING_MS) phase = 'expiring'
    return { authorized: true, refreshValid: !!tokens.refresh_token, phase, remainingMs }
  }

  // 读单个 OM 的完整授权信息（含 token 详情），供维护面板点击展示。
  async detail(name) {
    const server = this.storage.mcps.get(name)
    if (!server || server.transport !== 'oauth') {
      throw Object.assign(new Error(`OAuth MCP ${name} not found`), { status: 404 })
    }
    const stored = await this.mcpOauth.load(name).catch(() => undefined)
    const tokens = stored?.tokens
    return {
      name,
      url: server?.url ?? null,
      ...(await this.status(name)),
      tokenType: tokens?.token_type ?? null,
      scope: tokens?.scope ?? null,
      accessToken: tokens?.access_token ?? null,
      refreshToken: tokens?.refresh_token ?? null,
      expiresIn: tokens?.expires_in ?? null,
      updatedAt: tokens?.updated_at ?? null,
    }
  }

  // 触发授权（向导第②步 / 维护面板重授权共用）。返回 { status, authorizationUrl }。
  // 已失效（token 过期且未刷新成功）时先清旧 token，再走全新授权（弹浏览器）。
  async authorize(name) {
    const server = this.storage.mcps.get(name)
    if (!server || server.transport !== 'oauth') {
      throw Object.assign(new Error(`OAuth MCP ${name} not found`), { status: 404 })
    }
    const s = await this.status(name)
    if (s.authorized && s.phase === 'expired') {
      await this.mcpOauth.clear(name)
    }
    return this.mcpOauth.connect(name, server.url)
  }

  // 清空授权（删 token，回到未授权，便于重新授权/测试）。
  async clear(name) {
    const server = this.storage.mcps.get(name)
    if (!server || server.transport !== 'oauth') {
      throw Object.assign(new Error(`OAuth MCP ${name} not found`), { status: 404 })
    }
    await this.mcpOauth.clear(name)
    return { name, cleared: true }
  }
}
