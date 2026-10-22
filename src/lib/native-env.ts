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
 * 是否运行在 Capacitor 原生壳里（Android APK / iOS）。
 * 桌面端 window.libretv 存在但无 Capacitor，不会误判。
 * 应用已改为单页（去掉多标签 iframe），直接在顶层窗口判定即可。
 */
export const IS_NATIVE_APP: boolean =
  typeof window !== 'undefined' &&
  typeof (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
    ?.isNativePlatform === 'function' &&
  (window as unknown as { Capacitor: { isNativePlatform: () => boolean } }).Capacitor.isNativePlatform();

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

/** 本地文件播放路径（由 LibreTVWebViewClient 在原生侧拦截并支持 Range） */
export const LOCAL_FILE_PATH = '/__localfile__';

/**
 * 本地已下载文件的播放地址：
 * - 原生壳（Android）：http://localhost/__localfile__?p=<路径>，由 WebViewClient
 *   在进程内读文件（真实 Range，可拖进度条）。不能走 file://（WebView 禁读），
 *   也不能走 Capacitor convertFileSrc（其 Range 实现没 seek，拖动会错位）；
 * - 桌面端（Electron）：libretv-file://（主进程注册的自定义协议，支持 Range）。
 */
export function localFileUrl(filePath: string): string {
  if (IS_NATIVE_APP) {
    return `http://localhost${LOCAL_FILE_PATH}?p=${encodeURIComponent(filePath)}`;
  }
  const b64 = btoa(unescape(encodeURIComponent(filePath))).replace(/\+/g, '-').replace(/\//g, '_');
  return `libretv-file://play/${b64}`;
}
