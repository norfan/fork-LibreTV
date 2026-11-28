package com.libretv.app.localproxy;

import android.text.TextUtils;
import android.util.Log;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.UnsupportedEncodingException;
import java.util.HashMap;
import java.util.Map;

import fi.iki.elonen.NanoHTTPD;
import fi.iki.elonen.NanoHTTPD.IHTTPSession;
import fi.iki.elonen.NanoHTTPD.Method;
import fi.iki.elonen.NanoHTTPD.Response;

/**
 * NanoHTTPD 外壳：把 WebView 经 loopback 端口（127.0.0.1:8964）进来的请求转交给
 * ProxyCore 处理，再把 ProxyCore.ProxyResult 包装成 NanoHTTPD.Response 返回。
 *
 * 注意：WebView 已通过 LibreTVWebViewClient.shouldInterceptRequest 在进程内直接命中
 * ProxyCore，不再走 loopback 网络；本 NanoHTTPD 仅作为兜底通道保留。
 * 本类只 import 了 fi.iki.elonen.NanoHTTPD.Response（绝不同时 import
 * okhttp3.Response），OkHttp 的响应一律在 ProxyCore 中用全限定名 okhttp3.Response。
 */
final class ProxyServer extends NanoHTTPD {

    static final int DEFAULT_PORT = 8964;

    private static final String TAG = "LibreTVProxy";

    private final ProxyCore core = new ProxyCore();

    ProxyServer(int port) {
        super("127.0.0.1", port);
    }

    // —— NanoHTTPD 入口 ——

    @Override
    public Response serve(IHTTPSession session) {
        try {
            String uri = session.getUri();
            if (uri == null) uri = "/";

            Map<String, String> q = parseQuery(session.getQueryParameterString());
            final String method = session.getMethod().name();
            Map<String, String> headers = session.getHeaders();

            byte[] body = null;
            if ("POST".equals(method) || "PUT".equals(method) || "PATCH".equals(method)) {
                int contentLength = 0;
                try {
                    contentLength = Integer.parseInt(headers.getOrDefault("content-length", "0"));
                } catch (NumberFormatException ignore) {
                    // 无有效长度则忽略 body
                }
                if (contentLength > 0) {
                    try {
                        body = readFully(session.getInputStream(), contentLength);
                    } catch (IOException ignore) {
                        body = null;
                    }
                }
            }

            ProxyCore.ProxyResult r = core.handle(uri, q, method, headers, body);
            return toNanoResponse(r);
        } catch (Exception e) {
            Log.w(TAG, "serve error", e);
            return withCors(text(502, "proxy error: " + e.getMessage()));
        }
    }

    // —— ProxyResult → NanoHTTPD.Response ——

    private Response toNanoResponse(ProxyCore.ProxyResult r) {
        String mime = r.mimeType + (r.encoding != null ? "; charset=" + r.encoding : "");
        Response resp;
        if (r.chunked) {
            resp = newChunkedResponse(status(r.statusCode), mime, r.body);
        } else if (r.length >= 0) {
            resp = newFixedLengthResponse(status(r.statusCode), mime, r.body, r.length);
        } else {
            resp = newChunkedResponse(status(r.statusCode), mime, r.body);
        }
        for (Map.Entry<String, String> e : r.headers.entrySet()) {
            resp.addHeader(e.getKey(), e.getValue());
        }
        return resp;
    }

    // —— 工具（仅本类使用） ——

    private static byte[] readFully(InputStream in, int length) throws IOException {
        if (length <= 0) return new byte[0];
        byte[] buf = new byte[length];
        int read = 0;
        while (read < length) {
            int n = in.read(buf, read, length - read);
            if (n < 0) break;
            read += n;
        }
        if (read == length) return buf;
        byte[] trimmed = new byte[read];
        System.arraycopy(buf, 0, trimmed, 0, read);
        return trimmed;
    }

    private static Map<String, String> parseQuery(String qs) {
        Map<String, String> map = new HashMap<>();
        if (TextUtils.isEmpty(qs)) return map;
        for (String pair : qs.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            try {
                String k = java.net.URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                String v = java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                map.put(k, v);
            } catch (UnsupportedEncodingException ignored) {
                // 跳过坏对
            }
        }
        return map;
    }

    /** 用 HTTP 状态码查对应 NanoHTTPD 响应状态枚举（不能 new 枚举实例） */
    private static Response.Status status(int code) {
        Response.Status st = Response.Status.lookup(code);
        return st != null ? st : Response.Status.INTERNAL_ERROR;
    }

    private static Response text(int code, String msg) {
        return newFixedLengthResponse(status(code), "text/plain; charset=utf-8", msg);
    }

    private static Response withCors(Response resp) {
        resp.addHeader("Access-Control-Allow-Origin", "*");
        resp.addHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
        resp.addHeader("Access-Control-Allow-Headers", "Content-Type, Range");
        resp.addHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
        return resp;
    }

    void stopQuietly() {
        try {
            stop();
        } catch (Exception ignored) {
            // 关闭失败不影响退出
        }
    }
}
