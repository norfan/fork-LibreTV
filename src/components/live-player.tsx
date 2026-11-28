'use client';

import { useEffect, useRef, useState } from 'react';
import Artplayer from 'artplayer';
import Hls, { type HlsConfig } from 'hls.js';
import { Spinner } from './states';
import { api } from '@/lib/client-api';
import { orderLiveCandidates } from '@/lib/live-channel-dedup';
import { LIVE_PROBE_TTL_MS, useAppStore } from '@/lib/store';
import { IS_NATIVE_APP } from '@/lib/native-env';
import { attachFullscreenImmersive } from '@/lib/native-fullscreen';
import { liveStreamBaseFor } from '@/lib/m3u8';

/**
 * 直播播放器：与点播 player-shell 完全独立。
 * - 引擎分发：.m3u8 → hls.js（直播参数）；.flv → mpegts.js（动态加载，按需 ~150KB）；
 *   mp4/webm 等原生容器 → <video> 直接播放；
 * - 无扩展名的地址（如 /channel/xxx?token=...）默认按 HLS 处理，
 *   HLS 直连与代理均失败后**回退原生播放**一次（覆盖"内容是 MP4 却无 .m3u8 后缀"的源）；
 * - 每级直连失败自动切换到 /api/live/stream 代理通道重试一次；
 * - **多线路自动切换**：主线路（mirrors 之外的 URL）失败时按备用线路依次重试，
 *   候选顺序由已知探测结果排序（可播优先、主线路优先）；全部线路失败才报错；
 * - **起播前并行预探**：对无新鲜探测结果的候选线路先并行探测（分片级、8s 截止），
 *   可播线路排前起播——避免失效主线路串行干等起播超时导致「双击频道卡很久」；
 * - 直播态 UI：无进度条、无倍速、无截图、无连播。
 */

/** 代理地址前缀（新旧形式 /api/live/stream/… 与 /api/live/stream?url=… 的共同前缀，用于防二次代理） */
const STREAM_PROXY_PREFIX = '/api/live/stream';
/** Android 原生壳：本地代理前缀（127.0.0.1:8964，含 m3u8 重写） */
const NATIVE_STREAM_PROXY_PREFIX = 'http://127.0.0.1:8964/live/stream';

/**
 * 当前环境是否应把直播流走代理：
 * - 桌面端（Electron）：同源 /api/live/stream（规避分片 CORS）；
 * - Android 原生壳：本地代理（WebView 无 Node 服务端）；
 * - 普通浏览器：直连（源站 CORS 允许时最优）。
 */
function shouldProxyStream(): boolean {
  if (typeof window === 'undefined') return false;
  if (IS_NATIVE_APP) return true;
  return (window as unknown as { libretv?: { isDesktop?: boolean } }).libretv?.isDesktop === true;
}

/** 直播流代理地址（按环境选择同源代理或本地代理） */
function streamProxyOf(url: string): string {
  return liveStreamBaseFor(url);
}

/** 是否已是代理地址（防二次代理） */
function isStreamProxyUrl(url: string): boolean {
  return url.startsWith(STREAM_PROXY_PREFIX) || url.startsWith(NATIVE_STREAM_PROXY_PREFIX);
}

/**
 * 起播前并行预探的候选线路上限（主线路 + mirrors）。
 * 实测频道 mirrors 一般 1~5 条；上限 8 兼顾病态多镜像源，服务端单批上限 50。
 */
const PREPROBE_MAX_URLS = 8;
/**
 * 预探客户端截止（ms）：服务端单条探测总预算 10s（manifest→variant→分片三级），
 * 并行探测时最坏约 10s 齐步；截止后先用手头结果起播，剩余线路留给播放中按需切换。
 */
const PREPROBE_BUDGET_MS = 8000;
/** 起播超时（单条候选）：由 15s 收紧到 8s——直播 manifest 通常数秒内可加载，
 *  失效线路干等 15s 是「双击频道后卡很久」的主因；备用线路切换由 failCandidate 接管 */
const START_TIMEOUT_MS = 8000;

