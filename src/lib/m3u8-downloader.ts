import { parseM3u8Playlist, type ParsedPlaylist } from './m3u8-parse';
import { StreamingTransmuxer } from './mp4-transmuxer';
import { IS_NATIVE_APP, proxyUrl } from './native-env';
import { combineAbortSignals, createTimeoutSignal } from './fetch-utils';

/**
 * 整集离线下载：
 * - 分片并发下载（默认 8），单片按「停滞超时」判定卡死、最多 6 次指数退避重试，
 *   已下载分片写入 Cache Storage（`libretv-dl-v1` 桶）实现网络层断点——
 *   中断后续传不再耗流量；
 * - **边下边写**：分片到达即按序写入保存目标（连续段 drain），磁盘文件随下载
 *   实时增长——避免「全部分片下完才开始写盘，中途查看文件永远是 0kb」；
 * - **文件层断点**：每写完一片回调 `onCheckpoint(index, bytes)`，调用方持久化后，
 *   下次可从该字节偏移接着追加（手机/桌面原生直写支持），不再整集重写；
 * - AES-128 解密用 WebCrypto AES-CBC（HLS 标准），不引入 CryptoJS；
 * - 输出：TS 直接顺序拼接；MP4 经 mux.js 流式转封装（边下边转边写，不聚整集）；
 * - 保存目标（FS Access / 内存）由调用方在用户手势内选好传入，本模块只管写。
 *
 * 两层断点的差异：网络层（Cache Storage）任何环境都有效；文件层需要目标能把
 * 「已有字节 + 追加写」对上，浏览器 FS Access / 内存 Blob 活不过刷新，
 * 因此只在原生直写桥（手机 Capacitor / 桌面 Electron）上真正续写。
 */

const DL_CACHE_NAME = 'libretv-dl-v1';
/**
 * 单片超时策略（关键）：
 * 分片常有 500KB~2MB，慢速网络下单片刻下来要 20s+。用「整体耗时」当超时会让
 * 正常但慢的分片被误杀——一旦连续几次误杀，679 片的整集几乎必然失败（
 * 0.99^679 ≈ 0.1%，一片失败就整单作废）。因此改为「停滞超时」：
 * 只要还在持续收到字节就继续等，只有连续 STALL 毫秒没有任何新数据才算卡死。
 */
const SEGMENT_STALL_MS = 20_000;
/** 单片兜底上限，防止上游一小口一小口地喂数据把任务拖死 */
const SEGMENT_HARD_LIMIT_MS = 240_000;
/** 单片最大尝试次数（指数退避），失败后才判整单失败 */
const MAX_SEGMENT_RETRIES = 6;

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

/**
 * 抓一个分片：**停滞超时**（连续 SEGMENT_STALL_MS 收不到字节才放弃），
 * 不是整体超时。慢速但仍在传输的分片会一直读下去，避免正常分片被误判失败。
 *
 * 注意不能用 `AbortSignal.timeout`：它在慢速网络下会砍掉正在传输的分片，
 * 而分片失败一次就浪费 600KB，反复重试还会把本地代理的同主机连接占满。
 */
