'use strict';

/**
 * LibreTV 桌面端主进程。
 * 职责：
 *   1. 同一进程内启动内置 Next.js standalone 服务（require('./server.js')）；
 *   2. 无边框窗口 + 顶部标签栏（兼作拖拽区与窗口控制），内容区为多个 BrowserView 标签页，
 *      后台标签离屏保活以便视频在切换标签时继续播放；
 *   3. 下载桥接：桌面端把视频分片流式直写用户所选文件，彻底解决 blob 下载 0kb 问题。
 *
 * 鉴权由服务端 DESKTOP=1 模式绕过（见 src/lib/auth.ts），登录页不会弹出。
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');

// 致命错误兜底：弹窗提示用户，避免静默退出
function showFatal(title, err) {
  try {
    const { dialog } = require('electron');
    dialog.showErrorBox(title, String((err && err.message) || err));
  } catch (_) { /* ignore */ }
}

// —— 读取桌面端内置环境（密码 + 预置播放源），在启动内置服务前注入 ——
let desktopEnv = {};
try {
  desktopEnv = JSON.parse(fs.readFileSync(path.join(__dirname, 'desktop-env.json'), 'utf8'));
} catch (e) {
  desktopEnv = {};
}

// 桌面端模式：跳过登录鉴权；仅监听本机回环地址
process.env.DESKTOP = '1';
process.env.HOSTNAME = '127.0.0.1';
process.env.NODE_ENV = 'production';
if (desktopEnv.PASSWORD) process.env.PASSWORD = desktopEnv.PASSWORD;
if (desktopEnv.DEFAULT_LIVE_SOURCES) process.env.DEFAULT_LIVE_SOURCES = desktopEnv.DEFAULT_LIVE_SOURCES;
if (desktopEnv.DEFAULT_SUBSCRIPTIONS) process.env.DEFAULT_SUBSCRIPTIONS = desktopEnv.DEFAULT_SUBSCRIPTIONS;

// 加载 Electron API（运行时内置模块）
const { app, BrowserWindow, BrowserView, shell, dialog, Menu, session, ipcMain, protocol } = require('electron');
if (!app) {
  showFatal('启动失败', '无法加载 Electron 运行环境，请确认安装包完整。');
  process.exit(1);
}

// —— 便携化：把 userData 放到安装目录（exe 同级 data/），让数据跟着程序走 ——
// 说明：
//   * 必须在 app ready 之前设置，且要早于任何读取 userData 的逻辑（session、窗口状态等）；
//   * 安装目录不可写时（如装到 Program Files 且未提权）自动回退系统目录，不影响启动；
//   * 逃生开关：设置环境变量 LIBRETV_PORTABLE=0 可强制使用系统目录。
const PORTABLE_DIR_NAME = 'data';
/** 需要从旧目录迁移的小体量子目录（不含大体量视频缓存） */
const PORTABLE_MIGRATE_DIRS = ['Local Storage', 'IndexedDB'];
let portableMigration = null;

function isDirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 可写验证：未提权时 mkdir 可能成功但写文件失败
    const probe = path.join(dir, '.write-test');
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch (_e) {
    return false;
  }
}

function setupPortableUserData() {
  if (process.env.LIBRETV_PORTABLE === '0') return;
  // 开发模式：exe 位于 node_modules/electron/dist，不能当作安装目录
  if (!app.isPackaged) return;

  let systemUserData;
  try {
    systemUserData = app.getPath('userData');
  } catch (_e) {
    return;
  }

  try {
    const portableDir = path.join(path.dirname(app.getPath('exe')), PORTABLE_DIR_NAME);
    if (path.resolve(portableDir) === path.resolve(systemUserData)) return;
    if (!isDirWritable(portableDir)) {
      console.warn('[portable] 安装目录不可写，回退系统数据目录: ' + systemUserData);
      return;
    }
    app.setPath('userData', portableDir);
    // 首次切换：旧目录存在数据则登记待迁移（实际复制在 ready 后执行）
    if (fs.existsSync(systemUserData)) {
      portableMigration = { from: systemUserData, to: portableDir };
    }
  } catch (e) {
    console.warn('[portable] 初始化失败，使用系统数据目录: ' + ((e && e.message) || e));
  }
}

