import { normalizeForSearch } from './live-channel-filter';

/**
 * 直播频道跨源聚合去重。
 *
 * 背景：桌面端内置多个直播源（iptv-org 全球/中文/中国/台湾/美国/新闻/体育/纪录片
 * + Guovin 聚合/IPv4 + fanmingming），同一频道会以不同 URL、不同清晰度、不同命名
 * 反复出现；仅按 URL 去重后列表仍有大量重复（实测 11 源聚合 10612 条，其中约
 * 4059 条为同一频道的重复条目）。
 *
 * 去重键优先级：
 * 1. 带 tvg-id：
 *    - @ 后缀为纯质量标记（SD/HD/FHD/1080p…）→ 取 @ 前 base 作键：
 *      同一频道的不同清晰度视为一个频道（如 CCTV-1 (720p) 与 CCTV-1 HD (1080p)）；
 *    - @ 后缀为区域/时移等标记（DK/CA/Plus1/Sydney…）→ 用完整 tvg-id 作键：
 *      不同区域 feed 是不同频道（如 7thHeaven.se@DK 与 @NO 不可合并）。
 * 2. 无 tvg-id → 归一化台名（复用搜索归一化：去分隔符但保留括号内容等区分信息）；
 * 3. 名称为空 → 退回 URL。
 * URL 始终参与去重（精确命中即重复）。
 *
 * 保留策略：先到先得（由调用方传入的源顺序决定，内置源在用户订阅之前）。
 *
 * **备用线路（mirrors）**：被合并掉的同键 URL 不会丢弃，而是按出现顺序挂到保留频道的
 * `mirrors` 上。播放器在主线路失败时自动切换 mirrors——内置多源场景下同一频道常见
 * 「首选项已失效、备用镜像仍可播」（实测抽样 80 个频道：保留 URL 32.5% 不可播，
 * 其中六成有可用备用线路），仅靠去重会让用户点了播不了。
 */

/** tvg-id 的 @ 后缀中，仅这些「质量标记」允许按 base 合并 */
const QUALITY_SUFFIX_RE = /^(sd|hd|fhd|uhd|4k|8k|1080p?|720p?|480p?|hevc|h265|h264)$/i;

export interface DedupeableChannel {
  url: string;
  name: string;
  tvgId?: string;
}

/** 计算单个频道的去重键 */
export function liveChannelDedupeKey(c: DedupeableChannel): string {
  if (c.tvgId) {
    const at = c.tvgId.indexOf('@');
    if (at > 0 && QUALITY_SUFFIX_RE.test(c.tvgId.slice(at + 1).trim())) {
      return `tvg:${c.tvgId.slice(0, at).toLowerCase()}`;
    }
    return `tvg:${c.tvgId.toLowerCase()}`;
  }
  const name = normalizeForSearch(c.name || '');
  return name ? `name:${name}` : `url:${c.url}`;
}

/** 去重后的频道：保留条目携带被合并的备用线路（同键其它 URL，按出现顺序，不含自身） */
export type DedupedChannel<T> = T & { mirrors: string[] };

/**
 * 跨源去重（先到先得）；URL 精确去重始终生效。
 * 返回的每个保留频道带 `mirrors`（备用线路），供播放器在主线路失败时自动切换。
 */
export function dedupeLiveChannelsWithMirrors<T extends DedupeableChannel>(
  channels: T[]
): DedupedChannel<T>[] {
  const seenUrls = new Set<string>();
  const seenKeys = new Set<string>();
  /** 保留条目的去重键 → 条目（同键后续 URL 挂为它的备用线路） */
  const keyOwners = new Map<string, DedupedChannel<T>>();
  /** 带 tvg-id 的条目额外把台名注册进名称桶：后续无 tvg-id 的同名频道合并到该条目 */
  const nameOwners = new Map<string, DedupedChannel<T>>();
  const out: DedupedChannel<T>[] = [];

  for (const c of channels) {
    if (seenUrls.has(c.url)) continue;
    seenUrls.add(c.url);
    const key = liveChannelDedupeKey(c);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      const item: DedupedChannel<T> = { ...c, mirrors: [] };
      out.push(item);
      keyOwners.set(key, item);
      // 带 tvg-id 的频道额外注册台名键（反向不成立：tvg 频道只认 tvg 键，
      // 不同区域同名台如 Animal Planet 各国版本不会互相合并）
      if (c.tvgId) {
        const nameKey = `name:${normalizeForSearch(c.name || '')}`;
        if (nameKey !== 'name:') {
          seenKeys.add(nameKey);
          if (!nameOwners.has(nameKey)) nameOwners.set(nameKey, item);
        }
      }
      continue;
    }
    // 同键（tvg 键或名称桶命中）的后续条目 → 挂为保留条目的备用线路
    const owner = keyOwners.get(key) ?? nameOwners.get(key);
    if (owner && !owner.mirrors.includes(c.url)) owner.mirrors.push(c.url);
  }
  return out;
}

/** 跨源去重（忽略备用线路的简洁版；内部走同一实现） */
export function dedupeLiveChannels<T extends DedupeableChannel>(channels: T[]): T[] {
  return dedupeLiveChannelsWithMirrors(channels).map(
    ({ mirrors: _mirrors, ...rest }) => rest as unknown as T
  );
}

/**
 * 候选线路排序：把「已知可播」的线路排前、「已知不可播」的排后，未探测的保持原序居中。
 * 播放器据此优先尝试大概率可播的线路，减少切台等待；主线路在同类中保持优先。
 *
 * @param candidates 候选 URL（主线路在前，备用线路按 mirrors 顺序）
 * @param probeOf URL → 探测结果（过期/未测返回 undefined；由调用方按 TTL 过滤）
 */
export function orderLiveCandidates(
  candidates: string[],
  probeOf: (url: string) => { ok: boolean } | undefined
): string[] {
  return candidates
    .map((url, i) => ({ url, i }))
    .sort((a, b) => tierOf(a.url) - tierOf(b.url) || a.i - b.i)
    .map((x) => x.url);

  function tierOf(url: string): number {
    const p = probeOf(url);
    if (!p) return 1; // 未探测：居中
    return p.ok ? 0 : 2; // 可播优先，已知不可播垫底
  }
}
