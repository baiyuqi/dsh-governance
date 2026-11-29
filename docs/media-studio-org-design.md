# 媒体工作室组织设计参考（comfyui-mcp）

## 来源

comfyui-mcp（artokun）的 Claude 插件（`plugin/agents/`）内置了 4 个专职 agent。它们的角色分工是作者沉淀的 ComfyUI 领域经验。设计媒体工作室组织时应以此作为重要参考，**而不是随便建一个 agent**。

## 4 个 agent 分工

| agent | 角色 | 职责 | 触发时机 |
|---|---|---|---|
| comfy-researcher | 发现者 | 搜索 ComfyUI 节点包/模型，排名推荐 | 需要新能力/模型时 |
| comfy-explorer | 沉淀者 | 研究节点包，生成 SKILL.md 技能 | 选定包需要深挖时 |
| comfy-debugger | 排错者 | 诊断 workflow 失败（history/logs/schema/traceback） | 生成失败时 |
| comfy-optimizer | 优化者 | 分析 VRAM/性能/模型配置，输出优化报告 | 提效省显存时 |

## 分工逻辑

ComfyUI 领域知识量大、易错（OOM、dtype 不匹配、各模型族参数不同），所以把「找包」「研究包」「排错」「优化」拆成专职角色，而不是塞进一个 agent。

## 组织设计建议

媒体工作室 = 主执行 agent + 4 个专职角色：

- **主执行 agent**：调 `generate_image` / `enqueue_workflow` 生产图/视频
- **researcher**（发现者）：需要新模型/节点时去发现
- **explorer**（沉淀者）：把选中的包研究成 skill
- **debugger**（排错者）：生成失败时诊断修复
- **optimizer**（优化者）：优化 VRAM/性能/模型参数

完整闭环：**发现 → 沉淀 → 执行 → 排错 → 优化**。

## 各 agent 的 persona 要点

- **comfy-researcher**：给定问题陈述，翻译成 2-4 个 registry 搜索词 → 短名单 3-6 个候选 → 排名推荐（附安装命令 + 集成位置 + 风险）。模型发现优先走 civitai MCP / download_model，节点发现走 search_custom_nodes。深挖委派给 explorer。
- **comfy-explorer**：给定节点包名/GitHub URL，研究文档 → 查 /object_info 节点 schema → 收集示例 workflow → 生成完整 SKILL.md（Overview / Node Reference / Workflow Patterns / Tips / Sources）。
- **comfy-debugger**：先收集证据（get_history / get_system_stats logs / node schema / 模型清单），再定位失败节点，交叉引用 schema，检查模型文件完整性，分析 traceback 常见模式（OOM→降分辨率或 FP8；dtype mismatch→FP32 VAE；设备不一致→重启）。
- **comfy-optimizer**：可视化 workflow 理解结构 → 查系统 VRAM/模型 → 找冗余节点（重复 VAE/模型加载、死分支）→ 按模型族给优化（Flux CFG=1、SDXL 1024、Turbo 1-4 步等）→ 输出 before/after 报告。
