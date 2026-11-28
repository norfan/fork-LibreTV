import { describe, expect, it } from 'vitest';
import { resolveGestureAxis, seekTarget, volumeTarget } from './video-gestures';

describe('视频滑动手势', () => {
  describe('主轴判定', () => {
    it('位移小于阈值不判定（过滤抖动）', () => {
      expect(resolveGestureAxis(3, -4)).toBeNull();
      expect(resolveGestureAxis(-9, 9)).toBeNull();
    });

    it('横向位移判为进度', () => {
      expect(resolveGestureAxis(40, 5)).toBe('x');
      expect(resolveGestureAxis(-120, 30)).toBe('x');
    });

    it('纵向位移判为音量', () => {
      expect(resolveGestureAxis(5, -60)).toBe('y');
      expect(resolveGestureAxis(-30, 120)).toBe('y');
    });

    it('相等位移横向优先', () => {
      expect(resolveGestureAxis(50, 50)).toBe('x');
    });
  });

  describe('横滑进度', () => {
    const duration = 4000;
    const vw = 1000;

    it('向右滑增加进度，满屏约半集', () => {
      // dx 1000 = 整屏 → 0.5 * 4000 = 2000 秒
      expect(seekTarget(500, 1000, vw, duration)).toBeCloseTo(2500, 5);
    });

    it('向左滑减少进度', () => {
      expect(seekTarget(2500, -500, vw, duration)).toBeCloseTo(1500, 5);
    });

    it('夹在 [0, duration] 内', () => {
      expect(seekTarget(100, -5000, vw, duration)).toBe(0);
      expect(seekTarget(3900, 5000, vw, duration)).toBe(duration);
    });

    it('未知时长时不跳转', () => {
      expect(seekTarget(0, 100, vw, 0)).toBe(0);
    });
  });

  describe('竖滑音量', () => {
    const vh = 800;

    it('向上滑增大音量', () => {
      // dy -400 = 半屏 → +0.5
      expect(volumeTarget(0.2, -400, vh)).toBeCloseTo(0.7, 5);
    });

    it('向下滑减小音量', () => {
      expect(volumeTarget(0.8, 400, vh)).toBeCloseTo(0.3, 5);
    });

    it('夹在 [0, 1] 内', () => {
      expect(volumeTarget(0.3, 5000, vh)).toBe(0);
      expect(volumeTarget(0.6, -5000, vh)).toBe(1);
    });
  });
});
