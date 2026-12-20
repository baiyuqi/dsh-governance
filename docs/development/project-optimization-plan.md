# dsh-governance 项目分析与优化路线图

> 文档整理日期：2026-12-20  
> 基线版本：`v0.2.0`（commit `0278453`，兼容 DSH `0.2.2-rc.5`）

---

## 1. 项目现状总览

`dsh-governance` 是面向 DSH Agent 运行时的 **Agent 组织设计与治理插件**，将组织建模为 `Agent` / `Capability(MCP)` / `Skill` / `Cron` 四类节点及「能力授权 / 任务委派」两类关系，提供从 AI 对话设计、图形化画布编辑到 DSH 运行时 Preset 部署的完整闭环。

### 1.1 整体架构

```mermaid
flowchart LR
  subgraph Client["前端插件 (client/ -> bundle/client.js)"]
    UI["GovernanceFlow 主拓扑页"]
    ED["DgEditor 图形化编辑器 (React Flow + ELK + Zustand)"]
    CHAT["EditorChatPanel (嵌入式 opc-editor 会话)"]
    OMUI["OmPanel / OmWizard"]
  end

  subgraph Host["宿主插件 (host/)"]
    CTRL["Controller (HTTP :18795)"]
    EMCP["EditorMcp (MCP HTTP :18796 + SSE)"]
    EP["EditorPreset (opc-editor / editor-assistant)"]
    CTX["ContextService (DSH 装配与守卫)"]
    BATCH["BatchService (reset / construct)"]
    OM["OmLifecycle + McpOauth (:18797)"]
    CAT["McpCatalog / DomainKnowledge (SQLite + JSON)"]
    STORE["Storage (opc-state.json)"]
  end

  DSH["DSH Agent Runtime"]

  UI -->|HTTP / 2s 轮询| CTRL
  ED -->|HTTP commitmodel| CTRL
  ED <-->|SSE edit / mirror| EMCP
  CHAT -->|自然语言| EP
  EP -->|coremodel.*| EMCP
  OMUI -->|HTTP / 5s 轮询| CTRL
  CTRL --> BATCH
  CTRL --> OM
  BATCH --> CTX
  BATCH --> STORE
  EMCP --> CAT
  CTX --> DSH
  OM --> DSH
```

### 1.2 核心模块清单

| 层 | 模块 | 职责 |
| --- | --- | --- |
| Host 入口 | [host/index.js](../../host/index.js) | 组装所有服务组件并挂载 `no-auth` |
| 数据层 | [host/components/storage.js](../../host/components/storage.js) | 持久化 JSON 读写与运行时内存映射（`currentStatePath`、`handles`、`visibility`、`mcps` 等） |
| 运行时交互 | [host/components/context-service.js](../../host/components/context-service.js) | Preset 注册、MCP 挂载、工具可见性 `restrict`/`guard`、委派边界 `guardDelegation`、可选 `dsh-im` 集成 |
| 批处理编排 | [host/components/batch-service.js](../../host/components/batch-service.js) | `reset()` 拆线清空 / `construct()` 重建运行时 |
| HTTP API | [host/components/controller.js](../../host/components/controller.js) | `:18795` 无状态治理面与 `/editor/*`、`/om/*` 同步路由 |
| 编辑器 MCP | [host/components/editor-mcp.js](../../host/components/editor-mcp.js) | `:18796` stateless HTTP MCP，暴露 `coremodel.*` 工具 |
| 组织助手 | [host/components/editor-preset.js](../../host/components/editor-preset.js) | 注册 `opc-editor` preset 与固定会话 `editor-assistant` |
| OAuth MCP | [host/components/mcp-oauth.js](../../host/components/mcp-oauth.js) / [om-lifecycle.js](../../host/components/om-lifecycle.js) | `:18797` OAuth 2.1 DCR+PKCE 回调、状态跟踪与定时刷新 |
| 知识与目录 | [host/components/mcp-catalog.js](../../host/components/mcp-catalog.js) / [domain-knowledge.js](../../host/components/domain-knowledge.js) | 内置 curated MCP 目录与领域知识索引（SQLite / JSON 回退） |
| 前端主界面 | [client/index.js](../../client/index.js) / [GovernanceFlow.jsx](../../client/GovernanceFlow.jsx) / [store.js](../../client/store.js) | 侧边栏与设置页入口、只读拓扑页、会话跳转 |
| 前端编辑器 | [client/editor/](../../client/editor/) | 画布、属性面板/弹窗、ELK 自动布局、撤销栈、MCP 命令翻译、8 语言 i18n |
| OAuth UI | [client/om/OmPanel.jsx](../../client/om/OmPanel.jsx) / [OmWizard.jsx](../../client/om/OmWizard.jsx) | OM 授权维护面板与三步部署向导 |

