// MCP 目录组件：内置 curated MCP catalog（host/data/mcp-catalog.json，2065 条），
// 提供 search / getByName / categories 供 editor MCP 的搜索工具调用。
// 独立组件：只读 JSON + 内存检索，不碰 Storage / ContextService。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'mcp-catalog.json');

function lower(v) {
  return typeof v === 'string' ? v.toLowerCase() : '';
}

export class McpCatalog {
  constructor() {
    this.records = JSON.parse(readFileSync(DATA_PATH, 'utf8'));
  }

  // 关键词检索：LIKE 匹配 name/description/descriptionZh/scenes/url，
  // 始终过滤 probe failed，可选 probedOnly / category，按 stars/official/name 排序。
  search(query, opts = {}) {
    const kw = lower(query).trim();
    const { category, probedOnly = false } = opts;
    const limit = Math.max(1, Math.min(200, opts.limit ?? 10));
    const out = this.records.filter((r) => {
      if (r.probeStatus === 'failed') return false;
      if (category && r.category !== category) return false;
      if (probedOnly && r.probeStatus !== 'ok') return false;
      if (kw) {
        const hay = [r.name, r.description, r.descriptionZh, r.scenes, r.url].map(lower).join(' ');
        if (!hay.includes(kw)) return false;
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
    return this.records.find((r) => r.name === name) ?? null;
  }

  // 分类导航（按条目数降序）。
  categories() {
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
}
