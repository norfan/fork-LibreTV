import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { probeOne, type ProbeOutcome } from '@/lib/probe-core';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 直播频道批量测活（分片级）。
 * POST /api/live/probe  body: { urls: string[] }
 *
 * 单级「manifest 可访问」不足以判断可播：大量 IPTV 源 manifest 正常但
 * 分片请求被拒（token/Referer 校验、源瞬断）。因此探测追到真实分片：
 *
 *   m3u8 → [master playlist → 第一个 variant] → media playlist → 初始化段/最新分片
 *   分片以 Range: bytes=0-1 请求，收到响应头即 cancel body，不下载媒体数据。
 *   manifest 请求**不带 Range**（部分源会严格按 Range 截断，只回 2 字节）。
 *
 * 非 m3u8（FLV 等）维持单级探测。结果 level 标识探测深度：
 *   segment=分片级（最可信）/ manifest=仅 manifest 级 / head=单级直探
 * 200/206 响应头视为可达；仍不保证编码可解码（H.265 等）。
 *
 * 性能与准确性要点：
 * - 每个频道有整体时间预算（URL_BUDGET_MS），三级探测共享，避免逐级 5s 叠加成长尾；
 * - 结果带短 TTL 缓存（成功 30min / 失败 2min），多用户重复测活不再重复打上游；
 * - 全局按 host 限并发（单 host 在途 ≤3）：同一运营商的频道常共用 host，
 *   批量测活不限流会以 16×N 的并发冲击同一弱源，被打挂甚至封服务器 IP（越测越红）；
 * - 请求带源站 Referer，消除「源校验 Referer 导致的可播却测不通」假阴性；
 * - 校验 m3u8 的 #EXTM3U 前缀与直链的 content-type，剔除 200 的 HTML/JSON 错误页；
 * - master playlist 解析 CODECS 一并返回，前端据此提示 H.265 等浏览器无法解码的情况；
 * - 分片级通过后额外采样 128KB 实际吞吐（kbps），识别「可达但限速」的源；
 * - 走直播侧 SSRF 口径（allowPrivate）：LIVE_ALLOW_PRIVATE=1 时自建内网 IPTV 同样能测通；
 * - `?stream=1` 以 NDJSON 逐条推送结果（命中缓存的立即返回），前端状态点可边测边亮；
 *   不带该参数时仍返回整批 JSON，保持向后兼容。
 */

const MAX_URLS = 50;
const CONCURRENCY = 16;

/**
 * 结果缓存：成功结果稳定，失败可能是瞬断，分开设置。
 * 成功 30min：客户端结果本身有 6h TTL，这里覆盖多用户/多轮补测场景，避免重复打上游；
 * 容量需 ≥ 典型全量频道数：几千频道的列表一轮测完若把缓存挤爆（逐出最旧），重测时会全部穿透。
 */
const CACHE_TTL_OK_MS = 30 * 60 * 1000;
const CACHE_TTL_FAIL_MS = 2 * 60 * 1000;
const CACHE_MAX_ENTRIES = 20_000;

/**
 * 全局按 host 限并发：IPTV 列表里同一运营商的几十个频道常共用一个 host，
 * 批量测活若不限流，会以「客户端多批次 × 服务端 CONCURRENCY」的并发冲击同一源，
 * 弱源服务器会被打挂甚至封掉本服务 IP（表现为越测越红）。
 * 同一 host 最多 PER_HOST_CONCURRENCY 个在途探测，跨请求共享（模块级闸门），
 * 不同 host 互不影响；名额满时 FIFO 排队，空闲闸门及时清理避免 Map 无界增长。
 */
const PER_HOST_CONCURRENCY = 3;

const hostGates = new Map<string, { active: number; waiters: (() => void)[] }>();

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 取一个该 host 的在途名额，返回释放函数；名额满时排队等待 */
function acquireHostSlot(host: string): Promise<() => void> {
  let gate = hostGates.get(host);
  if (!gate) {
    gate = { active: 0, waiters: [] };
    hostGates.set(host, gate);
  }
  const g = gate;
  return new Promise((resolve) => {
    const take = () => {
      g.active++;
      resolve(() => {
        g.active--;
        // 唤醒的等待者同步接管名额（active-- 后立即 ++），不留被新请求插队的竞态窗口
        const next = g.waiters.shift();
        if (next) next();
        else if (g.active === 0) hostGates.delete(host);
      });
    };
    if (g.active < PER_HOST_CONCURRENCY) take();
    else g.waiters.push(take);
  });
}