export function isFlvUrl(url: string): boolean {
  return /\.flv(\?|$)/i.test(url);
}

/** 浏览器原生可播的直链容器（非 HLS/FLV） */
const NATIVE_MEDIA_RE = /\.(mp4|m4v|webm|ogv|ogg|mov)(\?|$)/i;

type Engine = 'hls' | 'flv' | 'native';

function engineOf(url: string): Engine {
  if (isFlvUrl(url)) return 'flv';
  if (NATIVE_MEDIA_RE.test(url)) return 'native';
  return 'hls';
}

interface LivePlayerProps {
  /** 上游直播流地址（直连优先，失败自动走代理） */
  url: string;
  title: string;
  /** 备用线路：跨源去重保留的同键 URL；主线路失效时自动依次切换 */
  mirrors?: string[];
  /** 上一台/下一台：传入时注册为播放器控制条按钮（全屏内也可操作） */
  onPrevChannel?: () => void;
  onNextChannel?: () => void;
}

export function LivePlayer({ url, title, mirrors, onPrevChannel, onNextChannel }: LivePlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const artRef = useRef<any>(null);
  const hlsRef = useRef<Hls | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mpegtsRef = useRef<any>(null);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [loading, setLoading] = useState(true);
  // 手动重试计数：变化时重建整个播放器实例（比 location.reload() 轻得多）
  const [retryNonce, setRetryNonce] = useState(0);
  // 起播前的品牌占位图（与点播 player-shell 共用 /player-poster.png），实际开始播放后隐藏
  const [showPoster, setShowPoster] = useState(true);
  // 换台 OSD：切台后短暂显示频道名（键盘换台/控制条换台时的视觉反馈，全屏内同样可见）
  const [osdTitle, setOsdTitle] = useState('');
  const osdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // mirrors 用序列化键做依赖：数组引用变化但内容不变时不应重启播放
  const mirrorsRef = useRef(mirrors);
  mirrorsRef.current = mirrors;
  const mirrorsKey = (mirrors ?? []).join('|');

  // url 变化即换台：显示频道名 2.5s
  useEffect(() => {
    if (!url) return;
    setOsdTitle(title);
    if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    osdTimerRef.current = setTimeout(() => setOsdTitle(''), 2500);
    return () => {
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    };
  }, [url, title]);

  const showHint = (text: string) => {
    setHint(text);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => setHint(''), 2500);
  };

  // 手机端：全屏时收起系统栏 + 锁横屏（WebView 自身铺不到状态栏下面）
  useEffect(() => attachFullscreenImmersive(), []);

  useEffect(() => {
    if (!containerRef.current || !url) return;
    setError('');
    setLoading(true);
    setShowPoster(true);

    let playbackStarted = false;
    let disposed = false;
    let destroyed = false;
    /** 原生播放注册的 error 监听清理函数（切台/销毁时调用） */
    let nativeCleanup: (() => void) | null = null;
    /** 当前播放器实例（候选线路切换时销毁重建） */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let art: any = null;
    /** 起播超时定时器（当前候选） */
    let startTimer: ReturnType<typeof setTimeout> | null = null;
    /** 起播前并行预探的 AbortController（切台/销毁时中断） */
    let preprobeAbort: AbortController | null = null;
    /** 线路切换中：防止多个失败回调并发触发连续切换 */
    let switching = false;

    const cleanupEngines = () => {
      hlsRef.current?.destroy();
      hlsRef.current = null;
      if (mpegtsRef.current) {
        try { mpegtsRef.current.pause(); } catch { /* 忽略 */ }
        try { mpegtsRef.current.destroy(); } catch { /* 忽略 */ }
        mpegtsRef.current = null;
      }
      if (nativeCleanup) {
        try { nativeCleanup(); } catch { /* 忽略 */ }
        nativeCleanup = null;
      }
    };

    // 桌面端（Electron）：直播流统一走本站同源代理。
    // iptv-org 等源的 manifest 常带 CORS 但分片不带，hls.js 直连会在分片阶段静默重试
    // 乃至超时失败（fragLoadError 多为非 fatal，不触发代理回退）；改由服务端
    // /api/live/stream 代理拉取分片（无 CORS 限制），从首屏即稳定起播。
    const desktop = shouldProxyStream();

    // 候选线路：主 URL + 备用线路（mirrors），按已知探测结果排序——
    // 可播的排前、已知不可播的排后、未探测的居中；主线路在同类中保持优先。
    // 内置多源场景下首选项常已失效而备用镜像可播（实测约 1/3），排序 + 切换双管齐下。
    const rawCandidates = orderLiveCandidates(
      [url, ...(mirrorsRef.current ?? [])],
      (u) => {
        const e = useAppStore.getState().liveProbeResults[u];
        return e && Date.now() - e.timestamp < LIVE_PROBE_TTL_MS ? { ok: e.ok } : undefined;
      }
    );
    const candidates = rawCandidates.map((u) => (desktop ? streamProxyOf(u) : u));
    let candidateIdx = 0;

    /** 当前候选失败：还有备用线路则切换，否则报错 */
    const failCandidate = (reason: string) => {
      if (disposed || destroyed || switching) return;
      if (candidateIdx + 1 >= candidates.length) {
        setError(
          candidates.length > 1
            ? `直播流加载失败（${reason}），该频道 ${candidates.length} 条线路均不可用，请尝试其他频道`
            : `直播流加载失败（${reason}），可能该频道已失效，请尝试其他频道`
        );
        return;
      }
      switching = true;
      candidateIdx += 1;
      const nth = candidateIdx + 1;
      showHint(`线路不可用，切换线路 ${nth}/${candidates.length}...`);
      // 稍候再切换：让提示可见，同时给当前引擎留出销毁时间
      setTimeout(() => {
        if (disposed || destroyed) return;
        switching = false;
        startCandidate(candidateIdx);
      }, 400);
    };

    /**
     * 原生播放：mp4/webm 等容器交给 <video> 直接播放。
     * 也作为 HLS 两级都失败后的兜底——覆盖"地址没有 .m3u8 后缀但内容其实是 MP4"的源。
     * 直连失败（CORS/混合内容）时再走一次代理。
     */
    const setupNative = (
      video: HTMLVideoElement,
      mediaUrl: string,
      allowProxyFallback: boolean,
      failMessage?: string
    ) => {
      cleanupEngines();
      const onError = () => {
        video.removeEventListener('error', onError);
        nativeCleanup = null;
        if (disposed || destroyed) return;
        if (allowProxyFallback && !isStreamProxyUrl(mediaUrl)) {
          showHint('直连失败，改用代理重试...');
          setupNative(video, streamProxyOf(rawCandidates[candidateIdx]), false, failMessage);
          return;
        }
        failCandidate(failMessage || '该地址不是可播放的直播流（内容可能是文件或错误提示）');
      };
      video.addEventListener('error', onError);
      nativeCleanup = () => video.removeEventListener('error', onError);
      video.src = mediaUrl;
      video.load();
      video.play().catch(() => {});
    };

    /** HLS 直播参数：小缓冲、快速追帧；与点播（大缓冲、进度恢复）刻意区分 */
    const setupHls = (video: HTMLVideoElement, mediaUrl: string, stage: 'direct' | 'proxy') => {
      cleanupEngines();
      let liveNetRetryCount = 0;
      let mediaRecoverCount = 0;
      const hlsConfig: Partial<HlsConfig> = {
        debug: false,
        enableWorker: true,
        liveSyncDurationCount: 3,
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: 20,
        maxMaxBufferLength: 40,
        // manifest 重试收紧（1 次 / 500ms）：失效线路的干等是切换卡顿的来源之一，
        // 起播前已有并行预探兜底线路选择，此处快速失败交予 failCandidate 切换
        manifestLoadingMaxRetry: 1,
        manifestLoadingRetryDelay: 500,
        fragLoadingMaxRetry: 4,
        fragLoadingRetryDelay: 800,
      };
      const hls = new Hls(hlsConfig);
      hlsRef.current = hls;
      hls.loadSource(mediaUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, manifestData) => {
        // H.265 检测：大量国内 IPTV 源为 HEVC 编码，Chromium 内核通常无法软解
        const videoCodecs = (manifestData.levels || []).map((l) => l.videoCodec || '').join(',');
        if (/hvc1|hev1|hevc/i.test(videoCodecs)) {
          const support = video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"');
          if (!support) {
            showHint('该频道为 H.265 编码，当前浏览器可能无法解码，建议用 Edge/Safari');
          }
        }
        video.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (disposed || destroyed) return;
        const httpCode = data.response?.code;
        const codeHint = httpCode ? `（HTTP ${httpCode}）` : '';
        if (!data.fatal) return;
        // 媒体错误：起播前后统一尝试恢复，次数受限防止无限 recover 循环
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRecoverCount < 2) {
            mediaRecoverCount++;
            hls.recoverMediaError();
            return;
          }
          failCandidate('直播流解码失败，可能该频道编码不受当前浏览器支持');
          return;
        }
        if (!playbackStarted) {
          if (
            stage === 'direct' &&
            !isStreamProxyUrl(mediaUrl) &&
            (data.details === 'manifestLoadError' || data.type === Hls.ErrorTypes.NETWORK_ERROR)
          ) {
            showHint('直连失败，改用代理重试...');
            // 直播 manifest 重写需要本站前缀，交给代理通道
            setupHls(video, streamProxyOf(rawCandidates[candidateIdx]), 'proxy');
            return;
          }
          // HLS 直连与代理均失败：可能是"无 .m3u8 后缀但内容是 MP4"的源，回退原生播放
          showHint('HLS 解析失败，尝试原生播放...');
          setupNative(video, candidates[candidateIdx], !desktop, `直播流加载失败${codeHint}`);
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          // 播放中网络抖动：尝试恢复拉流；连续失败达到阈值则切换线路
          liveNetRetryCount++;
          if (liveNetRetryCount > 5) {
            failCandidate(`直播流中断${codeHint}，该源可能已失效`);
            return;
          }
          hls.startLoad();
        }
      });
    };

    const setupFlv = async (
      video: HTMLVideoElement,
      mediaUrl: string,
      allowProxyFallback: boolean
    ) => {
      cleanupEngines();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let Mpegts: any;
      try {
        Mpegts = (await import('mpegts.js')).default;
      } catch {
        failCandidate('FLV 播放模块加载失败，请检查网络后重试');
        return;
      }
      if (disposed || destroyed) return;
      if (!Mpegts.getFeatureList().mseLivePlayback) {
        failCandidate('当前浏览器不支持 FLV 直播播放');
        return;
      }
      const player = Mpegts.createPlayer(
        {
          type: 'flv',
          isLive: true,
          url: mediaUrl,
        },
        {
          enableWorker: false,
          enableStashBuffer: false,
          stashInitialSize: 128,
          liveBufferLatencyChasing: true,
          lazyLoad: false,
        }
      );
      mpegtsRef.current = player;
      player.attachMediaElement(video);
      player.load();
      player.on(Mpegts.Events.ERROR, (errType: string) => {
        if (disposed || destroyed) return;
        if (!playbackStarted && allowProxyFallback && !isStreamProxyUrl(mediaUrl)) {
          showHint('直连失败，改用代理重试...');
          void setupFlv(video, streamProxyOf(rawCandidates[candidateIdx]), false);
          return;
        }
        failCandidate(`直播流加载失败（${errType}）`);
      });
      player.play().catch(() => {});
    };

    /** 上一台/下一台：注册到播放器控制条（普通态与全屏均可见），未传不显示 */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const controls: any[] = [];
    const channelBtnSvg = (path: string) =>
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="${path}"/></svg>`;
    if (onPrevChannel) {
      controls.push({
        name: 'prev-channel',
        position: 'left',
        index: 0,
        html: channelBtnSvg('M11 19l-7-7 7-7m8 14l-7-7 7-7'),
        tooltip: '上一台',
        click: () => onPrevChannel(),
      });
    }
    if (onNextChannel) {
      controls.push({
        name: 'next-channel',
        position: 'left',
        index: 1,
        html: channelBtnSvg('M13 5l7 7-7 7M5 5l7 7-7 7'),
        tooltip: '下一台',
        click: () => onNextChannel(),
      });
    }

    /** 启动指定候选线路（销毁旧实例后重建；引擎按该候选的扩展名重新判定） */
    const startCandidate = (idx: number) => {
      if (disposed || destroyed || !containerRef.current) return;
      const raw = rawCandidates[idx];
      const mediaUrl = candidates[idx];
      const engine = engineOf(raw);
      playbackStarted = false;
      setLoading(true);
      setShowPoster(true);
      if (startTimer) clearTimeout(startTimer);
      // 销毁上一任播放器实例（ArtPlayer 会清理自身 DOM）
      if (art) {
        try { art.destroy(); } catch { /* 忽略 */ }
        art = null;
      }
      cleanupEngines();
      const instance = new Artplayer({
        container: containerRef.current,
        url: raw,
        // 原生容器统一用 'mp4'（仅用于选择处理函数，实际容器由浏览器嗅探）
        type: engine === 'flv' ? 'flv' : engine === 'native' ? 'mp4' : 'm3u8',
        volume: 0.9,
        autoplay: true,
        // —— 直播态：关闭点播专属能力 ——
        pip: true,
        screenshot: false,
        setting: false,
        playbackRate: false,
        aspectRatio: false,
        fullscreen: true,
        fullscreenWeb: true,
        miniProgressBar: false,
        hotkey: false,
        mutex: true,
        backdrop: true,
        playsInline: true,
        airplay: true,
        theme: '#2563eb',
        controls,
        lang: navigator.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
        moreVideoAttr: { playsInline: true },
        customType: {
          m3u8: (video: HTMLVideoElement) => {
            setupHls(video, mediaUrl, desktop ? 'proxy' : 'direct');
          },
          flv: (video: HTMLVideoElement) => {
            void setupFlv(video, mediaUrl, !desktop);
          },
          mp4: (video: HTMLVideoElement) => {
            setupNative(video, mediaUrl, !desktop);
          },
        },
      });
      art = instance;
      artRef.current = instance;
      instance.on('video:loadedmetadata', () => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (instance as any).title = title;
        } catch { /* 忽略 */ }
      });
      instance.on('video:playing', () => {
        playbackStarted = true;
        setLoading(false);
        setShowPoster(false);
        setError('');
      });
      instance.on('video:error', () => {
        // mpegts 走自身 ERROR 事件；这里兜底其它未知错误
        if (!mpegtsRef.current) failCandidate('视频播放失败');
      });
      instance.on('ready', () => {
        // 直播隐藏进度条（ArtPlayer 无原生 isLive 开关）
        try {
          const progress = instance.controls?.progress as HTMLElement | undefined;
          if (progress) progress.style.display = 'none';
        } catch { /* 忽略 */ }
      });

      // 起播超时：还有备用线路则切换，否则报错
      startTimer = setTimeout(() => {
        if (!playbackStarted && !disposed && !destroyed) {
          failCandidate('频道加载超时');
        }
      }, START_TIMEOUT_MS);
    };

    /**
     * 起播入口：先并行预探候选线路，再起播。
     *
     * 背景（实测）：内置多源去重后，保留 URL 约 1/3 已失效；早期版本按
     * 「主线路 → 备用 1 → 备用 2 …」串行重试，每条等满起播超时才切换，
     * 用户双击一个主线路失效的频道要黑屏干等 30s~90s（观感即「无响应卡很久」）。
     *
     * 现在：对没有新鲜探测结果的候选线路做一次并行探测（服务端分片级，
     * 单条 10s 预算、并行执行、30min 缓存），按「可播 → 未探测 → 不可播」
     * 重排后起播第一条。列表页自动测活已覆盖的频道（store 有新鲜结果）
     * 跳过预探直接起播，不增加感知延迟。
     */
    const boot = async () => {
      const freshOf = (u: string) => {
        const e = useAppStore.getState().liveProbeResults[u];
        return e && Date.now() - e.timestamp < LIVE_PROBE_TTL_MS ? e : undefined;
      };
      const needProbe = [...new Set(rawCandidates)]
        .filter((u) => !freshOf(u))
        .slice(0, PREPROBE_MAX_URLS);
      if (needProbe.length > 0) {
        showHint(`正在检测可用线路（${needProbe.length} 条）...`);
        preprobeAbort = new AbortController();
        const timer = setTimeout(() => preprobeAbort?.abort(), PREPROBE_BUDGET_MS);
        try {
          await api.liveProbeStream(
            needProbe,
            (r) => {
              // 切台后也写回 store：探测结果对列表绿点/后续排序有效（6h TTL）；
              // 是否重排起播由下方的 disposed 检查决定
              useAppStore.getState().setLiveProbeResults({
                [r.url]: {
                  ok: r.ok,
                  ms: r.ms,
                  level: r.level,
                  error: r.error,
                  codec: r.codec,
                  timedOut: r.timedOut,
                  kbps: r.kbps,
                  timestamp: Date.now(),
                },
              });
            },
            preprobeAbort.signal
          );
        } catch {
          // 预探超时/失败/被取消：不阻塞起播，用手头结果继续
        } finally {
          clearTimeout(timer);
          preprobeAbort = null;
        }
        if (disposed || destroyed) return;
        // 用最新探测结果重排候选（同页内 startCandidate 读取同一数组）
        const reordered = orderLiveCandidates(
          [url, ...(mirrorsRef.current ?? [])],
          (u) => {
            const e = freshOf(u);
            return e ? { ok: e.ok } : undefined;
          }
        );
        rawCandidates.splice(0, rawCandidates.length, ...reordered);
        candidates.splice(0, candidates.length, ...reordered.map((u) => (desktop ? streamProxyOf(u) : u)));
      }
      startCandidate(0);
    };
    void boot();

    return () => {
      disposed = true;
      if (startTimer) clearTimeout(startTimer);
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
      if (preprobeAbort) preprobeAbort.abort();
      cleanupEngines();
      if (art) {
        try { art.destroy(); } catch { /* 忽略 */ }
        art = null;
      }
      artRef.current = null;
      destroyed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, mirrorsKey, retryNonce, onPrevChannel, onNextChannel]);

  return (
    <div className="relative w-full h-full">
      <div ref={containerRef} className="w-full h-full" />
      {/* 起播前的品牌占位图 */}
      {showPoster && !error && (
        <div
          className="absolute inset-0 bg-black pointer-events-none"
          style={{
            backgroundImage: 'url(/player-poster.png)',
            backgroundSize: 'contain',
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
          }}
        />
      )}
      {/* LIVE 呼吸标识 */}
      {!error && (
        <div className="absolute top-3 right-3 flex items-center gap-1.5 bg-black/60 px-2 py-1 rounded-full pointer-events-none">
          <span className="live-dot" />
          <span className="text-[10px] font-semibold text-white tracking-wider">LIVE</span>
        </div>
      )}
      {/* 换台 OSD：频道名（全屏内同样可见） */}
      {osdTitle && !error && (
        <div className="absolute top-3 left-3 flex items-center max-w-[70%] bg-black/60 px-3 py-1.5 rounded-full pointer-events-none animate-fade-in">
          <span className="text-sm font-medium text-white truncate">{osdTitle}</span>
        </div>
      )}
      {loading && !error && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/40 pointer-events-none">
          <Spinner size="lg" tone="onDark" />
        </div>
      )}
      {error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/80">
          <p className="text-danger text-sm px-4 text-center">{error}</p>
          <button
            className="btn-ghost text-xs !bg-white/10 !text-white !border-white/20"
            onClick={() => {
              // 重建播放器实例即可，无需整页刷新
              setError('');
              setHint('');
              setRetryNonce((n) => n + 1);
            }}
          >
            重新加载
          </button>
        </div>
      )}
      {hint && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 bg-black/70 text-white text-sm px-3 py-1.5 rounded-full pointer-events-none animate-fade-in">
          {hint}
        </div>
      )}
    </div>
  );
}
