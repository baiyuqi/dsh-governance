// dg editor MCP server：HTTP MCP（streamable-http）暴露 snapshot / edit 工具给外部 agent，
// 内部维持无损 coremodel mirror；edit 命令通过 SSE 推给前端（前端唯一权威），前端回执后更新 mirror。
// 独立组件，不碰 Storage / ContextService，只自持 mirror + pending + SSE 连接。
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';

export class EditorMcp {
  constructor(catalog = null, domainKnowledge = null) {
    this.mirror = null; // 无损 coremodel（state），前端回写
    this.pending = new Map(); // commandId -> { resolve, reject, timer }
    this.sseClients = new Set(); // SSE 连接的 ServerResponse
    this.catalog = catalog; // McpCatalog 组件（内置 MCP 目录搜索）
    this.domainKnowledge = domainKnowledge; // DomainKnowledge 组件（领域知识索引）
  }

  setMirror(state) {
    this.mirror = state;
  }

  // 推 edit 命令给前端，等前端回执（resolve 快照 / reject 错误）。
  pushEdit(edit) {
    // 前端编辑器没打开（无 SSE 连接）：立即返回错误，不空等 30 秒超时。
    if (this.sseClients.size === 0) {
      return Promise.reject(new Error('编辑器未打开，无法编辑（请先在 dsh web 打开组织编辑器）'));
    }
    const commandId = randomUUID();
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(commandId);
        reject(new Error('edit 超时：前端未回执'));
      }, 30000);
      this.pending.set(commandId, { resolve, reject, timer });
    });
    const msg = `data: ${JSON.stringify({ type: 'edit', commandId, edit })}\n\n`;
    for (const res of this.sseClients) res.write(msg);
    return promise;
  }

  // 前端回执：resolve pending 的 edit，成功时更新 mirror。
  completeEdit(commandId, snapshot, error) {
    const p = this.pending.get(commandId);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(commandId);
    if (error) p.reject(new Error(error));
    else {
      this.mirror = snapshot;
      p.resolve(snapshot);
    }
    return true;
  }

  async start(ctx) {
    const mcpPort = Number(process.env.DSH_OPC_EDITOR_MCP_PORT ?? 18796);
    const host = process.env.DSH_OPC_EDITOR_MCP_HOST ?? '127.0.0.1';

    // 每个请求新建一个 McpServer（stateless），工具注册一次、两代协议共用。
    this.handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: 'dg-editor', version: '1.0.0' });
      this.registerTools(mcp);
      return mcp;
    });

    const mcpServer = createServer((req, res) => {
      this.routeMcp(req, res);
    });
    mcpServer.listen(mcpPort, host, () => {
      ctx.logger?.info?.(`[editor-mcp] mcp listening on http://${host}:${mcpPort}`);
    });
    ctx.effect(() => () => {
      mcpServer.close();
      void this.handler?.close?.();
    }, 'editor-mcp: http server');
  }

  // 注册工具（每个请求新建 McpServer 时调用）。对齐 claw-opc：每个编辑操作一个工具，
  // 工具参数 → 单 key 的 edit 命令 → pushEdit 推给前端。dg 版去掉 domain/organization/matrix/llm。
  registerTools(mcp) {
    mcp.registerTool('coremodel.snapshot', {
      description: '返回当前打开的 coremodel 的完整结构（agent/capability/skill/关系/cron）与 provision 正文（agent persona md / skill SKILL.md / agent 私有 skill）。',
      inputSchema: {},
    }, async () => ({
      content: [{ type: 'text', text: JSON.stringify(this.mirror ?? {}) }],
    }));

    const edit = (name, editKey, desc, schema) => {
      mcp.registerTool(name, { description: desc, inputSchema: schema }, async (args) => {
        try {
          await this.pushEdit({ [editKey]: args });
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
        } catch (e) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e?.message ?? String(e) }) }],
            isError: true,
          };
        }
      });
    };

    edit('coremodel.add_agent', 'addAgent', '新增一个 agent（id 由调用方显式提供，确定性），并可一次性写入 persona md 文件（AGENTS.md 第一行写 `# 名字`，如 `# 龙飘飘`）。',
      { id: z.string(), name: z.string(), files: z.array(z.object({ name: z.string(), content: z.string() })).optional() });
    edit('coremodel.add_capability', 'addCapability', '新增一个 MCP capability。远程服务填 url + transport（streamable-http / sse），本地进程填 command + args + env + cwd（stdio）。',
      { name: z.string(), url: z.string().optional(), transport: z.string().optional(), command: z.string().optional(), args: z.array(z.string()).optional(), env: z.record(z.string()).optional(), cwd: z.string().optional() });
    edit('coremodel.add_skill', 'addSkill', '新增一个 skill（id 即名称），可带 SKILL.md 正文。',
      { name: z.string(), content: z.string().optional() });
    edit('coremodel.remove_node', 'removeNode', '删除一个节点（agent/skill/capability/cron），并清理所有相关引用。id 语义：capability 用名称、cron 用 declarationKey，其余用自身 id。',
      { id: z.string() });
    edit('coremodel.connect', 'connect', '建立一条关系：agent→agent 委派、capability→agent 授权、skill→agent 授权（类型由两端自动推断）。',
      { source: z.string(), target: z.string() });
    edit('coremodel.disconnect', 'disconnect', '断开一条关系（类型由两端自动推断）。',
      { source: z.string(), target: z.string() });
    edit('coremodel.set_agent_files', 'setAgentFiles', '整体替换某个 agent 的 persona md 文件列表。AGENTS.md 第一行必须是 `# 名字` 格式（如 `# 龙飘飘`），agent 显示名从这行标题提取。',
      { agentId: z.string(), files: z.array(z.object({ name: z.string(), content: z.string() })) });
    edit('coremodel.set_skill_content', 'setSkillContent', '设置某个 skill 的 SKILL.md 正文。',
      { skillId: z.string(), content: z.string() });
    edit('coremodel.set_capability_url', 'setCapabilityUrl', '设置某个 capability 的连接 url（url 省略或空串则清空）。',
      { name: z.string(), url: z.string().optional() });
    edit('coremodel.rename_node', 'renameNode', '重命名节点；skill 的 id 会随之改变。',
      { id: z.string(), name: z.string() });
    edit('coremodel.set_node_position', 'setNodePosition', '设置画布节点的位置（x/y，flow 坐标），用于调整布局。id 为节点 id（capability 用 `capability:mcp:<name>`，skill 用 `skill:<id>`，agent 用 `agent:<id>`）。',
      { id: z.string(), x: z.number(), y: z.number() });
    edit('coremodel.add_cron', 'addCron', '新增一个 cron 调度，挂到指定 agent。declarationKey 是 cron 的确定性唯一标识，agentId 是目标 agent id。cronExpr 是 5 段 cron 表达式（`分 时 日 月 周`），省略默认 `* * * * *`。',
      { declarationKey: z.string(), agentId: z.string(), name: z.string().optional(), cronExpr: z.string().optional(), message: z.string().optional(), enabled: z.boolean().optional() });
    edit('coremodel.set_cron', 'setCron', '编辑某个 cron（按 declarationKey 定位）。只更新传入的字段。',
      { declarationKey: z.string(), name: z.string().optional(), cronExpr: z.string().optional(), message: z.string().optional(), enabled: z.boolean().optional() });
    edit('coremodel.add_agent_skill', 'addAgentSkill', '为某个 agent 新增一个私有 skill（name + SKILL.md 正文）。name 该 agent 内唯一，content 非空。',
      { agentId: z.string(), name: z.string(), content: z.string() });
    edit('coremodel.remove_agent_skill', 'removeAgentSkill', '删除某个 agent 的一个私有 skill（按 name 定位）。',
      { agentId: z.string(), name: z.string() });

    // 目录搜索：内置 curated MCP catalog，替代外部 mcp-search 依赖。
    if (this.catalog) {
      mcp.registerTool('coremodel.search_mcp', {
        description: '搜索内置 MCP 目录，按关键词返回匹配的 MCP 服务（name/description/url/transport/authType/stars/category 等）。',
        inputSchema: {
          query: z.string(),
          category: z.string().optional(),
          limit: z.number().optional(),
          probed: z.boolean().optional(),
        },
      }, async (args) => ({
        content: [{ type: 'text', text: JSON.stringify(this.catalog.search(args.query, {
          category: args.category,
          limit: args.limit,
          probedOnly: args.probed,
        })) }],
      }));

      mcp.registerTool('coremodel.get_mcp', {
        description: '按名称精确取一条 MCP 服务目录信息。',
        inputSchema: { name: z.string() },
      }, async (args) => ({
        content: [{ type: 'text', text: JSON.stringify(this.catalog.getByName(args.name)) }],
      }));

      mcp.registerTool('coremodel.list_categories', {
        description: '列出 MCP 目录的分类及各分类条目数。',
        inputSchema: {},
      }, async () => ({
        content: [{ type: 'text', text: JSON.stringify(this.catalog.categories()) }],
      }));

      mcp.registerTool('coremodel.list_local', {
        description: '列出本机已安装的本地 stdio/HTTP MCP（来自 localmcp.db，只列不搜，不参与远程目录搜索）。',
        inputSchema: {},
      }, async () => ({
        content: [{ type: 'text', text: JSON.stringify(this.catalog.listLocal()) }],
      }));

      mcp.registerTool('coremodel.add_mcp', {
        description: '把 AI 发现/验证过的 MCP 服务加入目录（kind 标记为 ai，与内置 curated 数据区分）。name/url 必填，其余可选。',
        inputSchema: {
          name: z.string(),
          url: z.string(),
          transport: z.string().optional(),
          description: z.string().optional(),
          descriptionZh: z.string().optional(),
          category: z.string().optional(),
          authType: z.string().optional(),
          signupUrl: z.string().optional(),
          docsUrl: z.string().optional(),
          official: z.boolean().optional(),
          stars: z.number().optional(),
        },
      }, async (args) => {
        try {
          const rec = this.catalog.addEntry(args);
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, mcp: rec }) }] };
        } catch (e) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e?.message ?? String(e) }) }],
            isError: true,
          };
        }
      });
    }

    // 领域知识索引：领域知识来源（name/description/url），供组织助手发现参考。
    if (this.domainKnowledge) {
      mcp.registerTool('coremodel.search_domain_knowledge', {
        description: '搜索领域知识索引，按关键词匹配 领域知识来源（如 skill 仓库、领域工作流）的名称/描述，返回 name/description/url。组织助手设计组织时可据此发现相关领域实践。',
        inputSchema: {
          query: z.string(),
          limit: z.number().optional(),
        },
      }, async (args) => ({
        content: [{ type: 'text', text: JSON.stringify(this.domainKnowledge.search(args.query, args.limit)) }],
      }));

      mcp.registerTool('coremodel.list_domain_knowledge', {
        description: '列出领域知识索引的全部来源（name/description/url），无关键词，按名称排序。',
        inputSchema: {},
      }, async () => ({
        content: [{ type: 'text', text: JSON.stringify(this.domainKnowledge.list()) }],
      }));

      mcp.registerTool('coremodel.add_domain_knowledge', {
        description: '把发现/验证过的 领域知识来源加入索引（name/description/url，url 作为唯一 id）。组织助手搜到好项目可自主入库。',
        inputSchema: {
          name: z.string(),
          description: z.string().optional(),
          url: z.string(),
        },
      }, async (args) => {
        try {
          const rec = this.domainKnowledge.add(args);
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, entry: rec }) }] };
        } catch (e) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e?.message ?? String(e) }) }],
            isError: true,
          };
        }
      });
    }
  }

  // MCP 路由（18796）：stateless——每个请求经 createMcpHandler 新建 McpServer，initialize 可重复。
  async routeMcp(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === '/mcp') {
      try {
        await this.handleMcp(req, res);
      } catch (e) {
        this.send(res, 500, { error: String(e?.message ?? e) });
      }
      return;
    }
    this.send(res, 404, { error: 'not found' });
  }

  // ---- 前端同步（复用 controller 的 18795 端口，端点由 Controller 暴露）----

  // SSE：登记前端连接，pushEdit 时向这些连接推 edit 命令。
  attachSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    this.sseClients.add(res);
    req.on('close', () => this.sseClients.delete(res));
  }

  // 前端 load 时回写 mirror（一次）+ 画布改动 debounce 回写。
  setMirrorFromJson(body) {
    this.setMirror(body);
    return { ok: true };
  }

  // 前端回执（edit 命令的结果）。
  completeFromJson(body) {
    const ok = this.completeEdit(body?.commandId, body?.snapshot, body?.error);
    return { ok };
  }

  // MCP streamable-http：Node req → Web Request → handler.fetch → Web Response → Node res。
  async handleMcp(req, res) {
    const raw = await this.readRaw(req);
    let parsed;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    const webReq = this.toWebRequest(req, raw);
    const response = await this.handler.fetch(webReq, { parsedBody: parsed });
    await this.sendWebResponse(res, response);
  }

  // Node http.IncomingMessage → Web Request（body 用已读的原始字节，避免二次消费流）。
  toWebRequest(req, rawBody) {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (v === undefined) continue;
      headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    }
    const host = req.headers?.host ?? 'localhost';
    const url = new URL(req.url ?? '/', `http://${host}`);
    return new Request(url, { method: req.method ?? 'GET', headers, body: rawBody || undefined });
  }

  // Web Response → Node http.ServerResponse（复制状态码/头/体）。
  async sendWebResponse(res, response) {
    const status = response.status ?? 200;
    const headers = {};
    for (const [k, v] of response.headers.entries()) headers[k] = v;
    res.writeHead(status, headers);
    const buf = Buffer.from(await response.arrayBuffer());
    res.end(buf);
  }

  readRaw(req) {
    return new Promise((resolve, reject) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { raw += c; });
      req.on('end', () => resolve(raw));
      req.on('error', reject);
    });
  }

  async readJson(req) {
    const raw = await this.readRaw(req);
    if (!raw) return {};
    return JSON.parse(raw);
  }

  send(res, code, body) {
    const data = JSON.stringify(body);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
    });
    res.end(data);
  }
}
