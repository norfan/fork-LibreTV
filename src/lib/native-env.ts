/**
 * 原生 App（Capacitor/Android）环境探测与本地代理地址工具。
 *
 * 桌面/Web 端：所有上游请求由 Next.js 服务端 API 路由代理（同源 /api/*）。
 * Android 端：没有 Node 运行时，改由本地代理插件（NanoHTTPD + OkHttp，
 * 监听 127.0.0.1:8964）承担同一职责。前端把上游 URL 改写为本地代理地址，
 * 由原生层发出请求——既绕开 WebView 的 CORS 限制，也能带 Referer 等
 * 防盗链头（<img>/<video> 标签做不到）。
 *
 * 本模块被服务端与客户端共用：Node 侧 IS_NATIVE_APP 恒为 false，
 * 因此所有 window/Capacitor 访问必须惰性判断。
 */

/** 本地代理端口（与 LocalProxyPlugin.ProxyServer.DEFAULT_PORT 一致） */
export const LOCAL_PROXY_PORT = 8964;

/** 本地代理 base（WebView 页面 origin 为 http://localhost，与 127.0.0.1 跨域，代理侧已带 CORS 头） */
export const LOCAL_PROXY_BASE = `http://127.0.0.1:${LOCAL_PROXY_PORT}`;

/**
 * 是否运行在 iframe 中（即本页面被外壳的多标签 iframe 加载）。
 * 仅顶层外壳窗口才渲染底部标签栏；iframe 内只渲染普通应用内容，避免递归。
 */
export const IS_IN_FRAME: boolean =
  typeof window !== 'undefined' &&
  typeof window.parent !== 'undefined' &&
  window.parent !== window;

/**
 * 顶层外壳会把自身原生标识回写到 window.__LIBRETV_NATIVE__，
 * 让 iframe 内的同页也能识别为原生壳——iframe 不会注入 Capacitor 桥，
 * 故不能直接靠 window.Capacitor 判断。
 */
const PARENT_NATIVE =
  IS_IN_FRAME &&
  (window.parent as unknown as { __LIBRETV_NATIVE__?: boolean }).__LIBRETV_NATIVE__ === true;

/**
 * 是否运行在 Capacitor 原生壳里（Android APK）。
 * 桌面端 window.libretv 存在但无 Capacitor，不会误判。
 * iframe 内则继承父窗口（外壳）的原生标识。
 */
export const IS_NATIVE_APP: boolean =
  (typeof window !== 'undefined' &&
    typeof (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
      ?.isNativePlatform === 'function' &&
    (window as unknown as { Capacitor: { isNativePlatform: () => boolean } }).Capacitor.isNativePlatform()) ||
  PARENT_NATIVE;

// 把原生标识暴露给子 iframe（同页可访问 window.parent.__LIBRETV_NATIVE__）
if (typeof window !== 'undefined') {
  (window as unknown as { __LIBRETV_NATIVE__?: boolean }).__LIBRETV_NATIVE__ = IS_NATIVE_APP;
}

/** 桌面端（Electron）判断：窗口桥存在且非 Capacitor */
export const IS_DESKTOP_APP: boolean =
  typeof window !== 'undefined' &&
  typeof (window as { libretv?: unknown }).libretv !== 'undefined' &&
  !IS_NATIVE_APP;

export interface ProxyUrlOptions {
  /** 防盗链 Referer */
  ref?: string;
  /** 覆盖 User-Agent */
  ua?: string;
  /** 透传 Cookie */
  cookie?: string;
}

/**
 * 通用透传代理地址：JSON/图片/分片/任意资源。
 * 非原生环境原样返回 target（走同源 /api 或直连）。
 * 已是本地代理地址则原样返回（幂等，防二次包装）。
 */
export function proxyUrl(target: string, opts: ProxyUrlOptions = {}): string {
  if (!IS_NATIVE_APP) return target;
  if (target.startsWith(`${LOCAL_PROXY_BASE}/`)) return target;
  const sp = new URLSearchParams({ url: target });
  if (opts.ref) sp.set('ref', opts.ref);
  if (opts.ua) sp.set('ua', opts.ua);
  if (opts.cookie) sp.set('cookie', opts.cookie);
  return `${LOCAL_PROXY_BASE}/proxy?${sp.toString()}`;
}

/**
 * M3U8 流代理地址：本地代理拉取播放列表后重写内部 URL（分片/子列表都经代理）。
 * 直播与点播的 m3u8 播放地址都应经此函数包裹。
 * 已是本地流代理地址则原样返回（幂等）。
 */
export function streamProxyUrl(target: string): string {
  if (!IS_NATIVE_APP) return target;
  if (target.startsWith(`${LOCAL_PROXY_BASE}/live/stream`)) return target;
  return `${LOCAL_PROXY_BASE}/live/stream?url=${encodeURIComponent(target)}`;
}