/** 迁移设置与历史：仅复制小体量子目录，视频缓存留在旧目录、用到时重新缓存 */
function runPortableMigration() {
  if (!portableMigration) return;
  const { from, to } = portableMigration;
  portableMigration = null;
  for (const name of PORTABLE_MIGRATE_DIRS) {
    const src = path.join(from, name);
    const dst = path.join(to, name);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      fs.cpSync(src, dst, { recursive: true });
      console.log('[portable] 已迁移 ' + name + ' → ' + dst);
    } catch (e) {
      console.warn('[portable] 迁移 ' + name + ' 失败: ' + ((e && e.message) || e));
    }
  }
}

setupPortableUserData();

// 移除原生菜单（File/Edit/View…）：无边框 + 无菜单后，视频全屏即为真正全屏
Menu.setApplicationMenu(null);

// 本地文件协议（应用内播放已下载视频用）：须在 app ready 前注册为特权协议，
// 否则 <video> 无法以流式（stream/cors）方式从 http 页面加载它
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'libretv-file',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let mainWindow = null;
let serverPort = 8080;

// —— 标签系统状态 ——
let tabbarView = null;
const tabs = []; // { id, view, url, title }
let activeTabId = null;
let tabCounter = 0;
let tabbarHidden = false; // HTML 全屏时隐藏标签栏
const TABBAR_H = 40;

// 下载直写文件句柄（桌面端桥接）
const fileHandles = new Map();
let fileCounter = 0;

/** 找一个未被占用的端口（从 8080 起，最多尝试 50 个） */
function getFreePort(preferred, maxTries) {
  return new Promise((resolve, reject) => {
    if (maxTries <= 0) return reject(new Error('未找到可用端口'));
    const srv = net.createServer();
    srv.once('error', () =>
      srv.close(() => resolve(getFreePort(preferred + 1, maxTries - 1)))
    );
    srv.listen(preferred, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** 轮询等待服务就绪 */
function waitForServer(url, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) reject(new Error('服务启动超时'));
        else setTimeout(tick, 300);
      });
    };
    tick();
  });
}

/** 布局：标签栏置顶，活动标签占内容区，其余离屏保活 */
function relayout() {
  if (!mainWindow) return;
  const [w, h] = mainWindow.getContentSize();
  if (!tabbarHidden && tabbarView) {
    tabbarView.setBounds({ x: 0, y: 0, width: w, height: TABBAR_H });
  }
  const cy = tabbarHidden ? 0 : TABBAR_H;
  const ch = tabbarHidden ? h : h - TABBAR_H;
  for (const t of tabs) {
    if (t.id === activeTabId) t.view.setBounds({ x: 0, y: cy, width: w, height: ch });
    else t.view.setBounds({ x: -10000, y: 0, width: w, height: ch }); // 离屏保活（后台继续播放）
  }
}

/** 通知标签栏刷新标签列表 */
function broadcastTabs() {
  if (!tabbarView) return;
  const payload = {
    activeId: activeTabId,
    tabs: tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })),
  };
  try { tabbarView.webContents.send('libretv:tabs:state', payload); } catch (_) { /* ignore */ }
}

/** 判定是否外部链接（仅本机内置服务视为内部） */
function isExternalUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    if (u.hostname === '127.0.0.1' && String(u.port) === String(serverPort)) return false;
    return true;
  } catch {
    return true;
  }
}

/** 导航输入归一化：补全协议或拼回本机基地址 */
function normalizeNavInput(input, base) {
  input = (input || '').trim();
  if (!input) return null;
  if (/^https?:\/\//i.test(input)) return input;
  if (input.startsWith('/')) return base + input;
  return 'https://' + input;
}

/** 新建一个内容标签页 */
function createTab(url, opts = {}) {
  const id = 'tab_' + (++tabCounter);
  const view = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
    },
  });
  view.webContents.on('page-title-updated', (_e, title) => {
    const t = tabs.find((x) => x.id === id);
    if (t) { t.title = title || t.title; broadcastTabs(); }
  });
  // 加载状态兜底：page-title-updated 仅在 document.title 实际变化时触发，
  // Next.js 的 title 由 metadata 写死，reload 前后文本相同则事件不发——
  // 「加载中…」会残留。用 loading 事件驱动：开始加载置位，结束同步真实标题。
  view.webContents.on('did-start-loading', () => {
    const t = tabs.find((x) => x.id === id);
    if (t) { t.title = '加载中…'; broadcastTabs(); }
  });
  view.webContents.on('did-stop-loading', () => {
    const t = tabs.find((x) => x.id === id);
    if (!t) return;
    // getTitle() 取当前 document.title（含 SPA 客户端更新后的值）；为空回退 URL
    t.title = view.webContents.getTitle() || t.url || '新标签页';
    broadcastTabs();
  });
  // 新窗口请求（target=_blank / window.open）：内部链接新开标签页，外部用系统浏览器打开
  view.webContents.setWindowOpenHandler(({ url: u }) => {
    if (isExternalUrl(u)) shell.openExternal(u);
    else createTab(u);
    return { action: 'deny' };
  });
  tabs.push({ id, view, url, title: '加载中…' });
  try { view.webContents.loadURL(url); } catch (_e) { /* ignore */ }
  try { mainWindow.addBrowserView(view); } catch (_e) { /* ignore */ }
  setActiveTab(id, opts.silent);
  return id;
}

