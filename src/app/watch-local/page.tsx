'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';

import { Icon } from '@/components/icon';
import { requestShowDownloadManager } from '@/components/download-manager';
import { Spinner } from '@/components/states';
import { formatTime } from '@/lib/utils';
import { IS_NATIVE_APP, localFileUrl } from '@/lib/native-env';
import { attachFullscreenImmersive } from '@/lib/native-fullscreen';
import { attachVideoGestures, type GestureFeedback } from '@/lib/video-gestures';
import { GestureOsd } from '@/components/gesture-osd';
import { useIsFullscreen } from '@/components/fullscreen-overlay';

/**
 * 本地视频播放页：/watch-local?path=<绝对路径>&title=<标题>
 * 播放地址按环境生成（见 localFileUrl）：
 * - 桌面端：libretv-file:// 自定义协议（主进程注册，支持 Range）；
 * - 手机端：http://localhost/__localfile__?p=...（原生 WebViewClient 进程内读文件，支持 Range）。
 * 断点续播记在 localStorage（按文件路径分组）。
 */

function progressKeyOf(filePath: string) {
  return `libretv:local:pos:${filePath}`;
}

export default function WatchLocalPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center">
          <Spinner size="lg" />
        </div>
      }
    >
      <WatchLocalContent />
    </Suspense>
  );
}

