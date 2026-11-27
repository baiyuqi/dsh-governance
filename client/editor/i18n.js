// 桥接 dsh 的 ctx.locale：t 在 client/index.js 的 apply(ctx) 里用 setT(ctx.locale.bind('governance')) 注入。
// 未注入前回退到 zh 字典兜底（保证组件独立渲染也有文案）。
import { zh } from './locales.js';

let _t = (key, params) => {
  const str = zh[key] ?? key;
  if (!params) return str;
  return str.replace(/\{(\w+)\}/g, (_, name) => (name in params ? String(params[name]) : `{${name}}`));
};

export function t(key, params) {
  return _t(key, params);
}

export function setT(fn) {
  _t = fn;
}

export function weekdayLabels() {
  return [0, 1, 2, 3, 4, 5, 6].map((i) => t(`weekday.${i}`));
}
