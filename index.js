// dsh-opc-governance host 插件入口。
// 起一个 HTTP 无状态治理 server（不建 WebSocket/长连接），供 claw-opc 治理调用。
import { createServer } from 'node:http'
import { Governance } from './server.js'

export const name = 'opc-governance'
export const inject = ['agents', 'tools', 'skills', 'sessions', 'fs', 'sessionQuery', 'agentPresets']

export function apply(ctx) {
  ctx.on('agent/error', (payload) => {
    const err = payload?.error
    console.error('[agent-error]', err?.message ?? err?.failure ?? JSON.stringify(err))
  })

  const port = Number(process.env.DSH_OPC_GOVERNANCE_PORT ?? 18795)
  const host = process.env.DSH_OPC_GOVERNANCE_HOST ?? '127.0.0.1'

  const gov = new Governance(ctx)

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