/** 切换活动标签 */
function setActiveTab(id, silent) {
  if (!tabs.find((t) => t.id === id)) return;
  activeTabId = id;
  relayout();
  if (!silent) broadcastTabs();
}

/** 关闭标签 */
function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const t = tabs[idx];
  try { mainWindow.removeBrowserView(t.view); } catch (_e) { /* ignore */ }
  try { t.view.webContents.destroy(); } catch (_e) { /* ignore */ }
  tabs.splice(idx, 1);
  if (activeTabId === id) {
    if (tabs.length > 0) setActiveTab(tabs[Math.max(0, idx - 1)].id);
    else createTab(`http://127.0.0.1:${serverPort}/`); // 兜底：至少保留一个首页标签
  }
  broadcastTabs();
}

/** 创建窗口（无边框 + 标签栏 + 首个内容标签） */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 860,
    minHeight: 600,
    title: 'LibreTV',
    backgroundColor: '#0b101a',
    show: false,
    frame: false, // 无边框：标签栏兼作拖拽区与窗口控制；全屏即真正全屏
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  // 标签栏视图（本地 HTML，承载标签 UI 与窗口控制）
  tabbarView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  tabbarView.webContents.loadFile(path.join(__dirname, 'tabbar.html'));
  try { mainWindow.addBrowserView(tabbarView); } catch (_e) { /* ignore */ }

  mainWindow.on('resize', relayout);
  // HTML 全屏（播放器内全屏）时隐藏标签栏，使视频真正铺满整个窗口
  mainWindow.on('enter-html-full-screen', () => { tabbarHidden = true; relayout(); });
  mainWindow.on('leave-html-full-screen', () => { tabbarHidden = false; relayout(); });

  // 首个内容标签页在「内置服务就绪后」由主进程创建（见 app.whenReady 末尾），
  // 此处先定位标签栏，使窗口显示时即可见标签栏与「启动中」提示，避免黑屏/长时间无反馈。
  relayout();

  // 显示窗口（双重保险：ready-to-show 与超时兜底，避免无边框窗口偶发不显示）
  mainWindow.once('ready-to-show', () => { if (mainWindow && !mainWindow.isVisible()) mainWindow.show(); });
  setTimeout(() => { if (mainWindow && !mainWindow.isVisible()) mainWindow.show(); }, 800);
}

