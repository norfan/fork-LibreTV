/**
 * XMLTV 节目单（EPG）拉取解析核心逻辑（Next.js 路由与 Android 原生壳共用）。
 *
 * 从 src/app/api/live/epg/route.ts 提取。注意 Buffer 是 Node 专属，
 * 本模块用 Uint8Array 接收（浏览器 ArrayBuffer 与 Node Buffer 通用）。
 */

import { fetchUpstream } from '../fetch-utils';
import { currentAndNext, parseXmltv } from '../xmltv';
import type { EpgProgram } from '../types';

/** XMLTV 文件较大，放宽抓取超时 */
export const EPG_FETCH_TIMEOUT_MS = 30_000;
const WINDOW_MS = 24 * 60 * 60 * 1000;

/** 拉取并解析 XMLTV 节目单（24h 时间窗裁剪；支持 gzip，识别在 parseXmltv 内） */
export async function fetchEpgPrograms(url: string): Promise<Map<string, EpgProgram[]>> {
  const res = await fetchUpstream(url, { timeoutMs: EPG_FETCH_TIMEOUT_MS, retries: 0, allowPrivate: true });
  if (!res.ok) {
    throw new Error(`节目单地址请求失败: ${res.status}`);
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  return await parseXmltv(buf, WINDOW_MS);
}

export { currentAndNext };
