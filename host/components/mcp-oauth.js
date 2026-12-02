// OAuth 类型 MCP 的连接器：用 @modelcontextprotocol/client 2.2.0（与 dsh-mcp-client 同一条线）。
// 授权（DCR+PKCE+回调+换 token）走 auth() / exchangeAuthorization()，连接/刷新走 transport 的
// authProvider（token() / onUnauthorized()），不再依赖有 zod bug 的 @modelcontextprotocol/sdk 1.x。
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { readMcpDefs } from './storage.js'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'

// 懒加载 @modelcontextprotocol/client：体积大，首次 connect 才 import，避免拖慢 dsh 启动。
let clientPkg = null
function loadClient() {
  if (!clientPkg) clientPkg = import('@modelcontextprotocol/client')
  return clientPkg
}

const PORT = Number(process.env.DSH_OPC_OAUTH_PORT ?? 18797)
const HOST = process.env.DSH_OPC_OAUTH_HOST ?? '127.0.0.1'
const CRED_SCOPE = 'mcp-client'
const TOOL_CALL_TIMEOUT = 60000

function publicToolName(serverName, rawName) {
  return `mcp__${serverName}__${rawName}`.replace(/[^A-Za-z0-9_-]/g, '_')
}

function extractText(content) {
  return (content ?? []).map((c) => (c?.type === 'text' ? c.text : '')).join('')
}

// credentials 存储只接受 JSON 可表示值（dsh assertJsonValue 拒绝 undefined / 类实例 / 循环引用）。
// discovery 状态在未走 RFC 9728 时含 undefined 字段，这里递归清洗后再落盘。
function jsonSafe(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (value === undefined) return undefined
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : jsonSafe(v)))
  if (typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype) return String(value)
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      out[k] = jsonSafe(v)
    }
    return out
  }
  return String(value)
}

// 工具定义：直接用 client 2.2.0 的 callTool 结果，不做二次校验（client 2.2.0 无 v3Schema bug）。
// 与 dsh-mcp-client 同一条路：output.schema 的 structuredContent 用 supportedOutputSchema 条件保留——
// 支持（只用 type/oneOf/properties/required/additionalProperties/items/enum/const + 注解）就原样带上，
// 不支持（含 $defs/$ref/anyOf 等）回退成无约束 {}。
function supportedOutputSchema(candidate) {
  if (candidate === undefined) return undefined
  try {
    assertSupportedJsonSchema(candidate)
    return candidate
  } catch {
    return undefined
  }
}

function mcpToolDefinition(name, rawName, description, inputSchema, outputSchema, client) {
  const structuredSchema = supportedOutputSchema(outputSchema)
  return {
    name,
    description,
    parameters: inputSchema,
    output: {
      schema: {
        type: 'object',
        properties: {
          content: { type: 'array', items: {} },
          structuredContent: structuredSchema ?? {},
        },
        required: structuredSchema === undefined ? ['content'] : ['content', 'structuredContent'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: extractText(value?.content) }]
      },
    },
    execute: async (args, exec) => {
      const result = await client.callTool(
        { name: rawName, arguments: typeof args === 'object' && args !== null ? args : {} },
        { signal: exec.signal, timeout: TOOL_CALL_TIMEOUT },
      )
      if (result?.isError === true) throw new Error(extractText(result?.content))
      return {
        content: result?.content ?? [],
        ...(result?.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      }
    },
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : 'open'
  const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' })
  child.on('error', () => {})
  child.unref()
}

async function readJson(req) {
  let raw = ''
  req.setEncoding('utf8')
  for await (const chunk of req) raw += chunk
  return raw ? JSON.parse(raw) : {}
}

function json(res, code, body) {
  const data = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'Content-Type',
  })
  res.end(data)
}

function html(res, code, body) {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:15px/1.6 system-ui,sans-serif;max-width:32em;margin:20vh auto;padding:0 1em">${body}</body>`)
}

let oauthServerStarted = false

export class McpOauth {
  constructor(ctx) {
    this.ctx = ctx
    this.sessions = new Map() // name -> { serverUrl, transport, client, provider, stored, pendingUrl, disposers }
  }

