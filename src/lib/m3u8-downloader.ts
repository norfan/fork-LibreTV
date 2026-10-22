import { parseM3u8Playlist, type ParsedPlaylist } from './m3u8-parse';
import { StreamingTransmuxer } from './mp4-transmuxer';
import { IS_NATIVE_APP, proxyUrl } from './native-env';
import { combineAbortSignals, createTimeoutSignal } from './fetch-utils';

/**
 * 整集离线下载：
 * - 分片并发下载（默认 8），单分片 3 次重试，已下载分片写入 Cache Storage
 *   （`libretv-dl-v1` 桶）实现网络层断点——中断后续传不再耗流量；
 * - **边下边写**：分片到达即按序写入保存目标（连续段 drain），磁盘文件随下载
 *   实时增长——避免「全部分片下完才开始写盘，中途查看文件永远是 0kb」；
 * - AES-128 解密用 WebCrypto AES-CBC（HLS 标准），不引入 CryptoJS；
 * - 输出：TS 直接顺序拼接；MP4 经 mux.js 流式转封装（边下边转边写，不聚整集）；
 * - 保存目标（FS Access / 内存）由调用方在用户手势内选好传入，本模块只管写。
 *
 * 文件层断点的现实约束：FS Access 句柄与内存 Blob 都活不过页面刷新，
 * 因此「断点续传」指网络层——刷新后重试同一任务会跳过已下载的分片，
 * 但需要用户重新选择保存位置。
 */

const DL_CACHE_NAME = 'libretv-dl-v1';
const SEGMENT_TIMEOUT_MS = 20_000;
const MAX_SEGMENT_RETRIES = 3;

export class PauseResumeController {
  private paused = false;
  private waiters: Array<() => void> = [];

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    const waiters = this.waiters.splice(0);
    for (const w of waiters) w();
  }

  getPaused(): boolean {
    return this.paused;
  }

  async waitIfPaused(): Promise<void> {
    if (!this.paused) return;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  destroy(): void {
    this.resume();
  }
}

export interface DownloadProgress {
  current: number;
  total: number;
  percentage: number;
  status: 'downloading' | 'processing' | 'done' | 'error';
  message?: string;
}

/**
 * 分片缓存 key。Cache Storage 的 put/match 只接受 http(s) scheme——
 * 自定义字符串（如 `libretv-dl-v1:dl:...`）会被 URL 解析成同名自定义协议，
 * put 直接抛 "Request scheme ... is unsupported"。因此用一段不会被真实
 * 请求的保留域名构造合法 URL，仅作缓存 key 使用；taskId 经编码避免歧义。
 */
const DL_CHUNK_ORIGIN = 'https://dl.libretv.local';

function dlChunkKey(taskId: string, index: number): string {
  return `${DL_CHUNK_ORIGIN}/${encodeURIComponent(taskId)}/${index}`;
}

export async function clearDownloadChunks(taskId: string): Promise<void> {
  try {
    if (typeof caches === 'undefined') return;
    const cache = await caches.open(DL_CACHE_NAME);
    const keys = await cache.keys();
    const prefix = `${DL_CHUNK_ORIGIN}/${encodeURIComponent(taskId)}/`;
    await Promise.all(keys.filter((r) => r.url.startsWith(prefix)).map((r) => cache.delete(r)));
  } catch { /* 忽略 */ }
}

async function fetchSegment(rawUrl: string, signal: AbortSignal): Promise<ArrayBuffer> {
  // 原生壳：分片经本地透传代理（m3u8 由代理重写后 url 已是本地地址，此处幂等）
  const url = IS_NATIVE_APP ? proxyUrl(rawUrl) : rawUrl;
  const res = await fetch(url, { signal: combineAbortSignals([createTimeoutSignal(SEGMENT_TIMEOUT_MS), signal]), headers: { Accept: '*/*' } });
  if (!res.ok) throw new Error(`分片 HTTP ${res.status}`);
  return res.arrayBuffer();
}

/**
 * HLS AES-128 分片解密（AES-CBC / PKCS7）。
 * IV 规则（RFC 8216 §4.3.2.4）：KEY 带IV 属性时全部分片共用；**无 IV 属性时
 * IV = 分片的媒体序列号（16 字节大端）**，逐分片递增——恒用零向量会导致
 * 首片恰好正确、后续全部解密失败。
 */
