import { makeAbsolute, stripAdGroups, documentBaseURI, proxyBaseFor, isProxiedUri } from './m3u8';
import { LOCAL_PROXY_BASE } from './native-env';

/**
 * m3u8 播放列表解析（预取器与离线下载共用）。
 *
 * 与 hls.js loader 侧的一致性是本地缓存命中的前提：
 * 两侧都通过 `new URL()` 绝对化地址（见 video-cache.buildSegmentCacheKey），
 * 因此这里对分片地址也必须用同一构造器抹平默认端口 / 百分号编码差异。
 * 但仅有同一构造器不够——基址本身可能就是根相对的代理形式，
 * `new URL(相对分片, 相对基址)` 会抛错并原样返回，所以入参要先锚到文档基址。
 */

export interface ParsedSegment {
  /** 绝对地址 */
  url: string;
  /** EXTINF 时长（秒）；缺失时为 0 */
  duration: number;
  /**
   * 该分片自身的加密配置；**undefined 表示不加密**。
   *
   * 必须逐片携带：HLS 允许中途用 `#EXT-X-KEY:METHOD=NONE` 切回明文，也允许多次
   * 换 key。早期实现只保留「最后一次出现的 KEY」，于是把 NONE 当成「忽略这一行」，
   * 让明文分片继续套用前面的 AES 密钥——实测《指环王：力量之戒 第三季》第 1 集
   * 末尾 4 片即如此（列表里明确写着 METHOD=NONE），解密必然抛 OperationError，
   * 整集永远卡在最后一个断点。
   */
  aesConf?: AesConf;
  /** 该分片之前出现 `#EXT-X-DISCONTINUITY`：时间轴在此断开，需重排时间戳 */
  discontinuity: boolean;
  /** 该分片在全集中的起始时间（秒）：前面所有 EXTINF 之和，用于断开处对齐时间轴 */
  startTime: number;
}

export interface ParsedVariant {
  url: string;
  /** RESOLUTION 的高度；缺失时按码率推断 */
  height: number;
  bandwidth: number;
}

export interface AesConf {
  method: string;
  uri: string;
  iv?: string;
}

export interface ParsedPlaylist {
  /** master 播放列表时非空（已按 preferredHeight 选档） */
  variants?: ParsedVariant[];
  segments: ParsedSegment[];
  /**
   * 列表中**第一个**加密配置（兼容旧调用方）。
   * 需要逐片精度时请读 `segments[i].aesConf`——中途 METHOD=NONE / 换 key 的源
   * 只有逐片字段才准确。
   */
  aesConf?: AesConf;
  /** 出现 EXT-X-BYTERANGE：分片为原文件切片，无法独立缓存，该集禁用缓存 */
  byterange: boolean;
  totalDuration: number;
  /** EXT-X-MEDIA-SEQUENCE（缺省 0）：KEY 无 IV 属性时，分片 IV = 该值 + 分片序号 */
  mediaSequence: number;
}

/** 解析深度上限（master → variant → media，正常不超过 2 层，防御异常源） */
const MAX_DEPTH = 5;

/**
 * 码率 → 推断高度：很多源站的 master playlist 只给 BANDWIDTH 不给 RESOLUTION，
 * hls.js 的 level.height 会是 undefined，任何「按分辨率命名」的实现都会退化。
 * 分层取自常见转码参数（1080p≈5Mbps、720p≈3Mbps…），仅供档位标识使用。
 */
export function inferHeightFromBitrate(bandwidth: number): number {
  const tiers: Array<[number, number]> = [
    [20_000_000, 4320],
    [10_000_000, 2160],
    [5_000_000, 1080],
    [3_000_000, 720],
    [1_500_000, 540],
    [800_000, 480],
    [400_000, 360],
  ];
  for (const [bps, height] of tiers) {
    if (bandwidth >= bps) return height;
  }
  return 240;
}

/**
 * 档位选择：传 preferredHeight 时「同高度优先 → 更高档中最低 → 更低档中最高」；
 * 未传时取最高带宽。与 hls-quality 的匹配思路一致，保证预取/下载选中的
 * 档位就是用户正在观看的那一档。
 */