async function fetchSegment(rawUrl: string, signal: AbortSignal): Promise<ArrayBuffer> {
  // 原生壳：分片经本地透传代理（m3u8 由代理重写后 url 已是本地地址，此处幂等）
  const url = IS_NATIVE_APP ? proxyUrl(rawUrl) : rawUrl;
  const controller = new AbortController();
  const abortByOuter = () => controller.abort(signal.reason);
  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener('abort', abortByOuter, { once: true });

  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      try {
        controller.abort(new DOMException('Stalled', 'TimeoutError'));
      } catch {
        controller.abort();
      }
    }, SEGMENT_STALL_MS);
  };
  const hardTimer = setTimeout(() => {
    try {
      controller.abort(new DOMException('Timeout', 'TimeoutError'));
    } catch {
      controller.abort();
    }
  }, SEGMENT_HARD_LIMIT_MS);

  armStall();
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: '*/*' } });
    if (!res.ok) throw new Error(`分片 HTTP ${res.status}`);
    // 边读边续命：有 body 流时逐块读取；旧 WebView 没有 res.body 时退回 arrayBuffer
    const body = res.body;
    if (!body || typeof body.getReader !== 'function') {
      const buf = await res.arrayBuffer();
      armStall();
      return buf;
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        chunks.push(value);
        size += value.byteLength;
        armStall();
      }
    }
    if (chunks.length === 1) return chunks[0].buffer as ArrayBuffer;
    const out = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out.buffer;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    clearTimeout(hardTimer);
    signal.removeEventListener('abort', abortByOuter);
  }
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

/** MPEG-TS 固定包长；同步字节 0x47 出现在每个包的第 0 字节 */
const TS_PACKET_SIZE = 188;

/**
 * 判断一段分片数据是否本来就是**未加密的明文 TS**。
 *
 * 为什么需要：部分源站的 m3u8 是把两次上传的目录拼起来的（实测《指环王：力量之戒
 * 第三季》第 1 集 = 前 2214 片在 /20261111/…，最后 4 片在 /20261119/…），后一批
 * 忘了加密，但 `#EXT-X-KEY` 只在播放列表开头声明过一次，于是所有分片都按加密处理。
 * 不识别就会在尾部几片抛 `OperationError`（AES-CBC padding 校验失败），
 * 整集下载永远卡在同一个断点——「到最后就失败、续传也一直失败」。
 *
 * 判据（两者同时成立，误判概率约 1e-12）：
 * 1. 长度是 188 的整数倍（整 TS 包）；**合法 AES-CBC 密文必然是 16 的整数倍**，
 *    而 188 的倍数里只有 1/4 同时是 16 的倍数，实测那 4 片里就有 %16=4 的；
 * 2. 连续 4 个包的首字节都是 0x47（随机密文命中概率 (1/256)^4）。
 */
export function looksLikePlainTs(data: ArrayBuffer): boolean {
  const n = data.byteLength;
  if (n < TS_PACKET_SIZE * 4) return false;
  if (n % TS_PACKET_SIZE !== 0) return false;
  const b = new Uint8Array(data, 0, TS_PACKET_SIZE * 4);
  return (
    b[0] === 0x47 &&
    b[TS_PACKET_SIZE] === 0x47 &&
    b[TS_PACKET_SIZE * 2] === 0x47 &&
    b[TS_PACKET_SIZE * 3] === 0x47
  );
}

export async function decryptSegment(
  data: ArrayBuffer,
  key: BufferSource,
  ivHex: string | undefined,
  mediaSequence: number,
  segmentIndexZeroBased: number
): Promise<ArrayBuffer> {
  // 源站混入的未加密分片：原样透传，否则整集会卡在尾部永远失败
  if (looksLikePlainTs(data)) return data;
  const iv = ivHex ? hexToBytes(ivHex) : ivForSegment(mediaSequence, segmentIndexZeroBased);
  const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['decrypt']);
  try {
    return await crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv as BufferSource }, cryptoKey, data);
  } catch (err) {
    // 兜底：长度不是 188 倍数等变体（如 192/204 包）也可能漏加密，
    // 解不开就按明文用，总比整集作废强
    if (looksLikePlainTs(data)) return data;
    throw err;
  }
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
  /**
   * 断点续传起点：下一片要写的分片序号（1 基）。仅在目标文件确实按续传方式
   * 打开（target.position > 0）时才生效，否则自动退回从头写。
   */
  resumeIndex?: number;
  /** 续传起点处文件已有字节数；0 表示从头开始 */
  resumeBytes?: number;
  /**
   * 每写完一片回调一次（调用方负责节流后持久化）。
   * 有了它，App 被系统杀掉/闪退后仍能从断点续写，而不是整集重来。
   */
  onCheckpoint?: (c: { index: number; bytes: number }) => void;
}

