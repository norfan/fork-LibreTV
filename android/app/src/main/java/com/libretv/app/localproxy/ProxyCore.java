package com.libretv.app.localproxy;

import android.text.TextUtils;
import android.util.Log;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import okhttp3.Dispatcher;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.ResponseBody;
import okio.ByteString;

/**
 * 本地代理核心逻辑（与桌面端 Next.js 代理路由 /api/proxy、/api/live/stream 职责对齐）。
 *
 * 把"解析请求 → 转发上游 → 处理响应/M3U8 重写 → 拼装响应"的全部逻辑收敛到一处，
 * 供两条出口复用：
 *   1) NanoHTTPD 版 ProxyServer（监听 127.0.0.1:8964，作为兜底/非 WebView 通道）；
 *   2) LibreTVWebViewClient（WebView 的 shouldInterceptRequest，进程内直接转发，
 *      绕开 WebView 沙箱网络无法访问 app 进程 loopback 端口的问题）。
 *
 * 本类不依赖 NanoHTTPD，返回与具体传输无关的 ProxyResult，由调用方再包装成
 * NanoHTTPD.Response 或 WebResourceResponse。
 */
public final class ProxyCore {

    static final String TAG = "LibreTVProxy";

    /** 默认浏览器 UA：部分上游（直播源/采集站）会拒绝非浏览器 UA */
    static final String DEFAULT_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

    /** 拒绝代理的目标 host（防止递归请求自身） */
    private static final java.util.Set<String> SELF_HOSTS = new java.util.HashSet<>(
            java.util.Arrays.asList("localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"));

    /** JSON/小资源客户端：快速失败 */
    private final OkHttpClient jsonClient;

    /** 流式客户端：读超时放宽（直播分片/长连接） */
    private final OkHttpClient streamClient;

    public ProxyCore() {
        // OkHttp 默认 maxRequestsPerHost = 5，而下载器默认 8 并发拉同一 CDN 的分片：
        // 多出来的请求在 Dispatcher 里排队，排队时间算进前端的超时预算，于是
        // 「没失败在网络上，失败在自己排队上」——慢一点就成批超时，最后整单失败。
        Dispatcher dispatcher = new Dispatcher();
        dispatcher.setMaxRequests(64);
        dispatcher.setMaxRequestsPerHost(32);

        jsonClient = new OkHttpClient.Builder()
                .dispatcher(dispatcher)
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .callTimeout(45, TimeUnit.SECONDS)
                .build();
        streamClient = new OkHttpClient.Builder()
                .dispatcher(dispatcher)
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .callTimeout(0, TimeUnit.SECONDS) // 直播流：不设整体超时
                .build();
    }

    /** 代理处理结果的与传输无关表示 */
    public static final class ProxyResult {
        public int statusCode = 200;
        public String reasonPhrase = "OK";
        /** MIME 主类型（不含 charset），如 application/json */
        public String mimeType = "application/octet-stream";
        /** 字符集，如 utf-8；可为 null */
        public String encoding = null;
        /** 响应头（含 CORS），key 全小写 */
        public final Map<String, String> headers = new HashMap<>();
        /** 响应体；流式场景为上游实时流，调用方随用随读 */
        public InputStream body;
        /** 是否分块（长度未知）。仅 NanoHTTPD 侧需要，WebView 侧忽略 */
        public boolean chunked = false;
        /** 已知长度（>=0 表示已知）。流式无限流为 -1 */
        public long length = -1;

        ProxyResult() {}
    }

    /**
     * 统一入口。
     * @param uri   请求路径，如 /proxy 或 /live/stream
     * @param q     已解码的查询参数（必须含 url）
     * @param method HTTP 方法（GET/POST/HEAD/OPTIONS...）
     * @param reqHeaders 请求头（key 小写）
     * @param reqBody    POST/PUT 请求体（可为 null）
     */
    public ProxyResult handle(String uri, Map<String, String> q, String method,
                       Map<String, String> reqHeaders, byte[] reqBody) {
        ProxyResult r = new ProxyResult();
        try {
            if (uri == null) uri = "/";

            // CORS 预检
            if ("OPTIONS".equalsIgnoreCase(method)) {
                r.statusCode = 200;
                r.reasonPhrase = "OK";
                r.mimeType = "text/plain";
                r.encoding = "utf-8";
                r.body = new ByteArrayInputStream(new byte[0]);
                r.length = 0;
                addCors(r);
                return r;
            }

            final String target = q.get("url");
            if (TextUtils.isEmpty(target)) {
                return error(r, 400, "missing url parameter");
            }
            if (!target.startsWith("http://") && !target.startsWith("https://")) {
                return error(r, 400, "only http/https allowed");
            }
            String host = android.net.Uri.parse(target).getHost();
            if (host != null && SELF_HOSTS.contains(host.toLowerCase())) {
                return error(r, 403, "self-referential request rejected");
            }

            if (uri.startsWith("/live/stream")) {
                return serveM3u8(r, target, q);
            }
            return servePassthrough(r, target, q, method, reqHeaders, reqBody);
        } catch (Exception e) {
            Log.w(TAG, "handle error", e);
            return error(r, 502, "proxy error: " + e.getMessage());
        }
    }