/** 在 host 闸门内探测单个频道（probeOne 内部已兜底，不会抛出） */
async function probeWithHostLimit(url: string): Promise<ProbeOutcome> {
  const release = await acquireHostSlot(hostOf(url));
  try {
    return await probeOne(url);
  } finally {
    release();
  }
}

const NDJSON_HEADERS = {
  'Content-Type': 'application/x-ndjson; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  // 禁用反代缓冲，保证每条结果立即到达客户端
  'X-Accel-Buffering': 'no',
};

/**
 * 流式测活：命中缓存的结果立即推送，其余探测完成一条推一条（NDJSON）。
 * 相比整批等待最慢的一条，前端状态点可以边测边亮。
 * 客户端断开（切筛选/关页）时 req.signal 触发，worker 停止且不再写入。
 */
function ndjsonResponse(urls: string[], reqSignal: AbortSignal): Response {
  const encoder = new TextEncoder();
  const cachedOutcomes: ProbeOutcome[] = [];
  const pending: string[] = [];
  for (const u of urls) {
    const hit = cacheGet(u);
    if (hit) cachedOutcomes.push(hit);
    else pending.push(u);
  }

  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (o: ProbeOutcome) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(o) + '\n'));
        } catch {
          closed = true;
        }
      };
      const finish = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* 已关闭 */ }
      };
      reqSignal.addEventListener('abort', () => { closed = true; }, { once: true });

      for (const o of cachedOutcomes) send(o);

      let cursor = 0;
      const worker = async () => {
        while (cursor < pending.length) {
          if (closed || reqSignal.aborted) return;
          const url = pending[cursor++];
          const outcome = await probeWithHostLimit(url);
          if (closed || reqSignal.aborted) return;
          cacheSet(url, outcome);
          send(outcome);
        }
      };
      void Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker))
        .then(finish)
        .catch(finish);
    },
    cancel() {
      // 客户端主动断开
      closed = true;
    },
  });

  return new NextResponse(stream, { headers: NDJSON_HEADERS });
}

/** 结果短 TTL 缓存：成功 30min、失败 2min（TTL 见上方 CACHE_TTL_*_MS），避免多用户重复测活打爆上游 */
const probeCache = new Map<string, { outcome: ProbeOutcome; expiresAt: number }>();

function cacheGet(url: string): ProbeOutcome | undefined {
  const entry = probeCache.get(url);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    probeCache.delete(url);
    return undefined;
  }
  return entry.outcome;
}

function cacheSet(url: string, outcome: ProbeOutcome): void {
  if (probeCache.size >= CACHE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of probeCache) {
      if (now > v.expiresAt) probeCache.delete(k);
    }
    if (probeCache.size >= CACHE_MAX_ENTRIES) {
      const oldest = probeCache.keys().next().value;
      if (oldest !== undefined) probeCache.delete(oldest);
    }
  }
  probeCache.set(url, {
    outcome,
    expiresAt: Date.now() + (outcome.ok ? CACHE_TTL_OK_MS : CACHE_TTL_FAIL_MS),
  });
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: { urls?: unknown };
  try {
    body = (await req.json()) as { urls?: unknown };
  } catch {
    return jsonError('无效请求体', 400);
  }
  if (!Array.isArray(body.urls)) return jsonError('urls 必须为字符串数组', 400);

  const urls = [...new Set(
    body.urls.filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u))
  )].slice(0, MAX_URLS);
  const stream = new URL(req.url).searchParams.get('stream') === '1';
  if (urls.length === 0) {
    return stream
      ? new NextResponse('', { headers: NDJSON_HEADERS })
      : NextResponse.json({ results: [] });
  }

  if (stream) return ndjsonResponse(urls, req.signal);

  const outcomes = new Map<string, ProbeOutcome>();
  // 先命中缓存，减少需要真实探测的目标
  const pending: string[] = [];
  for (const u of urls) {
    const hit = cacheGet(u);
    if (hit) outcomes.set(u, hit);
    else pending.push(u);
  }

  // 简单并发池：固定 worker 数从游标取任务（单线程内 cursor++ 无 await 间隙，无竞态）
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const url = pending[cursor++];
      const outcome = await probeWithHostLimit(url);
      cacheSet(url, outcome);
      outcomes.set(url, outcome);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));

  return NextResponse.json(
    { results: urls.map((u) => outcomes.get(u)!) },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
