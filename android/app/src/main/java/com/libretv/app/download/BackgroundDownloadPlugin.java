package com.libretv.app.download;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** JS 侧控制下载保活前台服务（见 DownloadForegroundService 注释） */
@CapacitorPlugin(name = "BackgroundDownload")
public class BackgroundDownloadPlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        DownloadForegroundService.start(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        DownloadForegroundService.stop(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void update(PluginCall call) {
        String title = call.getString("title");
        // 用 Number 读取：JS 数字经 org.json 反序列化是 Integer/Double，getInt 对 Double 会返回 0
        int progress = -1;
        Object raw = call.getData().opt("progress");
        if (raw instanceof Number) progress = ((Number) raw).intValue();
        DownloadForegroundService.update(getContext(), title, progress);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }
}
