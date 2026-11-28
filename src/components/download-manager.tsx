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
  fetchPlaylistFingerprint,
  resolveResumeIndex,
  runDownloadJob,
  type DownloadProgress,
} from '@/lib/m3u8-downloader';
import { detectSavingCapability, finalizeDownloadedMp4, openDesktopWriteTarget, pickSaveTarget } from '@/lib/download-saver';
import {
  startBackgroundDownload,
  stopBackgroundDownload,
  updateBackgroundDownload,
} from '@/lib/native-background-download';

/**
 * 全局下载管理器（UI 采用本站 Drawer 模式）：
 * - 入口：header 下载图标 + 播放页「下载本集」（均派发 window 事件）；
 * - 并发：全局最多同时进行 3 个任务，其余排队（waiting）；
 * - 断点：两层——已下载分片写入 Cache Storage（网络层断点，不重复耗流量），
 *   已写出的字节位置按任务持久化（文件层断点，手机端直接接着写，不再整集重写）；
 * - 保存目标：桌面端为主进程流式直写（默认安装目录 download/，路径记录在任务里，
 *   刷新/重启后按原路径恢复）；浏览器 FS Access 句柄活不过刷新，恢复时重选。
 */

const MAX_CONCURRENT_DOWNLOADS = 3;
/** 失败后自动从断点续传的轮数（仅手机/桌面原生直写；浏览器请用户手点「继续」） */
const AUTO_RESUME_ROUNDS = 3;
/** 每轮自动续传前的等待（毫秒）：给上游限流/节点切换留恢复时间，逐轮加长 */
const AUTO_RESUME_DELAYS = [10_000, 25_000, 45_000];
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
 * 2. 原生直写桥：按任务记录的 savedPath 打开——手机端带断点偏移（接着写），
 *    桌面端/刷新恢复直接复用同一路径（无需重选，也不生成新文件名）；
 * 3. 浏览器端 FS Access 句柄已消亡：失效桩——显式报错引导点「继续」重选，
 *    绝不能静默空写（否则任务显示完成却产出空文件）。
 */
