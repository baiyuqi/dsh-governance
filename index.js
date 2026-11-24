// dsh-opc-governance host 插件入口。
// 起一个 HTTP 无状态治理 server（不建 WebSocket/长连接），供 claw-opc 治理调用。
// 内含 loopback 免认证逻辑（原 no-auth 插件合并进来，不再单独挂一个插件）。
import { createServer } from 'node:http'
import { createHash, createHmac } from 'node:crypto'
import { Governance } from './server.js'

export const name = 'opc-governance'
export const inject = ['agents', 'tools', 'skills', 'sessions', 'fs', 'sessionQuery', 'agentPresets', 'connection', 'workingDirectory', 'subagents']

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1'])

const b64url = (input) =>
  Buffer.from(input).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')

function mintCookie(auth, host, secure) {
  if (!host) return undefined
  const authority = secure ? `https://${host}` : host
  const issuedAt = Date.now()
  const expiresAt = issuedAt + auth.maxAgeMilliseconds
  const body = b64url(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }))
  const sign = b64url(createHmac('sha256', auth.secret).update(body).digest())
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
  const sec = secure ? '; Secure' : ''
  return `${name}=v1.${body}.${sign}; Max-Age=${Math.floor(auth.maxAgeMilliseconds / 1000)}; Path=/; HttpOnly; SameSite=Strict${sec}`
}

// loopback 免认证：跳过 token 换 cookie，直接 mint 认证 cookie。Host/Origin 信任栅栏仍生效。
function applyNoAuth(ctx) {
  const { connection } = ctx
  const auth = connection.browserAuth
  const rawAuthorizeIndex = auth.authorizeIndex.bind(auth)
  auth.authorizeIndex = (req, res, secure = false) => {
    if (auth.isAuthenticated(req, secure)) return rawAuthorizeIndex(req, res, secure)
    const headers = req.headers ?? {}
    const host = typeof headers.get === 'function' ? headers.get('host') : headers.host
    if (!host) return rawAuthorizeIndex(req, res, secure)
    let trusted = false
    try {
      trusted = connection.isTrusted(req)
    } catch {
      return rawAuthorizeIndex(req, res, secure)
    }
    if (!trusted) return rawAuthorizeIndex(req, res, secure)
    const hostname = host.split(':')[0].toLowerCase()
    if (!LOOPBACK.has(hostname)) return rawAuthorizeIndex(req, res, secure)
    const ck = mintCookie(auth, host, secure)
    if (ck) {
      res.writeHead(303, {
        'cache-control': 'no-store',
        location: './',
        'referrer-policy': 'no-referrer',
        'set-cookie': ck,
      })
      res.end()
      return false
    }
    return rawAuthorizeIndex(req, res, secure)
  }
}

export function apply(ctx) {
  ctx.on('agent/error', (payload) => {
    const err = payload?.error
    console.error('[agent-error]', err?.message ?? err?.failure ?? JSON.stringify(err))
  })

  applyNoAuth(ctx)

  const port = Number(process.env.DSH_OPC_GOVERNANCE_PORT ?? 18795)
  const host = process.env.DSH_OPC_GOVERNANCE_HOST ?? '127.0.0.1'

  const gov = new Governance(ctx)

  // dsh-im 可选依赖：装了才注入，就绪后把 dshIm Service 交给 gov（供 injectMatrix 调 inject）。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['dshIm'], (dshImCtx) => {
      console.log('[opc-governance] dshIm 就绪:', typeof dshImCtx.dshIm, 'inject=', typeof dshImCtx.dshIm?.inject, 'delete=', typeof dshImCtx.dshIm?.delete)
      gov.setDshIm(dshImCtx.dshIm)
    })
  }

  // hook：不管 agent 从哪条路建出来（dsh web 旁路 or claw-opc openSession），
  // 创建时统一注入装配（可见性 / 委派工具）。
  ctx.on('agent/created', ({ agent }) => {
    gov.onAgentCreated(agent)
  })

  // 捕获 blank 阶段切换 preset，可见性跟着新 preset 重新注入。
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'agent-preset/selected') {
      gov.onPresetSelected(session, event.data?.agentPreset)
    }
  })

  const server = createServer((req, res) => gov.handle(req, res))

  server.listen(port, host, () => {
    ctx.logger?.info?.(`[opc-governance] http listening on http://${host}:${port}`)
  })

  // Cordis 生命周期：插件卸载时关掉 server。
  ctx.effect(() => () => server.close(), 'opc-governance: http server')
}
