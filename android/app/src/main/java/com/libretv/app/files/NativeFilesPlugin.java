package com.libretv.app.files;

import android.content.Context;
import android.os.Environment;
import android.util.Base64;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.RandomAccessFile;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 手机端本地文件能力（下载落盘 / 删除 / 列表）。
 *
 * 为什么需要它：Web/桌面端的下载走 showSaveFilePicker（FS Access）或 Electron 主进程桥接，
 * 而 Android WebView 两者都没有——旧实现退回「内存聚合 Blob + <a download>」，
 * WebView 既不支持 blob: 下载、整集视频聚在 JS 内存里还会把页面拖死，
 * 表现为「下载失败、下载完也找不到文件」，且没有 savedPath 导致播放/删除按钮不渲染。
 *
 * 本插件把落盘动作搬到原生侧，直接写 App 专属外部目录
 * （/storage/emulated/0/Android/data/<pkg>/files/Movies/LibreTV/，Android 10+ 免权限），
 * 前端经 window.libretv 垫片复用桌面端同一套 openFile/writeFile/closeFile 逻辑。
 *
 * 播放：不在这里做。文件由 LocalFileResponder 在 WebViewClient 里以
 * http://localhost/__localfile__?p=... 提供（支持 Range，可拖动进度条）。
 */
@CapacitorPlugin(name = "NativeFiles")
public class NativeFilesPlugin extends Plugin {

    private static final String TAG = "LibreTVFiles";
    /** 子目录名：下载文件都放在 Movies/LibreTV 下，便于用户在文件管理器里找到 */
    private static final String SUB_DIR = "LibreTV";

    /** 打开中的写入句柄（id -> RandomAccessFile），不跨进程持久化 */
    private final Map<String, RandomAccessFile> handles = new HashMap<>();
    private final AtomicLong seq = new AtomicLong();

    /** 写盘是重 IO：固定线程池，避免阻塞 Capacitor 的调用线程/主线程 */
    private static final ExecutorService IO = Executors.newFixedThreadPool(2);

    /** 下载目录（App 专属外部存储，Android 10+ 免权限）。WebViewClient 提供本地播放时也用这个根 */
    public static File getDownloadDir(Context ctx) {
        File base = null;
        try {
            base = ctx.getExternalFilesDir(Environment.DIRECTORY_MOVIES);
        } catch (Exception e) {
            Log.w(TAG, "getExternalFilesDir 失败，回退内部存储: " + e.getMessage());
        }
        if (base == null) base = new File(ctx.getFilesDir(), "Movies");
        File dir = new File(base, SUB_DIR);
        if (!dir.exists() && !dir.mkdirs()) {
            Log.w(TAG, "创建下载目录失败: " + dir.getAbsolutePath());
        }
        return dir;
    }

    @PluginMethod
    public void downloadDir(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("path", getDownloadDir(getContext()).getAbsolutePath());
        call.resolve(ret);
    }

    @PluginMethod
    public void defaultSavePath(PluginCall call) {
        String name = call.getString("name", "video.mp4");
        File dir = getDownloadDir(getContext());
        File target = uniqueFile(dir, sanitize(name));
        JSObject ret = new JSObject();
        ret.put("path", target.getAbsolutePath());
        call.resolve(ret);
    }

