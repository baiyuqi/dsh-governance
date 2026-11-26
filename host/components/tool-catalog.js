// 自定义工具定义表（一份，硬编码）。render / execute 是函数、存不进 store，只能留代码。
// 全局注册一次，可见性由 allowedTools 按 visibility.tools 白名单 restrict（对齐 mcp）。
export const catalog = {
  echo: {
    name: 'echo',
    description: '回显文本',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '要回显的文本' } },
      required: ['text'],
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } } },
      render: (args, value) => ({ text: value.text }),
    },
    execute: async (args) => ({ text: args.text }),
  },
}
