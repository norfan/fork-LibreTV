/* eslint-disable @typescript-eslint/no-explicit-any -- mux.js 无完整类型定义 */
// @ts-expect-error - mux.js 没有完整的 TypeScript 类型定义
import muxjs from 'mux.js';

/**
 * MP4 转封装（基于 mux.js）。
 *
 * HLS 的 TS 分片对浏览器不可直接播放，下载产物要做 TS→fMP4 转封装：
 * mux.js 的 Transmuxer 每次 flush 产出一段 fMP4（首次含 initSegment），
 * 因此可以边下载边流式写入文件，不需要把整集聚合在内存里。
 */

/** mux.js 写 mvhd 时用的 movie timescale（90kHz） */
const MOVIE_TIMESCALE = 90_000;
/** ISO BMFF 的「时长未知」哨兵值 */
const UNKNOWN_DURATION = 0xffffffff;
/**
 * 判定「时间轴倒退」的容忍阈值（fronti，按 90kHz 折算 1 秒）。
 * 源站的 PTS 常有几十毫秒的抖动，若把微小回退也当断点处理，
 * 会把本该原样保留的分片强行对齐，反而制造出重复 DTS。
 * 真实的 `#EXT-X-DISCONTINUITY` 拼接是整段 PTS 基准不同，回退幅度以千秒计。
 */
const RETIME_TOLERANCE_TICKS = MOVIE_TIMESCALE;

