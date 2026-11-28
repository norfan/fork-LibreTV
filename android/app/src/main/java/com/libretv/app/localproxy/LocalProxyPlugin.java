package com.libretv.app.localproxy;

import android.util.Log;

/**
 * LibreTV 本地代理：普通 Java 类（非 Capacitor 插件）。
 *
 * 背景：App 的 WebView 页面（Next.js 静态导出产物）里，所有上游请求
 * （采集站搜索/详情、豆瓣、直播 M3U、分片、EPG、图片）在浏览器里都受
 * CORS 与防盗链限制。桌面/Web 端由 Next.js 服务端 API 路由代理，
 * Android 端没有 Node 运行时，改由本类在 127.0.0.1 起一个原生 HTTP
 * 服务器（NanoHTTPD + OkHttp）承担同一职责：
 *
 *   WebView 页面  ──HTTP──▶  127.0.0.1:8964  ──OkHttp──▶  上游站点
 *                ◀──CORS 头────────────────  ◀──流式回传──
 *
 * 路由（见 ProxyServer）：
 *   /proxy?url=<encoded>        通用透传（JSON/图片/分片/任意资源），支持 Range
 *   /live/stream?url=<encoded>  直播/点播 M3U8：拉取后重写内部 URL 指向本地
 *
 * 安全边界：只监听 127.0.0.1（外部不可达）；协议仅 http/https；
 * 目标 host 为 localhost/回环时拒绝（防止递归打自己）。
 *
 * 前端直连 127.0.0.1:8964，无需任何 JS 桥，故本类不继承 com.getcapacitor.Plugin。
 */
public class LocalProxyPlugin {

    private static final String TAG = "LibreTVProxy";
    private ProxyServer server;

    /** 进程内单例式启动：已存活则跳过；异常则清空，调用方仍可用 WebView 直连兜底 */
    public synchronized void ensureStarted() {
        if (server != null && server.isAlive()) return;
        try {
            server = new ProxyServer(ProxyServer.DEFAULT_PORT);
            server.start();
            Log.i(TAG, "本地代理已启动，监听 127.0.0.1:" + ProxyServer.DEFAULT_PORT);
        } catch (Exception e) {
            Log.e(TAG, "本地代理启动失败: " + e.getMessage(), e);
            server = null;
        }
    }

    public synchronized void stop() {
        if (server != null) {
            server.stopQuietly();
            server = null;
        }
    }

    public synchronized boolean isRunning() {
        return server != null && server.isAlive();
    }
}
