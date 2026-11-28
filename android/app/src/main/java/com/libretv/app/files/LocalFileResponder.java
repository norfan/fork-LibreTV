package com.libretv.app.files;

import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 本地视频文件响应器：在 WebViewClient.shouldInterceptRequest 里把
 * http://localhost/__localfile__?p=<绝对路径> 映射到磁盘文件。
 *
 * 为什么不直接用 Capacitor 的 convertFileSrc(/_capacitor_file_)：
 * Capacitor 的 Range 分支只填 Content-Range 头却没有 seek 到起始偏移，
 * 播放器拖进度条会拿到错位数据。
 *
 * ⚠️ Chromium 的坑（必须按下面方式实现，否则 seek 直接 ERR_FAILED）：
 * WebView 会对 shouldInterceptRequest 返回的流**再按请求 Range 的起始偏移跳一次**
 * （InputStreamReader::SkipToRequestedRange），且不检查返回的状态码。
 * 也就是说：如果 206 的 body 已经是 [start, end] 这一段，Chromium 会再 skip start 字节，
 * 造成「从切片中间/末尾开始读」——起始偏移落在切片外时直接返回 net::ERR_FAILED
 * （表现：视频起播就失败，或拖进度条后黑屏）。
 * 规避办法：给 body 前置一段**只能被 skip、不能被 read** 的虚拟前缀，长度 = start，
 * 于是 Chromium 的 skip 正好消耗掉前缀，落在 body 第一个字节上。
 * 参考：tauri-apps/wry#1864。
 *
 * 安全边界：只服务本 App 下载目录内的文件（不做任意路径读取）。
 */
public final class LocalFileResponder {

    public static final String PATH = "/__localfile__";

    private LocalFileResponder() {}

