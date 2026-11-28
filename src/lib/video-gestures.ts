/**
 * 视频播放的触摸手势：横滑调进度、竖滑调音量（仅在全屏时生效）。
 *
 * 为什么自己实现而不是依赖播放器内置手势：
 * - ArtPlayer 内置横滑 seek，但没有音量手势，且竖屏下也响应（易误触）；
 * - watch-local 是原生 <video>，完全没有手势；
 * - 需要一个统一、可在两种播放器间复用的实现，并避免与「长按 3 倍速」冲突。
 *
 * 设计要点：
 * - 只在「全屏」时接管手势：非全屏仍可正常滚动页面/点控件；
 * - 首个 touchmove 判定主轴（横向=进度，纵向=音量），一旦判定就锁定，
 *   避免斜向滑动时进度/音量来回跳；
 * - 触摸移动超过阈值即取消长按计时（由调用方传入 cancelLongPress）；
 * - 事件监听在调用方给的目标元素上， passive:false 以便 preventDefault 阻止页面滚动；
 * - 全屏时 ArtPlayer/原生 <video> 的控件条仍可点击：控件区域（.art-controls/
 *   .art-settings 或 data-gesture-ignore）直接跳过。
 */

/**
 * 手势反馈（结构化而不是纯文本）：调用方据此画出「时间 + 进度条」
 * 或「音量条」，纯文本无法表达音量条的填充比例。
 */
export type GestureFeedback =
  | { kind: 'seek'; target: number; from: number; duration: number }
  | { kind: 'volume'; volume: number };

export interface VideoGestureHandlers {
  /** 当前是否处于全屏（子页 <video> 用 webkitDisplayingFullscreen，ArtPlayer 用 document.fullscreenElement） */
  isFullscreen: () => boolean;
  /** 读取总时长（秒） */
  getDuration: () => number;
  /** 读取当前时间（秒） */
  getCurrentTime: () => number;
  /** 跳转（秒） */
  seek: (seconds: number) => void;
  /** 读取音量 0..1 */
  getVolume: () => number;
  /** 设置音量 0..1 */
  setVolume: (volume: number) => void;
  /** 手势 OSD 反馈（横滑给时间，竖滑给音量） */
  onFeedback: (feedback: GestureFeedback) => void;
  /** 手势结束：调用方可以据此让 OSD 更快淡出 */
  onFeedbackEnd?: () => void;
  /** 滑动开始时取消长按倍速计时（可选） */
  cancelLongPress?: () => void;
}

/** 判定为主轴前的最小位移（px）：过滤手指轻微抖动 */
export const AXIS_LOCK_THRESHOLD = 10;
/** 横滑：滑过整个屏幕宽度对应多少个「半个片长」——与 hls.js/ArtPlayer 手感一致（满屏≈半集） */
export const SEEK_SCREEN_FACTOR = 0.5;
/** 竖滑：滑过整个屏幕高度对应音量 0→1 */
export const VOLUME_SCREEN_FACTOR = 1;

type Axis = 'x' | 'y' | null;

/**
 * 由起点/当前点判定手势主轴；未超过阈值返回 null。
 * 提取为纯函数便于测试，也保证「横向优先于纵向」的判定在两处一致。
 */
export function resolveGestureAxis(dx: number, dy: number): Axis {
  if (Math.abs(dx) < AXIS_LOCK_THRESHOLD && Math.abs(dy) < AXIS_LOCK_THRESHOLD) return null;
  return Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
}

/** 横滑位移 → 目标时间（秒），夹在 [0, duration] */
export function seekTarget(
  startSeek: number, dx: number, viewportWidth: number, duration: number
): number {
  if (duration <= 0) return 0;
  const deltaSec = (dx / (viewportWidth || 1)) * duration * SEEK_SCREEN_FACTOR;
  return Math.min(duration, Math.max(0, startSeek + deltaSec));
}

/** 竖滑位移 → 目标音量（0..1），向上滑增大 */
export function volumeTarget(startVolume: number, dy: number, viewportHeight: number): number {
  const deltaVol = (-dy / (viewportHeight || 1)) * VOLUME_SCREEN_FACTOR;
  return Math.min(1, Math.max(0, startVolume + deltaVol));
}

/**
 * 在目标元素上装手势。返回卸载函数。
 */
export function attachVideoGestures(
  el: HTMLElement | null,
  h: VideoGestureHandlers
): () => void {
  if (!el) return () => {};

  let startX = 0;
  let startY = 0;
  let startSeek = 0;
  let startVolume = 0;
  let axis: Axis = null;
  let active = false;
  let lastHintAt = 0;

  const isIgnoredTarget = (t: EventTarget | null): boolean => {
    const node = t as HTMLElement | null;
    if (!node?.closest) return false;
    return !!node.closest('.art-controls, .art-settings, .art-info, [data-gesture-ignore]');
  };

  const onStart = (e: TouchEvent) => {
    axis = null;
    active = false;
    if (!h.isFullscreen()) return;
    if (e.touches.length !== 1) return;
    if (isIgnoredTarget(e.target)) return;
    const t = e.touches[0];
    startX = t.clientX;
    startY = t.clientY;
    startSeek = h.getDuration() > 0 ? h.getCurrentTime() : 0;
    startVolume = h.getVolume();
    h.cancelLongPress?.();
  };

  const onMove = (e: TouchEvent) => {
    if (!active && !axis) {
      // 尚未判定：只有全屏且单指时才开始
      if (!h.isFullscreen() || e.touches.length !== 1) return;
      h.cancelLongPress?.();
    }
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;

    if (!axis) {
      axis = resolveGestureAxis(dx, dy);
      if (!axis) return;
      active = true;
    }
    // 手势已接管：阻止页面滚动/下拉刷新
    e.preventDefault();

    if (axis === 'x') {
      const duration = h.getDuration();
      if (duration <= 0) return;
      const target = seekTarget(startSeek, dx, window.innerWidth, duration);
      h.seek(target);
      const now = Date.now();
      if (now - lastHintAt > 80) {
        lastHintAt = now;
        h.onFeedback({ kind: 'seek', target, from: startSeek, duration });
      }
    } else {
      const target = volumeTarget(startVolume, dy, window.innerHeight);
      h.setVolume(target);
      const now = Date.now();
      if (now - lastHintAt > 80) {
        lastHintAt = now;
        h.onFeedback({ kind: 'volume', volume: target });
      }
    }
  };

  const onEnd = () => {
    // 保持一小段时间让最后一条反馈显示完，由调用方决定淡出时机
    if (active) h.onFeedbackEnd?.();
    axis = null;
    active = false;
  };

  el.addEventListener('touchstart', onStart, { passive: true });
  el.addEventListener('touchmove', onMove, { passive: false });
  el.addEventListener('touchend', onEnd);
  el.addEventListener('touchcancel', onEnd);

  return () => {
    el.removeEventListener('touchstart', onStart);
    el.removeEventListener('touchmove', onMove);
    el.removeEventListener('touchend', onEnd);
    el.removeEventListener('touchcancel', onEnd);
  };
}

/** 秒 → `12:30` / `1:02:30`，供手势 OSD 复用（避免两处格式化不一致） */
export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? h + ':' : ''}${mm}:${String(s).padStart(2, '0')}`;
}
