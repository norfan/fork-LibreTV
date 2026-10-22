'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { useToast } from './toast';
import { db, type DownloadTaskEntry } from '@/lib/db';
import {
  PauseResumeController,
  clearDownloadChunks,
  runDownloadJob,
  type DownloadProgress,
} from '@/lib/m3u8-downloader';
import { detectSavingCapability, openDesktopWriteTarget, pickSaveTarget } from '@/lib/download-saver';

/**
 * 全局下载管理器（UI 采用本站 Drawer 模式）：
 * - 入口：header 下载图标 + 播放页「下载本集」（均派发 window 事件）；
 * - 并发：全局最多同时进行 3 个任务，其余排队（waiting）；
 * - 断点：已下载分片写入 Cache Storage（网络层断点）；
 * - 保存目标：桌面端为主进程流式直写（默认安装目录 download/，路径记录在任务里，
 *   刷新/重启后按原路径恢复）；浏览器 FS Access 句柄活不过刷新，恢复时重选。
 */

const MAX_CONCURRENT_DOWNLOADS = 3;
const ADD_TASK_EVENT = 'libretv:add-download';
const SHOW_MANAGER_EVENT = 'libretv:show-download-manager';
export const DOWNLOADS_UPDATED_EVENT = 'libretv:downloads-updated';

export interface AddDownloadPayload {
  url: string;
  title: string;
  format?: 'TS' | 'MP4';
}

/** 运行中的任务句柄（不进持久化） */
interface RunningHandle {
  abort: AbortController;
  pause: PauseResumeController;
  /** 恢复后需要用户重选保存位置时置 false */
  hasTarget: boolean;
}

/**
 * 解析任务启动时的保存目标：
 * 1. 用户手势内预选好的（__dlSaveTarget）；
 * 2. 桌面端：按任务记录的 savedPath 直接恢复直写（刷新/重启后无需重选，也不生成新文件名）；
 * 3. 浏览器端 FS Access 句柄已消亡：失效桩——显式报错引导点「继续」重选，
 *    绝不能静默空写（否则任务显示完成却产出空文件）。
 */
async function resolveJobTarget(
  entry: DownloadTaskEntry
): Promise<import('@/lib/download-saver').SaveTarget> {
  const preset = (globalThis as unknown as {
    __dlSaveTarget?: { id: string; target: import('@/lib/download-saver').SaveTarget };
  }).__dlSaveTarget;
  if (preset?.id === entry.id) return preset.target;
  const libretv = (window as unknown as { libretv?: { isDesktop?: boolean; isNativeFs?: boolean } }).libretv;
  // 原生直写桥：桌面 Electron（isDesktop）或手机原生插件（isNativeFs）
  if ((libretv?.isDesktop || libretv?.isNativeFs) && entry.savedPath) {
    try {
      return await openDesktopWriteTarget(entry.savedPath);
    } catch {
      // 桥接异常：落入失效桩，由「继续」重试
    }
  }
  return {
    kind: 'memory',
    write: async () => {
      throw new Error('保存位置已失效，请点击「继续」重新选择');
    },
    close: async () => {},
    abort: async () => {},
  };
}

