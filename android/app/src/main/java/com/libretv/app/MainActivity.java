package com.libretv.app;

import android.os.Bundle;
import android.webkit.WebView;
import android.widget.Toast;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.libretv.app.files.NativeFilesPlugin;
import com.libretv.app.download.BackgroundDownloadPlugin;
import com.libretv.app.download.DownloadForegroundService;
import com.libretv.app.localproxy.LocalProxyPlugin;
import com.libretv.app.ui.FullscreenPlugin;

public class MainActivity extends BridgeActivity {
    private LocalProxyPlugin proxy;
    /** 首页连续按返回键退出的时间窗口（避免误触一次就退回桌面） */
    private long lastBackPressAt = 0;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 手机端下载落盘/删除能力（WebView 没有 showSaveFilePicker，也没有 blob: 下载）
        registerPlugin(NativeFilesPlugin.class);

        // 沉浸式全屏：网页的 Fullscreen API 只能铺满 WebView，铺不到状态栏下面，
        // 由原生侧收起系统栏并锁横屏
        registerPlugin(FullscreenPlugin.class);

        // 下载保活：前台服务 + WakeLock，让 WebView 的下载 JS 在切后台/锁屏后继续跑
        registerPlugin(BackgroundDownloadPlugin.class);

        // 本地代理：必须在 WebView 加载前启动 127.0.0.1:8964，
        // 前端首批请求（状态/首页数据）到达时代理必须已在监听
        proxy = new LocalProxyPlugin();
        proxy.ensureStarted();
        super.onCreate(savedInstanceState);

        // 注入自定义 WebViewClient：拦截 127.0.0.1:8964 请求，在 app 进程内直接转发
        // （复用 ProxyCore），绕开 WebView 沙箱网络无法访问 app 进程 loopback 端口、
        // 导致代理请求超时的问题。非代理请求（含 Capacitor 本地静态资源）交给父类处理。
        Bridge bridge = getBridge();
        if (bridge != null) {
            bridge.setWebViewClient(new LibreTVWebViewClient(bridge));
        }
    }

    @Override
    public void onDestroy() {
        if (proxy != null) proxy.stop();
        FullscreenPlugin.restore(this);
        super.onDestroy();
    }

    /**
     * 返回键行为：
     * 1. 全屏时只退出全屏，不要直接退出播放页/回到上一页。网页侧先
     *    document.exitFullscreen()（触发 fullscreenchange 让前端收尾），
     *    原生侧立刻恢复系统栏，避免 JS 因页面销毁没跑到而把状态栏永久藏起来。
     * 2. 非全屏时优先让 WebView 的 history 后退一步（Next 是 SPA，pushState
     *    写 history，goBack 即「返回上一步」），而不是直接 super.onBackPressed()
     *    结束 Activity 回到桌面——这是用户反馈「返回键直接回桌面」的根因。
     * 3. 已在首页（无历史可退）才用双击退出：一次只提示，2 秒内第二次才退出。
     * 4. 页面上若开着抽屉/弹窗（下载管理、设置等），JS 会先关掉它们并返回 true，
     *    此时不再触发 history 后退。
     */
    @Override
    public void onBackPressed() {
        if (FullscreenPlugin.isActive()) {
            Bridge bridge = getBridge();
            if (bridge != null && bridge.getWebView() != null) {
                bridge.getWebView().evaluateJavascript(
                    "(function(){try{var v=document.querySelector('video');"
                        + "if(v&&v.webkitDisplayingFullscreen){v.webkitExitFullscreen();}"
                        + "if(document.fullscreenElement){document.exitFullscreen();}}catch(e){}})()",
                    null);
            }
            FullscreenPlugin.restore(this);
            return;
        }

        Bridge bridge = getBridge();
        final WebView webView = bridge != null ? bridge.getWebView() : null;
        if (webView == null) {
            super.onBackPressed();
            return;
        }

        // 把返回键交给网页处理，JS 返回三态：dialog（已关弹窗）/ back（已后退）/ exit（在首页）。
        // 不用 WebView.canGoBack()：它在首页也可能为 true，会让返回键原地打转无法退出。
        webView.evaluateJavascript(
            "(function(){try{return typeof window.__libretvHandleBack==='function'"
                + "?window.__libretvHandleBack():'exit';}catch(e){return 'exit';}})()",
            result -> {
                // evaluateJavascript 回传的字符串带引号，如 "\"back\""，用 contains 判断
                if (result != null && (result.contains("dialog") || result.contains("back"))) return;
                runOnUiThread(this::confirmExit);
            });
    }

    /** 首页双击退出：一次只提示，2 秒内第二次才真正退出 */
    private void confirmExit() {
        long now = System.currentTimeMillis();
        if (now - lastBackPressAt < 2000) {
            super.onBackPressed();
        } else {
            lastBackPressAt = now;
            Toast.makeText(this, "再按一次返回键退出应用", Toast.LENGTH_SHORT).show();
        }
    }
}