// —— IPC：标签系统 ——
function registerIpc() {
  ipcMain.on('libretv:tabs:new', () => { createTab(`http://127.0.0.1:${serverPort}/`); });
  ipcMain.on('libretv:tabs:switch', (_e, id) => { setActiveTab(id); });
  ipcMain.on('libretv:tabs:close', (_e, id) => { closeTab(id); });
  ipcMain.on('libretv:tabs:request-state', () => { broadcastTabs(); });
  // 手动刷新当前活动标签（标签栏刷新按钮；页面内 F5 由 BrowserView 默认行为处理）
  // 「加载中…」由 did-start-loading 自动置位，did-stop-loading 同步真实标题
  ipcMain.on('libretv:tabs:reload', () => {
    const t = tabs.find((x) => x.id === activeTabId);
    if (!t) return;
    try { t.view.webContents.reload(); } catch (_e) { /* ignore */ }
  });
  ipcMain.on('libretv:tabs:navigate', (_e, id, input) => {
    const t = tabs.find((x) => x.id === id);
    if (!t) return;
    const url = normalizeNavInput(input, `http://127.0.0.1:${serverPort}`);
    if (url) {
      t.url = url;
      try { t.view.webContents.loadURL(url); } catch (_e) { /* ignore */ }
      broadcastTabs();
    }
  });

  // —— IPC：窗口控制（无边框下由标签栏按钮触发）——
  ipcMain.on('libretv:window:min', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.on('libretv:window:max', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('libretv:window:close', () => { if (mainWindow) mainWindow.close(); });
  ipcMain.on('libretv:window:toggle-fullscreen', () => {
    if (!mainWindow) return;
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    else mainWindow.setFullScreen(true);
  });

  // —— IPC：下载直写桥接（桌面端：分片流式写入默认下载目录，无弹窗）——
  /** 默认下载目录：优先 exe 同级 download/（安装目录）；不可写时回退 userData/download */
  function resolveDownloadDir() {
    const candidates = [];
    try { candidates.push(path.join(path.dirname(app.getPath('exe')), 'download')); } catch (_e) { /* ignore */ }
    try { candidates.push(path.join(app.getPath('userData'), 'download')); } catch (_e) { /* ignore */ }
    for (const dir of candidates) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        // 可写验证：Program Files 未提权时 mkdir 可能成功但写文件失败
        const probeFile = path.join(dir, '.write-test');
        fs.writeFileSync(probeFile, '');
        fs.unlinkSync(probeFile);
        return dir;
      } catch (_e) { /* 尝试下一个候选 */ }
    }
    return candidates[candidates.length - 1] || path.join(process.cwd(), 'download');
  }

  /** 文件名净化：去掉路径分隔符与控制字符，防止越权写入 */
  function sanitizeFileName(name) {
    const raw = typeof name === 'string' ? name : '';
    const cleaned = raw
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/^\.+/, '_')
      .trim()
      .slice(0, 120);
    return cleaned || 'libretv-download';
  }

  /** 冲突时自动追加 (n) */
  function uniqueFilePath(dir, name) {
    let target = path.join(dir, name);
    if (!fs.existsSync(target)) return target;
    const ext = path.extname(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    let n = 1;
    do {
      target = path.join(dir, `${stem}(${n})${ext}`);
      n++;
    } while (fs.existsSync(target));
    return target;
  }

  // 默认保存路径（无弹窗）：安装目录下 download/，文件名冲突自动追加 (n)
  ipcMain.handle('libretv:default-save-path', async (_e, defaultName) => {
    return uniqueFilePath(resolveDownloadDir(), sanitizeFileName(defaultName));
  });
  // 默认下载目录（供界面展示「文件下载到哪里」）
  ipcMain.handle('libretv:download-dir', async () => resolveDownloadDir());
  ipcMain.handle('libretv:open-file', async (_e, filePath) => {
    const fh = await fs.promises.open(filePath, 'w'); // 截断写（断点续传由上层重跑整集覆盖）
    const id = 'f' + (++fileCounter);
    fileHandles.set(id, fh);
    return id;
  });
  ipcMain.handle('libretv:write-file', async (_e, id, data) => {
    const fh = fileHandles.get(id);
    if (!fh) throw new Error('文件句柄已失效，请重新下载');
    await fh.write(Buffer.from(data));
    return true;
  });
  ipcMain.handle('libretv:close-file', async (_e, id) => {
    const fh = fileHandles.get(id);
    if (!fh) return;
    try { await fh.close(); } catch (_e) { /* ignore */ }
    fileHandles.delete(id);
    return true;
  });

  // 删除本地文件（下载管理内手动删除）：**直接硬删除**（用户明确要求不进回收站，不可恢复）。
  // 调用方（前端）已做二次确认并告知不可恢复
  ipcMain.handle('libretv:delete-file', async (_e, filePath) => {
    if (typeof filePath !== 'string' || !filePath) return { error: '无效路径' };
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return { error: '不是文件' };
      fs.unlinkSync(filePath);
      return { ok: true };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  });

  // 用系统默认程序打开本地文件（保留能力：如个别格式应用内播不了时可由界面选用）
  ipcMain.handle('libretv:open-path', async (_e, filePath) => {
    if (typeof filePath !== 'string' || !filePath) return { error: '无效路径' };
    const err = await shell.openPath(filePath);
    return err ? { error: err } : { ok: true };
  });

  // 在资源管理器中定位并选中文件（下载完成后「找不到文件在哪」时的快捷入口）
  ipcMain.handle('libretv:show-item-in-folder', async (_e, filePath) => {
    if (typeof filePath !== 'string' || !filePath) return { error: '无效路径' };
    try {
      shell.showItemInFolder(filePath);
      return { ok: true };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  });
}

// —— 本地文件协议 libretv-file://play/<base64url 路径> ——
// 用途：应用内播放页 <video> 直接读取已下载视频，不经过系统播放器。
// 前端只做 base64url 编码，路径解析（含盘符/反斜杠/中文）全部在主进程完成。
const LOCAL_MEDIA_EXT = new Set([
  '.mp4', '.m4v', '.mkv', '.webm', '.mov', '.ts', '.m2ts', '.mts',
  '.avi', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp', '.ogg', '.ogv',
]);
const MIME_BY_EXT = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4',
  '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.mts': 'video/mp2t',
  '.avi': 'video/x-msvideo', '.flv': 'video/x-flv', '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.3gp': 'video/3gpp',
  '.ogv': 'video/ogg', '.ogg': 'video/ogg',
};

