# OAuth MCP（OM）生命周期与治理设计报告

> 2026-12-01。定稿：UI 固定、后端可插拔。

## 1. 背景与问题

OAuth MCP（下称 OM，如 libtv）走 OAuth 2.1 授权码流程登录，其 token 有**特有生命周期**，普通 MCP 没有：

- `access_token` 过期（通常 1 小时）→ 用 `refresh_token` 换新
- `refresh_token` 失效（被吊销/过期）→ 必须重新走授权登录

dsh-mcp-client 对这段生命周期的态度分版本：

- **r5（0.2.2-rc.5）**：对 OAuth 无感。headers 是静态的，不持久化 token、不刷新、不知道过期，OM 被当普通 MCP 挂。
- **0.2.3-alpha**：内置 OM 生命周期。`config.oauth` + `McpOAuthCredentials` 持久化 grant、transport 的 `authProvider` 401 自动 `refreshAuthorization`、refresh_token 失效切成 `waiting-authorization`。

由此引出两个必须解决的问题：

1. **部署前授权门禁**：dg 的可见性（per-agent 授权白名单）依赖工具名，而工具名来自 `listTools`，`listTools` 又需要 token。OM 未授权时工具名拿不到 → 可见性算不出来。因此组织部署前，用到的 OM 必须已完成授权。
2. **OM 生命周期归属**：token 的存/刷新/失效这套，0.2.3 归 dsh 管，r5 只能由 dg 在 dsh 之外自建。

## 2. 核心结论

1. **部署是向导动作**：注册 OM → 授权 OM → 部署组织，三步固定顺序，部署前必须授权。
2. **UI 版本无关**：部署向导 + 维护面板，两种版本长得一样、交互一样。
3. **后端可插拔**：UI 只对着抽象的"OM 后端"接口；r5 和 0.2.3 各自提供一套实现。
4. **OM 生命周期归属是分水岭**：0.2.3 在 dsh 内部闭环，r5 在 dsh 外部由 dg 重造。
5. **只管理当前组织的 OM**：维护面板按当前组织过滤，不跨组织。
6. **UI 布局**：维护面板放插件主窗口右侧栏**下半部分**（常驻）；部署向导是**弹出**（modal）。
7. **独立模块**：OM 生命周期整段逻辑单独成模块，不堆进现有模块。

## 3. 架构总览

```
┌─────────────────────────────────────────────┐
│  UI 层（版本无关）                            │
│   · 部署向导（弹出）：注册 → 授权 → 部署组织   │
│   · 维护面板（主窗右侧下半）：OM 状态/重授权   │
└───────────────┬─────────────────────────────┘
                │ 调用抽象接口
┌───────────────▼─────────────────────────────┐
│  OM 后端接口（可插拔）                        │
│   authorize / status / refresh / reauthorize │
└───────┬──────────────────┬──────────────────┘
        │                  │
┌───────▼────────┐  ┌──────▼──────────────────┐
│  r5 实现        │  │  0.2.3 实现              │
│  · SDK auth    │  │  · authorization().start │
│  · 自建缓冲池   │  │  · dsh 内置 grant/刷新    │
│  · 自建 cron    │  │  · waiting-authorization │
└────────────────┘  └─────────────────────────┘
```

## 4. 部署前：三段向导

```
① 注册 OM  →  ② 授权 OM  →  ③ 部署组织
```

### ① 注册 OM

- OM 进 `storage.mcps`（定义），配可见性白名单（server 级，哪个 agent 允许）。
- **不碰 token**。此时 OM 工具还没 listTools（未授权 401），不影响——可见性是 server 级白名单，不依赖工具列表。

### ② 授权 OM

- UI 触发授权：弹浏览器 → 用户登录 → 回调换 token。
- 授权后 token 就位，工具才 listTools + 注册进 ctx，可见性顺带生效。

### ③ 部署组织

- `commitmodel` 入口做门禁：组织引用的每个 OM 必须已授权（token 就位、refresh_token 有效），否则拒绝提交并指向授权入口。

## 5. 部署后：维护面板

OM 的 token 状态需要 UI 管理：

| 状态 | 含义 | 动作 |
|---|---|---|
| 有效 | access_token 未过期 | 无 |
| 临期 | 即将过期 | 触发刷新（或自动） |
| 失效 | refresh_token 不可用 | 重新授权 |

失效重授权与向导第 ② 步是同一动作，复用同一 UI。

## 6. r5 vs 0.2.3 实现对比

| UI 动作 | r5 后端 | 0.2.3 后端 |
|---|---|---|
| 注册 OM | dg 存 storage.mcps（dsh 不认 OAuth） | dsh-mcp-client `config.oauth` |
| 触发授权 | dg 用 SDK `auth()` | 调 `authorization().start()` |
| 读 OM 状态 | dg 读自建缓冲池 | 读 dsh 的 grant / status |
| 刷新 token | dg 自建 cron + refreshAuthorization | dsh authProvider 自动 |
| 失效重授权 | dg 重新走 SDK auth | 再调 `start()` |
| 持久化 | dg 自建 om-pool 存储 | dsh credentials（grant） |
| 提交门禁 | dg 写（一样） | dg 写（一样） |

**本质差异**：r5 的"注册 OM → 授权 OM"整段活在 dsh 之外，dg 重造一个 OAuth 管理层；0.2.3 这段活在 dsh 之内，dg 只补入口授权 + 门禁。

## 7. 可插拔后端接口

UI 只依赖以下抽象，不感知版本：

```js
// OM 后端接口（r5 / 0.2.3 各实现一份）
{
  authorize(name, url),      // 触发授权，返回 authorizationUrl（弹浏览器后等回调）
  status(name),              // 读 OM 状态：{ phase, expiresIn, refreshValid }
  refresh(name),             // 用 refresh_token 换新 access_token
  reauthorize(name),         // refresh_token 失效后重新授权（等价 authorize）
}
```

- **r5 实现**：内部维护 om-pool（独立持久化），cron 按 `expires_in` 提前刷新，串行锁。
- **0.2.3 实现**：薄封装，authorize → `authorization().start()`，status → grant 状态，refresh/生命周期交给 dsh。

## 8. 版本选择

向导、维护 UI、提交门禁三者两种版本都一样，差别只在后端实现那层。因此：

- **能等 0.2.3 正式版**：UI 直接对 0.2.3 实现，dg 只写授权入口 + 门禁，最省。
- **必须现在发（绑 r5）**：同一套 UI，后端对 r5 实现（自建 SDK auth + om-pool + cron），将来迁 0.2.3 只换后端，UI 不动。

**结论：先把 UI 层和"OM 后端接口"定死，后端实现可随版本切换。**
