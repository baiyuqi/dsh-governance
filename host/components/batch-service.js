// BatchService：整批「拆线 / 接线」。
// reset  = 拆 dsh 运行时（preset + mcp-client + dsh-im 机器人）+ 数据清空；session 不拆。
// construct = 从 state 文件重读数据，重建 dsh 运行时（挂 mcp + 注册 preset + dsh-im inject）。
// 只做组合编排，原子动作（registerPreset / mountMcpClient / deleteMatrix / injectMatrix）仍在 ContextService。
import {
  readState, writeState, readMcpDefs, readAgentList, readVisibility,
} from './storage.js'

export class BatchService {
  constructor(storage, context) {
    this.storage = storage
    this.context = context
  }

  // 拆线 + 数据清空。session（handles / sessionAgent / restrictDisposers）不碰。
  async reset() {
    // 1. 拆 preset
    for (const [id, dispose] of [...this.storage.presetDisposers]) {
      try {
        await dispose()
      } catch (e) {
        console.error(`[batch] dispose preset ${id} 失败:`, e?.message ?? e)
      }
      this.storage.presetDisposers.delete(id)
    }
    // 2. 拆 mcp-client
    for (const [name, fiber] of [...this.storage.mcpFibers]) {
      try {
        fiber.dispose()
      } catch (e) {
        console.error(`[batch] dispose mcp ${name} 失败:`, e?.message ?? e)
      }
      this.storage.mcpFibers.delete(name)
    }
    // 3. dsh-im 机器人拆线（只拆 matrix 集成，不拆 session）。无 di 就跳过。
    if (this.context.hasDshIm()) {
      for (const id of Object.keys(this.storage.agentList)) {
        await this.context.deleteMatrix(`matrix-${id}`)
      }
    }
    // 4. 数据清空：storage 内存态 + state 文件
    this.storage.mcps.clear()
    this.storage.agentList = {}
    this.storage.visibility.clear()
    this.storage.delegation = []
    this.storage.skillStore.clear()
    this.storage.provisionStore.clear()
    this.storage.matrix.clear()
    this.storage.a2a = { inbound: [], outbound: {}, sendTargets: {} }
    this.storage.crons.clear()
    writeState({}, this.storage.currentStatePath)
  }

  // 从 state 文件重读数据，重建 dsh 运行时。
  async construct() {
    // 1. 重读 state 填充 storage 内存态
    const p = this.storage.currentStatePath
    this.storage.mcps = new Map(Object.entries(readMcpDefs(p)))
    this.storage.agentList = readAgentList(p)
    this.storage.visibility = new Map(Object.entries(readVisibility(p)))
    this.storage.delegation = readState(p).delegation ?? []
    this.storage.skillStore = new Map(Object.entries(readState(p).skills ?? {}))
    this.storage.provisionStore = new Map(Object.entries(readState(p).provision ?? {}))
    this.storage.matrix = new Map(Object.entries(readState(p).matrix ?? {}))
    this.storage.a2a = readState(p).a2a ?? { inbound: [], outbound: {}, sendTargets: {} }
    this.storage.crons = new Map(Object.entries(readState(p).crons ?? {}))
    // 2. 接线：mcp-client + preset + visibility
    await this.context.restoreRuntime()
    // 3. dsh-im inject（不开户，账号来自 state.matrix，由 claw-opc 开户后写入）。
    // session 已存在就直接 inject；不存在才 open（dsh 重启后 session 丢失的场景）。无 di 就跳过。
    if (this.context.hasDshIm()) {
      for (const [id, acct] of this.storage.matrix) {
        const sid = `matrix-${id}`
        if (!this.context.hasSession(sid)) {
          const info = this.storage.agentList[id]
          if (!info) continue
          const handle = await this.context.createSession(id, sid, info)
          this.storage.handles.set(sid, handle)
        }
        await this.context.injectMatrix(sid, acct)
      }
    } else if (this.storage.matrix.size > 0) {
      console.warn(`[dsh-governance] di 不可用，跳过 ${this.storage.matrix.size} 个矩阵 bot 自动部署`)
    }
  }
}
