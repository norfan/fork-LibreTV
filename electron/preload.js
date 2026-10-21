'use strict';

/**
 * 桌面端预加载脚本（contextIsolation 隔离世界）。
 * 向渲染进程暴露 window.libretv：下载直写桥接 + 通用 IPC。
 * 同时服务于内容标签页与标签栏视图。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('libretv', {
  isDesktop: true,

  // —— 下载直写桥接 ——
  // 默认保存路径（无弹窗）：安装目录下 download/，文件名冲突自动追加 (n)，返回绝对路径
  defaultSavePath: (defaultName) => ipcRenderer.invoke('libretv:default-save-path', defaultName),
  // 默认下载目录（供界面展示「文件下载到哪里」）
  downloadDir: () => ipcRenderer.invoke('libretv:download-dir'),
  // 以截断方式打开文件，返回句柄 id
  openFile: (filePath) => ipcRenderer.invoke('libretv:open-file', filePath),
  // 写入分片（Uint8Array，经结构化克隆传递）
  writeFile: (id, data) => ipcRenderer.invoke('libretv:write-file', id, data),
  // 关闭文件
  closeFile: (id) => ipcRenderer.invoke('libretv:close-file', id),
  // 删除本地文件（**硬删除，不进回收站**；下载管理手动删除与取消/失败清残file共用）
  deleteFile: (filePath) => ipcRenderer.invoke('libretv:delete-file', filePath),

  // 用系统默认程序打开本地文件（个别格式应用内播不了时的兜底手段）
  openPath: (p) => ipcRenderer.invoke('libretv:open-path', p),

  // 在资源管理器中定位文件（下载完成后快速找到文件位置）
  showItemInFolder: (p) => ipcRenderer.invoke('libretv:show-item-in-folder', p),

  // —— 通用 IPC（标签栏使用）——
  ipcSend: (channel, ...args) => ipcRenderer.send(channel, ...args),
  ipcOn: (channel, cb) => {
    const listener = (_e, ...args) => cb(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