/** 按扩展名 + 文件头嗅探 MIME（下载器固定输出 MP4 容器，扩展名可能是 .ts） */
function sniffMime(filePath, ext) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (buf.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4'; // ISO-BMFF
    if (buf[0] === 0x47 && buf[1] === 0x40) return 'video/mp2t'; // MPEG-TS 同步字节
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/x-matroska';
  } catch (_e) { /* 读取失败按扩展名兜底 */ }
  return MIME_BY_EXT[ext] || 'video/mp4';
}

/** 注册 libretv-file 协议处理器（含 Range 支持，供 <video> 拖拽进度） */
function registerLocalFileProtocol() {
  protocol.handle('libretv-file', (request) => {
    let filePath = '';
    try {
      const u = new URL(request.url);
      const b64 = u.pathname.replace(/^\/+/, '');
      filePath = Buffer.from(b64, 'base64url').toString('utf8');
    } catch (_e) {
      return new Response('Bad Request', { status: 400 });
    }
    const ext = path.extname(filePath).toLowerCase();
    // 仅放行已知媒体扩展名，避免该协议被用来读取任意本地文件
    if (!filePath || !LOCAL_MEDIA_EXT.has(ext)) {
      return new Response('Forbidden', { status: 403 });
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
      if (!stat.isFile()) return new Response('Not Found', { status: 404 });
    } catch (_e) {
      return new Response('Not Found', { status: 404 });
    }

    const mime = sniffMime(filePath, ext);
    const baseHeaders = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    };

    // HEAD（播放页取文件大小）：只回响应头，不带主体
    if (request.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { ...baseHeaders, 'Content-Length': String(stat.size) },
      });
    }

    // Range 请求（<video> 拖拽/元数据加载会发）：返回 206 + 分段流
    const range = request.headers.get('range');
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        const size = stat.size;
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : size - 1;
        if (Number.isNaN(start) || Number.isNaN(end)) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
        }
        if (start >= size) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
        }
        if (end >= size) end = size - 1;
        const len = end - start + 1;
        try {
          const stream = fs.createReadStream(filePath, { start, end });
          return new Response(require('stream').Readable.toWeb(stream), {
            status: 206,
            headers: {
              ...baseHeaders,
              'Content-Range': `bytes ${start}-${end}/${size}`,
              'Content-Length': String(len),
            },
          });
        } catch (_e) {
          return new Response('Range Error', { status: 500 });
        }
      }
    }

    try {
      const stream = fs.createReadStream(filePath);
      return new Response(require('stream').Readable.toWeb(stream), {
        status: 200,
        headers: { ...baseHeaders, 'Content-Length': String(stat.size) },
      });
    } catch (_e) {
      return new Response('Read Error', { status: 500 });
    }
  });
}

// 单实例：避免双击多次启动多个进程
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // 便携目录首次启用：搬迁旧的设置与观看历史（必须在创建窗口/session 之前）
    runPortableMigration();
    registerIpc();
    registerLocalFileProtocol();
    try {
      serverPort = await getFreePort(8080, 50);
    } catch (e) {
      dialog.showErrorBox('端口占用', '无法找到可用端口启动内置服务，请关闭占用 8080 端口的程序后重试。');
      app.quit();
      return;
    }
    process.env.PORT = String(serverPort);

    // 先创建并显示窗口（标签栏显示「启动中」），避免等待服务期间长时间黑屏/无反馈
    createWindow();

    // 在同一进程内启动 Next standalone 服务
    try {
      require('./server.js');
    } catch (e) {
      dialog.showErrorBox('服务启动失败', String((e && e.message) || e));
      app.quit();
      return;
    }

    try {
      await waitForServer(`http://127.0.0.1:${serverPort}/api/status`, 20000);
    } catch (e) {
      dialog.showErrorBox('服务启动超时', '内置服务未能在预期时间内就绪，请重试或联系开发者。');
      app.quit();
      return;
    }

    // 内置服务就绪后再创建首个内容标签页（首页）
    createTab(`http://127.0.0.1:${serverPort}/`);
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
