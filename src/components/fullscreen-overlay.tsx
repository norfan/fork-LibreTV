'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * 全屏安全的浮层宿主。
 *
 * 浏览器全屏时只渲染 fullscreenElement 的子树，任何留在 React 原位置的浮层
 * （手势 OSD、播放器提示）会在进入全屏后整体消失——这正是「竖滑调音量看不到
 * 音量条」的根因：ArtPlayer 全屏的是它自己的 $player，而提示气泡渲染在它的兄弟节点。
 *
 * 做法：自己造一个空 div 作为 portal 宿主，物理挂到「当前全屏元素」内部，
 * fullscreenchange 时再搬一次。React 侧始终只认这个 div（它不会被 React 卸载），
 * 即使全屏元素被播放器销毁，也只会得到 parentNode === null 而不是 NotFoundError。
 */
export function FullscreenOverlay({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = document.createElement('div');
    el.setAttribute('data-libretv-overlay', '');
    el.style.cssText = [
      'position:fixed',
      'inset:0',
      'display:block',
      'pointer-events:none',
      'z-index:2147483000',
    ].join(';');

    const attach = () => {
      const target = document.fullscreenElement ?? document.body;
      if (el.parentNode !== target) target.appendChild(el);
    };
    attach();
    setHost(el);

    document.addEventListener('fullscreenchange', attach);
    document.addEventListener('webkitfullscreenchange', attach);
    return () => {
      document.removeEventListener('fullscreenchange', attach);
      document.removeEventListener('webkitfullscreenchange', attach);
      // 全屏元素可能已被播放器销毁，parentNode 为 null 时无需处理
      el.parentNode?.removeChild(el);
      setHost(null);
    };
  }, []);

  return host ? createPortal(children, host) : null;
}

/** 当前是否处于「元素全屏」（含 WebKit 前缀事件），用于决定浮层挂载位置 */
export function useIsFullscreen(): boolean {
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const update = () => setFullscreen(!!document.fullscreenElement);
    update();
    document.addEventListener('fullscreenchange', update);
    document.addEventListener('webkitfullscreenchange', update);
    return () => {
      document.removeEventListener('fullscreenchange', update);
      document.removeEventListener('webkitfullscreenchange', update);
    };
  }, []);

  return fullscreen;
}