export function DownloadManager({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const router = useRouter();
  const [tasks, setTasks] = useState<DownloadTaskEntry[]>([]);
  const [capability, setCapability] = useState<'fs-access' | 'memory'>('memory');
  /** 桌面端默认下载目录（安装目录下 download/）；手机端为 App 专属 Movies/LibreTV/ */
  const [downloadDir, setDownloadDir] = useState('');
  /** 是否能「打开文件夹」定位文件：仅桌面 Electron（手机端没有资源管理器概念） */
  const [canReveal, setCanReveal] = useState(false);
  const running = useRef(new Map<string, RunningHandle>());

  const refresh = useCallback(() => {
    void db.downloads.orderBy('createdAt').reverse().toArray().then(setTasks);
  }, []);

  const updateEntry = useCallback(async (id: string, patch: Partial<DownloadTaskEntry>) => {
    await db.downloads.update(id, { ...patch, updatedAt: Date.now() });
    refresh();
  }, [refresh]);

  // —— 任务启动：选目标 → runDownloadJob ——
  const startTask = useCallback(
    async (entry: DownloadTaskEntry, hasTarget: boolean) => {
      if (running.current.has(entry.id)) return;
      const abort = new AbortController();
      const pause = new PauseResumeController();
      running.current.set(entry.id, { abort, pause, hasTarget });
      await updateEntry(entry.id, { status: 'downloading' });

      const onProgress = (p: DownloadProgress) => {
        void updateEntry(entry.id, {
          finished: p.current,
          total: p.total,
          status: p.status === 'done' ? 'completed' : p.status === 'error' ? 'error' : 'downloading',
        });
      };

      const job = runDownloadJob({
        taskId: entry.id,
        url: entry.url,
        title: entry.title,
        format: entry.format,
        signal: abort.signal,
        pause,
        onProgress,
        // hasTarget=false（刷新恢复/排队恢复）时：
        // 桌面端按任务记录的 savedPath 直接恢复直写（不弹窗、不生成新文件名）；
        // 浏览器端 FS Access 句柄已消亡，显式报错引导用户点「继续」重选，
        // 绝不能静默空写——否则任务会显示完成却产出空文件
        target: await resolveJobTarget(entry),
      });

      void job
        .then(async () => {
          // 用户取消：记录与残file已在取消处理里清理，不能再标记完成
          if (abort.signal.aborted) return;
          await updateEntry(entry.id, { status: 'completed' });
          void clearDownloadChunks(entry.id);
          const saved = entry.savedPath;
          toast(saved ? `《${entry.title}》下载完成，已保存到：${saved}` : `《${entry.title}》下载完成`, 'success');
        })
        .catch(async (err: Error) => {
          if (abort.signal.aborted) return; // 用户取消：状态已在取消处理里写好
          await updateEntry(entry.id, { status: 'error' });
          toast(`《${entry.title}》下载失败：${err.message}`, 'error');
        })
        .finally(() => {
          running.current.delete(entry.id);
          scheduleNext();
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [toast, updateEntry]
  );

  // —— 全局并发调度 ——
  const scheduleNext = useCallback(() => {
    void (async () => {
      const runningCount = running.current.size;
      if (runningCount >= MAX_CONCURRENT_DOWNLOADS) return;
      const all = await db.downloads.orderBy('createdAt').toArray();
      const waiting = all.filter((t) => t.status === 'waiting' && !running.current.has(t.id));
      for (const t of waiting.slice(0, MAX_CONCURRENT_DOWNLOADS - runningCount)) {
        const entry = t;
        // 队列恢复的任务没有保存目标：以内存目标启动（分片已在本地，写出快）
        void startTask(
          { ...entry, format: entry.format },
          (globalThis as { __dlSaveTarget?: { id: string } }).__dlSaveTarget?.id === entry.id
        );
      }
    })();
  }, [startTask]);

  // —— 事件：新增任务（用户手势内触发，可安全弹文件选择器） ——
  // 监听器必须常驻：播放页「下载本集」在抽屉关闭时也会派发事件，
  // 若仅 isOpen 时注册，事件会凭空丢失——toast 提示了入队，实际什么都没发生
  useEffect(() => {
    const onAdd = (e: Event) => {
      const detail = (e as CustomEvent<AddDownloadPayload>).detail;
      if (!detail?.url || !detail?.title) return;
      void (async () => {
        const format = detail.format ?? 'MP4';
        const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        // 用户手势内预选保存目标（FS Access / 桌面端桥接必须在手势内）
        let savedPath: string | undefined;
        try {
          const target = await pickSaveTarget(`${detail.title}.${format.toLowerCase()}`);
          savedPath = (target as { path?: string }).path;
          (globalThis as unknown as { __dlSaveTarget?: { id: string; target: import('@/lib/download-saver').SaveTarget } }).__dlSaveTarget = {
            id,
            target,
          };
        } catch (err) {
          if (err instanceof Error && err.message.includes('取消')) {
            toast('已取消下载', 'info');
            return;
          }
          // 其它错误（如桌面端保存桥接未就绪）明确提示，避免静默入队后产出空文件
          toast(`下载启动失败：${err instanceof Error ? err.message : String(err)}`, 'error');
          return;
        }
        const entry: DownloadTaskEntry = {
          id,
          url: detail.url,
          title: detail.title,
          format,
          status: 'waiting',
          finished: 0,
          total: 0,
          errorNum: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          savedPath,
        };
        await db.downloads.put(entry);
        refresh();
        scheduleNext();
        toast(`《${detail.title}》已加入下载队列`, 'success');
      })();
    };

    window.addEventListener(ADD_TASK_EVENT, onAdd);
    return () => {
      window.removeEventListener(ADD_TASK_EVENT, onAdd);
    };
  }, [refresh, scheduleNext, toast]);

  // 抽屉打开时：刷新保存能力与任务列表，并启动排队中的任务
  useEffect(() => {
    if (!isOpen) return;
    setCapability(detectSavingCapability());
    // 原生直写桥：桌面端拉安装目录 download/；手机端拉 App 专属 Movies/LibreTV/
    const libretv = (window as unknown as {
      libretv?: {
        isDesktop?: boolean;
        isNativeFs?: boolean;
        downloadDir?: () => Promise<string>;
        showItemInFolder?: (p: string) => Promise<{ ok?: boolean; error?: string }>;
      };
    }).libretv;
    const useBridge = !!(libretv?.isDesktop || libretv?.isNativeFs);
    // 「打开文件夹」只有桌面端支持（手机端无资源管理器，传路径给系统也没意义）
    setCanReveal(!!(libretv?.isDesktop && typeof libretv.showItemInFolder === 'function'));
    if (useBridge && typeof libretv?.downloadDir === 'function') {
      void libretv.downloadDir().then(setDownloadDir).catch(() => setDownloadDir(''));
    } else {
      setDownloadDir('');
    }
    refresh();
    scheduleNext();
  }, [isOpen, refresh, scheduleNext]);

  const onPauseResume = async (entry: DownloadTaskEntry) => {
    const handle = running.current.get(entry.id);
    // 正在下载 → 暂停：worker 在下一个检查点（当前分片写完）挂起
    if (handle && entry.status === 'downloading') {
      handle.pause.pause();
      await updateEntry(entry.id, { status: 'paused' });
      toast(`《${entry.title}》已暂停（当前分片写完后停止，已写内容保留）`, 'info');
      return;
    }
    // 已暂停且任务仍在运行 → 直接唤醒（保存目标还活着，无需重选）
    if (handle && entry.status === 'paused') {
      handle.pause.resume();
      await updateEntry(entry.id, { status: 'downloading' });
      return;
    }
    // 已暂停但任务未在运行（如刷新页面后 handle 丢失）：同样走完整恢复流程
    if (entry.status === 'paused' || entry.status === 'waiting' || entry.status === 'error') {
      // 恢复（任务未在运行，如刷新后/排队中/失败后）：
      // 桌面端按任务记录的 savedPath 复用同一文件续写（无弹窗、不生成新文件名）；
      // 浏览器端 FS Access 句柄已消亡，需在用户手势内重选保存位置
      try {
        const target = await pickSaveTarget(
          `${entry.title}.${entry.format.toLowerCase()}`,
          undefined,
          entry.savedPath
        );
        const resumePath = (target as { path?: string }).path;
        (globalThis as unknown as { __dlSaveTarget?: { id: string; target: import('@/lib/download-saver').SaveTarget } }).__dlSaveTarget = {
          id: entry.id,
          target,
        };
        if (resumePath) await updateEntry(entry.id, { savedPath: resumePath });
        await updateEntry(entry.id, { status: 'waiting' });
        scheduleNext();
      } catch (err) {
        if (err instanceof Error && err.message.includes('取消')) toast('已取消', 'info');
      }
      return;
    }
    // downloading/paused 但无 handle：状态漂移，等待调度器自愈
  };

  const onCancel = async (entry: DownloadTaskEntry) => {
    // 二次确认：删除按钮与关闭按钮相邻，误触代价是整集下载作废
    const ok = window.confirm(
      entry.status === 'completed' || entry.status === 'error'
        ? `确定移除《${entry.title}》的下载记录吗？\n（已下载的文件不受影响，仍保存在原位置）`
        : `确定取消《${entry.title}》的下载吗？\n已下载的分片缓存将被清除，取消后不再继续。`
    );
    if (!ok) return;
    const handle = running.current.get(entry.id);
    handle?.abort.abort();
    // 唤醒暂停中的 worker/写出循环，使其检查 aborted 后干净退出（防止 promise 永久挂起）
    handle?.pause.destroy();
    running.current.delete(entry.id);
    await clearDownloadChunks(entry.id);
    await db.downloads.delete(entry.id);
    refresh();
    // 终态（已完成/失败）删的是记录而非终止任务；文件已保存在用户选择的位置，不受影响
    toast(
      entry.status === 'completed' || entry.status === 'error'
        ? `《${entry.title}》已删除下载记录`
        : `《${entry.title}》已取消下载`,
      'info'
    );
  };

  // 应用内播放：跳转本地播放页（经 libretv-file 协议直接读文件，不调系统播放器）
  const onPlay = (entry: DownloadTaskEntry) => {
    if (!entry.savedPath) {
      toast('未记录保存路径', 'error');
      return;
    }
    const sp = new URLSearchParams();
    sp.set('path', entry.savedPath);
    sp.set('title', entry.title);
    onClose();
    router.push(`/watch-local?${sp.toString()}`);
  };

  // 在资源管理器中定位文件（找不到「下载到哪了」时的快捷入口）
  const onReveal = async (entry: DownloadTaskEntry) => {
    const libretv = (window as unknown as {
      libretv?: { showItemInFolder: (p: string) => Promise<{ ok?: boolean; error?: string }> };
    }).libretv;
    if (!entry.savedPath) {
      toast('未记录保存路径', 'error');
      return;
    }
    if (!libretv?.showItemInFolder) {
      toast('当前环境不支持打开文件夹', 'error');
      return;
    }
    const res = await libretv.showItemInFolder(entry.savedPath);
    if (res?.error) toast(`打开文件夹失败：${res.error}`, 'error');
  };

  // 删除已下载的文件：二次确认后**直接硬删除**（不进回收站，不可恢复），同时删除任务记录
  const onDeleteFile = async (entry: DownloadTaskEntry) => {
    const libretv = (window as unknown as {
      libretv?: { deleteFile: (p: string) => Promise<{ ok?: boolean; trashed?: boolean; error?: string }> };
    }).libretv;
    if (!entry.savedPath) {
      const ok = window.confirm(`确定删除《${entry.title}》的下载记录吗？`);
      if (!ok) return;
      await db.downloads.delete(entry.id);
      refresh();
      toast(`《${entry.title}》已删除下载记录`, 'info');
      return;
    }
    if (!libretv?.deleteFile) {
      toast('当前环境不支持删除文件', 'error');
      return;
    }
    // 二次确认：明确告知硬删除不可恢复（用户要求不进回收站）
    const ok = window.confirm(
      `确定永久删除《${entry.title}》已下载的文件吗？\n\n${entry.savedPath}\n\n⚠️ 文件将直接删除（不进回收站），不可恢复！`
    );
    if (!ok) return;
    const res = await libretv.deleteFile(entry.savedPath);
    if (res?.error) {
      toast(`删除失败：${res.error}`, 'error');
      return;
    }
    await db.downloads.delete(entry.id);
    refresh();
    toast(`《${entry.title}》的文件已永久删除`, 'success');
  };

  // 打开默认下载目录（桌面端）
  const onRevealDownloadDir = async () => {
    const libretv = (window as unknown as {
      libretv?: { showItemInFolder: (p: string) => Promise<{ ok?: boolean; error?: string }> };
    }).libretv;
    if (!downloadDir || !libretv?.showItemInFolder) return;
    const res = await libretv.showItemInFolder(downloadDir);
    if (res?.error) toast(`打开下载目录失败：${res.error}`, 'error');
  };

  const statusLabel: Record<DownloadTaskEntry['status'], string> = {
    waiting: '排队中',
    downloading: '下载中',
    paused: '已暂停',
    completed: '已完成',
    error: '失败',
  };

  return (
    <Drawer open={isOpen} onClose={onClose} title="下载管理" width="max-w-lg">
      <div className="space-y-3">
        <p className="text-xs text-faint">
          保存能力：{capability === 'fs-access' ? '磁盘直写（边下边存）' : '内存聚合（完成后浏览器下载）'} ·
          同时进行 {Math.min(running.current.size, MAX_CONCURRENT_DOWNLOADS)}/{MAX_CONCURRENT_DOWNLOADS} 个任务
          {downloadDir && (
            <>
              <br />
              保存位置：
              <span className="break-all text-muted">{downloadDir}</span>
              {canReveal && (
                <button
                  type="button"
                  className="ml-1 underline hover:text-content transition-colors"
                  onClick={() => void onRevealDownloadDir()}
                >
                  打开目录
                </button>
              )}
            </>
          )}
        </p>
        {tasks.length === 0 && (
          <div className="py-10 text-center text-sm text-faint">
            暂无下载任务。在播放页点击「下载本集」开始。
          </div>
        )}
        {tasks.map((t) => (
          <div key={t.id} className="card p-3 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm text-content truncate">{t.title}</p>
                <p className="text-xs text-faint">
                  {t.format.toUpperCase()} · {statusLabel[t.status]}
                  {t.status === 'downloading' && t.total > 0 ? ` · ${t.finished}/${t.total} 分片` : ''}
                </p>
                {t.savedPath && (
                  <p className="text-xs text-faint break-all" title={t.savedPath}>
                    位置：{t.savedPath}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {t.status === 'downloading' && (
                  <button
                    type="button"
                    className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                    onClick={() => void onPauseResume(t)}
                  >
                    暂停
                  </button>
                )}
                {(t.status === 'paused' || t.status === 'waiting' || t.status === 'error') && (
                  <button
                    type="button"
                    className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                    onClick={() => void onPauseResume(t)}
                  >
                    继续
                  </button>
                )}
                {t.status === 'completed' && t.savedPath && (
                  <>
                    <button
                      type="button"
                      className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                      onClick={() => onPlay(t)}
                      title={`在应用内播放：${t.savedPath}`}
                    >
                      播放
                    </button>
                    {canReveal && (
                      <button
                        type="button"
                        className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                        onClick={() => void onReveal(t)}
                        title="在资源管理器中定位该文件"
                      >
                        文件夹
                      </button>
                    )}
                    <button
                      type="button"
                      className="px-2 py-1 rounded bg-chip hover:bg-danger/20 hover:text-danger text-xs text-content transition-colors"
                      onClick={() => void onDeleteFile(t)}
                      title="永久删除已下载的文件（不进回收站，不可恢复）并移除记录"
                    >
                      删除文件
                    </button>
                  </>
                )}
                <button
                  type="button"
                  aria-label="删除下载任务"
                  className="p-1.5 rounded bg-chip hover:bg-hover text-content transition-colors"
                  onClick={() => void onCancel(t)}
                >
                  <Icon name="close" className="w-4 h-4" />
                </button>
              </div>
            </div>
            {(t.status === 'downloading' || t.status === 'paused' || t.status === 'completed') && t.total > 0 && (
              <div className="h-1.5 rounded-full bg-chip overflow-hidden">
                <div
                  className="h-full bg-accent transition-all"
                  style={{ width: `${t.total > 0 ? Math.min(100, Math.round((t.finished / t.total) * 100)) : 0}%` }}
                />
              </div>
            )}
          </div>
        ))}
      </div>
    </Drawer>
  );
}

/** 播放页等处调用：把一集加入下载队列（必须在用户手势内调用） */
export function enqueueDownload(payload: AddDownloadPayload): void {
  window.dispatchEvent(new CustomEvent(ADD_TASK_EVENT, { detail: payload }));
}

/** header 等处调用：打开下载管理器 */
export function requestShowDownloadManager(): void {
  window.dispatchEvent(new CustomEvent(SHOW_MANAGER_EVENT));
}

/** 全局挂载点：根布局渲染一次，监听打开事件 */
export function GlobalDownloadManager() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onShow = () => setOpen(true);
    window.addEventListener(SHOW_MANAGER_EVENT, onShow);
    return () => window.removeEventListener(SHOW_MANAGER_EVENT, onShow);
  }, []);
  return <DownloadManager isOpen={open} onClose={() => setOpen(false)} />;
}

