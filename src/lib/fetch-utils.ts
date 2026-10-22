/** 服务端上游请求工具：超时、重试、安全跳转、JSON 解析
 *
 * 双轨：
 * - 桌面/Web（Node/浏览器）：请求直接发往上游（或同源 /api 代理）；
 * - Android 原生壳：无 Node 运行时，请求经本地代理插件发出
 *   （proxyUrl 改写 + OkHttp 转发 + 原生 CORS/防盗链豁免）。
 */

import { IS_NATIVE_APP, proxyUrl } from './native-env';
import { checkLiveUrlAllowed, checkUpstreamAllowed } from './ssrf';

export interface FetchOptions extends RequestInit {
  timeoutMs?: number;
  retries?: number;
  /**
   * 安全跳转（默认开启）：禁用 fetch 的自动跟随，改为手动逐跳跟随，
   * 每一跳重新执行 SSRF 校验——否则公网 URL 可 302 跳转到内网地址绕过预检。
   */
  safeRedirects?: boolean;
  /**
   * 直播场景放行内网地址（自建 IPTV）：仅在部署者设置 LIVE_ALLOW_PRIVATE=1 时生效。
   * 校验复用 checkLiveUrlAllowed，与直播流代理使用同一把尺子。
   */
  allowPrivate?: boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;

/**
 * 创建超时信号，兼容旧版 Android WebView（不提供 AbortSignal.timeout）。
 * 旧版回退到 AbortController + setTimeout，触发时 reason 为 TimeoutError。
 */
export function createTimeoutSignal(ms: number): AbortSignal {
  const timeoutFn = (
    AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }
  ).timeout;
  if (typeof timeoutFn === 'function') {
    try {
      return timeoutFn(ms);
    } catch {
      /* 回退到手动实现 */
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort(new DOMException('Timeout', 'TimeoutError'));
    } catch {
      // DOMException 不可用时的退化处理
      controller.abort();
    }
  }, ms);
  // signal 触发（含超时自身）后清除计时器，避免句柄泄漏
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return controller.signal;
}

/**
 * 合并多个 AbortSignal 为「任一中断即中断」的复合信号，兼容旧版 WebView
 * （不提供 AbortSignal.any）。旧版用 AbortController 监听各信号实现等价语义。
 */
export function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  const defined = signals.filter((s): s is AbortSignal => !!s);
  const anyFn = (
    AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }
  ).any;
  if (typeof anyFn === 'function') {
    try {
      return anyFn(defined);
    } catch {
      /* 回退到手动实现 */
    }
  }
  const controller = new AbortController();
  for (const s of defined) {
    if (s.aborted) {
      controller.abort(s.reason);
      return controller.signal;
    }
    s.addEventListener(
      'abort',
      () => {
        if (!controller.signal.aborted) controller.abort(s.reason);
      },
      { once: true }
    );
  }
  return controller.signal;
}

/** 默认浏览器 UA：部分上游（如 fanmingming、112114 等直播/EPG 源）会拒绝 Node 默认 UA */
const DEFAULT_UA =
  process.env.USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/** 为未显式设置 UA 的上游请求注入浏览器 UA（不覆盖调用方已指定的 headers） */
function withDefaultUserAgent(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  if (!headers.has('user-agent')) {
    headers.set('user-agent', DEFAULT_UA);
  }
  return { ...init, headers };
}

export interface FetchResult {
  res: Response;
  /** 跟随重定向后的最终 URL（manual 模式下 res.url 不可靠，须自行跟踪）。
   *  解析 manifest 内的相对地址必须用它，否则分片路径会指向错误目录。 */
  finalUrl: string;
}

export interface SafeRedirectOptions {
  /**
   * 直播场景放行内网地址（自建 IPTV）：仅在部署者设置 LIVE_ALLOW_PRIVATE=1 时生效。
   * 校验复用 checkLiveUrlAllowed，与直播流代理使用同一把尺子。
   */
  allowPrivate?: boolean;
  /**
   * 仅对「响应头等待」限时（直播流专用）：对整个 body 限时会切断
   * HTTP-FLV 单一无限长连接，故拿到响应头后立即清除计时器，body 不再受限。
   * 超时触发即整链失败（内部 controller 已 abort，对齐直播路由原行为）。
   */
  headerTimeoutMs?: number;
}