/**
 * 执行一次整集下载。调用方（DownloadManager）负责：
 * 在用户手势内 pickSaveTarget、构造 AbortSignal/PauseResumeController、
 * 更新 Dexie 任务状态；本函数只负责解析 → 并发下载 → 顺序写出。
 */
/**
 * 执行一次整集下载（带收尾清理）：
 * - 用户取消：调用 target.abort() 关闭句柄并删除已写出的部分文件；
 * - 意外失败：**可续传的目标（手机/桌面直写）保留已写内容**，下次点「继续」
 *   从断点追加，不再从头重下重写；不可续传的目标（浏览器内存/FS Access）仍清理残file。
 */
export async function runDownloadJob(opts: DownloadJobOptions): Promise<void> {
  try {
    await runDownloadJobInner(opts);
    if (opts.signal.aborted) {
      try { await opts.target.abort(); } catch { /* 忽略 */ }
    }
  } catch (err) {
    try {
      if (opts.signal.aborted || !opts.target.resumable) await opts.target.abort();
      else await opts.target.close();
    } catch { /* 忽略 */ }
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

  // —— 解析（统一入口含重试与代理策略） ——
  const parsed = await parseDownloadPlaylist(url);
  if (parsed.byterange) throw new Error('该集使用 BYTERANGE 分片，暂不支持下载');

  const total = parsed.segments.length;

  // —— 续传起点 ——
  // target.position 由保存目标在打开时给出：0 表示文件被截断重写（首次下载、
  // 或断点与实际文件大小对不上），文件层续传只能从第 1 片开始。
  const resumeBytes = target.position && target.position > 0 ? target.position : 0;
  // 允许 total+1：断点正好落在「最后一片已写完」时不要再重写最后一片
  const requestedStart = Math.max(1, Math.min(opts.resumeIndex ?? 1, total + 1));
  const startIndex = resumeBytes > 0 ? requestedStart : 1;
  if (startIndex > 1) {
    // 断点之前的缓存分片已落进文件，清掉释放空间（失败也无所谓）
    void (async () => {
      try {
        const c = await caches.open(DL_CACHE_NAME);
        for (let i = 1; i < startIndex; i++) await c.delete(new Request(dlChunkKey(taskId, i)));
      } catch { /* 忽略 */ }
    })();
  }

  report(startIndex - 1, total, 'downloading', startIndex > 1 ? `从第 ${startIndex} 片继续` : undefined);


  // —— AES key 预取 ——
  // 原生壳必须经本地代理拉 key：key 是上游绝对地址，WebView 直连会被 CORS 拦
  // （与分片同理），否则加密源一律报「解密密钥加载失败」。
  // 逐片读取加密配置：源可能中途用 METHOD=NONE 切回明文，也可能换 key，
  // 只取「第一个/最后一个 KEY」都会让部分分片按错误的密钥解密。
  const aesKeys = new Map<string, ArrayBuffer>();
  const keyUris = new Set<string>();
  for (const s of parsed.segments) if (s.aesConf) keyUris.add(s.aesConf.uri);
  for (const uri of keyUris) {
    const keyUrl = IS_NATIVE_APP ? proxyUrl(uri) : uri;
    const res = await fetch(keyUrl, {
      signal: combineAbortSignals([createTimeoutSignal(30_000), signal]),
    });
    if (!res.ok) throw new Error(`解密密钥加载失败：HTTP ${res.status}`);
    aesKeys.set(uri, await res.arrayBuffer());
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
  let cursor = startIndex - 1;
  let nextToWrite = startIndex;
  let written = startIndex - 1;
  let flushing = false;
  let writeError: unknown = null;
  // 放在对象里而不是普通 let：写入发生在闭包内，TS 会把外部读取点
  // 收窄成 null（报 'never'），用可变容器规避
  const mx: { t: StreamingTransmuxer | null } = { t: null };
  /** 已落到目标文件的字节数（续传时从断点值起算，供持久化断点用） */
  let bytesWritten = resumeBytes;

  /**
   * 计数包装：转封装/TS 直写都是往 target 里塞数据，这里统一累加字节数，
   * 让断点（分片序号 + 文件字节数）始终自洽——续传时用字节数把文件截到最后
   * 一个完整分片的边界，避免半片残留导致文件错位。
   */
  const sink = {
    write: async (data: Uint8Array) => {
      await target.write(data);
      bytesWritten += data.byteLength;
    },
    close: async () => target.close(),
  };

  const checkpoint = () => {
    // 全部写完就不再上报：断点只对「未完成」有意义，完成时由调用方清零，
    // 迟到的断点写会把刚清零的字段又写回去
    if (nextToWrite > total) return;
    try {
      opts.onCheckpoint?.({ index: nextToWrite, bytes: bytesWritten });
    } catch { /* 断点持久化失败不影响下载本身 */ }
  };

  const writeOne = async (index: number, data: ArrayBuffer) => {
    const seg = parsed.segments[index - 1];
    let buf = data;
    // 逐片判断是否加密：METHOD=NONE 之后的分片直接透传，不能套前面的密钥
    if (seg?.aesConf) {
      const key = aesKeys.get(seg.aesConf.uri);
      if (key) {
        buf = await decryptSegment(data, key, seg.aesConf.iv, parsed.mediaSequence, index - 1);
      }
    }
    if (format === 'MP4') {
      // 流式转封装：首个分片输出 init+moof/mdat；续传时文件头已有 init，只追加媒体片段
      if (!mx.t) {
        mx.t = new StreamingTransmuxer(sink, {
          durationSeconds: parsed.totalDuration,
          skipInit: startIndex > 1,
          // 续传：把首片时间轴对齐到已写内容的末尾（源可能用 DISCONTINUITY 拼接两批内容）
          startSeconds: startIndex > 1 ? (parsed.segments[startIndex - 1]?.startTime ?? 0) : undefined,
        });
      }
      await mx.t.pushAndTransmux(new Uint8Array(buf), seg?.duration ?? 0, seg?.discontinuity ?? false);
    } else {
      await sink.write(new Uint8Array(buf));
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
        checkpoint();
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
      let lastError: unknown;
      for (let retry = 0; retry < MAX_SEGMENT_RETRIES; retry++) {
        if (signal.aborted || writeError) return;
        try {
          buffer = await fetchSegment(seg.url, signal);
          break;
        } catch (err) {
          lastError = err;
          if (signal.aborted || writeError) return;
          // 指数退避 + 抖动：上游限流/节点切换时给足恢复时间，
          // 同时避免多个 worker 同一时刻齐刷刷重试把上游再打挂
          const wait = Math.min(1000 * 2 ** retry, 15_000) + Math.random() * 600;
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      if (!buffer) {
        const detail = lastError instanceof Error ? `：${lastError.message}` : '';
        throw new Error(
          `分片 ${index}/${total} 连续 ${MAX_SEGMENT_RETRIES} 次下载失败${detail}。` +
            `已下载的 ${written} 片和文件都保留着，点「继续」会从第 ${nextToWrite} 片接着下，不用重来。`
        );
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
    throw new Error(`写出不完整（${written}/${total} 分片），可点「继续」从第 ${nextToWrite} 片接着下`);
  }

  // —— 收尾：MP4 需 flush 尾部并关闭；TS 直接关闭 ——
  // 续传场景下若最后一个分片正好是断点（transmuxer 从未创建过），没有可 flush 的内容
  if (format === 'MP4' && mx.t) {
    report(total, total, 'processing');
    await mx.t.finish();
  } else {
    await target.close();
  }
  checkpoint();
  report(total, total, 'done');
}

/**
 * 按文件真实字节位置反查续传分片序号。
 *
 * 背景：JS 侧 bytesWritten 累加与底层落盘存在竞态，进程被强杀时最后一次 checkpoint
 * 记下的 resumeBytes 可能「超前」于真实落盘字节（实测超前约 10MB / 20 片）。
 * 若此时直接沿用 db 的 resumeIndex，续传会跳过这 20 片，产出缺段的坏文件。
 * openFile 会返回文件真实 position，用落库的分片边界样本二分即可精确定位。
 *
 * @param realPosition 文件真实已写字节数（openFile 返回的 position）
 * @param samples      落库的分片边界样本 [{ index, bytes }]，按 index 升序
 * @param fallbackIndex 无样本可用时的旧 resumeIndex（兜底）
 * @param recordedBytes 旧 resumeBytes，仅用于无样本时按平均片长估算回退
 * @returns 真正应该从哪一片（1 基）续写
 */
export function resolveResumeIndex(
  realPosition: number,
  samples: { index: number; bytes: number }[] | undefined,
  fallbackIndex: number,
  recordedBytes: number,
  totalSegments: number
): number {
  if (realPosition <= 0) return 1;
  const usable = (samples ?? []).filter((s) => s.bytes <= realPosition && s.index <= totalSegments + 1);
  if (usable.length) return usable[usable.length - 1].index;
  // 无样本（旧版本断点 / 首次写就中断）：仅当记录值明显超前才按平均片长估算回退
  if (recordedBytes > realPosition && totalSegments > 0) {
    const perSeg = recordedBytes / Math.max(1, fallbackIndex - 1);
    return Math.max(1, fallbackIndex - Math.ceil((recordedBytes - realPosition) / Math.max(1, perSeg)));
  }
  return fallbackIndex;
}

/**
 * 下载用的播放列表解析入口（带 2 次重试）。
 *
 * fetchProxy：m3u8 / 分片 / key 都经本站代理拉取——浏览器同源规避 CORS，
 * 原生壳走 127.0.0.1:8964，播放侧 hls.js 同理，播放能看的源下载才可能成功。
 * 抽成公共函数是为了让「续传前检查源列表是否变化」与真正下载用完全相同的解析口径，
 * 否则两次解析的广告过滤结果不同会误判为列表变化。
 */
export async function parseDownloadPlaylist(url: string): Promise<ParsedPlaylist> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await parseM3u8Playlist(url, 0, undefined, { stripLeadAd: true, fetchProxy: true });
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`播放列表解析失败：${lastErr instanceof Error ? lastErr.message : '未知错误'}`);
}

/**
 * 播放列表指纹：片数 + 首/末分片地址 + 总时长（毫秒）。
 *
 * 背景：同一 VOD 源会在不同时间重新生成 m3u8（实测同一集先解析 2206 片，
 * 几小时后变成 2214 片）。续传若沿用旧的分片序号，新列表里那个序号可能已经
 * 是另一段内容，拼出来的 MP4 时间轴错位、播放器打不开。续传前比对指纹，
 * 不一致就从头下载，宁可多花流量也不能产出坏文件。
 */
export function computePlaylistFingerprint(parsed: ParsedPlaylist): string {
  const first = parsed.segments[0];
  const last = parsed.segments[parsed.segments.length - 1];
  return [
    parsed.segments.length,
    first?.url ?? '',
    last?.url ?? '',
    Math.round(parsed.totalDuration * 1000),
  ].join('|');
}

/** 拉取当前播放列表指纹；网络失败返回 undefined，由调用方保守跳过校验 */
export async function fetchPlaylistFingerprint(url: string): Promise<string | undefined> {
  try {
    return computePlaylistFingerprint(await parseDownloadPlaylist(url));
  } catch {
    return undefined;
  }
}