    @PluginMethod
    public void openFile(PluginCall call) {
        String path = call.getString("path");
        if (path == null || path.isEmpty()) {
            call.reject("缺少 path");
            return;
        }
        // resumeAt > 0：断点续传，保留已写内容并从该偏移继续；否则截断重建。
        // 注意不能用 call.getLong()：它只认 Java Long，而 JS 传进来的数字经 org.json
        // 反序列化后是 Integer/Double，getLong 会静默返回默认值 0——表现为「续传永远
        // 从头写」，踩过一次坑。
        long resumeAtValue = 0L;
        Object rawResume = call.getData().opt("resumeAt");
        if (rawResume instanceof Number) resumeAtValue = ((Number) rawResume).longValue();
        final long resumeAt = resumeAtValue;
        IO.execute(() -> {
            try {
                File f = new File(path);
                File parent = f.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    call.reject("无法创建目录: " + parent.getAbsolutePath());
                    return;
                }
                RandomAccessFile raf = new RandomAccessFile(f, "rw");
                long position = 0L;
                long fileLen = raf.length();
                if (resumeAt > 0 && fileLen >= resumeAt) {
                    // 截到断点边界：断点之后可能写过半片（写入成功但断点没来得及落库），
                    // 留着会让 MP4 出现半截 moof/mdat，播放到该处解析失败
                    raf.setLength(resumeAt);
                    raf.seek(resumeAt);
                    position = resumeAt;
                    Log.i(TAG, "续传打开 " + f.getName() + " @" + resumeAt);
                } else if (resumeAt > 0 && fileLen > 0) {
                    // 断点「超前」于文件实际大小：JS 侧的 bytesWritten 累加与底层 raf.write
                    // 落盘存在竞态，进程被强杀时最后一次 checkpoint 记下的是「预期字节」而非
                    // 「真实落盘字节」，于是 resumeAt > fileLen。此时绝不能 setLength(0)
                    // 从头重写（用户反馈的「续传又从第 1 片开始」），而是从文件真实末尾
                    // 接着写，并把真实 position 回给前端，由前端校正分片序号。
                    raf.seek(fileLen);
                    position = fileLen;
                    Log.w(TAG, "断点超前于文件（length=" + fileLen + ", resumeAt=" + resumeAt
                            + "），按文件真实末尾 @" + fileLen + " 续写");
                } else {
                    // 文件不存在或为空：从头写
                    raf.setLength(0);
                    raf.seek(0);
                    if (resumeAt > 0) {
                        Log.w(TAG, "文件为空，忽略断点 " + resumeAt + "，从头写");
                    }
                }
                String id = "f" + seq.incrementAndGet() + "_" + System.nanoTime();
                handles.put(id, raf);
                JSObject ret = new JSObject();
                ret.put("id", id);
                ret.put("position", position);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("打开文件失败: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void writeFile(PluginCall call) {
        String id = call.getString("id");
        String data = call.getString("data");
        if (id == null || data == null) {
            call.reject("缺少 id/data");
            return;
        }
        IO.execute(() -> {
            RandomAccessFile raf = handles.get(id);
            if (raf == null) {
                call.reject("写入句柄已失效，请重新开始下载");
                return;
            }
            try {
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                raf.seek(raf.length());
                raf.write(bytes);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("写入失败: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void closeFile(PluginCall call) {
        String id = call.getString("id");
        RandomAccessFile raf = id != null ? handles.remove(id) : null;
        if (raf != null) {
            try {
                raf.close();
            } catch (Exception ignore) {
                // 关闭失败不影响调用方
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void deleteFile(PluginCall call) {
        String path = call.getString("path");
        if (path == null || path.isEmpty()) {
            call.reject("缺少 path");
            return;
        }
        IO.execute(() -> {
            try {
                File f = new File(path);
                boolean ok = !f.exists() || f.delete();
                JSObject ret = new JSObject();
                ret.put("ok", ok);
                if (!ok) ret.put("error", "文件删除失败（可能被占用）");
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("删除失败: " + e.getMessage());
            }
        });
    }

    /**
     * 下载完成后把 fMP4 原地转成 progressive MP4。
     * mux.js 产物是 moov(mvex)+moof/mdat，App 内 Chromium 能播但很多系统播放器
     * 只解析首个 fragment（约 1 秒）就结束。转换只改 box 类型并在末尾追加 moov，
     * 不搬动 mdat 数据，1GB 文件也能在几秒内完成。
     */
    @PluginMethod
    public void finalizeMp4(PluginCall call) {
        String path = call.getString("path");
        if (path == null || path.isEmpty()) {
            call.reject("缺少 path");
            return;
        }
        IO.execute(() -> {
            RandomAccessFile raf = null;
            try {
                File f = new File(path);
                if (!f.exists() || f.length() < 1024) {
                    call.reject("文件不存在或过小: " + path);
                    return;
                }
                raf = new RandomAccessFile(f, "rw");
                Fmp4ToMp4.Result r = Fmp4ToMp4.convert(raf);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("samples", r.sampleCount);
                ret.put("moovSize", r.newMoovSize);
                call.resolve(ret);
            } catch (Exception e) {
                Log.e(TAG, "finalizeMp4 失败: " + e.getMessage(), e);
                call.reject("MP4 兼容化失败: " + e.getMessage());
            } finally {
                if (raf != null) {
                    try { raf.close(); } catch (Exception ignore) { }
                }
            }
        });
    }

    /** 供调试/校验：文件是否存在及大小 */
    @PluginMethod
    public void stat(PluginCall call) {
        String path = call.getString("path");
        File f = new File(path == null ? "" : path);
        JSObject ret = new JSObject();
        ret.put("exists", f.exists());
        ret.put("size", f.exists() ? f.length() : 0L);
        call.resolve(ret);
    }

    /** 防止文件名带路径分隔符/非法字符导致写到自己不想写的位置 */
    private static String sanitize(String name) {
        String s = name == null ? "video" : name;
        s = s.replaceAll("[\\\\/:*?\"<>|\\r\\n\\t]", "_").trim();
        if (s.isEmpty()) s = "video";
        if (s.length() > 120) {
            int dot = s.lastIndexOf('.');
            String ext = dot > 0 && s.length() - dot <= 6 ? s.substring(dot) : "";
            s = s.substring(0, 120 - ext.length()) + ext;
        }
        return s;
    }

    /** 同名文件已存在时追加 (1)(2)…，避免互相覆盖 */
    private static File uniqueFile(File dir, String name) {
        File f = new File(dir, name);
        if (!f.exists()) return f;
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 1; i < 1000; i++) {
            File c = new File(dir, base + " (" + i + ")" + ext);
            if (!c.exists()) return c;
        }
        return new File(dir, base + "_" + System.currentTimeMillis() + ext);
    }
}
