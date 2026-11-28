// MCP 目录组件：优先读 db（DSH_OPC_CATALOG_DB 指向 catalog ui 正在编辑的 db，实时反映加工），
// 找不到 db 就 fallback 到打包进去的 json 快照。两种数据格式都支持，共用同一套字段形状。
// 独立组件：node:sqlite 只读 + 内存 JSON 检索，不碰 Storage / ContextService。
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const DB_PATH = process.env.DSH_OPC_CATALOG_DB ?? join(DATA_DIR, 'curated-catalog.db');
const JSON_PATH = join(DATA_DIR, 'mcp-catalog.json');
const AI_JSON_PATH = join(DATA_DIR, 'ai-mcps.json');
const LOCAL_DB_PATH = process.env.DSH_OPC_LOCAL_DB ?? join(DATA_DIR, 'localmcp.db');
const LOCAL_JSON_PATH = join(DATA_DIR, 'localmcp.json');

// 归一化（Unicode 保留）：去除非字母数字，用于 JSON 内存匹配（common-paper ↔ commonpaper）。
function norm(v) {
  return String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// LIKE 通配版：非字母数字替换成 %，用于 SQLite LIKE（common-paper ↔ %common%paper%）。
function normLike(v) {
  return '%' + String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '%') + '%';
}

// curated 库 stars 全 0，星级用 glama_score（A=5/B=4/C=3）顶替。
const STAR_SQL = "CASE glama_score WHEN 'A' THEN 5 WHEN 'B' THEN 4 WHEN 'C' THEN 3 ELSE stars END";

export class McpCatalog {
  constructor() {
    this.db = null;
    this.records = null;
    if (existsSync(DB_PATH)) {
      try {
        this.db = new DatabaseSync(DB_PATH, { readOnly: true });
      } catch {
        this.db = null;
      }
    }
    if (!this.db && existsSync(JSON_PATH)) {
      try {
        this.records = JSON.parse(readFileSync(JSON_PATH, 'utf8'));
      } catch {
        this.records = null;
      }
      // 合并 AI 新增的条目（ai-mcps.json，kind='ai'），让它们也能被搜到。
      if (this.records && existsSync(AI_JSON_PATH)) {
        try {
          const ai = JSON.parse(readFileSync(AI_JSON_PATH, 'utf8'));
          if (Array.isArray(ai)) this.records = [...this.records, ...ai];
        } catch { /* 忽略损坏的 sidecar */ }
      }
    }

    // 本地 stdio MCP（localmcp.db → localmcp.json），不参与 curated 搜索。
    this.localDb = null;
    this.localRecords = null;
    if (existsSync(LOCAL_DB_PATH)) {
      try {
        this.localDb = new DatabaseSync(LOCAL_DB_PATH, { readOnly: true });
      } catch {
        this.localDb = null;
      }
    }
    if (!this.localDb && existsSync(LOCAL_JSON_PATH)) {
      try {
        this.localRecords = JSON.parse(readFileSync(LOCAL_JSON_PATH, 'utf8'));
      } catch {
        this.localRecords = null;
      }
    }
  }

