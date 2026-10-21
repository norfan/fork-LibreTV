/**
 * 视频详情核心逻辑（Next.js 路由与 Android 原生壳共用）。
 *
 * 从 src/app/api/detail/route.ts 提取：路由层负责参数解析与缓存，
 * 本模块负责「列表接口取剧集 → 失败降级详情页 HTML 提取」。
 */

import { cmsRequestHeaders, parseDetail, parseDetailPageHtml } from '../cms-parser';
import { fetchUpstream } from '../fetch-utils';
import type { SourceConfig, VideoDetail } from '../types';

/**
 * 视频详情：优先走列表接口 ?ac=videolist&ids=，
 * 拿不到播放地址时（部分源需要爬详情页）降级到 detail 页 HTML 提取。
 */
export async function fetchVideoDetail(id: string, source: SourceConfig, baseUrl?: string): Promise<VideoDetail> {
  let resolved: VideoDetail | null = null;

  // 1) 标准列表接口
  const api = `${source.url.replace(/\/+$/, '')}?ac=videolist&ids=${encodeURIComponent(id)}`;
  const res = await fetchUpstream(api, { timeoutMs: 10000, headers: cmsRequestHeaders() });
  if (res.ok) {
    const data = await res.json();
    try {
      const detail = parseDetail(data, source);
      if (detail.episodes.length > 0) {
        resolved = detail;
      }
      // 有详情但无播放地址 → 继续尝试详情页
    } catch {
      // 列表接口无内容 → 继续尝试详情页
    }
  }

  // 2) 详情页 HTML 提取（detail 地址优先，否则用 API 地址推导）
  const detailRoot = (source.detail || baseUrl || '').replace(/\/+$/, '');
  if (!resolved && detailRoot && /^https?:\/\//.test(detailRoot)) {
    const detailUrl = `${detailRoot}/index.php/vod/detail/id/${id}.html`;
    const detailRes = await fetchUpstream(detailUrl, {
      timeoutMs: 10000,
      headers: { 'User-Agent': cmsRequestHeaders()['User-Agent'] },
    });
    if (detailRes.ok) {
      const html = await detailRes.text();
      resolved = parseDetailPageHtml(html, source);
    }
  }

  if (!resolved || resolved.episodes.length === 0) {
    throw new Error('未找到播放资源');
  }
  return resolved;
}
