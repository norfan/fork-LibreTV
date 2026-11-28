package com.libretv.app.ui;

import android.app.Activity;
import android.content.pm.ActivityInfo;
import android.os.Build;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 沉浸式全屏（隐藏状态栏/导航栏 + 可选横屏）。
 *
 * 为什么必须有原生侧支持：WebView 里的 Fullscreen API（element.requestFullscreen）
 * 只把元素铺满「WebView 自己的可视区」，而 WebView 又被状态栏挡住顶部 24dp，
 * 所以网页怎么 CSS 都做不出真正的全屏——必须由 Activity 把系统栏收起来。
 *
 * 前端监听 fullscreenchange / webkitbeginfullscreen 后调用本插件：
 * enter({ landscape }) → 隐藏系统栏、锁横屏、保持常亮；
 * exit()            → 恢复系统栏、解除方向锁。
 */
@CapacitorPlugin(name = "Fullscreen")
public class FullscreenPlugin extends Plugin {

    /** 当前是否处于沉浸式全屏（MainActivity 的返回键处理会读这个值） */
    private static volatile boolean active = false;

    public static boolean isActive() {
        return active;
    }

    @PluginMethod
    public void enter(PluginCall call) {
        final Boolean landscapeFlag = call.getBoolean("landscape", Boolean.TRUE);
        final boolean landscape = landscapeFlag == null || landscapeFlag;
        final Activity activity = getActivity();
        if (activity == null) {
            call.reject("no activity");
            return;
        }
        activity.runOnUiThread(() -> {
            Window window = activity.getWindow();
            View decor = window.getDecorView();
            // 横屏时刘海（挖孔/前摄）跑到侧边，默认的 cutout 模式会把窗口整体内缩，
            // 于是左边留出一条 ~48dp 的纯白空白——必须允许内容铺进刘海区
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = window.getAttributes();
                lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                window.setAttributes(lp);
            }
            // 全屏时不再让系统栏占位（否则 WebView 仍按旧 inset 布局）
            WindowCompat.setDecorFitsSystemWindows(window, false);
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
            // 上滑临时唤出一次系统栏，随后自动收起——不要用 BEHAVIOR_DEFAULT，否则滑出后不会隐藏
            controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsetsCompat.Type.systemBars());
            // 看视频时别让屏幕自动熄灭
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            if (landscape) {
                // configChanges 里已声明 orientation，切横屏不会重建 Activity/销毁 WebView
                activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            }
            active = true;
        });
        call.resolve();
    }

    @PluginMethod
    public void exit(PluginCall call) {
        final Activity activity = getActivity();
        if (activity == null) {
            call.reject("no activity");
            return;
        }
        activity.runOnUiThread(() -> restore(activity));
        call.resolve();
    }

    /** 恢复系统栏与方向锁：MainActivity 退出/销毁时也直接调用（不再经 JS） */
    public static void restore(Activity activity) {
        if (activity == null) return;
        Window window = activity.getWindow();
        View decor = window.getDecorView();
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
        controller.show(WindowInsetsCompat.Type.systemBars());
        // 还原「内容不进刘海区」的默认布局，普通页面仍保持系统默认的避让行为
        WindowCompat.setDecorFitsSystemWindows(window, true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode =
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
            window.setAttributes(lp);
        }
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // UNSPECIFIED = 交还给系统按传感器决定；用户把手机转回竖屏就自动回竖屏
        activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        active = false;
    }
}
