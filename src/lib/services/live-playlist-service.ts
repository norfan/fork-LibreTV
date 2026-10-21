/**
 * 直播订阅（M3U）拉取解析核心逻辑（Next.js 路由与 Android 原生壳共用）。
 *
 * 从 src/app/api/live/playlist/route.ts 提取：路由层负责参数解析、缓存与
 * m3u 导出格式，本模块只负责「拉取文本 → 解析频道 → 分组」。
 * 服务端缓存（live-cache）有 Node 依赖，原生壳模式下跳过缓存直取。
 */

import { fetchUpstream } from '../fetch-utils';
import { parseM3u } from '../m3u-parser';
import type { LivePlaylistResponse } from '../types';

export function extractPlaylistName(content: string): string | undefined {
  const m = content.match(/^#PLAYLIST:(.+)$/m);
  const name = m?.[1]?.trim();
  return name || undefined;
}

/** 拉取并解析 M3U 直播订阅（不含缓存；缓存由调用方按环境决定） */
export async function fetchLivePlaylistRaw(url: string): Promise<{ playlist: LivePlaylistResponse; text: string }> {
  const res = await fetchUpstream(url, { timeoutMs: 15000, retries: 1, allowPrivate: true });
  if (!res.ok) {
    throw new Error(`订阅地址请求失败: ${res.status}`);
  }
  const text = await res.text();
  const channels = parseM3u(text, url);
  const groups = [...new Set(channels.map((c) => c.group).filter((g): g is string => Boolean(g)))].sort(
    (a, b) => a.localeCompare(b, 'zh')
  );
  return { playlist: { name: extractPlaylistName(text), channels, groups }, text };
}
