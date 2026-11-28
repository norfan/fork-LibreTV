import { IS_NATIVE_APP } from './native-env';

/**
 * 手机端（Capacitor/Android）文件能力桥。
 *
 * 下载/播放/删除这套逻辑原本只对 Electron 桌面端开放（window.libretv 由预加载脚本注入）。
 * Android WebView 里既没有 showSaveFilePicker，也没有 blob: 下载，
 * 旧代码会退回「内存聚合 Blob + <a download>」：整集视频堆在 JS 内存里，
 * 轻则卡死、重则直接失败，而且没有 savedPath，下载管理里连播放/删除按钮都不渲染。
 *
 * 这里把原生插件 NativeFiles 适配成与桌面端**同一形状**的 window.libretv，
 * 于是 download-saver / download-manager 的落盘、续传、删除逻辑可以完全复用，
 * 只多一个 isNativeFs 标记用于区分「桌面 Electron」与「手机原生」。
 */

interface NativeFilesPlugin {
  downloadDir(): Promise<{ path: string }>;
  defaultSavePath(o: { name: string }): Promise<{ path: string }>;
  openFile(o: { path: string; resumeAt?: number }): Promise<{ id: string; position?: number }>;
  writeFile(o: { id: string; data: string }): Promise<{ ok?: boolean }>;
  closeFile(o: { id: string }): Promise<{ ok?: boolean }>;
  deleteFile(o: { path: string }): Promise<{ ok?: boolean; error?: string }>;
  stat(o: { path: string }): Promise<{ exists: boolean; size: number }>;
  finalizeMp4?(o: { path: string }): Promise<{ ok?: boolean; samples?: number; moovSize?: number }>;
}

interface NativeBridge {
  isDesktop: boolean;
  isNativeFs: true;
  defaultSavePath(name: string): Promise<string>;
  downloadDir(): Promise<string>;
  /** 打开写入句柄；resumeAt>0 时接着该偏移写，返回实际起点（文件不匹配则为 0） */
  openFile(path: string, resumeAt?: number): Promise<{ id: string; position: number }>;
  writeFile(id: string, data: Uint8Array): Promise<boolean>;
  closeFile(id: string): Promise<boolean>;
  deleteFile(path: string): Promise<{ ok?: boolean; error?: string }>;
  stat(path: string): Promise<{ exists: boolean; size: number }>;
  /** 下载完成后把 fMP4 转成 progressive MP4（系统播放器兼容）；非原生端无操作 */
  finalizeMp4?(path: string): Promise<{ ok?: boolean; samples?: number; moovSize?: number; error?: string }>;
}

function getPlugin(): NativeFilesPlugin | undefined {
  return (window as unknown as { Capacitor?: { Plugins?: { NativeFiles?: NativeFilesPlugin } } })
    .Capacitor?.Plugins?.NativeFiles;
}

/**
 * Uint8Array → base64。
 * 分片常有 1~2MB，`String.fromCharCode(...u8)` 会因参数数量超限抛错，
 * 必须按块转换（0x8000 是各浏览器 apply 的安全块大小）。
 */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + CHUNK) as unknown as number[]
    );
  }
  return btoa(binary);
}

let installed = false;

/**
 * 安装手机端 window.libretv 垫片（幂等；非原生环境什么都不做）。
 * 需在挂载后尽早调用（providers），下载/播放都依赖它。
 */
export function installNativeFsBridge(): void {
  if (!IS_NATIVE_APP || installed) return;
  const plugin = getPlugin();
  if (!plugin) {
    // 插件未注册（旧 APK / 插件编译失败）：不要抛错，让下载走原有降级路径并给出明确提示
    console.warn('[native-fs] NativeFiles 插件不可用，下载将退回内存模式');
    return;
  }

  const bridge: NativeBridge = {
    isDesktop: false,
    isNativeFs: true,
    async defaultSavePath(name) {
      return (await plugin.defaultSavePath({ name })).path;
    },
    async downloadDir() {
      return (await plugin.downloadDir()).path;
    },
    async openFile(path, resumeAt) {
      const r = await plugin.openFile({ path, resumeAt: resumeAt ?? 0 });
      return { id: r.id, position: r.position ?? 0 };
    },
    async writeFile(id, data) {
      const res = await plugin.writeFile({ id, data: toBase64(data) });
      return res?.ok !== false;
    },
    async closeFile(id) {
      const res = await plugin.closeFile({ id });
      return res?.ok !== false;
    },
    async deleteFile(path) {
      try {
        return await plugin.deleteFile({ path });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async stat(path) {
      try {
        return await plugin.stat({ path });
      } catch {
        return { exists: false, size: 0 };
      }
    },
    async finalizeMp4(path) {
      if (typeof plugin.finalizeMp4 !== 'function') return { ok: false };
      try {
        return await plugin.finalizeMp4({ path });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };

  (window as unknown as { libretv?: unknown }).libretv = bridge;
  installed = true;
}