    // —— 通用透传 ——

    private ProxyResult servePassthrough(ProxyResult r, String target, Map<String, String> q,
                                        String method, Map<String, String> reqHeaders, byte[] reqBody)
            throws IOException {
        OkHttpClient client = isStreamTarget(target) ? streamClient : jsonClient;
        Request.Builder rb = new Request.Builder().url(target);

        if ("POST".equals(method) || "PUT".equals(method) || "PATCH".equals(method)) {
            int contentLength = reqBody != null ? reqBody.length : 0;
            String ct = reqHeaders != null ? reqHeaders.get("content-type") : null;
            if (TextUtils.isEmpty(ct)) ct = q.get("content-type");
            MediaType mediaType = MediaType.parse(TextUtils.isEmpty(ct) ? "application/octet-stream" : ct);
            RequestBody requestBody = RequestBody.create(
                    contentLength == 0 ? null : ByteString.of(reqBody), mediaType);
            rb.method(method, requestBody);
        } else if ("HEAD".equals(method)) {
            rb.head();
        } else {
            rb.get();
        }

        // 透传 Range（视频拖动 / 分片续传）
        String range = reqHeaders != null ? reqHeaders.get("range") : null;
        if (TextUtils.isEmpty(range)) range = q.get("range");
        if (!TextUtils.isEmpty(range)) rb.header("Range", range);

        // 防盗链参数：调用方以 ref=/ua=/cookie= 传入
        String ref = q.get("ref");
        if (!TextUtils.isEmpty(ref)) rb.header("Referer", ref);
        String cookie = q.get("cookie");
        if (!TextUtils.isEmpty(cookie)) rb.header("Cookie", cookie);
        String ua = q.get("ua");
        rb.header("User-Agent", TextUtils.isEmpty(ua) ? DEFAULT_UA : ua);
        // 不接收压缩：避免 Content-Length 与解压后长度不一致
        rb.header("Accept-Encoding", "identity");

        okhttp3.Response upstream = client.newCall(rb.build()).execute();
        return streamResponse(r, upstream, isStreamTarget(target));
    }

    private ProxyResult streamResponse(ProxyResult r, okhttp3.Response upstream, boolean stream) throws IOException {
        ResponseBody body = upstream.body();
        if (body == null) {
            r.statusCode = upstream.code();
            r.reasonPhrase = reason(upstream.code());
            r.mimeType = "text/plain";
            r.body = new ByteArrayInputStream(new byte[0]);
            r.length = 0;
            addCors(r);
            return r;
        }
        String mime = body.contentType() != null
                ? body.contentType().toString()
                : "application/octet-stream";
        splitMime(r, mime); // 拆出 charset 作为 encoding
        long len = body.contentLength();
        if (stream) {
            // 流式目标（直播/视频）：直接透传上游字节流
            r.body = body.byteStream();
            if (len >= 0) {
                r.length = len;
                r.chunked = false;
            } else {
                r.chunked = true;
                r.length = -1;
            }
        } else {
            // 非流式目标（订阅 JSON / M3U 列表 / 接口数据）：整体读进内存
            byte[] bytes = body.bytes();
            r.body = new ByteArrayInputStream(bytes);
            r.length = bytes.length;
            r.chunked = false;
        }
        // 透传对播放/进度有用的头
        String cr = upstream.header("Content-Range");
        if (cr != null) r.headers.put("Content-Range", cr);
        String ar = upstream.header("Accept-Ranges");
        if (ar != null) r.headers.put("Accept-Ranges", ar);
        String cc = upstream.header("Cache-Control");
        if (cc != null) r.headers.put("Cache-Control", cc);
        r.statusCode = upstream.code();
        r.reasonPhrase = reason(upstream.code());
        addCors(r);
        return r;
    }

    // —— M3U8 重写 ——

    private ProxyResult serveM3u8(ProxyResult r, String target, Map<String, String> q) throws IOException {
        Request.Builder rb = new Request.Builder().url(target).get();
        String ref = q.get("ref");
        if (!TextUtils.isEmpty(ref)) rb.header("Referer", ref);
        String cookie = q.get("cookie");
        if (!TextUtils.isEmpty(cookie)) rb.header("Cookie", cookie);
        String ua = q.get("ua");
        rb.header("User-Agent", TextUtils.isEmpty(ua) ? DEFAULT_UA : ua);
        rb.header("Accept-Encoding", "identity");

        try (okhttp3.Response upstream = streamClient.newCall(rb.build()).execute()) {
            ResponseBody body = upstream.body();
            if (body == null) {
                return error(r, upstream.code() > 0 ? upstream.code() : 502, "empty upstream body");
            }
            if (!upstream.isSuccessful()) {
                return error(r, upstream.code(), body.string());
            }
            String bodyText = body.string();
            // 跟随重定向后的最终 URL 用于解析相对地址
            String finalUrl = upstream.request().url().toString();
            String rewritten = rewriteM3u8(bodyText, finalUrl);
            byte[] out = rewritten.getBytes(StandardCharsets.UTF_8);
            r.statusCode = 200;
            r.reasonPhrase = "OK";
            r.mimeType = "application/vnd.apple.mpegurl";
            r.encoding = "utf-8";
            r.body = new ByteArrayInputStream(out);
            r.length = out.length;
            r.chunked = false;
            addCors(r);
            return r;
        }
    }

