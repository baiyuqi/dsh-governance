// UI 偏好：语言（zh/en）+ 主题（light/dark）。持久化到 localStorage。
import { create } from 'zustand';

function read(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function write(key, val) {
  try { localStorage.setItem(key, val); } catch { /* ignore */ }
}

export const useUi = create((set) => ({
  lang: read('dg-lang', 'zh'),
  theme: read('dg-theme', 'light'),
  setLang: (lang) => { write('dg-lang', lang); set({ lang }); },
  setTheme: (theme) => { write('dg-theme', theme); set({ theme }); },
  toggleLang: () => set((s) => { const lang = s.lang === 'zh' ? 'en' : 'zh'; write('dg-lang', lang); return { lang }; }),
  toggleTheme: () => set((s) => { const theme = s.theme === 'light' ? 'dark' : 'light'; write('dg-theme', theme); return { theme }; }),
}));