    public static WebResourceResponse respond(File allowedRoot, String filePath, String rangeHeader, String method) {
        try {
            File f = new File(filePath).getCanonicalFile();
            String rootPath = allowedRoot.getCanonicalPath();
            if (!f.getPath().startsWith(rootPath + File.separator)) {
                return text(403, "Forbidden", "只允许访问下载目录内的文件");
            }
            if (!f.exists() || !f.isFile()) {
                return text(404, "Not Found", "文件不存在：" + f.getName());
            }

            long length = f.length();
            Map<String, String> headers = new HashMap<>();
            headers.put("Accept-Ranges", "bytes");
            headers.put("Cache-Control", "no-store");
            String mime = mimeOf(f.getName());

            if ("HEAD".equalsIgnoreCase(method)) {
                // 不写 Content-Length：WebView 自己会补一个 0，两个值会合并成 "0, 460800"，
                // 前端 Number() 解析成 NaN。手机端文件大小由原生 stat 提供。
                return new WebResourceResponse(mime, null, 200, "OK", headers,
                        new ByteArrayInputStream(new byte[0]));
            }

            long start = 0;
            long end = length - 1;
            boolean partial = false;
            boolean suffix = false;
            if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                String spec = rangeHeader.substring(6).trim();
                int comma = spec.indexOf(',');
                // 多段 Range：Chromium 不做 skip（见 AndroidStreamReaderURLLoader::ParseRange），
                // 这里按整文件返回即可，播放器会自己继续请求
                if (comma >= 0) {
                    return full(f, mime, headers, length);
                }
                int dash = spec.indexOf('-');
                if (dash >= 0) {
                    String s = spec.substring(0, dash).trim();
                    String e = spec.substring(dash + 1).trim();
                    try {
                        if (s.isEmpty()) {
                            // bytes=-N：最后 N 字节。Chromium 对后缀 Range 用 available() 反推起始，
                            // 不会 skip，因此不能加虚拟前缀（否则起始会算错）。
                            suffix = true;
                            long n = Long.parseLong(e);
                            start = Math.max(0, length - n);
                            end = length - 1;
                        } else {
                            start = Long.parseLong(s);
                            end = e.isEmpty() ? length - 1 : Long.parseLong(e);
                        }
                    } catch (NumberFormatException ignore) {
                        start = 0;
                        end = length - 1;
                    }
                    if (start < 0) start = 0;
                    if (start > length - 1) start = Math.max(0, length - 1);
                    if (end < start || end > length - 1) end = length - 1;
                    partial = true;
                }
            }

            long count = length == 0 ? 0 : (end - start + 1);
            RandomAccessFile raf = new RandomAccessFile(f, "r");
            raf.seek(start);
            // 普通 Range：虚拟前缀长度 = start（供 Chromium 的 skip 消耗）；
            // 后缀 Range：不加前缀
            long prefix = suffix ? 0 : start;
            InputStream in = new RangedStream(raf, count, prefix);

            if (partial) {
                headers.put("Content-Range", "bytes " + start + "-" + end + "/" + length);
                // 不写 Content-Length：WebView 会给拦截响应追加自己的值，
                // 两个值合并（"0, 100"）会被 Chromium 判定为非法响应
                return new WebResourceResponse(mime, null, 206, "Partial Content", headers, in);
            }
            headers.put("Content-Length", String.valueOf(length));
            return new WebResourceResponse(mime, null, 200, "OK", headers, in);
        } catch (Exception e) {
            return text(500, "Internal Error", "读取文件失败：" + e.getMessage());
        }
    }

    private static WebResourceResponse full(File f, String mime, Map<String, String> headers, long length)
            throws IOException {
        RandomAccessFile raf = new RandomAccessFile(f, "r");
        headers.put("Content-Length", String.valueOf(length));
        return new WebResourceResponse(mime, null, 200, "OK", headers, new RangedStream(raf, length, 0));
    }

    private static WebResourceResponse text(int code, String reason, String msg) {
        return new WebResourceResponse("text/plain", "utf-8", code, reason, null,
                new ByteArrayInputStream(msg.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
    }

    private static String mimeOf(String name) {
        String n = name.toLowerCase(Locale.ROOT);
        if (n.endsWith(".mp4") || n.endsWith(".m4v")) return "video/mp4";
        if (n.endsWith(".ts")) return "video/mp2t";
        if (n.endsWith(".m4s")) return "video/iso.segment";
        if (n.endsWith(".mkv")) return "video/x-matroska";
        if (n.endsWith(".webm")) return "video/webm";
        if (n.endsWith(".mov")) return "video/quicktime";
        if (n.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
        return "application/octet-stream";
    }

    /**
     * 可跳过的虚拟前缀 + 定长只读流：
     * - read() 只返回 body 字节（绝不吐前缀字节）；
     * - skip() 先消耗虚拟前缀，Chromium 因此正好落在 body 起点；
     * - available() 报「前缀 + 剩余」，让 Chromium 的 Range 校验通过；
     *   超过 int 上限时返回 0（Chromium 对 0 不做校验，避免 >2GB 误判）。
     * - close() 关闭底层句柄，避免多次 seek 泄漏 fd。
     */
    private static final class RangedStream extends InputStream {
        private final RandomAccessFile raf;
        private long remaining;
        private long prefixRemaining;

        RangedStream(RandomAccessFile raf, long count, long prefixLength) {
            this.raf = raf;
            this.remaining = count;
            this.prefixRemaining = prefixLength;
        }

        @Override
        public int available() {
            long total = prefixRemaining + remaining;
            // Chromium 会先检查 available() >= 请求 Range 的起始偏移，再调用 skip()
            // 消耗虚拟前缀；但它同时又把 available() 当成「可立即读完的字节数」提示。
            // 直接返回整文件剩余量（实测 947MB）会让 WebView 试图一次缓存大半文件，
            // <video> 卡在 networkState=2 / readyState=0；只返回 64KB 又不够 skip
            // 请求（实测 bytes=262144-）→ ERR_FAILED。
            // 正确值 = 虚拟前缀（供 skip 校验）+ 少量正文，既够跳过又不诱导大块预读。
            long hint = prefixRemaining + Math.min(remaining, 64L * 1024L);
            if (hint <= 0 || hint > Integer.MAX_VALUE) return 0;
            return (int) hint;
        }

        @Override
        public long skip(long n) {
            if (n <= 0) return 0;
            long skipped = Math.min(n, prefixRemaining);
            prefixRemaining -= skipped;
            return skipped;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = raf.read();
            if (b >= 0) remaining--;
            return b;
        }

        @Override
        public int read(byte[] buf, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int want = (int) Math.min(len, remaining);
            int n = raf.read(buf, off, want);
            if (n > 0) remaining -= n;
            return n;
        }

        @Override
        public void close() throws IOException {
            try {
                raf.close();
            } finally {
                remaining = 0;
                prefixRemaining = 0;
            }
        }
    }
}