function ivForSegment(mediaSequence: number, segmentIndexZeroBased: number): Uint8Array {
  const seq = BigInt(mediaSequence + segmentIndexZeroBased);
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    iv[15 - i] = Number((seq >> BigInt(8 * i)) & 0xffn);
  }
  return iv;
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.padStart(32, '0').slice(0, 32).match(/.{2}/g)!.map((h) => parseInt(h, 16)));
}

export async function decryptSegment(
  data: ArrayBuffer,
  key: BufferSource,
  ivHex: string | undefined,
  mediaSequence: number,
  segmentIndexZeroBased: number
): Promise<ArrayBuffer> {
  const iv = ivHex ? hexToBytes(ivHex) : ivForSegment(mediaSequence, segmentIndexZeroBased);
  const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['decrypt']);
  return crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv as BufferSource }, cryptoKey, data);
}

export interface DownloadJobOptions {
  taskId: string;
  url: string;
  title: string;
  format: 'TS' | 'MP4';
  concurrency?: number;
  signal: AbortSignal;
  pause: PauseResumeController;
  onProgress: (p: DownloadProgress) => void;
  /** 在用户手势内选好的保存目标 */
  target: import('./download-saver').SaveTarget;
}

/**
 * 执行一次整集下载。调用方（DownloadManager）负责：
 * 在用户手势内 pickSaveTarget、构造 AbortSignal/PauseResumeController、
 * 更新 Dexie 任务状态；本函数只负责解析 → 并发下载 → 顺序写出。
 */
/**
 * 执行一次整集下载（带收尾清理）：
 * - 用户取消 / 任一步失败：调用 target.abort() 关闭句柄并清理已写出的部分文件
 *   （桌面端默认下载目录不留打不开的残file；内存目标仅清空缓冲）；
 * - 成功：target.close() 已在写出末尾调用，不重复收尾。
 */
export async function runDownloadJob(opts: DownloadJobOptions): Promise<void> {
  try {
    await runDownloadJobInner(opts);
    if (opts.signal.aborted) {
      try { await opts.target.abort(); } catch { /* 忽略 */ }
    }
  } catch (err) {
    try { await opts.target.abort(); } catch { /* 忽略 */ }
    throw err;
  }
}

