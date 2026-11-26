// 私有 skill 的注册插件：config.skills 是完整的 skill 定义数组（含 content），
// 由 presetPlugins 从 store 动态取好传进来。这里负责逐个 register 进 preset scope。
// dsh 的 SKILL_NAME 只接受 kebab-case ASCII slug，中文 skill 名会被判 invalid 导致 preset broken；
// 这里把非法名降级成稳定 slug，中文名移进 description，保证 preset 能激活。
import { createHash } from 'node:crypto'

export const name = '@solens/dsh-governance/skill-register'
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
    ctx.skills.register({ ...skill, name, description })
  }
}