    /**
     * 逐行重写 M3U8：
     * - URL 行（非 # 注释行）：解析为绝对地址后按上下文改写——
     *   上一行是 #EXT-X-STREAM-INF → variant 子播放列表，指回 /live/stream 递归重写；
     *   否则（#EXTINF 后的分片、#EXT-X-KEY 等）→ /proxy 透传；
     * - 注释行内的 URI="xxx" 属性同样改写（KEY/MEDIA 等）。
     */
    static String rewriteM3u8(String body, String baseUrl) {
        StringBuilder out = new StringBuilder(body.length() + 256);
        boolean prevWasStreamInf = false;
        for (String line : body.split("\n")) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                out.append('\n');
                continue;
            }
            if (trimmed.startsWith("#")) {
                out.append(rewriteUriAttributes(trimmed, baseUrl)).append('\n');
                prevWasStreamInf = trimmed.startsWith("#EXT-X-STREAM-INF");
                continue;
            }
            String abs = resolveUrl(baseUrl, trimmed);
            if (abs == null) {
                out.append(line).append('\n');
                prevWasStreamInf = false;
                continue;
            }
            String prefix = prevWasStreamInf ? "/live/stream?url=" : "/proxy?url=";
            out.append(prefix).append(enc(abs)).append('\n');
            prevWasStreamInf = false;
        }
        return out.toString();
    }

    private static String rewriteUriAttributes(String line, String baseUrl) {
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("URI=\"([^\"]+)\"")
                .matcher(line);
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            String abs = resolveUrl(baseUrl, m.group(1));
            m.appendReplacement(sb, abs == null
                    ? java.util.regex.Matcher.quoteReplacement(m.group(0))
                    : "URI=\"/proxy?url=" + enc(abs) + "\"");
        }
        m.appendTail(sb);
        return sb.toString();
    }

    // —— 工具 ——

    private static String resolveUrl(String baseUrl, String rel) {
        try {
            if (rel.startsWith("http://") || rel.startsWith("https://")) return rel;
            return new java.net.URL(new java.net.URL(baseUrl), rel).toString();
        } catch (Exception e) {
            return null;
        }
    }

    private static String enc(String url) {
        try {
            return URLEncoder.encode(url, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            return url;
        }
    }

    /** 把完整 Content-Type 拆成主类型 + charset（后者作为 encoding 返回） */
    private static void splitMime(ProxyResult r, String full) {
        int idx = full.indexOf(';');
        if (idx < 0) {
            r.mimeType = full.trim();
            r.encoding = null;
            return;
        }
        r.mimeType = full.substring(0, idx).trim();
        String rest = full.substring(idx + 1);
        for (String part : rest.split(";")) {
            String p = part.trim();
            if (p.toLowerCase().startsWith("charset=")) {
                r.encoding = p.substring("charset=".length()).trim();
            }
        }
    }

    private static void addCors(ProxyResult r) {
        r.headers.put("Access-Control-Allow-Origin", "*");
        r.headers.put("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
        r.headers.put("Access-Control-Allow-Headers", "Content-Type, Range");
        r.headers.put("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
    }

    private static ProxyResult error(ProxyResult r, int code, String msg) {
        r.statusCode = code;
        r.reasonPhrase = reason(code);
        r.mimeType = "text/plain";
        r.encoding = "utf-8";
        byte[] b = msg.getBytes(StandardCharsets.UTF_8);
        r.body = new ByteArrayInputStream(b);
        r.length = b.length;
        r.chunked = false;
        addCors(r);
        return r;
    }

    private static String reason(int code) {
        switch (code) {
            case 200: return "OK";
            case 201: return "Created";
            case 206: return "Partial Content";
            case 301: return "Moved Permanently";
            case 302: return "Found";
            case 303: return "See Other";
            case 304: return "Not Modified";
            case 307: return "Temporary Redirect";
            case 308: return "Permanent Redirect";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 405: return "Method Not Allowed";
            case 429: return "Too Many Requests";
            case 500: return "Internal Server Error";
            case 502: return "Bad Gateway";
            case 503: return "Service Unavailable";
            case 504: return "Gateway Timeout";
            default: return "Status " + code;
        }
    }

    /** 流式目标：直播域名/已知流扩展名/直播路径，透传时用长超时客户端 */
    static boolean isStreamTarget(String url) {
        String lower = url.toLowerCase();
        return lower.endsWith(".m3u8") || lower.endsWith(".ts") || lower.endsWith(".flv")
                || lower.endsWith(".mpd") || lower.contains("/live/")
                || lower.contains(".m3u8?") || lower.contains(".ts?");
    }
}