function readU32(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function writeU32(buf: Uint8Array, off: number, value: number): void {
  buf[off] = (value >>> 24) & 0xff;
  buf[off + 1] = (value >>> 16) & 0xff;
  buf[off + 2] = (value >>> 8) & 0xff;
  buf[off + 3] = value & 0xff;
}

/** 读 64 位无符号（version 1 的 tfdt）；超过 2^53 的精度损失对时间戳可忽略 */
function readU64(buf: Uint8Array, off: number): number {
  return readU32(buf, off) * 0x1_0000_0000 + readU32(buf, off + 4);
}

/** 写 64 位无符号（version 1 头的 8 字节 duration） */
function writeU64(buf: Uint8Array, off: number, value: number): void {
  writeU32(buf, off, Math.floor(value / 0x1_0000_0000));
  writeU32(buf, off + 4, value >>> 0);
}

/** 换算成 ticks 并夹在 32 位可表示范围内（0xFFFFFFFF 是「未知」哨兵，不能用） */
function toTicks(seconds: number, timescale: number): number {
  return Math.min(Math.max(0, Math.round(seconds * timescale)), UNKNOWN_DURATION - 1);
}

function boxType(buf: Uint8Array, off: number): string {
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}

/** 遍历 [start, end) 内的同级 box；遇到 size===1（64 位 largesize）或越界即放弃，避免误改 */
function walkBoxes(
  buf: Uint8Array,
  start: number,
  end: number,
  visit: (type: string, payload: number, boxEnd: number) => void
): void {
  let off = start;
  while (off + 8 <= end) {
    const size = readU32(buf, off);
    if (size < 8 || off + size > end) return;
    visit(boxType(buf, off + 4), off + 8, off + size);
    off += size;
  }
}

/** 一个 moof 里某个 track 的时间轴信息 */
interface TrackFragment {
  trackId: number;
  /** baseMediaDecodeTime 在缓冲区里的偏移 */
  tfdtPtr: number;
  tfdtVersion: number;
  /** 原始 baseMediaDecodeTime（ticks） */
  dts: number;
  /** 本片段该 track 的总时长（ticks）；解析不出时为 0 */
  duration: number;
}

/**
 * 扫描一个 fMP4 片段（moof+mdat）里各 track 的 tfdt 与总时长。
 *
 * 为什么需要自己算时长：HLS 允许用 `#EXT-X-DISCONTINUITY` 把两段不同来源的
 * 内容拼在一个播放列表里（实测《指环王：力量之戒 第三季》第 1 集就是前 2214 片
 * 一批、末尾 4 片另一批）。两批的 PTS 基准毫无关系，直接沿用原始时间戳会让
 * 音视频 DTS 在拼接处倒退（197409600 → 128090），播放器 seek 到尾部失败、
 * 时间轴错乱。按「上一片结束 + 本片时长」重新推进即可完全避开。
 */
function scanTrackFragments(buf: Uint8Array): TrackFragment[] {
  const out: TrackFragment[] = [];
  walkBoxes(buf, 0, buf.length, (type, payload, boxEnd) => {
    if (type !== 'moof') return;
    walkBoxes(buf, payload, boxEnd, (trafType, trafPayload, trafEnd) => {
      if (trafType !== 'traf') return;
      let trackId = 0;
      let tfdtPtr = -1;
      let tfdtVersion = 0;
      let dts = 0;
      let duration = 0;
      /** tfhd 的默认采样时长，trun 未逐样本给出时用它兜底 */
      let defaultSampleDuration = 0;
      walkBoxes(buf, trafPayload, trafEnd, (leaf, p, e) => {
        if (leaf === 'tfhd') {
          const flags = (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
          trackId = readU32(buf, p + 4);
          let o = p + 8;
          if (flags & 0x01) o += 8; // base_data_offset
          if (flags & 0x02) o += 4; // sample_description_index
          if (flags & 0x08) {
            if (o + 4 <= e) defaultSampleDuration = readU32(buf, o);
            o += 4;
          }
          return;
        }
        if (leaf === 'tfdt') {
          tfdtVersion = buf[p];
          tfdtPtr = p + 4;
          dts = tfdtVersion === 1 ? readU64(buf, p + 4) : readU32(buf, p + 4);
          return;
        }
        if (leaf === 'trun') {
          const flags = (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
          const count = readU32(buf, p + 4);
          let o = p + 8;
          if (flags & 0x01) o += 4; // data_offset
          if (flags & 0x04) o += 4; // first_sample_flags
          const perSample =
            ((flags & 0x100) ? 4 : 0) +
            ((flags & 0x200) ? 4 : 0) +
            ((flags & 0x400) ? 4 : 0) +
            ((flags & 0x800) ? 4 : 0);
          if (flags & 0x100) {
            // 逐样本 duration：本片段时长 = 各样本之和
            for (let i = 0; i < count && o + 4 <= e; i++) {
              duration += readU32(buf, o);
              o += perSample;
            }
          } else {
            // 未逐样本给出：用 tfhd 的默认值 × 样本数
            duration += defaultSampleDuration * count;
          }
        }
      });
      if (tfdtPtr < 0) return;
      out.push({ trackId, tfdtPtr, tfdtVersion, dts, duration });
    });
  });
  return out;
}

/** 回写 baseMediaDecodeTime（与读入时保持同版本宽度） */
function writeBaseMediaDecodeTime(buf: Uint8Array, ptr: number, version: number, value: number): void {
  if (version === 1) writeU64(buf, ptr, value);
  else writeU32(buf, ptr, value >>> 0);
}

/**
 * 把 mux.js 初始化段里的「未知时长」哨兵值替换成真实时长。
 *
 * mux.js 的 `moov` 恒为 `mvhd(0xffffffff)`，`trak` 的 `tkhd`、`mdia` 里的 `mdhd` 同样；
 * 不改写的话播放器读到的时长是「哨兵值 / 该盒的 timescale」——
 * - `mvhd`（timescale 90000）：0xFFFFFFFF/90000 ≈ 47721.86s ≈ 13:15:21
 * - 视频 `mdhd`（timescale 90000）：同上 ≈ 13 小时
 * - 音频 `mdhd`（timescale 44100）：0xFFFFFFFF/44100 ≈ 97391.55s ≈ **27:03:11**
 *
 * 播放器不一定读 mvhd：有的按音频轨 mdhd 显示总时长，于是「20 分钟的片子显示 27 小时」。
 * 三个盒都要回填，且 **mdhd 必须用它自己的 timescale**（音频常见 44100，不能套 90000）。
 *
 * 只处理 version 0（mux.js 实际产物）；version 1 的 8 字节 duration 也一并改写。
 */
export function patchInitSegmentDuration(init: Uint8Array, seconds: number): Uint8Array {
  if (!Number.isFinite(seconds) || seconds <= 0) return init;
  const movieTicks = toTicks(seconds, MOVIE_TIMESCALE);
  const movieTicks64 = Math.round(seconds * MOVIE_TIMESCALE);
  // 复制一份：initSegment 由 mux.js 内部生成，直接改可能污染其复用缓冲
  const out = init.slice();
  walkBoxes(out, 0, out.length, (type, payload, boxEnd) => {
    if (type !== 'moov') return;
    walkBoxes(out, payload, boxEnd, (childType, childPayload, childEnd) => {
      if (childType === 'mvhd') {
        // payload: version(1) flags(3) creation(4) modification(4) timescale(4) duration(4|8)
        const v = out[childPayload];
        if (v === 0 && childPayload + 20 <= childEnd) {
          writeU32(out, childPayload + 16, movieTicks);
        } else if (v === 1 && childPayload + 32 <= childEnd) {
          writeU64(out, childPayload + 24, movieTicks64);
        }
        return;
      }
      if (childType !== 'trak') return;
      walkBoxes(out, childPayload, childEnd, (leafType, leafPayload, leafEnd) => {
        if (leafType === 'tkhd') {
          // tkhd 与 mvhd 同用影片时基（90kHz）
          // payload: version(1) flags(3) creation(4) modification(4) track_ID(4) reserved(4) duration(4|8)
          const v = out[leafPayload];
          if (v === 0 && leafPayload + 24 <= leafEnd) {
            writeU32(out, leafPayload + 20, movieTicks);
          } else if (v === 1 && leafPayload + 36 <= leafEnd) {
            writeU64(out, leafPayload + 28, movieTicks64);
          }
          return;
        }
        if (leafType !== 'mdia') return;
        // mdhd 指的是「本轨道」时长，timescale 因轨而异（音频 44100 / 视频 90000），
        // 必须读盒内自带的 timescale 再换算，否则音频轨会算出 27 小时
        walkBoxes(out, leafPayload, leafEnd, (mType, mPayload, mEnd) => {
          if (mType !== 'mdhd') return;
          const v = out[mPayload];
          if (v === 0 && mPayload + 20 <= mEnd) {
            const timescale = readU32(out, mPayload + 12) || MOVIE_TIMESCALE;
            writeU32(out, mPayload + 16, toTicks(seconds, timescale));
          } else if (v === 1 && mPayload + 32 <= mEnd) {
            const timescale = readU32(out, mPayload + 20) || MOVIE_TIMESCALE;
            writeU64(out, mPayload + 24, Math.round(seconds * timescale));
          }
        });
      });
    });
  });
  return out;
}

export interface StreamingTransmuxerOptions {
  /** 整集真实时长（秒）；用于回填 moov 时长，缺省则保留「未知时长」哨兵值 */
  durationSeconds?: number;
  /**
   * 断点续传：目标文件开头已经有 init 段（moov），本次只追加 moof/mdat。
   * 置 true 时丢弃 mux.js 首包里的 initSegment，否则文件中间会再插一份 moov。
   */
  skipInit?: boolean;
  /**
   * 续传起点在整集中的时间（秒），即目标文件已写入内容的时长。
   * 用于把续传首片的时间轴对齐到文件末尾——源站可能用 `#EXT-X-DISCONTINUITY`
   * 拼接不同批次的内容，原始 PTS 与前面的部分毫无关系，不重排就会导致
   * 播放器时间轴倒退。
   */
  startSeconds?: number;
}

export class StreamingTransmuxer {
  private transmuxer: any;
  private writer?: { write(data: Uint8Array): Promise<void>; close?(): Promise<void>; abort?(): Promise<void> };
  private initWritten = false;
  private segmentCount = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private writeError: Error | undefined;
  private durationSeconds: number | undefined;
  private startSeconds: number | undefined;
  /**
   * 每个 track 的时间轴修正量（ticks）。默认 0——**正常源不改一个字节**，
   * 只有检测到 baseMediaDecodeTime 倒退（`#EXT-X-DISCONTINUITY` 拼接了另一批
   * 不同 PTS 基准的内容）时才把该 track 整体后移，使其接上前一片。
   */
  private offset = new Map<number, number>();
  /** 各 track 上一片结束时的 ticks（= 起点 + 本片时长） */
  private trackEnd = new Map<number, number>();
  /** 各 track 最近一次测得的片段时长（ticks），时长解析失败时兜底 */
  private lastDuration = new Map<number, number>();
  /** 当前 push 的分片时长（秒），仅用于续传首片反推 track timescale */
  private pendingSegmentSeconds = 0;
  /** 当前分片是否紧跟一个 DISCONTINUITY：是则强制接在上一片末尾 */
  private pendingDiscontinuity = false;

  constructor(
    writer?: { write(data: Uint8Array): Promise<void> },
    options?: StreamingTransmuxerOptions
  ) {
    this.writer = writer;
    this.durationSeconds = options?.durationSeconds;
    this.startSeconds = options?.startSeconds;
    // 续传时文件头已有 init 段，后续只追加媒体片段
    this.initWritten = options?.skipInit === true;
    this.transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
    this.transmuxer.on('data', (segment: any) => {
      const media = new Uint8Array(segment.data);
      this.retimeFragment(media);
      const data: Uint8Array = this.initWritten
        ? media
        : concat(
            this.durationSeconds
              ? patchInitSegmentDuration(new Uint8Array(segment.initSegment), this.durationSeconds)
              : new Uint8Array(segment.initSegment),
            media
          );
      this.initWritten = true;
      this.segmentCount += 1;
      // 写入串行化：写失败暂存，下一次 pushAndTransmux 时抛出
      this.writeChain = this.writeChain.then(() => this.writer?.write(data));
      this.writeChain.catch((err) => {
        this.writeError = err instanceof Error ? err : new Error(String(err));
      });
    });
  }

  /**
   * 修正一个 fMP4 片段的时间轴（必要时原地改写 tfdt）。
   *
   * 策略是「默认不动，只救倒退」：
   * - 正常源的 PTS 连续，`offset` 恒为 0，输出与 mux.js 原始产物完全一致，
   *   不会引入任何新的时间戳偏差；
   * - 遇到 `#EXT-X-DISCONTINUITY`（源把两批不同来源的内容拼在一个列表里，
   *   实测 PTS 从 197409600 直接跌回 128090）时，把该 track 后续所有分片
   *   整体后移，让它们接在上一片结束处——否则音视频 DTS 倒退，
   *   播放器 seek 到尾部失败、时间轴错乱；
   * - 续传首片没有「上一片」可参照，用目标文件已写时长 × 该 track 的 timescale
   *   （由「本片 ticks 时长 / 本片 EXTINF 秒数」反推，误差 < 0.1%）落位。
   */
  private retimeFragment(media: Uint8Array): void {
    const frags = scanTrackFragments(media);
    if (!frags.length) return;
    const segSeconds = this.pendingSegmentSeconds;
    for (const f of frags) {
      const off = this.offset.get(f.trackId) ?? 0;
      const prevEnd = this.trackEnd.get(f.trackId);
      let target = f.dts + off;
      // 该 track 的 timescale：本片 ticks 时长 / 本片 EXTINF 秒数
      // （视频恒 90000；音频 44100/48000，与 mux.js 的 mdhd 一致）
      const timescale =
        f.duration > 0 && segSeconds > 0 ? f.duration / segSeconds : RETIME_TOLERANCE_TICKS;

      // 续传首片：把时间轴对齐到文件已有内容的末尾
      if (prevEnd === undefined && this.startSeconds && segSeconds > 0 && f.duration > 0) {
        target = Math.round(this.startSeconds * timescale);
        this.offset.set(f.trackId, target - f.dts);
      } else if (
        prevEnd !== undefined &&
        // 显式断点：源声明的分段边界，或广告段被剔除后留下的边界——
        // 此时原始 PTS 可能比累计时间轴「超前」（广告时长被挖掉）也可能「倒退」
        // （另一批内容的 PTS 基准），两种都要拉回到上一片末尾，
        // 否则前者留下十几秒黑屏、后者让音视频 DTS 倒退。
        (this.pendingDiscontinuity || target < prevEnd - timescale)
      ) {
        this.offset.set(f.trackId, off + (prevEnd - target));
        target = prevEnd;
      }

      if (target !== f.dts) writeBaseMediaDecodeTime(media, f.tfdtPtr, f.tfdtVersion, target);
      const dur = f.duration > 0 ? f.duration : (this.lastDuration.get(f.trackId) ?? 0);
      if (f.duration > 0) this.lastDuration.set(f.trackId, f.duration);
      this.trackEnd.set(f.trackId, target + dur);
    }
  }

  setWriter(writer: { write(data: Uint8Array): Promise<void>; close?(): Promise<void>; abort?(): Promise<void> }): void {
    this.writer = writer;
  }

  getSegmentCount(): number {
    return this.segmentCount;
  }

  /**
   * push 一个 TS 分片并立刻 flush 出 fMP4 片段。
   * @param segmentSeconds 该分片的 EXTINF 时长（秒）
   * @param discontinuity 该分片紧跟 `#EXT-X-DISCONTINUITY`（分段边界）
   */
  async pushAndTransmux(tsData: Uint8Array, segmentSeconds = 0, discontinuity = false): Promise<void> {
    this.pendingSegmentSeconds = segmentSeconds;
    this.pendingDiscontinuity = discontinuity;
    this.transmuxer.push(tsData);
    this.transmuxer.flush();
    await this.writeChain;
    if (this.writeError) {
      const err = this.writeError;
      this.writeError = undefined;
      throw err;
    }
  }

  /** 收尾：最后一次 flush 并关闭写入流 */
  async finish(): Promise<void> {
    this.transmuxer.flush();
    await this.writeChain;
    await this.writer?.close?.();
  }

  async abort(): Promise<void> {
    try {
      await this.writer?.abort?.();
    } catch { /* 忽略 */ }
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 批量转封装：push 全部分片后一次 flush，聚合为 MP4 Blob（内存型，适合小体量） */
export function transmuxTSToMP4(tsSegments: Uint8Array[], duration?: number): Blob {
  const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
  const chunks: Uint8Array[] = [];
  let initWritten = false;
  transmuxer.on('data', (segment: any) => {
    if (!initWritten) {
      const init = new Uint8Array(segment.initSegment);
      chunks.push(duration ? patchInitSegmentDuration(init, duration) : init);
      initWritten = true;
    }
    chunks.push(new Uint8Array(segment.data));
  });
  for (const ts of tsSegments) transmuxer.push(ts);
  transmuxer.flush();
  return new Blob(chunks.map((c) => c.buffer as ArrayBuffer), { type: 'video/mp4' });
}
