'use client';

/**
 * 移动端「真·全屏」：把网页 Fullscreen API 的状态同步给原生壳。
 *
 * 为什么需要它：Android WebView 里的 `element.requestFullscreen()` 只把元素铺满
 * **WebView 自己的可视区**——而 WebView 的顶部还被状态栏压着 24dp，底部还可能被
 * 导航栏占着。所以网页无论怎么改 CSS，全屏后状态栏都还在，看起来「没有完全全屏」。
 * 真正收起系统栏只能由 Activity 做（见 FullscreenPlugin）。
 *
 * 用法：页面挂载时 `const off = attachFullscreenImmersive()`，卸载时 `off()`。
 * 之后无论是 Artplayer 的容器全屏、还是 `<video>` 的原生全屏，都会自动
 * 隐藏/恢复系统栏并锁横屏，业务代码不需要改全屏逻辑。
 */

import { IS_NATIVE_APP } from './native-env';

interface FullscreenBridge {
  enter(options?: { landscape?: boolean }): Promise<void>;
  exit(): Promise<void>;
}

function getBridge(): FullscreenBridge | undefined {
  return (window as unknown as { Capacitor?: { Plugins?: { Fullscreen?: FullscreenBridge } } })
    .Capacitor?.Plugins?.Fullscreen;
}

/** 原生侧当前是否已处于沉浸式全屏（避免重复 enter/exit 抖动） */
let immersive = false;

/** 视频元素的原生全屏（WebView 的 webkit 私有 API，TS 里没有声明） */
type WebkitVideo = HTMLVideoElement & {
  webkitDisplayingFullscreen?: boolean;
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
};

function isVideoFullscreen(): boolean {
  const videos = document.querySelectorAll('video');
  for (const v of Array.from(videos)) {
    if ((v as WebkitVideo).webkitDisplayingFullscreen) return true;
  }
  return false;
}

/**
 * 全屏时是否该转横屏。
 * 短剧多数是竖屏（1080×1920），硬转横屏会变成左右两条大黑边，
 * 所以按实际画面比例决定：宽 ≥ 高才锁横屏。
 */
function wantsLandscape(): boolean {
  for (const v of Array.from(document.querySelectorAll('video'))) {
    const { videoWidth: w, videoHeight: h } = v;
    if (w && h) return w >= h;
  }
  return true;
}

export function enterImmersive(landscape = true): void {
  if (!IS_NATIVE_APP || immersive) return;
  const bridge = getBridge();
  if (!bridge) return;
  immersive = true;
  Promise.resolve(bridge.enter({ landscape })).catch(() => {
    immersive = false;
  });
}

export function exitImmersive(): void {
  if (!IS_NATIVE_APP || !immersive) return;
  immersive = false;
  const bridge = getBridge();
  if (!bridge) return;
  Promise.resolve(bridge.exit()).catch(() => { /* 已退出/Activity 没了，忽略 */ });
}

/** 强制归零：整页跳转后模块状态已重置，但原生侧可能还留着上次隐藏的系统栏 */
function resetImmersive(): void {
  immersive = false;
  const bridge = getBridge();
  if (!bridge) return;
  Promise.resolve(bridge.exit()).catch(() => { /* ignore */ });
}

/**
 * 绑定「网页全屏状态 → 原生系统栏」的双向同步。
 * @returns 解绑函数（同时把系统栏恢复回来，避免卸载时状态栏还藏着）
 */
export function attachFullscreenImmersive(): () => void {
  if (!IS_NATIVE_APP) return () => {};

  const sync = () => {
    if (document.fullscreenElement || isVideoFullscreen()) enterImmersive(wantsLandscape());
    else exitImmersive();
  };

  // webkitbegin/endfullscreen 是 <video> 原生全屏（webkitEnterFullscreen）的事件，
  // 它不会触发 fullscreenchange；捕获阶段监听，事件从 video 冒上来之前先处理
  const events = [
    'fullscreenchange',
    'webkitfullscreenchange',
    'webkitbeginfullscreen',
    'webkitendfullscreen',
  ];
  for (const name of events) document.addEventListener(name, sync, true);

  // 页面被切走/卸载时别把系统栏永久留在隐藏态
  const onHide = () => exitImmersive();
  window.addEventListener('pagehide', onHide);

  // 挂载时可能已经处于全屏（例如从后台恢复），补一次同步；
  // 不在全屏则强制归零，清掉上一页可能残留的隐藏系统栏
  if (document.fullscreenElement || isVideoFullscreen()) enterImmersive(wantsLandscape());
  else resetImmersive();

  return () => {
    for (const name of events) document.removeEventListener(name, sync, true);
    window.removeEventListener('pagehide', onHide);
    exitImmersive();
  };
}