  mapRow(r) {
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      url: r.url,
      transport: r.transport,
      remotes: r.remotes,
      description: r.description,
      descriptionZh: r.description_zh,
      category: r.category,
      scenes: r.scenes,
      authType: r.auth_type,
      signupUrl: r.signup_url,
      docsUrl: r.docs_url,
      official: !!r.official,
      stars: r.stars,
      toolCount: r.tool_count,
      probeStatus: r.probe_status,
    };
  }

  // 关键词检索：归一化后匹配 id/name/description/description_zh/scenes/url，
  // 始终过滤 probe failed，可选 probedOnly / category，按 星级/official/name 排序。
  search(query, opts = {}) {
    if (this.db) return this.searchDb(query, opts);
    if (this.records) return this.searchJson(query, opts);
    return [];
  }

  searchDb(query, opts = {}) {
    const { category, probedOnly = false } = opts;
    const limit = Math.max(1, Math.min(200, opts.limit ?? 10));
    const like = normLike(query);
    const sql = `SELECT * FROM mcp_catalog
      WHERE probe_status IS NOT 'failed'
        AND (? IS NULL OR category = ?)
        AND (? = 0 OR probe_status = 'ok')
        AND (id LIKE ? OR name LIKE ? OR description LIKE ? OR description_zh LIKE ? OR scenes LIKE ? OR url LIKE ?)
      ORDER BY ${STAR_SQL} DESC, official DESC, name
      LIMIT ?`;
    const rows = this.db.prepare(sql).all(
      category ?? null, category ?? null, probedOnly ? 1 : 0,
      like, like, like, like, like, like, limit,
    );
    return rows.map((r) => this.mapRow(r));
  }

  searchJson(query, opts = {}) {
    const nkw = norm(query);
    const { category, probedOnly = false } = opts;
    const limit = Math.max(1, Math.min(200, opts.limit ?? 10));
    const out = this.records.filter((r) => {
      if (r.probeStatus === 'failed') return false;
      if (category && r.category !== category) return false;
      if (probedOnly && r.probeStatus !== 'ok') return false;
      if (nkw) {
        const hay = [r.id, r.name, r.description, r.descriptionZh, r.scenes, r.url].map(norm).join('');
        if (!hay.includes(nkw)) return false;
      }
      return true;
    });
    out.sort((a, b) => {
      if ((b.stars ?? 0) !== (a.stars ?? 0)) return (b.stars ?? 0) - (a.stars ?? 0);
      if (!!b.official !== !!a.official) return b.official ? 1 : -1;
      return (a.name || '').localeCompare(b.name || '');
    });
    return out.slice(0, limit);
  }

  // 按名称精确取一条。
  getByName(name) {
    if (this.db) {
      const r = this.db.prepare('SELECT * FROM mcp_catalog WHERE name = ?').get(name);
      return r ? this.mapRow(r) : null;
    }
    if (this.records) return this.records.find((r) => r.name === name) ?? null;
    return null;
  }

  // 分类导航（按条目数降序）。
  categories() {
    if (this.db) {
      const rows = this.db.prepare(
        "SELECT category, COUNT(*) AS count FROM mcp_catalog WHERE category IS NOT NULL AND category != '' GROUP BY category ORDER BY count DESC, category",
      ).all();
      return rows.map((r) => ({ category: r.category, count: r.count }));
    }
    if (this.records) {
      const map = new Map();
      for (const r of this.records) {
        const c = r.category || '';
        if (!c) continue;
        map.set(c, (map.get(c) ?? 0) + 1);
      }
      return [...map.entries()]
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
    }
    return [];
  }

  // 本地 stdio MCP：args/env 的 JSON 字符串还原成对象，返回干净列表。
  mapLocalRow(r) {
    const parseJson = (v) => {
      if (v == null || v === '') return null;
      try { return JSON.parse(v); } catch { return v; }
    };
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      transport: r.transport,
      command: r.command,
      args: parseJson(r.args),
      env: parseJson(r.env),
      cwd: r.cwd,
      url: r.url,
      description: r.description,
      descriptionZh: r.description_zh,
      category: r.category,
    };
  }

  // 本地 MCP 列表（只列不搜，不参与 curated search）。
  listLocal() {
    if (this.localDb) {
      return this.localDb.prepare('SELECT * FROM local_mcp ORDER BY category, name').all().map((r) => this.mapLocalRow(r));
    }
    if (this.localRecords) return this.localRecords;
    return [];
  }

  // 新增一条 MCP 目录条目（AI 发现的 MCP）。kind 固定 'ai'，与内置 curated 数据区分。
  addEntry(entry) {
    const rec = {
      id: entry.id ?? `ai-${randomUUID()}`,
      name: entry.name,
      kind: 'ai',
      url: entry.url ?? '',
      transport: entry.transport ?? 'streamable-http',
      remotes: null,
      description: entry.description ?? '',
      descriptionZh: entry.descriptionZh ?? '',
      category: entry.category ?? 'AI 发现',
      scenes: '[]',
      authType: entry.authType ?? 'none',
      signupUrl: entry.signupUrl ?? '',
      docsUrl: entry.docsUrl ?? '',
      official: entry.official ?? false,
      stars: entry.stars ?? 0,
      toolCount: entry.toolCount ?? 0,
      probeStatus: 'unknown',
    };
    if (this.db) {
      try {
        const w = new DatabaseSync(DB_PATH);
        try {
          w.prepare(`INSERT OR REPLACE INTO mcp_catalog
            (id, name, kind, url, transport, remotes, description, description_zh, category, scenes, auth_type, signup_url, docs_url, official, stars, tool_count, probe_status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            rec.id, rec.name, rec.kind, rec.url, rec.transport, rec.remotes, rec.description, rec.descriptionZh,
            rec.category, rec.scenes, rec.authType, rec.signupUrl, rec.docsUrl, rec.official ? 1 : 0, rec.stars, rec.toolCount, rec.probeStatus,
          );
        } finally {
          w.close();
        }
      } catch (e) {
        console.error('[dsh-governance] 写入 MCP 目录 DB 失败:', e?.message ?? e);
      }
      return rec;
    }
    if (this.records) {
      this.records.push(rec);
      try {
        const existing = existsSync(AI_JSON_PATH) ? JSON.parse(readFileSync(AI_JSON_PATH, 'utf8')) : [];
        writeFileSync(AI_JSON_PATH, JSON.stringify([...(Array.isArray(existing) ? existing : []), rec], null, 2), 'utf8');
      } catch (e) {
        console.error('[dsh-governance] 写 ai-mcps.json 失败:', e?.message ?? e);
      }
      return rec;
    }
    throw new Error('MCP 目录未加载（无 db 也无 json）');
  }
}