  start(ctx) {
    if (oauthServerStarted) return
    oauthServerStarted = true
    const server = createServer((req, res) => {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'Content-Type',
        })
        res.end()
        return
      }
      this.onHttp(req, res).catch((e) => {
        if (!res.headersSent) json(res, 500, { error: String(e?.message ?? e) })
      })
    })
    server.on('error', (e) => {
      ctx.logger?.warn?.(`[mcp-oauth] http listen failed: ${e?.message ?? e}`)
    })
    server.listen(PORT, HOST, () => {
      ctx.logger?.info?.(`[mcp-oauth] http listening on http://${HOST}:${PORT}`)
    })
    this.server = server
    ctx.effect(() => () => server.close(), 'mcp-oauth: http server')
    this.autoRecover(ctx)
  }

  async autoRecover(ctx) {
    const mcps = readMcpDefs()
    for (const [name, server] of Object.entries(mcps)) {
      if (server?.transport !== 'oauth') continue
      try {
        await this.connect(name, server?.url, true)
      } catch (e) {
        ctx.logger?.warn?.(`[mcp-oauth] 自动恢复 ${name} 失败: ${e?.message ?? e}`)
      }
    }
  }

  credentials() {
    const c = this.ctx.get('credentials')
    if (!c) throw new Error('mcp-oauth: credentials provider unavailable')
    return c
  }

  async load(name) {
    const rec = await this.credentials().readRecord(`${CRED_SCOPE}/${name}`)
    return rec?.kind === 'grant' ? rec.payload : undefined
  }

  async save(name, payload) {
    await this.credentials().modifyRecord(`${CRED_SCOPE}/${name}`, () => ({ kind: 'grant', payload: jsonSafe(payload) }))
  }

  async connect(name, serverUrl, silent = false) {
    const existing = this.sessions.get(name)
    const session = existing ?? { name, serverUrl, transport: undefined, client: undefined, provider: undefined, stored: undefined, pendingUrl: undefined, disposers: new Map() }
    session.serverUrl = serverUrl
    this.sessions.set(name, session)
    return this.attempt(name, silent)
  }

  // 尝试连接：有 token 直接连；无 token 走 auth() 拿授权 URL。
  async attempt(name, silent = false) {
    const mcp = await loadClient()
    const { Client, StreamableHTTPClientTransport } = mcp
    const session = this.sessions.get(name)
    if (!session) throw new Error(`mcp-oauth: no session for ${name}`)
    const stored = (await this.load(name)) ?? {}
    // 静默恢复无 token：不走授权、不生成 code_verifier、不覆盖 session.provider，等用户手动授权。
    if (silent && !stored.tokens?.access_token) return { status: 'unauthorized' }
    const redirectUrl = `http://${HOST}:${PORT}/callback/${encodeURIComponent(name)}`
    const provider = this.makeProvider(name, redirectUrl, stored, session)
    session.provider = provider
    session.stored = stored
    session.pendingUrl = undefined

    const authProvider = {
      token: () => stored.tokens?.access_token,
      onUnauthorized: () => this.refresh(name, stored),
    }
    const transport = new StreamableHTTPClientTransport(new URL(session.serverUrl), { authProvider })
    const client = new Client({ name: 'dsh-governance', version: '1.0.0' }, { capabilities: {} })
    session.transport = transport
    session.client = client

    // 无 token：走 auth() 拿授权 URL（auth 内部 DCR+PKCE，redirectToAuthorization 拿到 authUrl）。
    if (!stored.tokens?.access_token) {
      const authUrl = await this.authorize(name, session.serverUrl, provider, stored, session, mcp)
      // authUrl 为 undefined = auth() 已用 refresh_token 换到新 token（AUTHORIZED），直接连。
      if (authUrl) {
        if (!silent) openBrowser(authUrl)
        return { status: 'authorization_required', authorizationUrl: authUrl }
      }
    }

    try {
      await client.connect(transport)
    } catch (error) {
      throw error
    }

    await this.registerTools(name, client)
    return { status: 'connected' }
  }

  // 发起授权：auth() 走 DCR+PKCE，redirectToAuthorization 里拿到授权 URL。
  // 返回 undefined 表示 auth() 已通过 refresh 拿到 token（AUTHORIZED），无需浏览器重定向。
  async authorize(name, serverUrl, provider, stored, session, mcp) {
    const { auth } = mcp
    const result = await auth(provider, { serverUrl })
    if (result === 'AUTHORIZED') return undefined
    if (!session.pendingUrl) throw new Error('mcp-oauth: 授权未产生 URL')
    return session.pendingUrl
  }

  // 完成授权：回调带 code，exchangeAuthorization 换 token，再重连注册工具。
  async finish(name, code) {
    const mcp = await loadClient()
    const { exchangeAuthorization } = mcp
    const session = this.sessions.get(name)
    if (!session) throw new Error(`mcp-oauth: no session for ${name}`)
    const stored = session.stored ?? (await this.load(name)) ?? {}
    const provider = session.provider
    if (!provider) throw new Error('mcp-oauth: no provider')
    const discovery = stored.discovery ?? provider.discoveryState?.()
    const issuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl
    if (!issuer) throw new Error('mcp-oauth: 缺少授权服务器 issuer')
    const tokens = await exchangeAuthorization(issuer, {
      ...(discovery?.authorizationServerMetadata ? { metadata: discovery.authorizationServerMetadata } : {}),
      clientInformation: stored.clientInformation,
      authorizationCode: code,
      codeVerifier: provider.codeVerifier(),
      redirectUri: provider.redirectUrl,
    })
    stored.tokens = { ...tokens, updated_at: Date.now() }
    await this.save(name, stored)
    return this.attempt(name)
  }

  // 刷新：access_token 过期后 transport 的 onUnauthorized 触发，用 refresh_token 换新。
  async refresh(name, stored) {
    const mcp = await loadClient()
    const { refreshAuthorization } = mcp
    if (!stored.tokens?.refresh_token) return
    const discovery = stored.discovery
    const issuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl
    if (!issuer) return
    const tokens = await refreshAuthorization(issuer, {
      ...(discovery?.authorizationServerMetadata ? { metadata: discovery.authorizationServerMetadata } : {}),
      clientInformation: stored.clientInformation,
      refreshToken: stored.tokens.refresh_token,
    })
    stored.tokens = { ...stored.tokens, ...tokens, updated_at: Date.now() }
    await this.save(name, stored)
  }

  // 主动刷新：维护面板的定时器按 expires_in 提前调用，用 refresh_token 换新 access_token。
  // 用 session 的 stored（不是重新 load），保证活跃 transport 的 token 同步更新。
  async refreshToken(name) {
    const session = this.sessions.get(name)
    if (!session?.stored?.tokens?.refresh_token) return { ok: false, reason: 'no-session' }
    await this.refresh(name, session.stored)
    return { ok: true }
  }

  // 清掉 token：失效后重新授权前调用，让 connect 走全新授权（弹浏览器）。
  async clear(name) {
    const stored = (await this.load(name)) ?? {}
    delete stored.tokens
    await this.save(name, stored)
    const session = this.sessions.get(name)
    if (session?.stored) delete session.stored.tokens
  }

  async registerTools(name, client) {
    const session = this.sessions.get(name)
    if (!session) return
    for (const dispose of session.disposers.values()) {
      try { dispose() } catch { /* noop */ }
    }
    session.disposers.clear()

    const capabilities = client.getServerCapabilities?.()
    if (capabilities?.tools === undefined) return
    const { tools } = await client.listTools(void 0, { cacheMode: 'refresh' })

    const disposers = new Map()
    try {
      for (const tool of tools) {
        const publicName = publicToolName(name, tool.name)
        const definition = mcpToolDefinition(publicName, tool.name, tool.description ?? '', tool.inputSchema, tool.outputSchema, client)
        disposers.set(publicName, this.ctx.tools.register(definition))
      }
    } catch (error) {
      for (const dispose of disposers.values()) {
        try { dispose() } catch { /* noop */ }
      }
      throw error
    }
    session.disposers = disposers
    // 工具注册回来（重授权后），通知 ContextService 对没 allow 它的 agent 追加 deny（fail-closed）。
    this.ctx.emit('dsh-governance:mcp-tools-registered', { name })
  }

  // OAuthClientProvider：tokens/client/discovery 持久化到 credentials，授权 URL 透传。
  makeProvider(name, redirectUrl, stored, session) {
    const persist = () => { void this.save(name, stored) }
    const verifier = { value: undefined }
    const discovery = { value: undefined }
    return {
      get redirectUrl() { return redirectUrl },
      get clientMetadata() {
        return {
          client_name: 'dsh-governance',
          redirect_uris: [redirectUrl],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }
      },
      clientInformation() { return stored.clientInformation },
      saveClientInformation(info) { stored.clientInformation = info; persist() },
      tokens() { return stored.tokens },
      saveTokens(tokens) { stored.tokens = tokens; persist() },
      redirectToAuthorization(url) { session.pendingUrl = url.href },
      saveCodeVerifier(v) { verifier.value = v; stored.codeVerifier = v; persist() },
      codeVerifier() {
        const v = verifier.value ?? stored.codeVerifier
        if (!v) throw new Error('mcp-oauth: no code verifier')
        return v
      },
      saveDiscoveryState(v) { discovery.value = v; stored.discovery = v; persist() },
      discoveryState() { return discovery.value },
    }
  }

  async onHttp(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')

    if (req.method === 'POST' && url.pathname === '/connect') {
      const body = await readJson(req)
      if (!body?.name || !body?.url) return json(res, 400, { error: 'name and url required' })
      const result = await this.connect(body.name, body.url)
      return json(res, 200, result)
    }

    const m = url.pathname.match(/^\/callback\/([^/]+)$/)
    if (m && req.method === 'GET') {
      const name = decodeURIComponent(m[1])
      const error = url.searchParams.get('error')
      if (error) return html(res, 200, `<h1>授权失败</h1><p>${escapeHtml(error)}</p>`)
      const code = url.searchParams.get('code')
      if (!code) return html(res, 400, '<h1>缺少授权码</h1><p>code 参数缺失。</p>')
      try {
        await this.finish(name, code)
        return html(res, 200, '<h1>授权成功</h1><p>可以关闭此页，回到 DSH 查看连接。</p>')
      } catch (e) {
        return html(res, 500, `<h1>授权失败</h1><p>${escapeHtml(String(e?.message ?? e))}</p>`)
      }
    }

    return json(res, 404, { error: 'not found' })
  }
}