async function resolveJobTarget(
  entry: DownloadTaskEntry,
  resumeBytesOverride?: number
): Promise<import('@/lib/download-saver').SaveTarget> {
  const preset = (globalThis as unknown as {
    __dlSaveTarget?: { id: string; target: import('@/lib/download-saver').SaveTarget };
  }).__dlSaveTarget;
  if (preset?.id === entry.id) return preset.target;
  const libretv = (window as unknown as { libretv?: { isDesktop?: boolean; isNativeFs?: boolean } }).libretv;
  // 原生直写桥：桌面 Electron（isDesktop）或手机原生插件（isNativeFs）
  if ((libretv?.isDesktop || libretv?.isNativeFs) && entry.savedPath) {
    try {
      return await openDesktopWriteTarget(entry.savedPath, resumeBytesOverride ?? entry.resumeBytes ?? 0);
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

/**
 * 续传前校验播放列表是否还是同一个版本。
 *
 * 同一 VOD URL 会被源站重新生成：实测先解析 2206 片，几小时后变 2214 片。
 * 若照旧断点续传，新列表里同一序号对应的可能是另一段内容，拼出的 MP4
 * 时间轴错位、播放器打不开。此时宁可从头下载，也不能把坏文件交给用户。
 */
async function verifyPlaylistForResume(entry: DownloadTaskEntry): Promise<{
  resumeBytes: number;
  resumeIndex: number;
  checkpoints?: { index: number; bytes: number }[];
  restart: boolean;
}> {
  const fingerprint = await fetchPlaylistFingerprint(entry.url);
  if (!fingerprint) {
    // 拉取失败不阻塞下载：沿用记录断点，真正解析仍会由 runDownloadJob 完成
    return {
      resumeBytes: entry.resumeBytes ?? 0,
      resumeIndex: entry.resumeIndex ?? 1,
      checkpoints: entry.checkpoints,
      restart: false,
    };
  }
  const fresh = (await db.downloads.get(entry.id)) ?? entry;
  if (!fresh.playlistFingerprint) {
    // 老任务首次续传：只是补记指纹，不动断点
    await db.downloads.update(entry.id, { playlistFingerprint: fingerprint });
    return {
      resumeBytes: fresh.resumeBytes ?? 0,
      resumeIndex: fresh.resumeIndex ?? 1,
      checkpoints: fresh.checkpoints,
      restart: false,
    };
  }
  if (fresh.playlistFingerprint === fingerprint) {
    return {
      resumeBytes: fresh.resumeBytes ?? 0,
      resumeIndex: fresh.resumeIndex ?? 1,
      checkpoints: fresh.checkpoints,
      restart: false,
    };
  }
  // 列表变了：清掉文件层断点，让 openFile 截断重写；同时清掉网络层分片缓存——
  // 缓存按「taskId + 片号」索引，旧列表的同号分片与新列表内容不同，留着会写进坏数据。
  await clearDownloadChunks(entry.id);
  await db.downloads.update(entry.id, {
    playlistFingerprint: fingerprint,
    resumeIndex: 1,
    resumeBytes: 0,
    checkpoints: undefined,
    errorNum: 0,
  });
  return { resumeBytes: 0, resumeIndex: 1, checkpoints: undefined, restart: true };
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
      // 有任务真正开跑：拉起前台服务（幂等），切后台/锁屏后下载继续
      void startBackgroundDownload();

      let lastNotifyAt = 0;
      const onProgress = (p: DownloadProgress) => {
        void updateEntry(entry.id, {
          finished: p.current,
          total: p.total,
          status: p.status === 'done' ? 'completed' : p.status === 'error' ? 'error' : 'downloading',
        });
        // 通知进度按 2 秒节流（完成时必更新），避免每次分片都跨桥调用
        const now = Date.now();
        if (p.status === 'done' || now - lastNotifyAt > 2000) {
          lastNotifyAt = now;
          updateBackgroundDownload(entry.title, p.percentage);
        }
      };

      // 续传前先看源列表是否变了：变了就清断点、从头写（见函数注释）
      const resumeState = await verifyPlaylistForResume(entry);
      if (resumeState.restart) {
        toast(`《${entry.title}》的播放列表已更新，为避免文件损坏将从头下载`, 'info');
      }

      // 先解析保存目标：手机端会返回真实写入起点（断点续传），据此决定从第几片开始
      const target = await resolveJobTarget(entry, resumeState.resumeBytes);
      const startBytes = target.position ?? 0;
      // 断点以库里的最新值为准：自动重试/排队恢复时，闭包里的 entry 可能是旧的
      const fresh = (await db.downloads.get(entry.id)) ?? entry;

      // —— 用文件真实 position 校正分片序号 ——
      // Java openFile 返回的 position 是文件真实末尾。JS 侧 bytesWritten 累加与底层
      // raf.write 落盘有竞态：进程被强杀时最后一次 checkpoint 记下的 resumeBytes 可能
      // 「超前」于真实落盘字节（实测超前 10MB ≈ 20 片）。此时若直接沿用 db 的
      // resumeIndex，续传会跳过这 20 片，MP4 中间缺段、时长对不上。
      // 用落库的分片边界样本二分找到 <= startBytes 的最大边界，得到真正起点。
      const fallbackIndex = fresh.resumeIndex ?? resumeState.resumeIndex ?? 1;
      const resumeIndex = resolveResumeIndex(
        startBytes,
        resumeState.checkpoints,
        fallbackIndex,
        resumeState.resumeBytes,
        fresh.total || 0
      );
      if (resumeIndex !== fallbackIndex || (startBytes > 0 && startBytes !== resumeState.resumeBytes)) {
        void db.downloads.update(entry.id, { resumeIndex, resumeBytes: startBytes });
      }

      // 断点落库做节流：每片写一次 IndexedDB 没必要，1.5s 或每 10 片存一次足够。
      // 样本窗口必须只保留「本次起点之前」的边界且按 index 升序——旧任务残留的
      // 更大 index 会让多次续传后数组乱序，resolveResumeIndex 取末项就会选错片号。
      let lastCheckpointAt = 0;
      let lastCheckpointIndex = resumeIndex;
      let sampleWindow: { index: number; bytes: number }[] = (resumeState.checkpoints ?? [])
        .filter((s) => s.index <= resumeIndex && Number.isFinite(s.bytes))
        .sort((a, b) => a.index - b.index);
      let jobSettled = false;
      const onCheckpoint = (c: { index: number; bytes: number }) => {
        if (jobSettled) return;
        // 样本窗口每片都更新（去重且严格升序），但落库仍按节流频率
        const last = sampleWindow[sampleWindow.length - 1];
        if (!last || last.index < c.index) {
          sampleWindow = [...sampleWindow, { index: c.index, bytes: c.bytes }].slice(-256);
        } else if (last.index === c.index) {
          sampleWindow[sampleWindow.length - 1] = { index: c.index, bytes: c.bytes };
        }
        const now = Date.now();
        if (now - lastCheckpointAt < 1500 && c.index - lastCheckpointIndex < 10) return;
        lastCheckpointAt = now;
        lastCheckpointIndex = c.index;
        void db.downloads.update(entry.id, {
          resumeIndex: c.index,
          resumeBytes: c.bytes,
          checkpoints: sampleWindow,
          updatedAt: now,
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
        resumeIndex,
        resumeBytes: startBytes,
        onCheckpoint,
        // hasTarget=false（刷新恢复/排队恢复）时：
        // 原生直写桥按任务记录的 savedPath 恢复（手机端带断点接着写、不弹窗）；
        // 浏览器端 FS Access 句柄已消亡，显式报错引导用户点「继续」重选，
        // 绝不能静默空写——否则任务会显示完成却产出空文件
        target,
      });

      void job
        .then(async () => {
          jobSettled = true;
          // 用户取消：记录与残file已在取消处理里清理，不能再标记完成
          if (abort.signal.aborted) return;
          // 完成后清空断点（否则下次「继续」会以旧偏移续写到已完整的文件尾）
          await updateEntry(entry.id, {
            status: 'completed',
            resumeIndex: 1,
            resumeBytes: 0,
            checkpoints: undefined,
            lastError: undefined,
          });
          void clearDownloadChunks(entry.id);
          const saved = entry.savedPath;
          // 手机端：把 fMP4 原地转成普通 MP4（系统自带播放器只认首个 fragment、
          // 播 1 秒就停的根因）。转换不搬动 mdat 数据，1GB 文件几秒完成；失败不影响下载结果。
          await finalizeDownloadedMp4(saved, entry.format);
          toast(saved ? `《${entry.title}》下载完成，已保存到：${saved}` : `《${entry.title}》下载完成`, 'success');
        })
        .catch(async (err: Error) => {
          jobSettled = true;
          if (abort.signal.aborted) return; // 用户取消：状态已在取消处理里写好
          // 原生直写可续传：网络抖动导致的失败先自动续两轮（每轮等 10 秒），
          // 免得用户守着几百片的任务点一次「继续」又要盯半天。
          // 每轮都从断点接着写，已下好的分片不会重下。
          const tries = (fresh.errorNum ?? 0) + 1;
          if (target.resumable && tries <= AUTO_RESUME_ROUNDS) {
            const latest = await db.downloads.get(entry.id);
            await updateEntry(entry.id, { status: 'waiting', errorNum: tries });
            const delay = AUTO_RESUME_DELAYS[tries - 1] ?? AUTO_RESUME_DELAYS[AUTO_RESUME_DELAYS.length - 1];
            toast(
              `《${entry.title}》网络中断，${Math.round(delay / 1000)} 秒后自动从第 ${latest?.resumeIndex ?? 1} 片续传（第 ${tries}/${AUTO_RESUME_ROUNDS} 次）`,
              'info'
            );
            setTimeout(() => scheduleNext(), delay);
            return;
          }
          await updateEntry(entry.id, { status: 'error', errorNum: tries, lastError: err.message });
          toast(`《${entry.title}》下载失败：${err.message}`, 'error');
        })
        .finally(() => {
          running.current.delete(entry.id);
          // 没有任何任务在跑：停掉前台服务与 WakeLock（队列里还有 waiting 的话
          // scheduleNext 会重新拉起，这里先停是无害的——start 是幂等的）
          if (running.current.size === 0) void stopBackgroundDownload();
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
    // 状态自愈：App 被系统杀掉/闪退后任务会永远停在「downloading」（句柄随进程消失），
    // 界面上既没有暂停也没有继续。这里把「没有运行句柄的 downloading」改回 paused，
    // 让它显示「继续」——手机端会按断点接着写，不用重下。
    // 注意：status 不是 Dexie 索引字段，只能用 toArray + filter（where('status') 会抛 SchemaError）
    void db.downloads
      .toArray()
      .then((list) => {
        const stale = list.filter((t) => t.status === 'downloading' && !running.current.has(t.id));
        if (!stale.length) return;
        void Promise.all(
          stale.map((t) => db.downloads.update(t.id, { status: 'paused', updatedAt: Date.now() }))
        ).then(refresh);
      });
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
    // 已暂停但任务未在运行（如刷新页面后 handle 丢失）：同样走完整恢复流程；
    // downloading 但没有 handle = 进程被杀后残留的状态（自愈逻辑会改成 paused，
    // 但用户可能抢在自愈前点到），也按恢复处理，不能卡死
    if (
      entry.status === 'paused' ||
      entry.status === 'waiting' ||
      entry.status === 'error' ||
      (entry.status === 'downloading' && !handle)
    ) {
      // 恢复（任务未在运行，如刷新后/排队中/失败后）：
      // 桌面端按任务记录的 savedPath 复用同一文件续写（无弹窗、不生成新文件名）；
      // 浏览器端 FS Access 句柄已消亡，需在用户手势内重选保存位置
      try {
        const resumeState = await verifyPlaylistForResume(entry);
        if (resumeState.restart) {
          toast(`《${entry.title}》的播放列表已更新，将从头下载`, 'info');
        }
        const target = await pickSaveTarget(
          `${entry.title}.${entry.format.toLowerCase()}`,
          undefined,
          entry.savedPath,
          // 手机端：带断点字节数，桥接层按续写打开（列表变化时为 0，即从头写）
          resumeState.resumeBytes
        );
        const resumePath = (target as { path?: string }).path;
        (globalThis as unknown as { __dlSaveTarget?: { id: string; target: import('@/lib/download-saver').SaveTarget } }).__dlSaveTarget = {
          id: entry.id,
          target,
        };
        if (resumePath) await updateEntry(entry.id, { savedPath: resumePath });
        // 手动「继续」视为一次全新的重试：清零失败计数，让它重新享有自动续传轮次
        // （否则失败过 3 轮的任务，之后任何网络抖动都会直接落 error，不再自愈）
        await updateEntry(entry.id, { status: 'waiting', errorNum: 0 });
        scheduleNext();
      } catch (err) {
        if (err instanceof Error && err.message.includes('取消')) toast('已取消', 'info');
      }
      return;
    }
    // downloading/paused 但无 handle：状态漂移，等待调度器自愈
  };

  const onCancel = async (entry: DownloadTaskEntry) => {
    // 只有「已完成」的任务删除时保留文件（成品文件由专门的「删除文件」按钮处理）。
    // 其余状态（排队/下载中/暂停/失败）都算未完成：删除任务时一并删除磁盘上的
    // 半成品文件——尤其失败任务留下的半截文件无法播放，还白白占几个 GB。
    const isTerminal = entry.status === 'completed';
    const ok = window.confirm(
      isTerminal
        ? `确定移除《${entry.title}》的下载记录吗？\n（已下载的文件不受影响，仍保存在原位置）`
        : `确定取消《${entry.title}》的下载吗？\n已下载的文件和分片缓存将被一并删除，不可恢复。`
    );
    if (!ok) return;
    const handle = running.current.get(entry.id);
    handle?.abort.abort();
    // 唤醒暂停中的 worker/写出循环，使其检查 aborted 后干净退出（防止 promise 永久挂起）
    handle?.pause.destroy();
    running.current.delete(entry.id);
    await clearDownloadChunks(entry.id);

    // 删除未完成任务落盘的半成品文件。
    // 正在运行的任务：abort 会触发 target.abort() 删残file；但暂停/排队/失败的任务
    // 已经没有运行句柄，abort 传不到写出层，必须在这里显式删一次。
    // deleteFile 对「文件不存在」返回 ok，因此与 abort 路径重复删除也是安全的。
    if (!isTerminal && entry.savedPath) {
      const libretv = (window as unknown as {
        libretv?: { deleteFile?: (p: string) => Promise<{ ok?: boolean; error?: string }> };
      }).libretv;
      if (libretv?.deleteFile) {
        try {
          const res = await libretv.deleteFile(entry.savedPath);
          if (res?.error) toast(`删除半成品文件失败：${res.error}`, 'warning');
        } catch {
          // 删除失败不阻断任务记录清理（文件残留可后续手动删）
        }
      }
    }
    await db.downloads.delete(entry.id);
    refresh();
    toast(
      isTerminal
        ? `《${entry.title}》已删除下载记录`
        : `《${entry.title}》已取消下载并删除未完成的缓存文件`,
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
                {t.status === 'error' && t.lastError && (
                  <p className="text-xs text-danger break-all" title={t.lastError}>
                    失败原因：{t.lastError}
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

