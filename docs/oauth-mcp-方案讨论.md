# OAuth MCP 方案讨论记录

> 对话原文（2026-12-01）。未定稿，用户待考虑。

---

**用户：** 我有一个想法

**Claude：** 你说。

---

**用户：** 是否可以在设计组织时对oauth mcp手工操作授权，然后提交时带着refreshtoken和access token以及其他信息比如expire time

**Claude：** 这个想法更干净，我认真说：

**合理的地方**：授权本来就该在 claw-opc（你那边 `oauth.rs` 用 rmcp 的 `OAuthState` 已经写好了），把 access_token + refresh_token + expires_in 当作 libtv 这条 MCP 的配置，跟着组织设计一起 `commitmodel` 提交、存进 `storage.mcps`。这样：

- dsh-governance 不需要再 import `@modelcontextprotocol/sdk` 那套（也不拖慢启动）
- libtv 进 `storage.mcps` → `deniedTools` 的 `managed` 认它 → 可见性白名单顺带就生效了
- 挂载走回 `dsh-mcp-client`，跟 comfyui 一条路

**唯一要定清楚的是刷新**：libtv 的 access_token 1 小时过期。方案里 refresh_token + expires_in 一起存了，但"谁在过期前用 refresh_token 换新、换了之后怎么让 dsh 用新 token"这两步得定：

1. claw-opc 定时刷新
2. dsh-governance 刷新

我倾向 1。你的想法是这个方向吗？

---

**用户：** 这跟claw opc没关系！！！！！！！！ 这是dg自己UI操作！！！！！！

**Claude：** 是我说错了——"设计组织"是 dg 自己的 coremodel 编辑器 UI，不是 claw-opc。你指的是在 dg 的组织编辑器里、配置 libtv 时手工点"授权"，提交时 token 跟着配置一起落盘。我重新按这个理解捋：

**流程**：dg 编辑器 UI 里给 libtv 点授权 → 弹浏览器登录 → 拿到 access_token + refresh_token + expires_in → 塞进 libtv 的 serverDef → 用户提交（commitmodel）→ 存进 `storage.mcps`。

**挂载**：恢复时 `mcpConfig` 给 libtv 的 headers 塞 `Authorization: Bearer <access_token>`，走 dsh-mcp-client，跟 comfyui 一条路，可见性也自然生效。

这个比现在 mcp-oauth 干净——mcp-oauth 那个"自己起 18797 + SDK transport + 懒加载"整条都能删掉，dg 只留授权那一下（弹浏览器换 token）和用 token 挂 dsh-mcp-client。

**还是那个点**：access_token 1 小时过期，refresh_token 和 expires_in 存下来了，但"到期前谁拿 refresh_token 换新、换了之后怎么让 dsh-mcp-client 用上新 token"要定。既然都落在 storage.mcps 里了，最自然的是 dg 挂个 cron：到期前用 refresh_token 换新 → 更新 serverDef 的 access_token → 重挂 libtv。这样 OAuth 全在 dg 闭环，不依赖外部。

这个刷新你想让 dg 的 cron 做，还是别的方式？

---

**用户：** 其实可以这样：1. 后端维护一个om（oauth mcp）缓冲池，定时刷新；设计过程中如果用到不再缓冲池中的om，必须完成ui操作授权，推入缓冲池，进入定时维护状态；3. 安排专门的om维护UI功能，对那些需要重新授权的进行操作授权 4. 组织提交之前，所有om必须已在缓冲池中并且refreshtoken有效  只有这样一整套功能上去，om才有基本保障。先不要动手

**Claude：** 理解了，这是一套完整的 OM 生命周期管理，我复述确认：

1. 缓冲池：dg 后端维护 OM 的 token 池（access_token + refresh_token + expires_in），定时用 refresh_token 换新。
2. 按需授权：设计组织时用到池子里没有的 OM → 强制走 UI 授权（弹浏览器登录）→ token 进池 → 进入定时维护。
3. 维护 UI：一个专门的 OM 面板，列出池子里每个 OM 的状态（有效/临期/refresh_token 失效），对失效的可重新授权。
4. 提交门禁：commitmodel 前校验——组织里引用的每个 OM 必须已在池中、且 refresh_token 有效，否则拒绝提交并指向维护 UI。

不写代码，我只提几个落地时要定的点，你参考：

- 池子持久化：token 池要能扛重启（存 credentials 的 records，还是独立 om-pool 存储）
- 刷新时机：cron 按每个 OM 的 expires_in 各自提前触发，串行锁
- 提交门禁在哪拦：commitmodel 入口做"OM 就绪校验"，不通过返回错误码 + 缺哪个 OM
- 重挂时机：access_token 刷新后是不是要 setMcp 重挂那条 MCP

---

**用户：** 单独持久化，其他按你说的

**Claude：** 好，方案敲定了。完整落地就是这样：

**存储**：token 池单独持久化——独立的 om-pool 文件（不放 opc-state.json 的 mcps、不混 credentials 其他 records），每个 OM 存 access_token / refresh_token / expires_in / updated_at。

**刷新**：cron 按各 OM 的 expires_in 各自提前（到期前 5 分钟）触发，串行锁。

**门禁**：commitmodel 入口校验组织引用的每个 OM 已在池且 refresh_token 有效，不通过返回明确错误码 + 缺哪个 OM。

**重挂**：access_token 刷新后 setMcp 重挂那条 MCP。

**授权入口**：组织设计里用到不在池的 OM → 强制 UI 授权 → 进池；专门的 OM 维护面板处理失效重授权。

---

**用户：** 再看看，如果0.2.3接管生命周期管理，dg只管入口前授权，那就没必要这么复杂

**Claude：** 对，我之前回退前就看过 0.2.3 的源码——它确实把 token 生命周期全接管了：

- `config.oauth = { credentialKey: 'mcp-client/libtv' }` → McpOAuthCredentials 自动持久化 grant
- transport 的 authProvider 遇到 401 自动 refreshAuthorization 换新，不重挂、不打扰
- McpOAuthAuthorization.start() 负责"弹浏览器 → 回调 → 换 token"这一次

所以在 0.2.3 下，dg 只剩一件事：入口前触发授权。缓冲池、定时刷新、维护 UI、提交门禁，全都可以不要。

这就回到那个唯一的老矛盾：0.2.3 是 alpha。它把 connection / tools 这些 API 大改了，dg 要跟着迁，而且现在没正式版，绑 alpha 就意味着 dg 也不能正式发。

所以本质上是二选一：

| | dg 复杂度 | 发布 |
|---|---|---|
| r5 + 自建 OM 四件套 | 高（缓冲池/刷新/维护UI/门禁） | 现在能发 |
| 升 0.2.3 + 只做授权入口 | 极低 | 要等 0.2.3 正式版 |

---

**用户：** 我再考虑一下。写一个文档，把上面对话原封不动写进去
