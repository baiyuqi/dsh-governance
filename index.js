// dsh-opc-governance host 插件入口。
// 起一个 HTTP 无状态治理 server（不建 WebSocket/长连接），供 claw-opc 治理调用。
import { createServer } from 'node:http'
import { Governance } from './server.js'

export const name = 'opc-governance'
export const inject = ['agents', 'tools', 'skills', 'sessions', 'fs', 'sessionQuery']

export function apply(ctx) {
  ctx.on('agent/error', (payload) => {
    const err = payload?.error
    console.error('[agent-error]', err?.message ?? err?.failure ?? JSON.stringify(err))
  })

  const port = Number(process.env.DSH_OPC_GOVERNANCE_PORT ?? 18795)
  const host = process.env.DSH_OPC_GOVERNANCE_HOST ?? '127.0.0.1'

  const gov = new Governance(ctx)

  // 委派工具：模型可调用，execute 里按 sendTargets 白名单校验 + followup 投目标 agent。
  ctx.tools.register({
    name: 'send_agent_message',
    description: '把任务委派给另一个 agent。先确认目标 agent 在你的委派白名单内，再派。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '目标 agent 的 id' },
        message: { type: 'string', description: '要派的任务内容' },
      },
      required: ['target', 'message'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['ok', 'reason'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.reason ?? (value?.ok ? 'ok' : 'failed')) }],
    },
    execute: async (args, exec) => gov.delegateForTool(exec, args),
  })

  const server = createServer((req, res) => gov.handle(req, res))

  server.listen(port, host, () => {
    ctx.logger?.info?.(`[opc-governance] http listening on http://${host}:${port}`)
  })

  // Cordis 生命周期：插件卸载时关掉 server。
  ctx.effect(() => () => server.close(), 'opc-governance: http server')
}
