'use client';

import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface TabItem {
  /** 唯一 id */
  id: string;
  /** iframe 加载地址（与外壳同源，如 http://localhost/ 或 http://localhost/live） */
  url: string;
  /** 标签栏展示标题，由对应 iframe 的 document.title 回读填充 */
  title: string;
}

interface TabState {
  tabs: TabItem[];
  activeId: string;
  /** 新建标签；传 url 则打开指定页（用于「在新标签打开当前页」），否则打开首页 */
  addTab: (url?: string) => string;
  closeTab: (id: string) => void;
  setActive: (id: string) => void;
  setTitle: (id: string, title: string) => void;
}

function genId(): string {
  return 't_' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
}

// 固定首页标签：作为 store 默认值，首次启动（无持久化）即存在；
// 之后由 zustand 自动水合（skipHydration:false）用持久化内容覆盖，避免每启动累加。
const HOME_TAB: TabItem = { id: 'home', url: '/', title: 'LibreTV' };

export const useTabStore = create<TabState>()(
  persist(
    (set, get) => ({
      tabs: [HOME_TAB],
      activeId: HOME_TAB.id,
      addTab: (url) => {
        const id = genId();
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        const tab: TabItem = { id, url: url || `${origin}/`, title: '新标签页' };
        set((s) => ({ tabs: [...s.tabs, tab], activeId: id }));
        return id;
      },
      closeTab: (id) => {
        set((s) => {
          const idx = s.tabs.findIndex((t) => t.id === id);
          if (idx < 0) return s;
          const tabs = s.tabs.filter((t) => t.id !== id);
          let activeId = s.activeId;
          if (s.activeId === id) {
            const neighbor = tabs[Math.max(0, idx - 1)] ?? tabs[0];
            activeId = neighbor ? neighbor.id : '';
          }
          return { tabs, activeId };
        });
      },
      setActive: (id) => set({ activeId: id }),
      setTitle: (id, title) =>
        set((s) => ({
          tabs: s.tabs.map((t) => (t.id === id ? { ...t, title } : t)),
        })),
    }),
    {
      name: 'libretv-tabs',
      // iframe 内不挂载 TabManager，不会触发本 store 的写操作，自动水合安全。
      skipHydration: false,
    }
  )
);

// 供组件按需取用当前选中的标签
export function selectActiveTab(state: TabState): TabItem | undefined {
  return state.tabs.find((t) => t.id === state.activeId);
}
