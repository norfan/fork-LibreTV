'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { ToastProvider } from './toast';
import { AuthProvider } from './auth';
import { ThemeProvider } from './theme';
import { GlobalDownloadManager } from './download-manager';
import { useAppStore, hydrateLiveProbeResults } from '@/lib/store';
import { api, STATUS_QUERY_KEY } from '@/lib/client-api';
import { applyEnvPresets } from '@/lib/subscription-sync';
import { installNativeFsBridge } from '@/lib/native-fs';

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 60_000 },
        },
      })
  );

  // Android 硬件返回键：原生 onBackPressed 非全屏时会先调用此函数。
  // 项目未装 @capacitor/app，JS 收不到 backButton 事件，改由原生回调进来。
  // 返回三态字符串：
  //   'dialog' —— 已关闭抽屉/弹窗，本次按键消费掉
  //   'back'   —— 已执行 history.back() 返回上一步
  //   'exit'   —— 已在首页无上一步，交还原生走「双击退出」
  // 不依赖 WebView.canGoBack()：它在首页也可能为 true（about:blank → localhost
  // 的残留历史），会导致返回键永远只在原地打转、无法退出。
  useEffect(() => {
    type BackHandler = () => 'dialog' | 'back' | 'exit';
    // 自己维护应用内导航深度：拦截 pushState 累加，popstate 递减。
    // Next.js SPA 的路由跳转都走 history.pushState，能准确反映「返回上一步」。
    let navDepth = 0;
    const rawPushState = window.history.pushState.bind(window.history);
    window.history.pushState = ((...args: Parameters<typeof history.pushState>) => {
      navDepth += 1;
      return rawPushState(...args);
    }) as typeof window.history.pushState;
    const onPop = () => {
      navDepth = Math.max(0, navDepth - 1);
    };
    window.addEventListener('popstate', onPop);

    (window as unknown as { __libretvHandleBack?: BackHandler }).__libretvHandleBack = () => {
      // 顶层若有确认对话框（alertdialog）优先关它；否则关普通对话框/抽屉。
      // 各弹窗都监听 Escape（drawer / detail-modal / confirm-dialog / auth 等），
      // 这里统一派发，避免为每种弹窗写一套关闭事件。
      const top = document.querySelector('[role="alertdialog"]') ?? document.querySelector('[role="dialog"]');
      if (top) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return 'dialog';
      }
      // 有应用内历史，或当前不在首页（如刷新后直接落在播放页，navDepth 归零但 URL 是子页），
      // 都尝试后退一步；history.back() 触发的 popstate 会把 navDepth 减回去。
      const u = new URL(window.location.href);
      const atHome = u.pathname === '/' && !u.search && !u.hash;
      if (navDepth > 0 || !atHome) {
        window.history.back();
        return 'back';
      }
      return 'exit';
    };
    return () => {
      delete (window as unknown as { __libretvHandleBack?: BackHandler }).__libretvHandleBack;
      window.removeEventListener('popstate', onPop);
      window.history.pushState = rawPushState;
    };
  }, []);

  // store 配置了 skipHydration：等挂载后再读 localStorage，
  // 保证 hydration 阶段客户端与服务端渲染结果一致。
  useEffect(() => {
    // 手机端：把原生文件插件适配成 window.libretv（下载落盘/删除/播放共用同一套逻辑）。
    // 必须早于任何下载操作，故放在最前面且非阻塞（插件缺失时内部只告警）。
    installNativeFsBridge();
    // 先等持久化状态恢复，再拉服务端下发数据：
    // 避免 setEnvSources/setLiveEnvSources 的勾选合并发生在 rehydrate 之前被覆盖
    Promise.resolve(useAppStore.persist.rehydrate())
      .then(() => {
        // 测活缓存从 IndexedDB 恢复（并顺带搬迁旧 localStorage 快照里的存量），
        // 与下方 /api/status 拉取互不依赖，失败静默
        void hydrateLiveProbeResults();
        // 拉取部署者通过 DEFAULT_SOURCES / DEFAULT_LIVE_SOURCES 预置的源（失败时静默忽略）
        // 与 AuthProvider 共用同一 query key，/api/status 全站只发一次
        return queryClient.fetchQuery({ queryKey: STATUS_QUERY_KEY, queryFn: () => api.status() });
      })
      .then((d) => {
        // 预置数据（DEFAULT_SOURCES / DEFAULT_LIVE_SOURCES / DEFAULT_SUBSCRIPTIONS）
        // 预置订阅要经鉴权接口拉取，首屏这次可能发生在登录之前而 401 静默失败；
        // 登录成功后由 AuthProvider 再调一次 applyEnvPresets 补齐（函数幂等）
        if (d) return applyEnvPresets(d);
      })
      .catch(() => {});
  }, [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <ToastProvider>
          {/* 全站常驻：下载事件监听（enqueueDownload）依赖它存在——
              挂在 Header 里会让 /watch 等不渲染 Header 的页面派发的事件凭空丢失 */}
          <GlobalDownloadManager />
          <AuthProvider>{children}</AuthProvider>
        </ToastProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