export function pickVariant(variants: ParsedVariant[], preferredHeight?: number): ParsedVariant {
  if (!preferredHeight) {
    return variants.reduce((best, v) => (v.bandwidth > best.bandwidth ? v : best), variants[0]);
  }
  const same = variants.filter((v) => v.height === preferredHeight);
  if (same.length) return same.reduce((best, v) => (v.bandwidth < best.bandwidth ? v : best), same[0]);
  const higher = variants.filter((v) => v.height > preferredHeight);
  if (higher.length) return higher.reduce((best, v) => (v.height < best.height ? v : best), higher[0]);
  return variants.reduce((best, v) => (v.height > best.height ? v : best), variants[0]);
}

function parseExtInf(line: string): number {
  const m = line.match(/^#EXTINF:([\d.]+)/);
  return m ? parseFloat(m[1]) || 0 : 0;
}

function parseAesConf(line: string): AesConf | undefined {
  const method = line.match(/METHOD=([^,]+)/)?.[1];
  if (!method || method === 'NONE') return undefined;
  const uri = line.match(/URI="([^"]+)"/)?.[1];
  if (!uri) return undefined;
  const iv = line.match(/IV=0[xX]([0-9a-fA-F]+)/)?.[1];
  return { method, uri, iv };
}

export interface ParseOptions {
  /** 剔除广告段（URL 特征的中插段 + 片头无特征插入段）；缺省 true */
  stripLeadAd?: boolean;
  /**
   * 下载等场景：播放列表与每个分片/密钥都改走**代理**地址
   * （Web 端同源 /api/proxy，原生壳 127.0.0.1:8964/proxy），
   * 规避浏览器直连上游的 CORS 拦截。
   *
   * 关键：相对地址必须按**上游真实地址**解析，解析出绝对地址后再套代理。
   * 曾经的实现把相对分片直接拼到代理地址上（代理 URL 的 path 是 /proxy 或 /api/proxy），
   * 于是 `new URL('seg1.ts', 'http://127.0.0.1:8964/proxy?url=…')`
   * 得到 `http://127.0.0.1:8964/seg1.ts`——丢了 url 参数，分片全 404，
   * 表现为下载「一开始就失败」（绝对地址的源站不暴露这个问题）。
   */
  fetchProxy?: boolean;
}

