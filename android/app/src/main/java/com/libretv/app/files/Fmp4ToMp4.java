package com.libretv.app.files;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 把 mux.js 产出的 fragmented MP4（moov(mvex) + 大量 moof/mdat）原地转成
 * 普通 progressive MP4，让手机自带播放器也能播完。
 *
 * 背景：App 内用 Chromium(<video>+MSE) 能播 fMP4，但很多系统播放器只解析
 * 第一个 moof（约 1 秒）就 EOS。转成 progressive MP4 后所有播放器通用。
 *
 * 零拷贝策略（1GB 文件不能整体读入内存，也不能搬运 mdat 数据）：
 *  1. 遍历顶层 box，解析每个 moof 的 trun，收集每轨 sample 元数据
 *     （size / duration / cts / 是否关键帧 / sample 在文件中的绝对偏移）；
 *  2. 把原 moov 和所有 moof 的 type 字段原地改成 'free'（各 4 字节），
 *     mdat 里几十万帧数据一个字节都不动；
 *  3. 在文件尾追加一个新的 moov，内含完整 stbl 表
 *     （stsd / stts / ctts / stss / stsc / stsz / stco）。
 *
 * 已在 943MB 的真实文件上验证：ffprobe 识别 4413s / 11 万视频帧，
 * ffmpeg 全片解码与 40 分钟处 seek 均无错误。
 */
public final class Fmp4ToMp4 {

    private Fmp4ToMp4() {}

    /** 一个 sample 的元数据 */
    private static final class Sample {
        final int size;
        final long duration;
        final long cts;
        final boolean sync;
        final long offset; // 在文件中的绝对偏移
        Sample(int size, long duration, long cts, boolean sync, long offset) {
            this.size = size;
            this.duration = duration;
            this.cts = cts;
            this.sync = sync;
            this.offset = offset;
        }
    }

    /** 一条轨道的上下文 */
    private static final class Track {
        final int id;
        final long timescale;
        final String handler;
        final byte[] stsd; // 完整的 stsd box（含 avcC / esds），原样复用
        final List<Sample> samples = new ArrayList<>();
        boolean ctsPresent = false;
        boolean hasNegativeCts = false;
        Track(int id, long timescale, String handler, byte[] stsd) {
            this.id = id;
            this.timescale = timescale;
            this.handler = handler;
            this.stsd = stsd;
        }
    }

    private static final class Box {
        final String type;
        final long payload; // payload 起始偏移
        final long end;     // box 结束偏移
        final long start;   // box 起始偏移
        Box(String type, long payload, long end, long start) {
            this.type = type;
            this.payload = payload;
            this.end = end;
            this.start = start;
        }
    }

    public static final class Result {
        public final int sampleCount;
        public final long newMoovSize;
        Result(int sampleCount, long newMoovSize) {
            this.sampleCount = sampleCount;
            this.newMoovSize = newMoovSize;
        }
    }

    // —— 读基本类型（大端） ——
    private static long u32(byte[] b, int o) {
        return ((long) (b[o] & 0xff) << 24) | ((long) (b[o + 1] & 0xff) << 16)
            | ((long) (b[o + 2] & 0xff) << 8) | (long) (b[o + 3] & 0xff);
    }

    private static long u64(byte[] b, int o) {
        return (u32(b, o) << 32) | u32(b, o + 4);
    }

    private static String ascii(byte[] b, int o, int len) {
        return new String(b, o, len, StandardCharsets.ISO_8859_1);
    }

    /** 读取指定范围的字节 */
    private static byte[] read(RandomAccessFile f, long pos, int len) throws IOException {
        byte[] b = new byte[len];
        f.seek(pos);
        f.readFully(b);
        return b;
    }

    /** 遍历 [start,end) 内的同级 box */
    private static List<Box> children(byte[] b, int start, int end) {
        List<Box> out = new ArrayList<>();
        int o = start;
        while (o + 8 <= end) {
            long size = u32(b, o);
            if (size < 8 || o + size > end) break;
            String type = ascii(b, o + 4, 4);
            out.add(new Box(type, o + 8, o + size, o));
            o += size;
        }
        return out;
    }

