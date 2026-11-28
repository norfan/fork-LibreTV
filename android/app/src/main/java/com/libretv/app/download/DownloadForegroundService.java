package com.libretv.app.download;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import androidx.core.app.NotificationCompat;

import com.libretv.app.MainActivity;
import com.libretv.app.R;

/**
 * 下载保活前台服务。
 *
 * 为什么需要：下载任务整体跑在 WebView 页面 JS 里（runDownloadJob 的 8 个并发
 * worker / fetch / IndexedDB）。用户切到别的 App 或锁屏后，若 App 退到后台进程，
 * Android 会冻结 JS 线程并回收进程——下载就停在那儿，回来看到「暂停」。
 *
 * 本服务做两件事：
 *  1. startForeground 常驻通知：把进程提升为「前台进程」，系统不会回收，
 *     WebView 的 JS 得以继续跑完下载；
 *  2. PARTIAL_WAKE_LOCK：锁屏后 CPU 休眠会冻结 JS 定时器，持锁保持 CPU 运行。
 *
 * 服务的生命周期由 JS 侧控制：有任务在跑时 start，全部结束/暂停时 stop。
 */
public class DownloadForegroundService extends Service {

    private static final String TAG = "LibreTVBgDownload";
    private static final String CHANNEL_ID = "libretv_download";
    private static final int NOTIFICATION_ID = 1001;
    private static final String ACTION_START = "start";
    private static final String ACTION_STOP = "stop";
    private static final String ACTION_UPDATE = "update";
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_PROGRESS = "progress";

    private PowerManager.WakeLock wakeLock;

    public static void start(Context context) {
        Intent i = new Intent(context, DownloadForegroundService.class);
        i.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(i);
        } else {
            context.startService(i);
        }
    }

    public static void stop(Context context) {
        Intent i = new Intent(context, DownloadForegroundService.class);
        i.setAction(ACTION_STOP);
        context.startService(i);
    }

    /** 更新通知进度（title 可为空表示保持原标题） */
    public static void update(Context context, String title, int progress) {
        Intent i = new Intent(context, DownloadForegroundService.class);
        i.setAction(ACTION_UPDATE);
        i.putExtra(EXTRA_TITLE, title);
        i.putExtra(EXTRA_PROGRESS, progress);
        context.startService(i);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "libretv:download");
            wakeLock.setReferenceCounted(false);
        }
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "下载", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("视频下载后台运行");
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String title, int progress) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, openIntent, flags);

        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_download)
            .setContentTitle(title != null ? title : "视频下载中")
            .setContentText(progress >= 0 ? "进度 " + progress + "%" : "正在后台下载")
            .setContentIntent(pi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setPriority(NotificationCompat.PRIORITY_LOW);
        if (progress >= 0) b.setProgress(100, progress, false);
        return b.build();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            releaseWakeLock();
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_UPDATE.equals(action)) {
            String title = intent.getStringExtra(EXTRA_TITLE);
            int progress = intent.getIntExtra(EXTRA_PROGRESS, -1);
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification(title, progress));
            return START_STICKY;
        }
        // ACTION_START
        acquireWakeLock();
        startForeground(NOTIFICATION_ID, buildNotification("视频下载中", -1));
        return START_STICKY;
    }

    private void acquireWakeLock() {
        if (wakeLock != null && !wakeLock.isHeld()) {
            try {
                wakeLock.acquire(30 * 60 * 1000L); // 兜底 30 分钟自动释放，防止泄漏
                Log.i(TAG, "WakeLock acquired");
            } catch (Exception e) {
                Log.w(TAG, "WakeLock acquire failed: " + e.getMessage());
            }
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignore) { }
        }
    }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