/** 从代理地址里取回上游原始地址；不是代理地址则返回 null */
function unwrapProxyUrl(uri: string): string | null {
  const markers = ['/api/proxy?url=', '/api/proxy/?url=', `${LOCAL_PROXY_BASE}/proxy?url=`];
  for (const m of markers) {
    const idx = uri.indexOf(m);
    if (idx >= 0) {
      try {
        return decodeURIComponent(uri.slice(idx + m.length));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** 解析播放列表：master 递归选档，media 输出分片清单。fetch 失败 / 超限直接抛错由调用方降级 */
export async function parseM3u8Playlist(
  url: string,
  depth = 0,
  preferredHeight?: number,
  opts?: ParseOptions
): Promise<ParsedPlaylist> {
  if (depth > MAX_DEPTH) throw new Error(`m3u8 嵌套超过 ${MAX_DEPTH} 层`);
  // 入参本身可能是本站根相对地址（代理形态），先锚成绝对地址再作为解析基址：
  // 否则 new URL(相对分片, 相对基址) 抛错，segments[].url 就停留在相对形式，
  // 与 hls.js 按绝对清单地址解析出的同一个分片不再是同一个缓存 key
  const base = makeAbsolute(url, documentBaseURI());
  // 上游真实基址：相对分片/子列表/密钥一律相对它解析（代理地址不能做 base）
  const upstreamBase = unwrapProxyUrl(base) ?? base;
  // 拉取地址：经代理（同源/本地）拿到 m3u8 文本；已是代理地址则不二次包装
  const fetchUrl = opts?.fetchProxy && !isProxiedUri(base) ? proxyBaseFor(base) : base;
  // 输出地址：
  // - 已是本站代理地址（服务端 rewrite 过的分片行）→ 按**站点**基址绝对化后原样返回，
  //   不能再套一次代理，也不能按上游基址解析（否则 origin 会变成源站域名，与 hls.js 不一致）；
  // - 普通相对/绝对地址 → 按**上游**基址解析成上游绝对地址，fetchProxy 时再套代理。
  const resolve = (u: string): string => {
    if (isProxiedUri(u)) return makeAbsolute(u, documentBaseURI() ?? base);
    const abs = makeAbsolute(u, upstreamBase);
    if (!opts?.fetchProxy) return abs;
    return isProxiedUri(abs) ? abs : proxyBaseFor(abs);
  };
  const res = await fetch(fetchUrl, { headers: { Accept: '*/*' } });
  if (!res.ok) throw new Error(`m3u8 拉取失败：HTTP ${res.status}`);
  // 剔除片头广告段要在统计时长/分片之前做，下载产物才不会带上广告
  const text = opts?.stripLeadAd === false ? await res.text() : stripAdGroups(await res.text());

  // —— master：收集变体，选档后递归 ——
  if (text.includes('#EXT-X-STREAM-INF')) {
    const variants: ParsedVariant[] = [];
    let pending: { bandwidth: number; height?: number } | undefined;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const bandwidth = parseInt(line.match(/BANDWIDTH=(\d+)/)?.[1] || '0', 10);
        const resolution = line.match(/RESOLUTION=(\d+)x(\d+)/);
        pending = {
          bandwidth,
          height: resolution ? parseInt(resolution[2], 10) : undefined,
        };
        continue;
      }
      if (!line || line.startsWith('#')) continue;
      if (pending) {
        const abs = resolve(line);
        variants.push({
          url: abs,
          bandwidth: pending.bandwidth,
          height: pending.height ?? inferHeightFromBitrate(pending.bandwidth),
        });
        pending = undefined;
      }
    }
    if (!variants.length) throw new Error('master m3u8 未解析到可用档位');
    const chosen = pickVariant(variants, preferredHeight);
    const inner = await parseM3u8Playlist(chosen.url, depth + 1, preferredHeight, opts);
    return { ...inner, variants };
  }

  // —— media：分片 / 时长 / AES / BYTERANGE ——
  const segments: ParsedSegment[] = [];
  /** 第一个出现过的加密配置，仅用于兼容 `ParsedPlaylist.aesConf` */
  let firstAesConf: AesConf | undefined;
  /** 当前生效的密钥：`METHOD=NONE` 必须把它清空，否则后续明文分片会被强行解密 */
  let currentAes: AesConf | undefined;
  let byterange = false;
  let pendingDuration = 0;
  /** 遇到 #EXT-X-DISCONTINUITY 后，下一个分片标记为时间轴断开点 */
  let pendingDiscontinuity = false;
  /** 已累计分片时长，用于给断开点算出正确的时间轴起点 */
  let elapsed = 0;
  const mediaSequence = parseInt(text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)?.[1] || '0', 10) || 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-KEY')) {
      // METHOD=NONE 表示「从这里开始不加密」——必须清空当前密钥。
      // 早期实现忽略该行，导致明文分片沿用前一个 AES 配置。
      const method = line.match(/METHOD=([^,]+)/)?.[1];
      if (!method || method.toUpperCase() === 'NONE') {
        currentAes = undefined;
      } else {
        const conf = parseAesConf(line);
        if (conf) {
          currentAes = { ...conf, uri: resolve(conf.uri) };
          if (!firstAesConf) firstAesConf = currentAes;
        }
      }
      continue;
    }
    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE')) {
      byterange = true;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseExtInf(line);
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    segments.push({
      url: resolve(line),
      duration: pendingDuration,
      aesConf: currentAes,
      discontinuity: pendingDiscontinuity,
      startTime: elapsed,
    });
    elapsed += pendingDuration;
    pendingDiscontinuity = false;
    pendingDuration = 0;
  }
  if (!segments.length) throw new Error('m3u8 未解析到分片');
  return {
    segments,
    aesConf: firstAesConf,
    byterange,
    totalDuration: segments.reduce((sum, s) => sum + s.duration, 0),
    mediaSequence,
  };
}
