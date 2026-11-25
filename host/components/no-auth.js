// loopback 免认证：跳过 token 换 cookie，直接 mint 认证 cookie。Host/Origin 信任栅栏仍生效。
// 原 no-auth 插件合并进来，作为独立 component。
import { createHash, createHmac } from 'node:crypto'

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

export function applyNoAuth(ctx) {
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
