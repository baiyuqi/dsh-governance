// 私有 skill 的注册插件：config.skills 是完整的 skill 定义数组（含 content），
// 由 presetPlugins 从 store 动态取好传进来。这里只负责逐个 register 进 preset scope。
export const name = '@solens/dsh-governance/skill-register'
export const inject = ['skills']

export function apply(ctx, config = {}) {
  for (const skill of config.skills ?? []) {
    ctx.skills.register(skill)
  }
}
