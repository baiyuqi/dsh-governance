// libtv 工具调用集成测试：读 token → 连 libtv → listTools → 调工具 → 验证。
// 用 @modelcontextprotocol/client 2.2.0（与 mcp-oauth 同一条线），验证 callTool 不崩。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const LIBTV_URL = 'https://mcp.liblib.tv/mcp'
const CRED_KEY = 'mcp-client/libtv'
const CRED_PATH = join(homedir(), '.dsh', '.credentials.yaml')

function readToken() {
  const doc = YAML.parse(readFileSync(CRED_PATH, 'utf8'))
  const record = doc?.records?.[CRED_KEY]
  if (record?.kind !== 'grant' || !record.payload?.tokens?.access_token) {
    throw new Error('libtv 未授权：credentials 里没有 access_token')
  }
  return record.payload
}

const stored = readToken()
const authProvider = {
  token: () => stored.tokens?.access_token,
  onUnauthorized: async () => {
    // access_token 过期后用 refresh_token 刷新（client 2.2.0 的标准流程）
    const { refreshAuthorization } = await import('@modelcontextprotocol/client')
    const discovery = stored.discovery
    const issuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl
    if (!issuer) throw new Error('no issuer')
    const tokens = await refreshAuthorization(issuer, {
      ...(discovery?.authorizationServerMetadata ? { metadata: discovery.authorizationServerMetadata } : {}),
      clientInformation: stored.clientInformation,
      refreshToken: stored.tokens.refresh_token,
    })
    stored.tokens = { ...stored.tokens, ...tokens }
  },
}
const transport = new StreamableHTTPClientTransport(new URL(LIBTV_URL), { authProvider })
const client = new Client({ name: 'test-libtv', version: '1.0.0' }, { capabilities: {} })

await client.connect(transport)
console.log('[1/3] 已连接 libtv（token 生效）')

const { tools } = await client.listTools(void 0, { cacheMode: 'refresh' })
console.log(`[2/3] listTools 拿到 ${tools.length} 个工具`)

const target = tools.find((t) => t.name === 'list_projects') ?? tools[0]
console.log(`[3/3] 调用工具: ${target.name}`)
try {
  const result = await client.callTool({ name: target.name, arguments: {} }, { timeout: 60000 })
  console.log('      调用成功，返回内容:')
  console.log(JSON.stringify(result?.content ?? result, null, 2).slice(0, 1200))
  console.log('\n✅ libtv 工具调用正常（client 2.2.0）')
} catch (e) {
  console.error(`❌ 调用失败: ${e?.message ?? e}`)
  process.exit(1)
}

await client.close?.()
process.exit(0)
