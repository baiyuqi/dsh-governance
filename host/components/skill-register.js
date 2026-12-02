// 私有 skill 的注册插件：config.skills 是完整的 skill 定义数组（含 content），
// 由 presetPlugins 从 store 动态取好传进来。这里负责逐个 register 进 preset scope。
// dsh 的 SKILL_NAME 只接受 kebab-case ASCII slug，中文 skill 名会被判 invalid 导致 preset broken；
// 这里把非法名降级成稳定 slug，中文名移进 description，保证 preset 能激活。
import { createHash } from 'node:crypto'

export const name = 'dsh-governance/skill-register'
export const inject = ['skills']

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function slugFor(name) {
  return 'skill-' + createHash('sha1').update(name).digest('hex').slice(0, 8)
}

export function apply(ctx, config = {}) {
  for (const skill of config.skills ?? []) {
    if (!skill || typeof skill.name !== 'string') continue
    const valid = SKILL_NAME.test(skill.name)
    const name = valid ? skill.name : slugFor(skill.name)
    const description = valid
      ? (skill.description ?? '')
      : [skill.name, skill.description].filter(Boolean).join(' — ')
    // dsh-skill 的 loaded skill（validateDefinition）要求 source/provider/content 都是字符串。
    // store 里的 skill 只有 { name, content, description }，缺 source；provider 由 register 默认 "runtime"。
    // source 用 slug 兜上，description 空则用 name 兜底（避免 "requires a description"）。
    ctx.skills.register({ ...skill, name, description: description || name, source: name })
  }
}
