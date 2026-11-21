# dsh-opc-governance

dsh 的治理 API 插件，与 claw-opc 平级的独立项目。它挂在常驻的 `web` profile 里，
起一个 **HTTP 无状态** server，把 opc 的治理面暴露成普通 HTTP 调用（无长连接）。

## 定位

- dsh = 纯 agent 执行引擎（跑 agent）
- 本插件 = opc 自己的治理 API（建 agent / agent↔mcp 授权 / 委派关系）
- 不依赖任何社区治理插件；mcp 授权复用 dsh 官方 `ToolRuntime.restrict()/guard()`

## 治理面

| 面 | 路由 | 说明 |
|---|---|---|
| agents | `POST /agents` | 新建常驻 agent（声明式，remount 自动 resume） |
| | `GET /agents` / `DELETE /agents/:id` | 列 / 删 agent |
| mcp | `PUT /agents/:id/mcp` / `GET /agents/:id/mcp` | agent↔mcp 授权 |
| delegation | `PUT /delegation` / `GET /delegation` | 委派目标态（opc 自己定义，dsh 侧只存） |

## 安装（装进 dsh profile）

```bash
cd ~/.dsh/profiles/web
pnpm add -w 'link:D:\course-space\2026-2027-1\space\dsh-opc-governance'
# cordis.patch.yml 里 insert 本插件条目（见 cordis.patch.yml）
```

端口默认 `127.0.0.1:18795`，可用环境变量 `DSH_OPC_GOVERNANCE_PORT` / `DSH_OPC_GOVERNANCE_HOST` 覆盖。

## 待验证（接入 dsh 服务前要确认的 API）

1. **常驻 agent 的正确路径**：`agentLoop.config.agents` 声明式（写 config + HMR）vs `ctx.agentLoop.createAgent(ctx, ...)` 程序式（ownerCtx 常驻）。倾向声明式，因为它 remount 自动 resume，符合「常驻」。
2. **ctx.agents registry 的列接口**：确切方法名 / 返回形状。
3. **mcp 授权的读写**：`ToolRuntime.restrict/guard` 的确切调用方式，以及 per-agent 的 mcp 配置落在哪个服务。
4. **config 写入机制**：本插件怎么写 agentLoop 的声明式 config（直接写 cordis.patch.yml vs Cordis config 服务程序化更新）。
