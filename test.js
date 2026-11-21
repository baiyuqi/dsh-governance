// 测试 dsh-opc-governance 的 HTTP 无状态接口（agent / mcp / skill / 委派 / 执行面）。
// 用法：node test.js  （需 dsh web 已装本插件并跑起来）
const BASE = process.env.DSH_OPC_GOVERNANCE_URL ?? 'http://127.0.0.1:18795'

let failed = 0
function ok(cond, msg) {
  if (cond) console.log('  ✓', msg)
  else {
    console.error('  ✗', msg)
    failed++
  }
}

async function req(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

const AGENT = 'test-agent-' + Date.now()

async function main() {
  console.log('== health ==')
  let r = await req('GET', '/health')
  ok(r.status === 200 && r.json?.ok === true, 'health 200 ok')

  console.log('== agent ==')
  r = await req('GET', '/agents')
  ok(r.status === 200, `list agents 初始 (${r.status})`)
  const before = r.json?.agents?.length ?? 0

  r = await req('POST', '/agents', { id: AGENT })
  ok(r.status === 201, `create agent (${r.status})`)
  ok(r.json?.id === AGENT, 'create 返回 id')

  r = await req('GET', '/agents')
  const ids = (r.json?.agents ?? []).map((a) => a.id)
  ok(ids.includes(AGENT), 'list agents 含新建 agent')

  console.log('== mcp 授权 ==')
  r = await req('PUT', `/agents/${AGENT}/mcp`, { allow: ['working_directory'] })
  ok(r.status === 200, `set mcp (${r.status})`)
  r = await req('GET', `/agents/${AGENT}/mcp`)
  ok(r.json?.allow?.includes('working_directory'), 'get mcp allow 回读')

  console.log('== skill ==')
  r = await req('GET', '/skills')
  ok(r.status === 200, `list skills (${r.status})`)
  ok(Array.isArray(r.json?.skills), 'skills 是数组')

  console.log('== 委派 ==')
  r = await req('PUT', '/delegation', { delegation: [{ from: 'agent-a', to: 'agent-b' }] })
  ok(r.status === 200, `set delegation (${r.status})`)
  r = await req('GET', '/delegation')
  ok(r.json?.delegation?.length === 1, 'get delegation 回读 1 条')

  console.log('== 执行面 ==')
  r = await req('POST', `/sessions/${AGENT}/prompt`, { text: 'ping' })
  ok(r.status === 200, `prompt (${r.status})`)
  r = await req('GET', `/sessions/${AGENT}/status`)
  ok(r.status === 200, `status (${r.status})`)
  ok(['idle', 'running'].includes(r.json?.status), `status 是 idle/running (${r.json?.status})`)
  r = await req('GET', `/sessions/${AGENT}/messages`)
  ok(r.status === 200, `messages (${r.status})`)

  console.log('== 清理 ==')
  r = await req('DELETE', `/agents/${AGENT}`)
  ok(r.status === 200, `delete agent (${r.status})`)
  r = await req('GET', '/agents')
  ok(!(r.json?.agents ?? []).some((a) => a.id === AGENT), '删除后 list 不再含它')

  console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败 ✗`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('测试脚本异常:', e)
  process.exit(1)
})
