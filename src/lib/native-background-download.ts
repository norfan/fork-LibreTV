'use client';

/**
 * 下载后台保活桥：通知 WebView 所在的 App 启动/停止前台服务。
 *
 * 为什么需要：下载任务跑在 WebView JS 里，App 切后台/锁屏后系统会冻结 JS 线程、
 * 回收进程，下载就停了。前台服务 + WakeLock 让进程保持前台优先级、CPU 不休眠，
 * JS 得以跑完整集（原生侧见 DownloadForegroundService）。
 *
 * 非原生环境（浏览器/桌面）全部是 no-op。
 */

import { IS_NATIVE_APP } from './native-env';

interface BackgroundDownloadBridge {
  start(): Promise<{ ok?: boolean }>;
  stop(): Promise<{ ok?: boolean }>;
  update(o: { title?: string; progress: number }): Promise<{ ok?: boolean }>;
}

function getBridge(): BackgroundDownloadBridge | undefined {
  return (window as unknown as {
    Capacitor?: { Plugins?: { BackgroundDownload?: BackgroundDownloadBridge } };
  }).Capacitor?.Plugins?.BackgroundDownload;
}

/** 前台服务是否已启动（本地去重，避免每个任务都 start 一次） */
let started = false;

/** 有下载任务开始运行时调用（幂等） */
export async function startBackgroundDownload(): Promise<void> {
  if (!IS_NATIVE_APP) return;
  const bridge = getBridge();
  if (!bridge || started) return;
  started = true;
  try {
    await bridge.start();
  } catch (err) {
    // 启动失败不应阻断下载本身：大不了退化为「切后台可能暂停」
    console.warn('[bgDownload] 前台服务启动失败:', err);
    started = false;
  }
}

/** 所有下载任务都结束时调用 */
export async function stopBackgroundDownload(): Promise<void> {
  if (!IS_NATIVE_APP) return;
  const bridge = getBridge();
  if (!bridge || !started) return;
  started = false;
  try {
    await bridge.stop();
  } catch (err) {
    console.warn('[bgDownload] 前台服务停止失败:', err);
  }
}

/** 更新通知进度（节流由调用方控制，这里只转发） */
export function updateBackgroundDownload(title: string, progress: number): void {
  if (!IS_NATIVE_APP || !started) return;
  const bridge = getBridge();
  if (!bridge) return;
  void bridge.update({ title, progress }).catch(() => { /* 更新失败不影响下载 */ });
}