function WatchLocalContent() {
  const searchParams = useSearchParams();
  const filePath = searchParams.get('path') || '';
  const title = searchParams.get('title') || '本地视频';

  const videoRef = useRef<HTMLVideoElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gestureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSaveRef = useRef(0);
  const fullscreen = useIsFullscreen();

  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [gesture, setGesture] = useState<GestureFeedback | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [fileSize, setFileSize] = useState(0);
  const [restored, setRestored] = useState(false);

  const src = filePath ? localFileUrl(filePath) : '';

  // 切换文件（如在下载管理里点另一集）时重置上一部影片的残留状态：
  // 否则「无法读取该文件」的错误提示、续播提示、进度条位置会带到新视频上
  useEffect(() => {
    setError('');
    setHint('');
    setRestored(false);
    setCurrent(0);
    setDuration(0);
    setBuffered(0);
    setFileSize(0);
    setLoading(Boolean(filePath));
  }, [filePath]);

  // 文件大小：手机端直接问原生（文件就在本地，比 HEAD 稳）；
  // 桌面端经自定义协议 HEAD 取 Content-Length。失败都不阻塞播放。
  useEffect(() => {
    if (!filePath) return;
    let aborted = false;
    const nativeStat = (window as unknown as { libretv?: { stat?: (p: string) => Promise<{ exists: boolean; size: number }> } })
      .libretv?.stat;
    if (IS_NATIVE_APP && typeof nativeStat === 'function') {
      void nativeStat(filePath)
        .then((r) => { if (!aborted && r?.exists && r.size > 0) setFileSize(r.size); })
        .catch(() => { /* 拿不到大小就算了 */ });
      return () => { aborted = true; };
    }
    if (!src) return;
    fetch(src, { method: 'HEAD' })
      .then((res) => {
        const len = Number(res.headers.get('content-length') || 0);
        if (!aborted && Number.isFinite(len) && len > 0) setFileSize(len);
      })
      .catch(() => { /* 拿不到大小就算了 */ });
    return () => { aborted = true; };
  }, [src, filePath]);

  // 标签页标题同步（标签栏芯片显示视频名而非路由地址）
  useEffect(() => {
    if (title) document.title = title;
    return () => { document.title = 'LibreTV'; };
  }, [title]);

  // 断点续播：载入元数据后恢复到上次位置（进度存 localStorage，按路径分组）
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !filePath) return;
    const onLoaded = () => {
      setDuration(video.duration || 0);
      setLoading(false);
      try {
        const raw = localStorage.getItem(progressKeyOf(filePath));
        if (raw && video.duration > 0) {
          const pos = Number(JSON.parse(raw)?.position || 0);
          if (pos > 5 && pos < video.duration - 15) {
            video.currentTime = pos;
            setHint(`已恢复到上次播放位置 ${formatTime(pos)}`);
          }
        }
      } catch (_e) { /* 忽略损坏的进度数据 */ }
      setRestored(true);
    };
    video.addEventListener('loadedmetadata', onLoaded);
    return () => video.removeEventListener('loadedmetadata', onLoaded);
  }, [filePath]);

  // 播放中定期保存进度；离开页面前兜底保存一次
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !filePath) return;
    const save = () => {
      try {
        if (video.duration > 0 && video.currentTime > 0) {
          localStorage.setItem(
            progressKeyOf(filePath),
            JSON.stringify({ position: video.currentTime, duration: video.duration, updatedAt: Date.now() })
          );
        }
      } catch (_e) { /* 存储失败不影响播放 */ }
    };
    const onTime = () => {
      const now = Date.now();
      if (now - lastSaveRef.current > 5000) {
        lastSaveRef.current = now;
        save();
      }
    };
    const onEnded = () => {
      try { localStorage.removeItem(progressKeyOf(filePath)); } catch (_e) { /* ignore */ }
    };
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('ended', onEnded);
    window.addEventListener('beforeunload', save);
    return () => {
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('ended', onEnded);
      window.removeEventListener('beforeunload', save);
      save();
    };
  }, [filePath]);

  // 控制栏自动隐藏：播放中 3 秒无操作收起，暂停/移动鼠标时展开
  const wakeControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      const video = videoRef.current;
      if (video && !video.paused && !video.ended) setControlsVisible(false);
    }, 3000);
  }, []);

  useEffect(() => () => { if (hideTimerRef.current) clearTimeout(hideTimerRef.current); }, []);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      video.play().catch(() => { /* 自动播放被拦截时静默 */ });
    } else {
      video.pause();
    }
  }, []);

  const seekBy = useCallback((delta: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration)) return;
    video.currentTime = Math.min(Math.max(0, video.currentTime + delta), video.duration);
  }, []);

  const changeVolume = useCallback((delta: number) => {
    const video = videoRef.current;
    if (!video) return;
    const v = Math.min(Math.max(0, video.volume + delta), 1);
    video.volume = v;
    video.muted = v === 0;
    setVolume(v);
    setMuted(v === 0);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const video = videoRef.current;
    const wrap = wrapRef.current;
    const v = video as (HTMLVideoElement & {
      webkitDisplayingFullscreen?: boolean;
      webkitEnterFullscreen?: () => void;
      webkitExitFullscreen?: () => void;
    }) | null;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => { /* ignore */ });
      return;
    }
    // 已经进了 WebView 自带的全屏播放器（webkitEnterFullscreen）
    if (v?.webkitDisplayingFullscreen) {
      v.webkitExitFullscreen?.();
      return;
    }
    // 全屏「容器」而不是 <video>：<video> 不允许子节点，手势 OSD（音量条）与
    // 自定义控制栏都没法渲染进去；容器全屏还能同时保留进度条
    const target: Element | null = wrap ?? v;
    const req = target?.requestFullscreen?.bind(target);
    if (req) {
      req().catch(() => { v?.webkitEnterFullscreen?.(); });
      return;
    }
    v?.webkitEnterFullscreen?.();
  }, []);

  // 手机端：全屏时收起系统栏 + 锁横屏（WebView 自身铺不到状态栏下面）
  useEffect(() => attachFullscreenImmersive(), []);

  // 全屏滑动手势：横滑调进度 / 竖滑调音量（仅全屏时生效，避免影响页面滚动）
  useEffect(() => {
    const detach = attachVideoGestures(wrapRef.current, {
      isFullscreen: () => {
        const v = videoRef.current as (HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }) | null;
        return !!document.fullscreenElement || !!v?.webkitDisplayingFullscreen;
      },
      getDuration: () => videoRef.current?.duration || 0,
      getCurrentTime: () => videoRef.current?.currentTime || 0,
      seek: (s) => { if (videoRef.current) videoRef.current.currentTime = s; },
      getVolume: () => videoRef.current?.volume ?? 0,
      setVolume: (v) => {
        const video = videoRef.current;
        if (!video) return;
        video.volume = v;
        video.muted = v === 0;
        setVolume(v);
        setMuted(v === 0);
      },
      onFeedback: (f) => {
        setGesture(f);
        if (gestureTimerRef.current) clearTimeout(gestureTimerRef.current);
        gestureTimerRef.current = setTimeout(() => setGesture(null), 900);
      },
      onFeedbackEnd: () => {
        if (gestureTimerRef.current) clearTimeout(gestureTimerRef.current);
        gestureTimerRef.current = setTimeout(() => setGesture(null), 500);
      },
    });
    return () => {
      detach();
      if (gestureTimerRef.current) clearTimeout(gestureTimerRef.current);
    };
  }, []);

  // 键盘快捷键：空格播放/暂停 · ←/→ 快退快进 5s · ↑/↓ 音量 · F 全屏
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      switch (e.key) {
        case ' ':
          e.preventDefault();
          togglePlay();
          wakeControls();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          seekBy(-5);
          wakeControls();
          break;
        case 'ArrowRight':
          e.preventDefault();
          seekBy(5);
          wakeControls();
          break;
        case 'ArrowUp':
          e.preventDefault();
          changeVolume(0.05);
          wakeControls();
          break;
        case 'ArrowDown':
          e.preventDefault();
          changeVolume(-0.05);
          wakeControls();
          break;
        case 'f':
        case 'F':
          toggleFullscreen();
          break;
        default:
          break;
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [togglePlay, seekBy, changeVolume, toggleFullscreen, wakeControls]);

  const revealInFolder = useCallback(async () => {
    const libretv = (window as unknown as { libretv?: { showItemInFolder?: (p: string) => Promise<{ ok?: boolean; error?: string }> } }).libretv;
    if (!filePath) return;
    if (!libretv?.showItemInFolder) return;
    const res = await libretv.showItemInFolder(filePath);
    if (res?.error) setHint(`打开文件夹失败：${res.error}`);
  }, [filePath]);

  if (!filePath) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <h1 className="text-content font-medium mb-2">缺少文件路径</h1>
          <p className="text-sm text-muted mb-4">请从下载管理中选择已下载完成的任务进行播放。</p>
          <Link href="/" className="btn-primary">返回首页</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
        <div className="max-w-7xl mx-auto px-4 h-14 flex items-center gap-3">
          <BackButton />
          <HomeButton />
          <div className="min-w-0">
            <h1 className="text-sm font-medium text-content truncate">{title}</h1>
            <p className="text-xs text-faint truncate" title={filePath}>
              本地文件 · {fileSize > 0 ? formatSize(fileSize) : '大小未知'}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {/* 下载管理入口：本地播放时可直接切到别的已下载影片，不必先退回首页 */}
            <button
              type="button"
              className="btn-ghost btn-sm shrink-0"
              onClick={requestShowDownloadManager}
              title="下载管理（切换播放其它已下载影片）"
              aria-label="下载管理"
            >
              <Icon name="download" className="w-4 h-4" />
              <span className="hidden sm:inline">下载管理</span>
            </button>
            {!IS_NATIVE_APP && (
              <button className="btn-ghost btn-sm" onClick={() => void revealInFolder()} title="在资源管理器中定位该文件">
                在文件夹中显示
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div
          ref={wrapRef}
          className={`relative bg-black group select-none ${
            // 全屏后由 UA 铺满视口：去掉 aspect-video 与圆角，避免出现信箱边
            fullscreen ? 'w-full h-full' : 'aspect-video rounded-lg overflow-hidden'
          }`}
          onMouseMove={wakeControls}
          onDoubleClick={toggleFullscreen}
        >
          <video
            ref={videoRef}
            src={src}
            className="w-full h-full object-contain bg-black"
            onClick={togglePlay}
            onPlay={() => { setPlaying(true); setError(''); }}
            onPause={() => { setPlaying(false); setControlsVisible(true); }}
            onWaiting={() => setLoading(true)}
            onPlaying={() => setLoading(false)}
            onCanPlay={() => setLoading(false)}
            onTimeUpdate={() => {
              const video = videoRef.current;
              if (!video) return;
              setCurrent(video.currentTime);
              try {
                if (video.buffered.length > 0) setBuffered(video.buffered.end(video.buffered.length - 1));
              } catch (_e) { /* ignore */ }
            }}
            onDurationChange={() => setDuration(videoRef.current?.duration || 0)}
            onVolumeChange={() => {
              const video = videoRef.current;
              if (!video) return;
              setVolume(video.volume);
              setMuted(video.muted);
            }}
            onError={() => {
              setLoading(false);
              setError('无法读取该文件。它可能已被移动、重命名或删除，请到下载管理中确认。');
            }}
          />

          {/* 加载指示 */}
          {loading && !error && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <Spinner size="lg" />
            </div>
          )}

          {/* 错误提示 */}
          {error && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/80 px-6">
              <div className="text-center max-w-md">
                <p className="text-sm text-red-400 mb-3">{error}</p>
                <div className="flex items-center justify-center gap-2">
                  <button className="btn-ghost btn-sm" onClick={() => { setError(''); setLoading(true); videoRef.current?.load(); }}>
                    重新加载
                  </button>
                  {!IS_NATIVE_APP && (
                    <button className="btn-ghost btn-sm" onClick={() => void revealInFolder()}>
                      在文件夹中显示
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 中央大播放按钮（暂停且无错误时） */}
          {!playing && !loading && !error && (
            <button
              type="button"
              aria-label="播放"
              className="absolute inset-0 flex items-center justify-center bg-black/20 transition-opacity"
              onClick={togglePlay}
            >
              <span className="w-16 h-16 rounded-full bg-white/15 backdrop-blur flex items-center justify-center hover:bg-white/25 transition-colors">
                <svg className="w-8 h-8 text-white translate-x-0.5" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M8 5v14l11-7z" />
                </svg>
              </span>
            </button>
          )}

          {/* 控制栏 */}
          <div
            className={`absolute left-0 right-0 bottom-0 px-3 pb-2 pt-8 bg-gradient-to-t from-black/80 to-transparent transition-opacity duration-200 ${
              controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
            }`}
          >
            {/* 进度条 */}
            <div className="relative h-4 flex items-center">
              <div className="absolute left-0 right-0 h-1 rounded-full bg-white/25" />
              <div
                className="absolute left-0 h-1 rounded-full bg-white/40"
                style={{ width: duration > 0 ? `${(buffered / duration) * 100}%` : '0%' }}
              />
              <div
                className="absolute left-0 h-1 rounded-full bg-[#2563eb]"
                style={{ width: duration > 0 ? `${(current / duration) * 100}%` : '0%' }}
              />
              <input
                type="range"
                min={0}
                max={duration || 0}
                step={0.1}
                value={Math.min(current, duration || 0)}
                onChange={(e) => {
                  const video = videoRef.current;
                  if (!video) return;
                  const t = Number(e.target.value);
                  if (Number.isFinite(t)) video.currentTime = t;
                  setCurrent(t);
                }}
                className="relative w-full h-4 appearance-none bg-transparent cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white"
                aria-label="播放进度"
              />
            </div>

            {/* 按钮行 */}
            <div className="flex items-center gap-2 mt-1">
              <button
                type="button"
                aria-label={playing ? '暂停' : '播放'}
                className="p-1.5 rounded text-white hover:bg-white/15 transition-colors"
                onClick={togglePlay}
              >
                {playing ? (
                  <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M6 5h4v14H6zM14 5h4v14h-4z" />
                  </svg>
                ) : (
                  <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                )}
              </button>

              <span className="text-xs text-white/90 tabular-nums">
                {formatTime(current)} / {formatTime(duration)}
              </span>

              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  aria-label={muted || volume === 0 ? '取消静音' : '静音'}
                  className="p-1.5 rounded text-white hover:bg-white/15 transition-colors"
                  onClick={() => {
                    const video = videoRef.current;
                    if (!video) return;
                    video.muted = !video.muted;
                    if (!video.muted && video.volume === 0) video.volume = 0.5;
                  }}
                >
                  {muted || volume === 0 ? (
                    <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                      <path d="M3.63 3.63L2.25 4.98 5 7.75V10h2v2.25L18.98 21l1.37-1.38L3.63 3.63zM7 4v3.75l5 5V7.11L10.9 5H9V4H7zm10 0v8.11l2 2V9h-2V7h2V4h-3z" />
                    </svg>
                  ) : (
                    <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                      <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 7.97v8.05A4.5 4.5 0 0016.5 12zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4-.91 7-4.49 7-8.77s-3-7.86-7-8.77z" />
                    </svg>
                  )}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const video = videoRef.current;
                    if (!video) return;
                    const v = Number(e.target.value);
                    video.volume = v;
                    video.muted = v === 0;
                    setVolume(v);
                    setMuted(v === 0);
                  }}
                  className="w-20 h-1 accent-white cursor-pointer"
                  aria-label="音量"
                />
                <button
                  type="button"
                  aria-label="全屏"
                  className="p-1.5 rounded text-white hover:bg-white/15 transition-colors"
                  onClick={toggleFullscreen}
                >
                  <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" />
                  </svg>
                </button>
              </div>
            </div>
          </div>

          {/* 手势 OSD：横滑显示目标时间，竖滑显示音量条（全屏可见） */}
          <GestureOsd feedback={gesture} />
        </div>

        {/* 文件信息与快捷键说明 */}
        <div className="mt-3 bg-surface-raised rounded-lg p-3">
          <div className="flex items-start gap-2">
            <svg className="w-4 h-4 text-faint mt-0.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-7l-2-2H5a2 2 0 0 0-2 2Z" />
            </svg>
            <div className="min-w-0 flex-1">
              <p className="text-xs text-muted break-all" title={filePath}>{filePath}</p>
              <p className="text-[10px] text-faint mt-1">
                {IS_NATIVE_APP ? '双击画面可全屏' : '快捷键：空格 播放/暂停 · ←/→ 快退/快进 5s · ↑/↓ 音量 · F 全屏 · 双击画面全屏'}
                {restored ? ' · 播放进度会自动保存，下次打开同一文件可续播' : ''}
              </p>
              {hint && <p className="text-[10px] text-[#2563eb] mt-1">{hint}</p>}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function BackButton() {
  return (
    <button
      className="p-2 -ml-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      onClick={() => {
        if (window.history.length > 1) window.history.back();
        else window.location.assign('/');
      }}
      aria-label="返回"
    >
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}

function HomeButton() {
  return (
    <Link
      href="/"
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      aria-label="回首页"
      title="回首页"
    >
      <Icon name="home" className="w-5 h-5" />
    </Link>
  );
}
