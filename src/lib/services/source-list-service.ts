/**
 * 远程数据源订阅拉取解析核心逻辑（Next.js 路由与 Android 原生壳共用）。
 *
 * 从 src/app/api/source-list/route.ts 提取。SSRF 校验留在路由层
 * （Node 专属）；原生壳模式下前端直连，地址校验由本地代理层承担。
 */

import { fetchUpstream } from '../fetch-utils';
import { describeParseStats, parseSubscriptionJson, parseSubscriptionPayload, withSkipped } from '../tvbox-parser';
import { isValidProxyUrl } from '../ssrf';
import type { SourceListPayload } from '../types';

/**
 * 拉取远程数据源订阅，自动识别两种格式：
 * 1. LibreTV-SourceList JSON：{ name?, sources: [点播源], liveSources: [直播源] }（也接受裸数组与老格式）；
 * 2. TVBOX 配置 JSON：{ sites: [站点], lives: [直播源] }，仅导入直连类条目
 *    （type=1 的 Apple CMS 接口与 M3U 直播），Spider / XML 等跳过并计入统计。
 */
export async function fetchSourceList(target: string): Promise<SourceListPayload> {
  const res = await fetchUpstream(target, { timeoutMs: 8000, headers: { Accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`订阅地址返回 HTTP ${res.status}`);
  }
  // 读文本而非 res.json()：部分配置带注释/尾随逗号，需要宽容解析
  const text = await res.text();

  let parsed;
  try {
    parsed = parseSubscriptionPayload(parseSubscriptionJson(text));
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : '订阅内容格式不正确');
  }

  // 点播源：拒绝非公网地址（DNS 层校验在搜索/详情请求时另有兜底）
  const sources = parsed.sources.filter((s) => isValidProxyUrl(s.url));

  // 直播源：放行策略（原生壳模式下 isValidProxyUrl 放行内网以外的地址；
  // 内网自建 IPTV 由本地代理层直接可达）
  const liveSources = parsed.liveSources.filter((s) => isValidProxyUrl(s.url));

  // 被校验拦下的条目也计入统计，用户能看清「配置里有 N 条却只导入 M 条」的原因
  const dropped = parsed.sources.length - sources.length + (parsed.liveSources.length - liveSources.length);
  const stats = withSkipped(parsed.stats, 'invalidUrl', dropped);

  if (sources.length === 0 && liveSources.length === 0) {
    const detail = describeParseStats(stats);
    throw new Error(detail ? `订阅未导入任何可用源：${detail}` : '订阅内容为空');
  }

  return { name: parsed.name, sources, liveSources, stats };
}
