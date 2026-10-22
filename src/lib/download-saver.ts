/**
 * 下载文件的保存目标：
 * - 桌面端（Electron）：主进程桥接把分片流式直写**默认下载目录**
 *   （安装目录下 download/，无弹窗；不可写时回退 userData/download）；
 * - Chromium（Edge/Chrome）：showSaveFilePicker 边下边写盘（FS Access API），
 *   必须在**用户手势内**调用（点击处理器的同步栈中）；
 * - 其余环境：内存聚合为 Blob 后触发浏览器下载（>500MB 时让用户确认）。
 *
 * 有意不做 StreamSaver（mitm.html + SW 中转）：云平台域名下 SW 注册受限，
 * 复杂度高、收益边际——大文件场景建议直接使用 FS Access 浏览器。
 */

export interface SaveTarget {
  /** 'fs' = 磁盘直写；'memory' = 内存聚合 */
  kind: 'fs' | 'memory';
  /** 磁盘直写时的最终落盘绝对路径（桌面端/FS Access 可提供；用于下载完成后向用户展示） */
  path?: string;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export function supportsFileSystemAccess(): boolean {
  return typeof window !== 'undefined' && 'showSaveFilePicker' in window;
}

/**
 * 是否存在「原生直写」桥：Electron 主进程（isDesktop）或
 * Android 原生插件垫片（isNativeFs，见 native-fs.ts）。
 * 两者都提供 defaultSavePath/openFile/writeFile/closeFile/deleteFile 同一套接口。
 */
export function hasNativeWriteBridge(): boolean {
  if (typeof window === 'undefined') return false;
  const b = (window as unknown as { libretv?: { isDesktop?: boolean; isNativeFs?: boolean } }).libretv;
  return !!(b?.isDesktop || b?.isNativeFs);
}

export function detectSavingCapability(): 'fs-access' | 'memory' {
  // 桌面端（Electron 预加载注入 window.libretv.isDesktop）：走主进程直写桥接，等同磁盘直写
  // 手机端（Capacitor）：window.libretv 由 native-fs.ts 垫片注入（isNativeFs），同样直写
  if (hasNativeWriteBridge()) {
    return 'fs-access';
  }
  return supportsFileSystemAccess() ? 'fs-access' : 'memory';
}

export class UserCancelledError extends Error {
  constructor() {
    super('用户取消了保存');
  }
}

function memoryTarget(filename: string, confirmOverBytes = 500 * 1024 * 1024): SaveTarget {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let done = false;
  const flush = () => {
    if (done) return;
    done = true;
    const blob = new Blob(chunks.map((c) => c.buffer as ArrayBuffer));
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
  return {
    kind: 'memory',
    async write(data) {
      if (done) return;
      bytes += data.byteLength;
      if (bytes > confirmOverBytes && bytes - data.byteLength <= confirmOverBytes) {
        if (!window.confirm(`下载体积已超过 ${Math.round(confirmOverBytes / 1024 / 1024)}MB，继续将暂存在内存中，可能导致页面卡顿。是否继续？`)) {
          throw new Error('用户取消了下载（内存超限）');
        }
      }
      chunks.push(data);
    },
    async close() {
      flush();
    },
    async abort() {
      done = true;
      chunks.length = 0;
    },
  };
}

/**
 * 桌面端：按指定路径打开流式直写目标（默认目录新建 / 刷新恢复复用同一路径）。
 * abort 时关闭句柄并删除残file；close 之后绝不再删（防“完成瞬间取消误删成品”竞态）。
 */
export async function openDesktopWriteTarget(filePath: string): Promise<SaveTarget> {
  const libretv = (window as unknown as {
    libretv: {
      openFile: (path: string) => Promise<string>;
      writeFile: (id: string, data: Uint8Array) => Promise<boolean>;
      closeFile: (id: string) => Promise<boolean>;
      deleteFile: (path: string) => Promise<{ ok?: boolean; error?: string }>;
    };
  }).libretv;
  if (!libretv || typeof libretv.openFile !== 'function') {
    throw new Error('本地保存桥接未就绪，请重启应用后重试');
  }
  const fhId = await libretv.openFile(filePath);
  let finished = false;
  return {
    kind: 'fs',
    path: filePath,
    async write(data) {
      if (finished) throw new Error('保存已结束，无法继续写入');
      await libretv.writeFile(fhId, data);
    },
    async close() {
      if (finished) return;
      finished = true;
      await libretv.closeFile(fhId);
    },
    async abort() {
      if (finished) return;
      finished = true;
      try { await libretv.closeFile(fhId); } catch { /* 忽略 */ }
      try { await libretv.deleteFile(filePath); } catch { /* 忽略 */ }
    },
  };
}

/**
 * 选择保存目标并打开写入流。showSaveFilePicker 必须在用户手势内调用，
 * 因此本函数应在点击处理器里被 await（调用方负责）。
 * 用户取消文件选择器时抛出 UserCancelledError。
 *
 * @param preferredPath 桌面端恢复下载时传入已记录的保存路径（复用同一文件，不弹窗也不生成新文件名）
 */
export async function pickSaveTarget(filename: string, estimatedBytes?: number, preferredPath?: string): Promise<SaveTarget> {
  // 原生直写桥（Electron 主进程 / Android 原生插件）：
  // 桌面端落到安装目录 download/（无弹窗）；手机端落到 App 专属 Movies/LibreTV/
  if (hasNativeWriteBridge()) {
    const bridge = (window as unknown as {
      libretv: { defaultSavePath: (name: string) => Promise<string> };
    }).libretv;
    const filePath = preferredPath || (await bridge.defaultSavePath(filename));
    return openDesktopWriteTarget(filePath);
  }

  if (supportsFileSystemAccess()) {
    try {
      // Safari 会暴露 showSaveFilePicker 之外的旧实现；直接 try/catch 兜底
      const picker = (
        window as unknown as {
          showSaveFilePicker: (opts: {
            suggestedName: string;
          }) => Promise<{ createWritable: () => Promise<WritableStream> }>;
        }
      ).showSaveFilePicker;
      const handle = await picker({ suggestedName: filename });
      const writable = await handle.createWritable();
      const writer = writable.getWriter();
      return {
        kind: 'fs',
        async write(data) {
          await writer.write(data);
        },
        async close() {
          await writer.close();
        },
        async abort() {
          try {
            await writer.abort();
          } catch { /* 已关闭则忽略 */ }
        },
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new UserCancelledError();
      }
      // 文件选择失败（权限/环境）→ 落到内存聚合
    }
  }
  if (estimatedBytes && estimatedBytes > 500 * 1024 * 1024) {
    if (!window.confirm('该视频体积较大（未提供磁盘直写能力的环境），将暂存在内存中，可能导致页面卡顿。是否继续？')) {
      throw new UserCancelledError();
    }
  }
  return memoryTarget(filename);
}