/** 单跳地址校验：原生壳模式下由本地代理层负责（协议/host 白名单），此处放行 */
async function checkUrlAllowed(url: string, allowPrivate: boolean): Promise<{ ok: boolean; reason?: string }> {
  if (IS_NATIVE_APP) return { ok: true };
  return allowPrivate ? checkLiveUrlAllowed(url) : checkUpstreamAllowed(url);
}

/**
 * 手动逐跳跟随重定向，每一跳重新执行 SSRF 校验。
 * 不能用 redirect:'follow'——预检之后 fetch 自动跟随的 3xx 可把请求
 * 带进内网/元数据地址，绕过对首跳的校验。
 */
export async function fetchWithSafeRedirects(
  url: string,
  init: Omit<RequestInit, 'redirect'> = {},
  options: SafeRedirectOptions = {}
): Promise<FetchResult> {
  const { allowPrivate = false, headerTimeoutMs } = options;
  let current = url;
  // headerTimeout 超时即 abort 内部 controller；外部 signal（调用方死线/客户端断开）链入同一 controller
  const controller = new AbortController();
  if (init.signal) {
    if (init.signal.aborted) controller.abort(init.signal.reason);
    else init.signal.addEventListener('abort', () => controller.abort(init.signal?.reason), { once: true });
  }
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const verdict = await checkUrlAllowed(current, allowPrivate);
    if (!verdict.ok) {
      throw new Error(`跳转目标被拒绝: ${verdict.reason}`);
    }
    const timer = headerTimeoutMs ? setTimeout(() => controller.abort(), headerTimeoutMs) : null;
    let res: Response;
    try {
      res = await fetch(current, { ...init, signal: controller.signal, redirect: 'manual' });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!REDIRECT_STATUSES.has(res.status)) return { res, finalUrl: current };
    const location = res.headers.get('location');
    if (!location) return { res, finalUrl: current };
    current = new URL(location, current).href;
  }
  throw new Error('重定向次数过多');
}

export async function fetchUpstream(url: string, options: FetchOptions = {}): Promise<Response> {
  return (await fetchUpstreamWithMeta(url, options)).res;
}

/** 同 fetchUpstream，额外返回重定向后的最终 URL */
export async function fetchUpstreamWithMeta(url: string, options: FetchOptions = {}): Promise<FetchResult> {
  const { timeoutMs = 8000, retries = 0, safeRedirects = true, allowPrivate = false, ...rawInit } = options;
  const init = withDefaultUserAgent(rawInit);
  // 原生壳：请求经本地代理发出（免 CORS、原生层跟随重定向、代理层有防盗链头）
  const effectiveUrl = IS_NATIVE_APP ? proxyUrl(url) : url;
  // 外部 signal（调用方的总死线中断）与单次超时合并：任一触发即中断请求
  const timeoutSignal = createTimeoutSignal(timeoutMs);
  const signal = init.signal
    ? combineAbortSignals([init.signal, timeoutSignal])
    : timeoutSignal;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (!safeRedirects || IS_NATIVE_APP) {
        // 原生模式：OkHttp 自动跟随重定向，finalUrl 以上游原始地址参与相对地址解析
        const res = await fetch(effectiveUrl, {
          ...init,
          signal,
          redirect: init.redirect ?? 'follow',
        });
        return { res, finalUrl: url };
      }
      // 手动逐跳跟随，每一跳重新过 SSRF 校验
      return await fetchWithSafeRedirects(effectiveUrl, { ...init, signal }, { allowPrivate });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('上游请求失败');
}

export async function fetchUpstreamJson<T = unknown>(url: string, options: FetchOptions = {}): Promise<T> {
  const res = await fetchUpstream(url, options);
  if (!res.ok) throw new Error(`上游请求失败: ${res.status}`);
  const data = (await res.json()) as T;
  return data;
}

/** 内存 TTL 缓存（豆瓣推荐等热点数据） */
const cache = new Map<string, { value: unknown; expiresAt: number }>();

export function getCache<T>(key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

export function setCache(key: string, value: unknown, ttlMs: number): void {
  if (cache.size > 500) {
    // 简单防膨胀：超限时清掉最早过期的条目
    const now = Date.now();
    for (const [k, v] of cache) {
      if (now > v.expiresAt) cache.delete(k);
    }
    if (cache.size > 500) cache.clear();
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}