async function runDownloadJobInner(opts: DownloadJobOptions): Promise<void> {
  const { taskId, url, format, signal, pause, onProgress, target } = opts;
  const concurrency = Math.min(Math.max(opts.concurrency ?? 8, 1), 16);

  const report = (current: number, total: number, status: DownloadProgress['status'], message?: string) => {
    onProgress({
      current,
      total,
      percentage: total > 0 ? Math.round((current / total) * 100) : 0,
      status,
      message,
    });
  };

  // —— 解析（重试 2 次；fetchProxy：m3u8/分片/key 均经本站代理拉取，
  // 浏览器同源请求规避源站 CORS——播放侧 hls.js 同理，播放能看的源下载才可能成功） ——
  let parsed: ParsedPlaylist;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      parsed = await parseM3u8Playlist(url, 0, undefined, { stripLeadAd: true, fetchProxy: true });
      lastErr = undefined;
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr || !parsed!) {
    throw new Error(`播放列表解析失败：${lastErr instanceof Error ? lastErr.message : '未知错误'}`);
  }
  if (parsed.byterange) throw new Error('该集使用 BYTERANGE 分片，暂不支持下载');

  const total = parsed.segments.length;
  report(0, total, 'downloading');

  // —— AES key 预取 ——
  // 原生壳必须经本地代理拉 key：key 是上游绝对地址，WebView 直连会被 CORS 拦
  // （与分片同理），否则加密源一律报「解密密钥加载失败」。
  let aesKey: ArrayBuffer | undefined;
  if (parsed.aesConf) {
    const keyUrl = IS_NATIVE_APP ? proxyUrl(parsed.aesConf.uri) : parsed.aesConf.uri;
    const res = await fetch(keyUrl, {
      signal: combineAbortSignals([createTimeoutSignal(SEGMENT_TIMEOUT_MS), signal]),
    });
    if (!res.ok) throw new Error(`解密密钥加载失败：HTTP ${res.status}`);
    aesKey = await res.arrayBuffer();
  }

  const cache = await caches.open(DL_CACHE_NAME);
  const chunkKey = (index: number) => dlChunkKey(taskId, index);

  // —— 边下边写 ——
  // 分片并发下载（Cache Storage 断点），到达的分片乱序存入 pending；
  // 只有连续段（nextToWrite 起）才解密并顺序写入保存目标——每写一片，
  // 磁盘文件就增长一片（而不是像早期版本：全部分片下完才开始写盘，
  // 导致用户下载中途查看文件永远是 0kb）。
  // 暂停/取消：worker 与写出循环都在检查点挂起；恢复后从 nextToWrite 继续，
  // 已写内容保留（打开目标时截断重建的场景见 openDesktopWriteTarget 注释）。
  const pending = new Map<number, ArrayBuffer>();
  let cursor = 0;
  let nextToWrite = 1;
  let written = 0;
  let flushing = false;
  let writeError: unknown = null;
  let transmuxer: StreamingTransmuxer | null = null;

  const writeOne = async (index: number, data: ArrayBuffer) => {
    let buf = data;
    if (aesKey && parsed.aesConf) {
      buf = await decryptSegment(data, aesKey, parsed.aesConf.iv, parsed.mediaSequence, index - 1);
    }
    if (format === 'MP4') {
      // 流式转封装：首个分片输出 init+moof/mdat，收尾 finish 时写 moov 并 close
      if (!transmuxer) {
        transmuxer = new StreamingTransmuxer(target, { durationSeconds: parsed.totalDuration });
      }
      await transmuxer.pushAndTransmux(new Uint8Array(buf));
    } else {
      await target.write(new Uint8Array(buf));
    }
  };

  /** 顺序写出：单驱（flushing 防重入），drain 连续段后即返回 */
  const flushWrites = async () => {
    if (flushing) return;
    flushing = true;
    try {
      while (pending.has(nextToWrite)) {
        if (signal.aborted) return;
        await pause.waitIfPaused();
        if (signal.aborted) return;
        const data = pending.get(nextToWrite)!;
        pending.delete(nextToWrite);
        await writeOne(nextToWrite, data);
        nextToWrite += 1;
        written += 1;
        report(written, total, 'downloading');
      }
    } catch (err) {
      writeError = err;
    } finally {
      flushing = false;
    }
  };

  const worker = async (): Promise<void> => {
    while (cursor < total) {
      if (signal.aborted || writeError) return;
      await pause.waitIfPaused();
      const index = ++cursor; // 1 基
      // 并发 worker 竞争游标：多个 worker 同时通过上面的 while 检查时，
      // cursor 可能被冲到 total 以上——多出的 worker 直接退出，
      // 否则会对不存在的分片反复重试最终拖垮整个任务
      if (index > total) return;
      if (signal.aborted || writeError) return;
      await pause.waitIfPaused();
      const cached = await cache.match(new Request(chunkKey(index)));
      if (cached) {
        // 已下载过（断点续传）：直接送入写出队列，不再耗流量
        pending.set(index, await cached.arrayBuffer());
        await flushWrites();
        continue;
      }
      const seg = parsed.segments[index - 1];
      let buffer: ArrayBuffer | undefined;
      for (let retry = 0; retry < MAX_SEGMENT_RETRIES; retry++) {
        if (signal.aborted || writeError) return;
        try {
          buffer = await fetchSegment(seg.url, signal);
          break;
        } catch {
          if (signal.aborted || writeError) return;
          await new Promise((r) => setTimeout(r, 1000 * (retry + 1)));
        }
      }
      if (!buffer) {
        throw new Error(`分片 ${index} 下载失败（已重试 ${MAX_SEGMENT_RETRIES} 次）`);
      }
      await cache.put(
        new Request(chunkKey(index)),
        new Response(buffer.slice(0), { headers: { 'Content-Type': 'video/mp2t' } })
      );
      pending.set(index, buffer);
      await flushWrites();
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (signal.aborted) return;
  if (writeError) throw writeError;
  // 兜底 drain：正常路径最后一个 worker 的 flush 已写完，双保险
  await flushWrites();
  if (signal.aborted) return;
  if (writeError) throw writeError;
  if (written !== total) {
    throw new Error(`写出不完整（${written}/${total} 分片），请重试`);
  }

  // —— 收尾：MP4 写 moov 并关闭；TS 直接关闭 ——
  if (format === 'MP4') {
    report(total, total, 'processing');
    await transmuxer!.finish();
  } else {
    await target.close();
  }
  report(total, total, 'done');
}
