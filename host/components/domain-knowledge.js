// 领域知识索引组件：读 domainknowledge.db（领域知识来源索引，三字段 name/description/url，
// url 不限 GitHub，可以是任意高价值来源：仓库/文章/文档），找不到 db 就 fallback 到 json 快照。
// 只做「发现」，真正的知识留在来源里。独立组件：node:sqlite 只读 + 内存检索，不碰 Storage / ContextService / McpCatalog。
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = process.env.DSH_OPC_DATA_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const DB_PATH = join(DATA_DIR, 'domainknowledge.db');
const JSON_PATH = join(DATA_DIR, 'domainknowledge.json');

// LIKE 通配版：非字母数字替换成 %，用于 SQLite LIKE（kebab-case ↔ 带空格原名）。
function normLike(v) {
  return '%' + String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '%') + '%';
}

export class DomainKnowledge {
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
    }
  }

  mapRow(r) {
    return {
      name: r.name,
      description: r.description,
      url: r.url,
    };
  }

  // 关键词检索：LIKE 匹配 name/description，按 name 排序。
  search(query, limit = 10) {
    const n = Math.max(1, Math.min(200, limit));
    if (this.db) {
      const like = normLike(query);
      const rows = this.db.prepare(
        'SELECT name, description, url FROM domain_knowledge WHERE name LIKE ? OR description LIKE ? ORDER BY name LIMIT ?',
      ).all(like, like, n);
      return rows.map((r) => this.mapRow(r));
    }
    if (this.records) {
      const nkw = normLike(query).slice(1, -1).replace(/%/g, ''); // 去掉首尾 % 与中间 %，近似子串
      const hay = (r) => `${r.name} ${r.description}`.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      return this.records.filter((r) => hay(r).includes(nkw)).slice(0, n);
    }
    return [];
  }

  // 列全部条目（无关键词），按 name 排序。
  list() {
    if (this.db) {
      return this.db.prepare('SELECT name, description, url FROM domain_knowledge ORDER BY name').all().map((r) => this.mapRow(r));
    }
    if (this.records) return this.records.slice().sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    return [];
  }

  // 新增一条领域知识条目（组织助手发现的好来源）。用 url 作为唯一 id。
  add(entry) {
    const url = entry.url ?? '';
    const name = entry.name ?? '';
    const description = entry.description ?? '';
    if (!name || !url) throw new Error('name 和 url 必填');
    if (this.db) {
      try {
        const w = new DatabaseSync(DB_PATH);
        try {
          w.prepare('INSERT OR REPLACE INTO domain_knowledge (id, name, description, url) VALUES (?, ?, ?, ?)')
            .run(url, name, description, url);
        } finally {
          w.close();
        }
      } catch (e) {
        console.error('[dsh-governance] 写入领域知识 DB 失败:', e?.message ?? e);
      }
      return { name, description, url };
    }
    if (this.records) {
      const rec = { name, description, url };
      this.records = this.records.filter((r) => (r.url ?? r.github_url) !== url);
      this.records.push(rec);
      try {
        writeFileSync(JSON_PATH, JSON.stringify(this.records, null, 2), 'utf8');
      } catch (e) {
        console.error('[dsh-governance] 写 domainknowledge.json 失败:', e?.message ?? e);
      }
      return rec;
    }
    throw new Error('领域知识索引未加载（无 db 也无 json）');
  }
}
