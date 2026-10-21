'use client';

import { useEffect, useRef, useState } from 'react';
import { IS_NATIVE_APP } from '@/lib/native-env';
import { useTabStore } from '@/lib/tab-store';

const BAR_H = 46;

/**
 * 外壳/框架切换：
 * - 顶层原生壳（非 iframe 且 IS_NATIVE_APP）：渲染底部标签栏 + 多个 iframe，每个 iframe
 *   是独立的浏览上下文，各自保留导航历史、滚动与播放进度（最接近 PC 浏览器多标签）；
 * - iframe 内（被外壳加载）或 Web 端：直接渲染普通应用内容（不渲染标签栏，避免递归）。
 *
 * 首屏（SSR/静态导出）与初始客户端渲染都返回 children，水合完成后再切换到外壳，
 * 以避免服务端/客户端渲染不一致。
 */
export function TabShell({ children }: { children: React.ReactNode }) {
  const [mode, setMode] = useState<'pending' | 'shell' | 'normal'>('pending');
  useEffect(() => {
    const inFrame =
      typeof window !== 'undefined' && !!window.parent && window.parent !== window;
    setMode(!inFrame && IS_NATIVE_APP ? 'shell' : 'normal');
  }, []);
  if (mode === 'pending' || mode === 'normal') return <>{children}</>;
  return <TabManager />;
}

function TabManager() {
  const tabs = useTabStore((s) => s.tabs);
  const activeId = useTabStore((s) => s.activeId);
  const addTab = useTabStore((s) => s.addTab);
  const closeTab = useTabStore((s) => s.closeTab);
  const setActive = useTabStore((s) => s.setActive);
  const setTitle = useTabStore((s) => s.setTitle);

  const iframeRefs = useRef<Record<string, HTMLIFrameElement | null>>({});

  // 定时回读各 iframe 的 document.title，回填标签栏
  useEffect(() => {
    const t = window.setInterval(() => {
      const state = useTabStore.getState();
      for (const tab of state.tabs) {
        const doc = iframeRefs.current[tab.id]?.contentWindow?.document;
        if (!doc) continue;
        const title = doc.title || '新标签页';
        if (title !== tab.title) setTitle(tab.id, title);
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [setTitle]);

  // 标签全部关闭后补一个首页标签，避免出现空外壳
  useEffect(() => {
    if (tabs.length === 0) addTab();
  }, [tabs.length, addTab]);

  // 新建标签：复制当前激活标签所在页（最贴近浏览器「在新标签打开」），否则开首页
  const openDuplicate = () => {
    const el = activeId ? iframeRefs.current[activeId] : null;
    const href = el?.contentWindow?.location?.href;
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    addTab(href && href.startsWith(origin) ? href : undefined);
  };

  return (
    <div className="fixed inset-0 flex flex-col bg-surface text-content">
      <div className="relative flex-1 overflow-hidden">
        {tabs.map((tab) => (
          <iframe
            key={tab.id}
            ref={(el) => {
              iframeRefs.current[tab.id] = el;
            }}
            src={tab.url}
            title={tab.title}
            className="absolute inset-0 h-full w-full border-0"
            style={{ display: tab.id === activeId ? 'block' : 'none' }}
          />
        ))}
      </div>

      <div
        className="flex items-center gap-1 overflow-x-auto border-t border-line bg-surface-raised px-2"
        style={{ height: BAR_H }}
      >
        {tabs.map((tab) => (
          <div
            key={tab.id}
            onClick={() => setActive(tab.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              const el = iframeRefs.current[tab.id];
              const href = el?.contentWindow?.location?.href;
              const origin = window.location.origin;
              addTab(href && href.startsWith(origin) ? href : undefined);
            }}
            title={tab.title}
            className={
              'group relative flex max-w-[150px] shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs ' +
              (tab.id === activeId
                ? 'bg-hover text-content'
                : 'text-muted hover:text-content')
            }
          >
            <span className="truncate">{tab.title || '新标签页'}</span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                closeTab(tab.id);
              }}
              aria-label="关闭标签"
              className="ml-1 text-muted opacity-0 hover:text-red-400 group-hover:opacity-100"
            >
              ×
            </button>
          </div>
        ))}
        <button
          onClick={openDuplicate}
          aria-label="新建标签"
          className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-content hover:bg-hover"
        >
          +
        </button>
      </div>
    </div>
  );
}
