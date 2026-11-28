package com.libretv.app;

import android.os.Build;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

import com.libretv.app.files.LocalFileResponder;
import com.libretv.app.files.NativeFilesPlugin;
import com.libretv.app.localproxy.ProxyCore;
import com.libretv.app.localproxy.ProxyCore.ProxyResult;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * 自定义 WebViewClient：拦截指向本地代理（http://127.0.0.1:8964）的请求，
 * 在 app 进程内直接通过 OkHttp 转发（复用 ProxyCore），
 * 从而绕开「WebView 沙箱网络无法访问 app 进程 loopback 端口」导致 fetch 代理超时的问题。
 *
 * 其它请求（含 Capacitor 本地静态资源 http://localhost/...）一律交给父类
 * BridgeWebViewClient 处理（其 shouldInterceptRequest 委托 Capacitor 本地服务器）。
 */
public class LibreTVWebViewClient extends BridgeWebViewClient {

    private static final String PROXY_PREFIX = "http://127.0.0.1:8964/";

    private final ProxyCore core = new ProxyCore();

    public LibreTVWebViewClient(Bridge bridge) {
        super(bridge);
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        String url = request.getUrl() != null ? request.getUrl().toString() : null;
        if (url == null) {
            return super.shouldInterceptRequest(view, request);
        }

        // 本地视频播放：http://localhost/__localfile__?p=<绝对路径>
        // 必须在父类之前处理——文件在 App 私有目录，Capacitor 本地服务器不服务它；
        // 由 LocalFileResponder 提供真实 Range 支持（拖进度条/续播才能工作）。
        String uriPath = request.getUrl().getPath();
        if (uriPath != null && uriPath.startsWith(LocalFileResponder.PATH)) {
            Map<String, String> q = parseQuery(request.getUrl().getEncodedQuery());
            String filePath = q.get("p");
            if (filePath == null || filePath.isEmpty()) {
                return super.shouldInterceptRequest(view, request);
            }
            String range = null;
            Map<String, String> headers = request.getRequestHeaders();
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    if (e.getKey() != null && "range".equalsIgnoreCase(e.getKey())) {
                        range = e.getValue();
                        break;
                    }
                }
            }
            String method = request.getMethod() != null ? request.getMethod() : "GET";
            java.io.File root = NativeFilesPlugin.getDownloadDir(view.getContext());
            return LocalFileResponder.respond(root, filePath, range, method);
        }

        // 仅拦截本地代理请求；其余（含本地静态资源）交由父类处理
        if (!url.startsWith(PROXY_PREFIX)) {
            return super.shouldInterceptRequest(view, request);
        }
        try {
            android.net.Uri uri = android.net.Uri.parse(url);
            String path = uri.getPath();
            // 必须用 getEncodedQuery()：getQuery() 会先解码，把 url 参数内层的 %26(即 &)
            // 还原成真实 &，导致下面按 & 拆分时把 url=...?ac=videolist&wd=..&pg=.. 截断，
            // 目标 URL 丢失 wd/pg 等查询参数（表现为搜索拿到源站默认片库，与关键词无关）。
            Map<String, String> q = parseQuery(uri.getEncodedQuery());
            String method = request.getMethod() != null ? request.getMethod() : "GET";
            Map<String, String> headers = request.getRequestHeaders();
            if (headers == null) headers = new HashMap<>();

            byte[] body = readBody(request, method);

            ProxyResult r = core.handle(path, q, method, headers, body);
            return toWebResponse(r);
        } catch (Exception e) {
            String msg = "proxy error: " + e.getMessage();
            return new WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    502,
                    "Bad Gateway",
                    corsHeaders(),
                    new ByteArrayInputStream(msg.getBytes(StandardCharsets.UTF_8)));
        }
    }

    private static WebResourceResponse toWebResponse(ProxyResult r) {
        InputStream body = r.body != null ? r.body : new ByteArrayInputStream(new byte[0]);
        return new WebResourceResponse(
                r.mimeType,
                r.encoding,
                r.statusCode,
                r.reasonPhrase,
                r.headers,
                body);
    }

    private static Map<String, String> corsHeaders() {
        Map<String, String> m = new HashMap<>();
        m.put("Access-Control-Allow-Origin", "*");
        return m;
    }

    /** 解析【编码态】query 为已解码的键值对。
     *  入参必须是 getEncodedQuery() 的结果（WebView 不会自动解码）：
     *  先按原始 & 拆分，再逐值 URLDecoder.decode，才能保住 url 参数内层的 %26(编码的 &)。 */
    private static Map<String, String> parseQuery(String qs) {
        Map<String, String> map = new HashMap<>();
        if (qs == null || qs.isEmpty()) return map;
        for (String pair : qs.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            try {
                map.put(
                        URLDecoder.decode(pair.substring(0, eq), "UTF-8"),
                        URLDecoder.decode(pair.substring(eq + 1), "UTF-8"));
            } catch (Exception ignore) {
                // 跳过坏对
            }
        }
        return map;
    }

    /** 读取 POST/PUT/PATCH 请求体。WebResourceRequest.getRequestBody()/WebResourceRequestBody
     *  在 API 24+ 才存在，用反射调用以避开编译期符号依赖；低版本或不支持时返回 null
     *  （本应用代理流量以 GET 为主，POST 体缺失仅影响极少数搜索类请求）。 */
    private static byte[] readBody(WebResourceRequest request, String method) {
        if (!"POST".equals(method) && !"PUT".equals(method) && !"PATCH".equals(method)) {
            return null;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return null;
        try {
            java.lang.reflect.Method getRequestBody = request.getClass().getMethod("getRequestBody");
            Object rb = getRequestBody.invoke(request);
            if (rb == null) return null;
            java.lang.reflect.Method getBody = rb.getClass().getMethod("getBody");
            InputStream in = (InputStream) getBody.invoke(rb);
            if (in == null) return null;
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) bos.write(buf, 0, n);
            return bos.toByteArray();
        } catch (Exception ignore) {
            return null;
        }
    }
}
