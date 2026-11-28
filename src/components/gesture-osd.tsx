'use client';

import type { CSSProperties } from 'react';

import { FullscreenOverlay, useIsFullscreen } from './fullscreen-overlay';
import { formatClock, type GestureFeedback } from '@/lib/video-gestures';

/**
 * 播放器 OSD：手势反馈（时间/音量条）与普通文字提示。
 *
 * 全部走 FullscreenOverlay 落到「当前全屏元素」内部——否则全屏后这些提示
 * 会因为不在 fullscreenElement 子树里而彻底不可见（音量条看不到的原因）。
 * 样式一律用内联属性：宿主可能是 ArtPlayer 的 $player，被它的 CSS 影响过。
 */

const FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';

const panel: CSSProperties = {
  minWidth: 176,
  padding: '13px 20px 15px',
  borderRadius: 14,
  background: 'rgba(0, 0, 0, 0.68)',
  color: '#fff',
  fontFamily: FONT,
  textAlign: 'center',
  boxShadow: '0 6px 24px rgba(0, 0, 0, 0.4)',
  pointerEvents: 'none',
};

const track: CSSProperties = {
  position: 'relative',
  height: 4,
  marginTop: 10,
  borderRadius: 999,
  background: 'rgba(255, 255, 255, 0.28)',
  overflow: 'hidden',
};

const num = { fontVariantNumeric: 'tabular-nums' as const };

/** 手势位移 → 「+3:20 / -1:05」 */
function formatDelta(seconds: number): string {
  const abs = Math.abs(seconds);
  const sign = seconds >= 0 ? '+' : '-';
  return `${sign}${formatClock(abs)}`;
}

function VolumeIcon({ volume }: { volume: number }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }} aria-hidden>
      <path d="M3 9v6h4l5 5V4L7 9H3z" />
      {volume <= 0 ? (
        <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <line x1="15.4" y1="10.6" x2="20.4" y2="15.6" />
          <line x1="20.4" y1="10.6" x2="15.4" y2="15.6" />
        </g>
      ) : (
        <path d="M13.5 8.2v1.6c1.1.4 1.9 1.5 1.9 2.7s-.8 2.3-1.9 2.7v1.6c2-.5 3.4-2.3 3.4-4.3s-1.4-3.8-3.4-4.3z" />
      )}
      {volume > 0.5 && (
        <path d="M15.9 5.4v1.5c1.9.6 3.2 2.4 3.2 4.5s-1.3 3.9-3.2 4.5v1.5c2.7-.7 4.7-3.1 4.7-6s-2-5.3-4.7-6z" />
      )}
    </svg>
  );
}

function SeekOsd({ target, from, duration }: { target: number; from: number; duration: number }) {
  const pct = duration > 0 ? Math.min(100, Math.max(0, (target / duration) * 100)) : 0;
  return (
    <div style={panel}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'center', gap: 6 }}>
        <span style={{ fontSize: 23, fontWeight: 700, ...num }}>{formatClock(target)}</span>
        <span style={{ fontSize: 12, opacity: 0.65, ...num }}>/ {formatClock(duration)}</span>
      </div>
      <div style={track}>
        <div style={{ height: '100%', width: `${pct}%`, background: '#fff' }} />
      </div>
      <div style={{ marginTop: 6, fontSize: 11, opacity: 0.72, ...num }}>
        {formatDelta(target - from)}
      </div>
    </div>
  );
}

function VolumeOsd({ volume }: { volume: number }) {
  const pct = Math.min(100, Math.max(0, volume * 100));
  return (
    <div style={panel}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        <VolumeIcon volume={volume} />
        <span style={{ fontSize: 12, opacity: 0.8 }}>{pct <= 0 ? '静音' : '音量'}</span>
        <span style={{ fontSize: 17, fontWeight: 700, ...num }}>{Math.round(pct)}%</span>
      </div>
      <div style={track}>
        <div style={{ height: '100%', width: `${pct}%`, background: '#fff' }} />
      </div>
    </div>
  );
}

/**
 * 手势 OSD：横滑显示目标时间 + 进度填充，竖滑显示音量百分比 + 音量条。
 * feedback 为空时不渲染（全屏切换时的宿主生命周期也随之简化）。
 */
export function GestureOsd({ feedback }: { feedback: GestureFeedback | null }) {
  if (!feedback) return null;
  return (
    <FullscreenOverlay>
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          // 略高于中线：竖滑时手指常停在屏幕中部，避免挡住反馈
          top: '30%',
          display: 'flex',
          justifyContent: 'center',
        }}
      >
        {feedback.kind === 'seek' ? (
          <SeekOsd target={feedback.target} from={feedback.from} duration={feedback.duration} />
        ) : (
          <VolumeOsd volume={feedback.volume} />
        )}
      </div>
    </FullscreenOverlay>
  );
}

/** 播放器文字提示（起播/重试/倍速…）：全屏时改挂到全屏元素内，否则不可见。 */
export function PlayerHint({ text }: { text: string }) {
  const fullscreen = useIsFullscreen();
  if (!text) return null;

  const banner = (
    <div
      style={{
        position: 'absolute',
        top: 16,
        left: '50%',
        transform: 'translateX(-50%)',
        maxWidth: '86vw',
        padding: '6px 13px',
        borderRadius: 999,
        background: 'rgba(0, 0, 0, 0.72)',
        color: '#fff',
        font: `13px/1.35 ${FONT}`,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        pointerEvents: 'none',
      }}
    >
      {text}
    </div>
  );

  return fullscreen ? <FullscreenOverlay>{banner}</FullscreenOverlay> : banner;
}