### 1.3 现有亮点

- **设计与运行解耦**：以独立 `coremodel` / `opc-state.json` 描述组织拓扑，避免污染 DSH 内部 `cordis.patch.yml`。
- **双层安全守卫思想清晰**：MCP 可见性同时使用 `tools.restrict({ deny })`（静态快照）与 `tools.guard(...)`（调用时兜底）；委派边界拦截 `subagents.startActivation`。
- **对话式编辑闭环完整**：`EditorMcp` + SSE + 前端唯一权威 `mcpTranslate` + 共享撤销栈，设计非常克制且易理解。
- **插件化低耦合**：`dsh-im` 为可选注入，内置 `McpCatalog` 与 `DomainKnowledge` 解除了对外部检索服务的依赖。
- **多语言基础扎实**：编辑器已具备 `zh/en/ja/es/fr/de/ru/pt` 8 语言字典并接入 `ctx.locale`。

---

## 2. 问题诊断与改进方向

### 2.1 P0：功能性 Bug 与数据丢失风险（建议立即修复）

| 编号 | 问题 | 影响 | 位置 | 改进方案 |
| --- | --- | --- | --- | --- |
| **B1** | `flowToCoremodel` 未透传 `base.oauth` | 提交组织（包括 `OmWizard` 第 3 步提交）时，`state.oauth` 被清空，所有已授权 OAuth token / client 信息丢失 | [client/editor/mapping.js](../../client/editor/mapping.js#L214-L225) | 在 `flowToCoremodel` 返回值中保留 `oauth: base.oauth ?? {}`；更好的做法是后端 `commitmodel` 合并或将敏感凭据与组织拓扑解耦（见 S1/A1） |
| **B2** | `mcpTranslate` 调用了不存在的 `st.setNodePosition` | 组织助手调用 `coremodel.set_node_position` 时直接抛 `TypeError` | [client/editor/mcpTranslate.js](../../client/editor/mcpTranslate.js#L151-L156)、[client/editor/store.js](../../client/editor/store.js) | 在 `useEditorStore` 补充 `setNodePosition(id, x, y)` 并写入撤销历史 |
| **B3** | 多处 `writeAgentList` / `writeVisibility` 未传 `currentStatePath` | 切换到多文件 profile 后，单条 REST 接口（建/改/删 Agent、设 MCP/Skill/Tool）仍写入默认 `opc-state.json`，导致状态分裂 | [host/components/controller.js](../../host/components/controller.js#L318)（及 L374、L405、L408、L441、L481、L499） | 封装 `Storage` 实例方法（如 `saveAgentList()`、`saveVisibility()`、`saveSection(key, val)`），消除散落的全局函数调用 |
| **B4** | UI 修改 Capability 名称未同步更新节点 ID 与边 | 在左侧面板或弹窗中改名后，授权边 `source` 仍指向旧节点 ID，提交后该 MCP 的所有授权关系静默丢失 | [client/editor/panels.jsx](../../client/editor/panels.jsx#L44)、[client/editor/PropertyDialog.jsx](../../client/editor/PropertyDialog.jsx#L154) | 复用 `useEditorStore.renameCapability(id, newName)`（改为 `onBlur`/回车提交），并补充重名校验提示 |
| **B5** | `flowToCoremodel` 丢失 `agent.sandbox` 与 `visibility.tools` | 编辑器提交会把已设 `sandbox: false` 的 Agent 重置回默认 `true`，并清空通过 API 配置的工具白名单 `tools` | [client/editor/mapping.js](../../client/editor/mapping.js#L137)、[L200](../../client/editor/mapping.js#L200) | 透传 `base.agents?.[id]?.sandbox` 与 `base.visibility?.[id]?.tools`（并在 UI 暴露 `sandbox` 开关） |
| **B6** | `mcpConfig()` 未处理 `transport: 'sse'`，`PropertyDialog` 未保留 `oauth` | 选 `sse` 实际被当作 `streamable-http`；双击编辑 `oauth` 节点会被静默重置为 `streamable-http` | [host/components/context-service.js](../../host/components/context-service.js#L24)、[client/editor/PropertyDialog.jsx](../../client/editor/PropertyDialog.jsx#L34-L38) | `mcpConfig()` 显式支持 `sse`（或移除无效选项）；`PropertyDialog` 识别并只读/保留 `oauth` 类型 |
| **B7** | `setMcp()` 更新已存在 MCP 时未释放旧 fiber | 重复 `PUT /mcp` 同名 server 造成旧连接泄漏 | [host/components/controller.js](../../host/components/controller.js#L576-L577) | 挂载新 fiber 前先 `await oldFiber?.dispose?.()` |
| **B8** | `loadProfile()` 先切换路径再 `reset()` 且无持久化 | 若 `writeState`/`construct` 异常，目标 profile 文件已被 `reset()` 清空；重启后仍回到默认 `opc-state.json` | [host/components/controller.js](../../host/components/controller.js#L107-L114) | 先校验/构造备份，异常时回滚内存与文件；记录 `activeProfile` 配置以支持重启恢复 |
| **B9** | `deleteAgent()` 未清理关联的 `matrix` / `crons` | 删除 Agent 后残留孤儿 matrix 凭据与 cron 声明 | [host/components/controller.js](../../host/components/controller.js#L382-L416) | 删除 Agent 时同步清理 `storage.matrix` 与归属该 Agent 的 `storage.crons` |

### 2.2 P1：安全加固

| 编号 | 风险 | 位置 | 改进方案 |
| --- | --- | --- | --- |
| **S1** | **明文敏感信息暴露**：`GET /getmodel` 返回完整 `state.oauth`（tokens / codeVerifier）与 `state.matrix`（密码）；`GET /om/detail/:name` 直接返回完整 `accessToken` / `refreshToken` 并在 UI 明文渲染 | [om-lifecycle.js](../../host/components/om-lifecycle.js#L78-L96)、[OmPanel.jsx](../../client/om/OmPanel.jsx#L134-L135)、[controller.js](../../host/components/controller.js#L137-L139) | 将 OAuth 凭据与 Matrix 密码移出拓扑模型接口响应；`/om/detail` 默认脱敏（仅展示前后 4 位、过期时间、scope、refresh 可用性） |
| **S2** | **本地服务零鉴权 + 通配 CORS**：`:18795` 与 `:18797` 设 `Access-Control-Allow-Origin: *` 且无鉴权，任何恶意网页都可读取 token 或 `POST /commitmodel` 注入恶意 `stdio` MCP 命令造成本地命令执行 | [controller.js](../../host/components/controller.js#L35-L37)、[mcp-oauth.js](../../host/components/mcp-oauth.js#L118-L120) | 限制 `Origin` 仅允许 DSH Web origin（或同源/loopback）；接入 DSH 宿主认证 token 或随机 session nonce；为 `stdio` MCP 增加风险提示/确认 |
| **S3** | **路径穿越漏洞**：`/saveas` 与 `/load` 直接 `join(DSH_HOME, name)`，未限制在安全目录内 | [controller.js](../../host/components/controller.js#L98-L114) | 严格校验 `name`（禁止 `/`、`\`、`..` 及绝对路径），使用 `resolve` + 前缀校验将文件限定在 `~/.dsh/profiles/` 或专用 `~/.dsh/governance-profiles/` 目录 |
| **S4** | **OAuth 回调缺少 `state` CSRF 校验** | [mcp-oauth.js](../../host/components/mcp-oauth.js#L385-L398) | 授权发起时生成随机 `state` 存入 session，回调时严格核对 |

### 2.3 P1：架构与可靠性优化

| 编号 | 领域 | 现状问题 | 改进方向 |
| --- | --- | --- | --- |
| **A1** | **持久化原子性与并发安全** | `readState`/`writeState` 同步直接覆写；解析失败静默返回 `{}`，后续写入会覆盖全量数据；定时器 `omLifecycle.tick()` 与 HTTP 请求并发写可能产生丢更新 | 改为「写临时文件 → `fsync` → `rename`」原子写入；引入进程内异步写队列/互斥锁；JSON 损坏时备份并报错而非静默变 `{}`；将运行时 secrets（`oauth`/`matrix`）与组织设计态拓扑分文件存储 |
| **A2** | **可回滚的部署事务与差异更新** | `commitmodel` 固定全量 `reset -> write({}) -> construct`，一旦中间某个 MCP 或 Preset 失败，原运行时已被拆毁且无回滚 | 引入「提交前预校验 → 快照备份 → 增量 Diff 更新（或失败回滚）」；支持返回结构化提交报告（各 MCP 状态、各 Preset 激活状态、告警列表） |
| **A3** | **配置与代码解耦** | `http://127.0.0.1:18795` 硬编码在 7 个前端文件中；`deepseek-account` / `deepseek-flash` 硬编码在多处；`coremodelToFlow` 在 `client/store.js` 和 `client/editor/mapping.js` 重复实现 | 抽离 `client/api.js` 统一封装 base URL 与请求错误处理（支持环境变量或 DSH 代理）；模型与 provider 改从 DSH `agentDefaultModel` / 可用模型列表动态获取；统一 `coremodelToFlow` 单一实现 |
| **A4** | **MCP 名称解析健壮性** | `guardToolVisibility` 与 `deniedTools` 用 `name.split('__')[1]` 提取 server 名，当 MCP 名称含 `__` 或被 `publicToolName` 替换非法字符时匹配失效 | 统一复用 `publicToolName` 规则，维护 `toolName -> mcpName` 映射表或使用精确前缀匹配 |
| **A5** | **状态变更与数据写入可靠性** | `McpCatalog.addEntry` 与 `DomainKnowledge.add` 每次新建可写 DB 连接且 `catch` 吞错后仍返回 `{ ok: true }`；`history.js` 仅浅拷贝 `n.data`（嵌套 `files`/`skills`/`env`/`args` 共享引用） | DB 写入失败向上抛错；使用 `structuredClone`（或深拷贝工具）保存撤销快照；清理 `controller.js` 死代码（如恒返 `null` 的 `getMatrixAccount`）与 `context-service.js` 未使用变量 |
| **A6** | **通用认证 MCP 扩展** | `mcpConfig()` 固定 `headers: {}`，非 OAuth 但需 API Key / Bearer Token 的远程 MCP 无法配置 | 为 Capability 增加 `headers` / 密钥引用字段（前端表单 + MCP 工具 schema + `mcpConfig`），支持 env 占位符避免明文落盘 |
| **A7** | **OAuth 后端可插拔接口落地** | 设计报告（[oauth-mcp-设计报告.md](./oauth-mcp-设计报告.md)）规划了 r5 / 0.2.3 双实现抽象，但当前代码耦合在 r5 自建实现 | 抽离 `OmBackend` 接口层，隔离 `mcp-oauth.js` 与 `om-lifecycle.js`，为升级 DSH `0.2.3+` 做好准备 |
| **A8** | **实时推送替代高频轮询** | 主拓扑页每 2s、OM 面板每 5s 轮询 HTTP | 复用 `/editor/events` SSE 通道推送 `topology-changed` 与 `om-status-changed` 事件，轮询仅作断线重连兜底 |
| **A9** | **Cron 运行时接入** | 目前 Cron 仅持久化声明到 `state.crons`，无实际调度执行 | 对接 DSH schedule 能力，或在 UI 明确标注「仅声明、暂未接入执行」并在提交报告中提示 |
| **A10** | **接口 Schema 校验** | `Controller` 直接消费未校验 JSON Body | 复用项目已有依赖 `zod`，为 `/commitmodel`、`/agents`、`/mcp`、`/crons` 等写接口补充输入校验与清晰 400 错误信息 |

### 2.4 P2：工程化、构建与发布优化

| 编号 | 问题 | 改进方案 |
| --- | --- | --- |
| **E1** | `package.json` 无 `scripts` | 补充 `build`（生产压缩）、`build:dev`、`test`、`lint`、`check:docs` 等标准脚本 |
| **E2** | **零自动化测试**（仅剩过时的 [host/test-libtv.mjs](../../host/test-libtv.mjs)，仍读旧路径 `~/.dsh/.credentials.yaml`） | 引入 `node:test`（零额外依赖）：优先覆盖 `mapping.js` 往返无损测试（含 `oauth`/`sandbox`/`tools`/`cron`）、`mcpTranslate.js` 全命令测试、`storage.js` 读写与路径校验、`guardDelegation` / `guardToolVisibility` 边界测试 |
| **E3** | `bundle/client.js` 体积达 **4.02 MB**（未压缩） | `build` 脚本默认开启 `minify: true`；评估 `elkjs` 按需异步加载或拆 chunk；考虑将构建产物放到发布流程或 CI 中校验一致性 |
| **E4** | `host/data/localmcp.db` 被 git 跟踪但 `package.json` `files` 已排除 | 确认是否应移出版本控制（加入 `.gitignore` 并提供示例/初始化脚本），避免误提交本机环境信息 |
| **E5** | `market-index.json` commit 哈希滞后（停留在 `b39607e`） | 建立发布清单/脚本，发版时同步更新 `package.json` version、`market-index.json` commit/timestamp 与 `bundle/client.js` |
| **E6** | 无 CI 流水线 | 增加 GitHub Actions：运行单元测试、构建 `bundle/client.js`、校验 Markdown 链接与 JSON 语法 |

### 2.5 P2：产品体验（UX）优化

| 编号 | 场景 | 改进建议 |
| --- | --- | --- |
| **U1** | **防误丢未提交修改** | 关闭 `DgEditor`（点 `✕` 或点遮罩）目前直接丢弃全部未提交修改。增加 `isDirty` 状态检测、未保存标记（`*`）及关闭确认弹窗 |
| **U2** | **多组织 Profile 管理 UI** | 后端已实现 `/saveas` 和 `/load`，补充 `GET /profiles` 列表接口与前端「切换/新建/另存为/导出/导入」菜单，替换原生 `window.prompt`/`window.alert` |
| **U3** | **提交前校验与预览** | 点击提交前运行静态校验（悬空引用、重复名称、无效 cron、空 skill 描述、OAuth 未授权、MCP 不可达）并展示变更摘要/Diff |
| **U4** | **主拓扑页信息密度与可读性** | 同步展示 `Cron` 节点、边类型图例（委派 / MCP 授权 / Skill 授权）、MCP 实时连接健康状态与工具数量 |
| **U5** | **编辑器细节打磨** | `PropertyDialog` 补齐 `model` 下拉选择、`sandbox` 开关、`env`/`args` 逐行键值编辑（替代易出错的逗号分隔）、`oauth` 传输展示；`EditorMcp.add_agent` 支持 `model` 参数；`add_agent` 保留 4 个默认 persona 槽位；补齐 `add_capability` 未传 `transport` 时的自动推断（有 `command` 默认 `stdio`） |
| **U6** | **i18n 补全** | 将 `OmPanel.jsx`、`OmWizard.jsx` 及 `client/index.js`（L111 `'治理拓扑'`）中硬编码中文迁入 `locales.js` |
| **U7** | **节点与助手协同** | 支持 `coremodel.validate`（让助手自检组织设计）、支持节点搜索/定位、在编辑时提示哪些 MCP 需要 API Key 或 OAuth |
| **U8** | **提交后旧会话提示** | 区分「即时生效」（MCP 权限、委派守卫）与「需新开会话生效」（persona、私有 Skill、sandbox），在提交成功提示中给出清晰引导 |

---

## 3. 文档体系整理与优化建议

### 3.1 当前文档问题清单

| 文档 | 问题 | 处理建议 |
| --- | --- | --- |
| [docs/user-guide/组织编辑器说明.md](../user-guide/组织编辑器说明.md) | 1. 图片路径全部写为 `image/*.jpg`，实际目录是 `images/*.jpg`，**全部图片裂图**；<br>2. 存在多处错别字：`corn`→`cron`、`本都MCP`→`本地MCP`、`用该在`→`应该在`、`快捷快捷面板`、`映射到映射`；<br>3. 第 3.3 节提醒的改名丢边问题应随 B4 修复后移除；<br>4. 末尾有大量多余空行 | 修复图片路径与错别字，补充 `save/load`、提交前检查、FAQ 与排障章节 |
| [docs/user-guide/组织助手介绍.md](../user-guide/组织助手介绍.md) | 1. 图片路径同样误写为 `image/编辑器界面.jpg`（裂图）；<br>2. 与《组织编辑器说明》第 7 节内容有一定重叠 | 修复图片路径；增加「典型场景 Prompt 示例库」（如调研团队、内容工作室），与手册做交叉链接 |
| [README.md](../../README.md) / [README.zh.md](../../README.zh.md) | 1. 未索引 `docs/user-guide/` 与 `docs/development/`；<br>2. `README.zh.md` 第 111 行残留草稿提示语「建议使用完整画布截图……」；<br>3. 缺少架构概览、环境变量表、本地开发/构建说明与安全边界说明 | 清理草稿语，补齐文档导航目录、配置项表格与快速开始链接 |
| [docs/development/oauth-mcp-设计报告.md](./oauth-mcp-设计报告.md) | 部分存储描述（`om-pool` 独立存储）已落后于 commit `0278453`（现已并入 `state.oauth`） | 在文档头部标注「状态/更新记录」，或与 S1 凭据拆分方案对齐更新 |
| **图片资源** `docs/user-guide/images/` | `编辑器界面.jpg` 达 **1.71 MB**，总体积约 3.6 MB | 压缩为 WebP 或高质量 JPEG（目标单张 ≤ 300 KB），加快 Git 克隆与网页加载 |

### 3.2 建议的文档目录结构

```text
docs/
├── user-guide/                    # 面向终端用户
│   ├── 组织编辑器说明.md          # 界面、建模、提交、多配置管理、排障
│   ├── 组织助手介绍.md            # 对话式构建方法论、工具速查、Prompt 模板
│   └── images/                    # 统一压缩后的截图
└── development/                   # 面向开发者与维护者
    ├── project-optimization-plan.md   # 本文档（项目分析与优化路线图）
    ├── architecture.md            # （待补）模块边界、状态机与 DSH 集成机制
    ├── api-reference.md           # （待补）:18795 REST / :18796 MCP / :18797 OAuth 契约
    ├── media-studio-org-design.md # 现有案例设计
    ├── oauth-mcp-方案讨论.md      # 历史讨论（建议标注归档）
    └── oauth-mcp-设计报告.md      # OM 设计规范（需同步最新实现）
```

### 3.3 建议新增的关键开发文档

1. **`docs/development/architecture.md`**：说明设计态（`coremodel`）与运行态（Preset / MCP fiber / `sessionAgent` / `restrictDisposers`）的生命周期映射、启动恢复时序、可选依赖（`dsh-im`）降级策略。
2. **`docs/development/api-reference.md`**：统一列出 `:18795` 全部 HTTP 端点（方法、参数、返回值、错误码）、`:18796` 全部 `coremodel.*` MCP 工具及 schema、以及所有环境变量（`DSH_HOME`、`DSH_PROFILE`、`DSH_OPC_GOVERNANCE_PORT/HOST`、`DSH_OPC_EDITOR_MCP_PORT/HOST`、`DSH_OPC_OAUTH_PORT/HOST`、`DSH_OPC_DATA_DIR`）。
3. **根目录 `CHANGELOG.md` & `CONTRIBUTING.md`**：记录版本变更、发版流程（含 `market-index.json` 同步）、本地调试与提交流程。

---

## 4. 分阶段实施路线图

```mermaid
flowchart LR
  P1["阶段 1：止血与基础修复 (1-3 天)"] --> P2["阶段 2：安全与可靠性加固 (3-7 天)"] --> P3["阶段 3：工程化与测试基建 (1 周)"] --> P4["阶段 4：体验升级与演进 (持续)"]
```

### 阶段 1：止血与基础修复（立竿见影）

- [ ] 修复 **B1**（`flowToCoremodel` 透传 `oauth`）与 **B5**（透传 `sandbox` / `visibility.tools`）
- [ ] 修复 **B2**（补齐 `useEditorStore.setNodePosition`）
- [ ] 修复 **B3**（Controller 统一写入 `currentStatePath`）
- [ ] 修复 **B4**（UI 改名复用 `renameCapability`）
- [ ] 修复 **B6**（`mcpConfig` 支持 `sse`、`PropertyDialog` 保留 `oauth`）
- [ ] 修复 **B7 / B8 / B9**（fiber 泄漏、`loadProfile` 安全性、`deleteAgent` 清理）
- [ ] 修复用户手册中的 **图片路径裂图**、错别字与 `README.zh.md` 草稿语

### 阶段 2：安全与可靠性加固

- [ ] 修复 **S3**（`/saveas` 与 `/load` 路径穿越校验）与 **S4**（OAuth `state` CSRF 校验）
- [ ] 修复 **S1**（凭据与拓扑拆分存储，接口与 UI 脱敏）与 **S2**（收敛 CORS 与本地鉴权）
- [ ] 落地 **A1**（原子写入 + 写队列 + 损坏备份）与 **A10**（`zod` 入参校验）
- [ ] 落地 **A2**（提交前预校验 + 失败回滚 + 结构化提交报告）

### 阶段 3：工程化与测试基建

- [ ] 补齐 `package.json` `scripts`（**E1**）与 `bundle/client.js` 压缩构建（**E3**）
- [ ] 编写 `node:test` 核心单测（**E2**）：`mapping`、`mcpTranslate`、`storage`、`guard`
- [ ] 统一前端 API 封装与去重 `coremodelToFlow`（**A3**），补齐 `architecture.md` 与 `api-reference.md`
- [ ] 处理 `host/data/localmcp.db`（**E4**）并同步 `market-index.json`（**E5**），接入 CI（**E6**）

### 阶段 4：体验升级与架构演进

- [ ] 未保存修改防误关提示（**U1**）与多 Profile 管理 UI（**U2**）
- [ ] SSE 替代轮询（**A8**）与主拓扑页状态增强（**U4**）
- [ ] 表单与助手协同增强（**U3 / U5 / U7 / U8**）及 i18n 全量覆盖（**U6**）
- [ ] 支持带 API Key/Header 的远程 MCP（**A6**）、`OmBackend` 可插拔抽象（**A7**）与 Cron 执行接入（**A9**）

---

## 5. 关键环境变量速查（供后续文档复用）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh` | DSH 主目录，默认 state 文件位于 `$DSH_HOME/opc-state.json` |
| `DSH_PROFILE` | `web` | DSH profile 名称 |
| `DSH_OPC_GOVERNANCE_HOST` / `PORT` | `127.0.0.1` / `18795` | 治理 HTTP API 监听地址与端口 |
| `DSH_OPC_EDITOR_MCP_HOST` / `PORT` | `127.0.0.1` / `18796` | 组织编辑器 MCP Server 监听地址与端口 |
| `DSH_OPC_OAUTH_HOST` / `PORT` | `127.0.0.1` / `18797` | OAuth MCP 回调服务监听地址与端口 |
| `DSH_OPC_DATA_DIR` | `host/data` | MCP 目录与领域知识数据库目录 |
| `DSH_GOVERNANCE_CLIENT_ID` | `dsh-governance` | 前端打包模块 loader ID |
