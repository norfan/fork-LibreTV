/**
 * 点播源探活核心逻辑（Next.js 路由与 Android 原生壳共用）。
 *
 * 从 src/app/api/source/test/route.ts 提取：以搜索 "test" 的响应耗时
 * 与结果量衡量源可用性。
 */

import { parseSearchList } from '../cms-parser';
import { fetchUpstream } from '../fetch-utils';
import type { SourceConfig } from '../types';

export interface SourceTestResult {
  ok: boolean;
  ms: number;
  count?: number;
  error?: string;
}

/** 点播源探活：以搜索 "test" 的耗时与结果量衡量可用性 */
export async function testSource(url: string): Promise<SourceTestResult> {
  const base = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) {
    return { ok: false, ms: 0, error: '无效的源地址' };
  }
  const start = Date.now();
  try {
    const res = await fetchUpstream(`${base}?ac=videolist&wd=test`, {
      timeoutMs: 6000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
    });
    const ms = Date.now() - start;
    if (!res.ok) {
      return { ok: false, ms, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    const source: SourceConfig = { key: 'test', name: 'test', url: base };
    const list = parseSearchList(data, source);
    return { ok: true, ms, count: list.length };
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - start,
      error: err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError') ? '超时' : err instanceof Error ? err.message : '请求失败',
    };
  }
}
