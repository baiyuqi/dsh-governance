// 治理数据的持久化 + 运行时状态。不碰 ctx、不碰 HTTP，纯数据层。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'

export const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
// Windows 的 homedir/DSH_HOME 是反斜杠，dsh web UI / ctx.fs 拿 / 当分隔符匹配会失败；
// opc 自己的工作目录（workspaces/skills）统一用正斜杠形态。
export const DSH_HOME_FWD = DSH_HOME.replace(/\\/g, '/')
const PROFILE = process.env.DSH_PROFILE ?? 'web'
const PATCH_PATH = join(DSH_HOME, 'profiles', PROFILE, 'cordis.patch.yml')
// opc 自己的持久化数据（mcp 定义 / agent 清单 / 授权可见性 / 委派）存独立 JSON，
// 不混进 cordis.patch.yml（那里 `- id: X` 是 cordis 的「覆盖已有 entry」语义，会报 entry not found）。
const STATE_PATH = join(DSH_HOME, 'opc-state.json')

// dsh/cordis 用 `!!js` 作为 loader 表达式（如 disabled: !!js process.platform === 'win32'）。
// yaml 库默认不认识这个 tag，会把它降级成普通字符串、序列化时丢掉 `!!js`。这里注册一个
// 原样保留的 tag，让 readPatch/writePatch 不破坏 cordis.patch.yml 里的 !!js。
const jsTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (str) => ({ __js: str }),
  stringify: (item) => String(item.value?.__js ?? item.value),
}
const YAML_OPTS = { customTags: [jsTag] }

export function readPatch() {
  if (!existsSync(PATCH_PATH)) return []
  return YAML.parse(readFileSync(PATCH_PATH, 'utf8'), YAML_OPTS) ?? []
}

export function writePatch(patch) {
  writeFileSync(PATCH_PATH, YAML.stringify(patch, YAML_OPTS), 'utf8')
}

export function readState() {
  if (!existsSync(STATE_PATH)) return {}
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8'))
  } catch {
    return {}
  }
}

export function writeState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8')
}

export function readMcpDefs() {
  return readState().mcps ?? {}
}

export function writeMcpDefs(servers) {
  const state = readState()
  state.mcps = servers
  writeState(state)
}

export function readAgentList() {
  return readState().agents ?? {}
}

export function writeAgentList(agents) {
  const state = readState()
  state.agents = agents
  writeState(state)
}

export function readVisibility() {
  return readState().visibility ?? {}
}

export function writeVisibility(vis) {
  const state = readState()
  state.visibility = Object.fromEntries(vis)
  writeState(state)
}

// agent 的 skill 目录（per-agent 单独设置）：skill 文件写这里，preset 的 skill-filesystem 只扫这里。
export function agentSkillDir(id) {
  return join(DSH_HOME_FWD, 'skills', id)
}

// 复刻 dsh session-persistence-jsonl 的 projectKey：cwd → 存档目录名（--<slug>--）。
// 规则：/ \ : → -（连续合并），安全字符保留，其余 → ~XXXX，去开头 -，前后包 --，截 251。
// 这样删 agent 时能按 workspace 精确定位它的存档目录（而不是按 sessionId 前缀瞎猜）。
export function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (const ch of cwd) {
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

// 治理状态 + 运行时映射的唯一持有者。constructor 从文件恢复持久化数据。
export class Storage {
  constructor() {
    this.handles = new Map() // sessionId -> AgentHandle（编程式 create 持有，保持常驻）
    this.sessionAgent = new Map() // sessionId -> agentId（session 归属哪个 agent）
    this.presetDisposers = new Map() // agentId -> preset disposer（register 的返回值）
    this.restrictDisposers = new Map() // sessionId -> tools.restrict disposer（可见性）
    this.visibility = new Map(Object.entries(readVisibility())) // agentId -> { mcp, skills }
    this.delegation = readState().delegation ?? [] // 委派目标态 [{ from, to }]
    this.a2a = { inbound: [], outbound: {}, sendTargets: {} } // A2A 目标态
    this.crons = new Map() // id -> cron 定义
    this.skillStore = new Map(Object.entries(readState().skills ?? {})) // slug -> { name, content, description }
    this.mcps = new Map(Object.entries(readMcpDefs())) // name -> McpServer 定义
    this.agentList = readAgentList() // agentId -> { cwd, model }
    this.sidebarVisible = readState().sidebarVisible ?? false // 治理拓扑侧边栏入口显示/隐藏
    this.mcpFibers = new Map() // name -> mcp-client fiber（ctx.plugin 挂载，dispose 卸载）
  }

  // 从 agent 的 AGENTS.md 提取 name（第一行标题中文名）和 description（## 职责 摘要），
  // 供 registerPreset 填进 PresetDefinition，让 subagent 白名单引导带上「谁 + 干嘛」。
  readAgentMeta(id) {
    const cwd = this.agentList[id]?.cwd
    if (!cwd) return { name: '', description: '' }
    const path = join(cwd, 'AGENTS.md')
    if (!existsSync(path)) return { name: '', description: '' }
    const content = readFileSync(path, 'utf8')
    const nameMatch = content.match(/^#\s*([^\n（(]+)/)
    const name = nameMatch ? nameMatch[1].trim() : ''
    const descMatch = content.match(/##\s*职责\s*\n([\s\S]*?)(?=\n##|$)/)
    const description = descMatch ? descMatch[1].trim() : ''
    return { name, description }
  }
}
