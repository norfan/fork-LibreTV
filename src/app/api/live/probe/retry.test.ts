import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * 探测重试与超时判定单测（probeOne / isTransientFailure）。
 * 与 route.test.ts 分开：该文件 mock 全局 fetch 测 POST 入口，
 * 本文件 mock fetch-utils 测单 URL 探测的重试准入与 timedOut 标记。
 */

const fetchMock = vi.fn();
vi.mock('@/lib/fetch-utils', () => ({
  fetchUpstreamWithMeta: (...args: unknown[]) => fetchMock(...args),
}));

import { probeOne, isTransientFailure } from '@/lib/probe-core';

const MEDIA = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:6.0,', 'seg1.ts', ''].join('\n');

/** fetchUpstreamWithMeta 的返回形态：{ res, finalUrl } */
function upstream(res: Response, finalUrl = 'https://upstream.test/'): { res: Response; finalUrl: string } {
  return { res, finalUrl };
}

function m3u8Response(): Response {
  return new Response(MEDIA, {
    status: 200,
    headers: { 'content-type': 'application/vnd.apple.mpegurl' },
  });
}

function segResponse(): Response {
  return new Response('binary', { status: 206, headers: { 'content-type': 'video/mp2t' } });
}

/** 单级请求被 AbortController 超时中止（慢源的典型形态） */
function abortTimeout(): never {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'AbortError';
  throw err;
}

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('probeOne · 超时判定与重试', () => {
  it('单级请求在总预算内超时也标记 timedOut（慢源不应误判为确认不可播）', async () => {
    // 入口请求超时（预算 10s 未耗尽）：旧逻辑 timedOut=false，前端标红；
    // 修复后标记 timedOut，前端展示为存疑（琥珀）+ 可试播提示
    fetchMock.mockImplementation(abortTimeout);
    const r = await probeOne('https://slow.example.com/live/index.m3u8');
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(r.error).toContain('超时');
    // 超时属瞬态失败：重试一次（共两次尝试）
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 15000);

  it('网络层失败重试后成功则返回可播', async () => {
    let calls = 0;
    fetchMock.mockImplementation(async (url: unknown) => {
      calls++;
      if (calls === 1) throw new Error('fetch failed');
      const u = String(url);
      if (u.includes('index.m3u8')) return upstream(m3u8Response());
      return upstream(segResponse());
    });
    const r = await probeOne('https://cdn.example.com/live/index.m3u8');
    expect(r.ok).toBe(true);
    expect(r.level).toBe('segment');
    // 入口 + 分片可达性（+ 吞吐采样可能再+1）
    expect(calls).toBeGreaterThanOrEqual(3);
  }, 15000);

  it('明确的 4xx 不重试（避免给已拒绝的源二次压力）', async () => {
    fetchMock.mockImplementation(async () => upstream(new Response('forbidden', { status: 403 })));
    const r = await probeOne('https://cdn.example.com/live/index.m3u8');
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBeUndefined();
    expect(r.error).toContain('403');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('正常可播源一次通过，不触发重试', async () => {
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('index.m3u8')) return upstream(m3u8Response());
      return upstream(segResponse());
    });
    const r = await probeOne('https://cdn.example.com/live/index.m3u8');
    expect(r.ok).toBe(true);
    expect(r.timedOut).toBeUndefined();
  });
});

describe('isTransientFailure · 重试准入', () => {
  it('超时/网络类失败可重试', () => {
    expect(isTransientFailure({ url: 'u', ok: false, timedOut: true })).toBe(true);
    expect(isTransientFailure({ url: 'u', ok: false, error: 'fetch failed' })).toBe(true);
    expect(isTransientFailure({ url: 'u', ok: false, error: 'aborted' })).toBe(true);
    expect(isTransientFailure({ url: 'u', ok: false, error: 'ECONNRESET' })).toBe(true);
    expect(isTransientFailure({ url: 'u', ok: false, error: 'socket hang up' })).toBe(true);
  });

  it('明确的失败与成功不重试', () => {
    expect(isTransientFailure({ url: 'u', ok: false, error: '入口响应 403' })).toBe(false);
    expect(isTransientFailure({ url: 'u', ok: false, error: '分片响应 404' })).toBe(false);
    expect(isTransientFailure({ url: 'u', ok: false, error: '源返回错误占位内容' })).toBe(false);
    expect(isTransientFailure({ url: 'u', ok: true, level: 'segment' })).toBe(false);
  });
});