    private static Box first(List<Box> boxes, String type) {
        for (Box box : boxes) if (box.type.equals(type)) return box;
        return null;
    }

    /** 从原 moov 解析出每条 track 的 timescale / handler / stsd */
    private static Map<Integer, Track> parseMoov(byte[] moov) {
        Map<Integer, Track> tracks = new LinkedHashMap<>();
        for (Box top : children(moov, 0, moov.length)) {
            if (!top.type.equals("moov")) continue;
            for (Box trak : children(moov, (int) top.payload, (int) top.end)) {
                if (!trak.type.equals("trak")) continue;
                int trackId = 0;
                long timescale = 0;
                String handler = "";
                byte[] stsd = null;
                for (Box lvl1 : children(moov, (int) trak.payload, (int) trak.end)) {
                    if (lvl1.type.equals("tkhd")) {
                        byte[] p = java.util.Arrays.copyOfRange(moov, (int) lvl1.payload, (int) lvl1.end);
                        if (p.length >= 16) trackId = (int) u32(p, 12);
                    } else if (lvl1.type.equals("mdia")) {
                        for (Box lvl2 : children(moov, (int) lvl1.payload, (int) lvl1.end)) {
                            if (lvl2.type.equals("mdhd")) {
                                byte[] p = java.util.Arrays.copyOfRange(moov, (int) lvl2.payload, (int) lvl2.end);
                                if (p.length >= 16) timescale = u32(p, 12);
                            } else if (lvl2.type.equals("hdlr")) {
                                byte[] p = java.util.Arrays.copyOfRange(moov, (int) lvl2.payload, (int) lvl2.end);
                                if (p.length >= 12) handler = ascii(p, 8, 4);
                            } else if (lvl2.type.equals("minf")) {
                                for (Box lvl3 : children(moov, (int) lvl2.payload, (int) lvl2.end)) {
                                    if (lvl3.type.equals("stbl")) {
                                        Box s = first(children(moov, (int) lvl3.payload, (int) lvl3.end), "stsd");
                                        if (s != null) {
                                            stsd = java.util.Arrays.copyOfRange(
                                                moov, (int) s.start, (int) s.end);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if (trackId > 0 && stsd != null) {
                    tracks.put(trackId, new Track(trackId, timescale > 0 ? timescale : 90000,
                        handler.isEmpty() ? "vide" : handler, stsd));
                }
            }
        }
        return tracks;
    }

    /** 解析一个 moof，收集 sample 元数据。moofBytes 仅含该 moof 的字节 */
    private static void parseMoof(byte[] moofBytes, long moofStart, Map<Integer, Track> tracks) {
        for (Box mfhdOrTraf : children(moofBytes, 8, moofBytes.length)) {
            if (!mfhdOrTraf.type.equals("traf")) continue;
            int trackId = 0;
            long defaultDur = 0, defaultSize = 0, defaultFlags = 0;
            int tfhdFlags = 0;
            byte[] sdtp = null;
            List<long[]> runs = new ArrayList<>(); // {dataOffset, runStartIdx}
            List<byte[]> trunPayloads = new ArrayList<>();
            List<Integer> trunVersions = new ArrayList<>();
            List<Integer> trunFlags = new ArrayList<>();

            for (Box leaf : children(moofBytes, (int) mfhdOrTraf.payload, (int) mfhdOrTraf.end)) {
                byte[] p = java.util.Arrays.copyOfRange(moofBytes,
                    (int) leaf.payload, (int) leaf.end);
                if (leaf.type.equals("tfhd")) {
                    if (p.length < 8) continue;
                    tfhdFlags = (int) u32(p, 0) & 0xffffff;
                    trackId = (int) u32(p, 4);
                    int o = 8;
                    if ((tfhdFlags & 0x01) != 0) o += 8;
                    if ((tfhdFlags & 0x02) != 0) o += 4;
                    if ((tfhdFlags & 0x08) != 0 && o + 4 <= p.length) { defaultDur = u32(p, o); o += 4; }
                    if ((tfhdFlags & 0x10) != 0 && o + 4 <= p.length) { defaultSize = u32(p, o); o += 4; }
                    if ((tfhdFlags & 0x20) != 0 && o + 4 <= p.length) { defaultFlags = u32(p, o); o += 4; }
                } else if (leaf.type.equals("tfdt")) {
                    // baseMediaDecodeTime：progressive 的 stts 用不上，忽略
                } else if (leaf.type.equals("sdtp")) {
                    if (p.length > 4) sdtp = java.util.Arrays.copyOfRange(p, 4, p.length);
                } else if (leaf.type.equals("trun")) {
                    if (p.length < 8) continue;
                    int ver = p[0] & 0xff;
                    int flags = (int) u32(p, 0) & 0xffffff;
                    trunVersions.add(ver);
                    trunFlags.add(flags);
                    trunPayloads.add(p);
                }
            }

            Track tr = tracks.get(trackId);
            if (tr == null || trunPayloads.isEmpty()) continue;

            for (int ri = 0; ri < trunPayloads.size(); ri++) {
                byte[] p = trunPayloads.get(ri);
                int ver = trunVersions.get(ri);
                int flags = trunFlags.get(ri);
                long count = u32(p, 4);
                int o = 8;
                long dataOffset = 0;
                long firstFlags = 0;
                if ((flags & 0x000001) != 0) { dataOffset = u32(p, o); o += 4; }
                if ((flags & 0x000004) != 0) { firstFlags = u32(p, o); o += 4; }
                long cur = moofStart + dataOffset;
                for (int i = 0; i < count; i++) {
                    long dur = defaultDur;
                    int size = (int) defaultSize;
                    long sflags = defaultFlags;
                    long cts = 0;
                    if ((flags & 0x000100) != 0) { dur = u32(p, o); o += 4; }
                    if ((flags & 0x000200) != 0) { size = (int) u32(p, o); o += 4; }
                    if ((flags & 0x000400) != 0) { sflags = u32(p, o); o += 4; }
                    if ((flags & 0x000800) != 0) {
                        long raw = u32(p, o); o += 4;
                        cts = ver == 1 ? (int) raw : raw;
                    }
                    boolean sync = (sflags & 0x00010000L) == 0;
                    if (i == 0 && firstFlags != 0 && (firstFlags & 0x00010000L) != 0) sync = false;
                    // sdtp：dependsOn==2 表示 I 帧（关键帧），==1 表示依赖其他帧
                    int sampleIdx = tr.samples.size();
                    if (sdtp != null && sampleIdx < sdtp.length) {
                        int dep = (sdtp[sampleIdx] >> 4) & 0x3;
                        if (dep == 2) sync = true;
                        else if (dep == 1) sync = false;
                    }
                    if (cts != 0) tr.ctsPresent = true;
                    if (cts < 0) tr.hasNegativeCts = true;
                    tr.samples.add(new Sample(size, dur, cts, sync, cur));
                    cur += size;
                }
            }
        }
    }

    // —— box 构造工具 ——
    private static byte[] box(String type, byte[]... payloads) {
        int len = 8;
        for (byte[] p : payloads) len += p.length;
        ByteBuffer b = ByteBuffer.allocate(len).order(ByteOrder.BIG_ENDIAN);
        b.putInt(len);
        b.put(type.getBytes(StandardCharsets.ISO_8859_1));
        for (byte[] p : payloads) b.put(p);
        return b.array();
    }

    private static byte[] fullBox(String type, int ver, int flags, byte[]... payloads) {
        byte[] h = new byte[4];
        h[0] = (byte) ver;
        h[1] = (byte) ((flags >> 16) & 0xff);
        h[2] = (byte) ((flags >> 8) & 0xff);
        h[3] = (byte) (flags & 0xff);
        byte[][] all = new byte[payloads.length + 1][];
        all[0] = h;
        System.arraycopy(payloads, 0, all, 1, payloads.length);
        return box(type, all);
    }

    private static byte[] u32b(long v) {
        return ByteBuffer.allocate(4).order(ByteOrder.BIG_ENDIAN).putInt((int) v).array();
    }

    private static byte[] u16b(int v) {
        return ByteBuffer.allocate(2).order(ByteOrder.BIG_ENDIAN).putShort((short) v).array();
    }

    /** 单位矩阵（tkhd/mvhd 用） */
    private static byte[] unityMatrix() {
        int[] m = {0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000};
        ByteBuffer b = ByteBuffer.allocate(36).order(ByteOrder.BIG_ENDIAN);
        for (int v : m) b.putInt(v);
        return b.array();
    }

    /** 生成 progressive moov */
    private static byte[] buildMoov(Map<Integer, Track> tracks) {
        List<byte[]> traks = new ArrayList<>();
        long movieDur = 0;
        int nextId = 1;
        for (Track tr : tracks.values()) {
            if (tr.samples.isEmpty()) continue;
            long totalDur = 0;
            for (Sample s : tr.samples) totalDur += s.duration;
            long durMs = totalDur * 1000L / tr.timescale;
            movieDur = Math.max(movieDur, durMs);
            boolean isAudio = "soun".equals(tr.handler);

            byte[] tkhd = fullBox("tkhd", 0, 0x000007,
                u32b(0), u32b(0), u32b(tr.id), u32b(0), u32b(durMs),
                u32b(0), u32b(0),
                u16b(0), u16b(0), u16b(isAudio ? 0x0100 : 0), u16b(0),
                unityMatrix(), u32b(0), u32b(0));

            byte[] mdhd = fullBox("mdhd", 0, 0,
                u32b(0), u32b(0), u32b(tr.timescale), u32b(totalDur),
                u16b(0x55c4), u16b(0)); // und

            byte[] hdlr = fullBox("hdlr", 0, 0,
                u32b(0), tr.handler.getBytes(StandardCharsets.ISO_8859_1),
                u32b(0), u32b(0), u32b(0), new byte[]{0});

            byte[] mediaHeader = isAudio
                ? fullBox("smhd", 0, 0, u16b(0), u16b(0))
                : fullBox("vmhd", 0, 1, u16b(0), u16b(0), u16b(0), u16b(0), u16b(0), u16b(0));

            byte[] dref = fullBox("dref", 0, 0, u32b(1), fullBox("url ", 0, 1));
            byte[] dinf = box("dinf", dref);

            // stts（游程编码）
            List<long[]> stts = new ArrayList<>();
            for (Sample s : tr.samples) {
                if (!stts.isEmpty() && stts.get(stts.size() - 1)[1] == s.duration) {
                    long[] last = stts.get(stts.size() - 1);
                    stts.set(stts.size() - 1, new long[]{last[0] + 1, last[1]});
                } else {
                    stts.add(new long[]{1, s.duration});
                }
            }
            ByteBuffer sttsBody = ByteBuffer.allocate(4 + stts.size() * 8).order(ByteOrder.BIG_ENDIAN);
            sttsBody.putInt(stts.size());
            for (long[] e : stts) { sttsBody.putInt((int) e[0]); sttsBody.putInt((int) e[1]); }
            byte[] sttsBox = fullBox("stts", 0, 0, sttsBody.array());

            // ctts（视频，有 composition offset 时）
            byte[] cttsBox = null;
            if (tr.ctsPresent) {
                List<long[]> ctts = new ArrayList<>();
                for (Sample s : tr.samples) {
                    long ctsU = s.cts & 0xffffffffL;
                    if (!ctts.isEmpty() && ctts.get(ctts.size() - 1)[1] == ctsU) {
                        long[] last = ctts.get(ctts.size() - 1);
                        ctts.set(ctts.size() - 1, new long[]{last[0] + 1, last[1]});
                    } else {
                        ctts.add(new long[]{1, ctsU});
                    }
                }
                ByteBuffer cb = ByteBuffer.allocate(4 + ctts.size() * 8).order(ByteOrder.BIG_ENDIAN);
                cb.putInt(ctts.size());
                for (long[] e : ctts) { cb.putInt((int) e[0]); cb.putInt((int) e[1]); }
                cttsBox = fullBox("ctts", tr.hasNegativeCts ? 1 : 0, 0, cb.array());
            }

            // stss（视频关键帧）
            byte[] stssBox = null;
            if (!isAudio) {
                List<Integer> nums = new ArrayList<>();
                for (int i = 0; i < tr.samples.size(); i++) {
                    if (tr.samples.get(i).sync) nums.add(i + 1);
                }
                if (nums.size() < tr.samples.size()) {
                    ByteBuffer sb = ByteBuffer.allocate(4 + nums.size() * 4).order(ByteOrder.BIG_ENDIAN);
                    sb.putInt(nums.size());
                    for (int n : nums) sb.putInt(n);
                    stssBox = fullBox("stss", 0, 0, sb.array());
                }
            }

            // stsc：1 sample / chunk
            byte[] stsc = fullBox("stsc", 0, 0, u32b(1), u32b(1), u32b(1), u32b(1));

            // stsz
            ByteBuffer szb = ByteBuffer.allocate(8 + tr.samples.size() * 4).order(ByteOrder.BIG_ENDIAN);
            szb.putInt(0);
            szb.putInt(tr.samples.size());
            for (Sample s : tr.samples) szb.putInt(s.size);
            byte[] stsz = fullBox("stsz", 0, 0, szb.array());

            // stco（文件 < 4GB，32 位偏移足够）
            ByteBuffer cob = ByteBuffer.allocate(4 + tr.samples.size() * 4).order(ByteOrder.BIG_ENDIAN);
            cob.putInt(tr.samples.size());
            for (Sample s : tr.samples) cob.putInt((int) s.offset);
            byte[] stco = fullBox("stco", 0, 0, cob.array());

            List<byte[]> stblParts = new ArrayList<>();
            stblParts.add(tr.stsd);
            stblParts.add(sttsBox);
            if (cttsBox != null) stblParts.add(cttsBox);
            if (stssBox != null) stblParts.add(stssBox);
            stblParts.add(stsc);
            stblParts.add(stsz);
            stblParts.add(stco);
            byte[] stbl = box("stbl", stblParts.toArray(new byte[0][]));
            byte[] minf = box("minf", mediaHeader, dinf, stbl);
            byte[] mdia = box("mdia", mdhd, hdlr, minf);
            traks.add(box("trak", tkhd, mdia));
            nextId++;
        }

        byte[] mvhd = fullBox("mvhd", 0, 0,
            u32b(0), u32b(0), u32b(1000), u32b(movieDur),
            u32b(0x00010000), u16b(0x0100), u16b(0), u32b(0), u32b(0),
            unityMatrix(), new byte[24 * 4], u32b(nextId));

        List<byte[]> parts = new ArrayList<>();
        parts.add(mvhd);
        parts.addAll(traks);
        return box("moov", parts.toArray(new byte[0][]));
    }

    /**
     * 原地转换。@return 转换结果（sample 总数与新 moov 大小）。
     */
    public static Result convert(RandomAccessFile f) throws IOException {
        long fileLen = f.length();
        if (fileLen < 1024) throw new IOException("文件过小，不是有效的 fMP4");

        // 1) 先在前 256KB 里找 moov（正常 fMP4 的 moov 紧跟 ftyp）。找不到不算致命：
        //    可能这个文件已经被转换过（moov 被挪到了文件尾），留到下面全文件扫描时再补。
        int headLen = (int) Math.min(fileLen, 256L * 1024L);
        byte[] head = read(f, 0, headLen);
        Map<Integer, Track> tracks = null;
        int off = 0;
        while (off + 8 <= headLen) {
            long size = u32(head, off);
            if (size < 8 || off + size > headLen) break;
            String type = ascii(head, off + 4, 4);
            if (type.equals("moov")) {
                tracks = parseMoov(java.util.Arrays.copyOfRange(head, off, off + (int) size));
                break;
            }
            off += size;
        }

        // 2) 遍历顶层 box：moov/moof -> free，并解析 moof 收集 sample
        List<Long> patchOffsets = new ArrayList<>(); // type 字段偏移（boxStart+4）
        long pos = 0;
        int moofCount = 0;
        int moovCount = 0;
        long lastBoxStart = 0;
        String lastBoxType = "";
        while (pos + 8 <= fileLen) {
            byte[] hdr = read(f, pos, 8);
            long size = u32(hdr, 0);
            if (size < 8 || pos + size > fileLen) break;
            String type = ascii(hdr, 4, 4);
            if (type.equals("moov") || type.equals("moof")) {
                patchOffsets.add(pos + 4);
            }
            if (type.equals("moov")) {
                moovCount++;
                // 前面没找到（已转换过的文件 moov 在尾部），这里补解析一次
                if (tracks == null && size <= 64L * 1024L * 1024L) {
                    tracks = parseMoov(read(f, pos, (int) size));
                }
            }
            if (type.equals("moof")) {
                byte[] moofBytes = read(f, pos, (int) Math.min(size, 2L * 1024L * 1024L));
                if (tracks != null) parseMoof(moofBytes, pos, tracks);
                moofCount++;
            }
            pos += size;
            lastBoxStart = pos - size;
            lastBoxType = type;
        }

        // 已经转换过（没有 moof）：当作成功直接返回。
        // 这样「重复转换」「续传完成后再转一次」都不会报错，也不会重复追加 moov。
        if (moofCount == 0) {
            return new Result(0, 0);
        }
        if (tracks == null || tracks.isEmpty()) {
            throw new IOException("找不到有效的 moov 轨道信息");
        }
        if (moovCount == 0) {
            throw new IOException("没有找到 moov，文件可能不是 MP4");
        }

        int totalSamples = 0;
        for (Track tr : tracks.values()) totalSamples += tr.samples.size();
        if (totalSamples == 0) throw new IOException("没有解析到任何 sample");

        // 3) 顺序很关键：先追加新 moov，再把旧 moov/moof 改成 free。
        //    如果反过来（先改 free 再追加），中途被杀就会既没有旧 moov 也没有新 moov，
        //    1GB 的下载成果直接变成无法解析的垃圾。
        //    按「先追加」的顺序，任一步中断都仍有可用结构：
        //      - 追加中途被杀：旧 moov(mvex)+moof 完整，播放器按 fMP4 播（App 内正常）
        //      - 改写中途被杀：旧 moov 已失效，但文件尾的新 moov 可被扫描到 → progressive 可播
        // 上次转换「追加完 moov、还没改写 moof」就被杀：文件尾已经多了一个 moov。
        // 先把它截掉重来，否则会越转越长，且新 moov 会因为两个 moov 都变 free 而失效。
        if ("moov".equals(lastBoxType) && lastBoxStart > 0) {
            f.setLength(lastBoxStart);
            patchOffsets.remove(Long.valueOf(lastBoxStart + 4));
        }

        byte[] moov = buildMoov(tracks);
        f.seek(fileLen);
        f.write(moov);
        // 落盘后再动旧结构，缩短「不可恢复窗口」
        f.getFD().sync();
        byte[] free = "free".getBytes(StandardCharsets.ISO_8859_1);
        for (long p : patchOffsets) {
            f.seek(p);
            f.write(free);
        }
        f.getFD().sync();
        return new Result(totalSamples, moov.length);
    }
}
