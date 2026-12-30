import { useEffect, useRef } from 'react';

interface UseMobileSwipeBackOptions {
  /** Whether swipe-back is currently active (e.g. mobile reader or subpage is open) */
  enabled: boolean;
  /** CSS selector of the foreground pane that follows the finger */
  paneSelector: string;
  /** Called once swipe-back completes */
  onBack: () => void;
}

const MOBILE_MAX_WIDTH = 1099;
/** Left screen edge activation zone matching native iOS interactive pop gesture */
const LEFT_EDGE_PX = 48;
/** Horizontal movement required to lock into swipe-back */
const LOCK_DISTANCE_PX = 14;
/** Vertical movement threshold that yields to normal scrolling */
const VERTICAL_CANCEL_PX = 14;
/** Require clearly horizontal motion (dx >= |dy| * 1.6) */
const HORIZONTAL_RATIO = 1.6;
/** Trigger back if dragged >= 26% of screen width OR flicked rightward fast enough */
const TRIGGER_WIDTH_RATIO = 0.26;
const FLICK_VELOCITY_PX_PER_MS = 0.42;
const FLICK_MIN_DX_PX = 42;

const EXCLUDED_SELECTOR = 'input, textarea, select, [contenteditable]';

function hasHorizontalScrollableAncestor(target: HTMLElement | null): boolean {
  let el = target;
  while (el && el !== document.body) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'pre' || tag === 'table') {
      if (el.scrollWidth > el.clientWidth + 4 && el.scrollLeft > 0) {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * Native iOS-style left-edge interactive swipe-back gesture for full-screen mobile
 * detail views (ArticleReader, CustomGroupsView).
 * Uses passive touch listeners + rAF direct transforms for 60/120fps responsiveness.
 */
export function useMobileSwipeBack({
  enabled,
  paneSelector,
  onBack,
}: UseMobileSwipeBackOptions): void {
  const optsRef = useRef({ enabled, paneSelector, onBack });
  optsRef.current = { enabled, paneSelector, onBack };

  useEffect(() => {
    const state = {
      mode: 'idle' as 'idle' | 'pending' | 'dragging' | 'cancelled',
      startX: 0,
      startY: 0,
      startTime: 0,
      lastX: 0,
      lastTime: 0,
      velocity: 0,
      lastDx: 0,
      rafId: null as number | null,
      pendingX: 0,
      finishTimer: null as number | null,
    };

    const getPane = () => document.querySelector<HTMLElement>(optsRef.current.paneSelector);

    const clearStyles = (el?: HTMLElement | null) => {
      if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }
      if (state.finishTimer !== null) {
        window.clearTimeout(state.finishTimer);
        state.finishTimer = null;
      }
      const pane = el ?? getPane();
      if (pane) {
        pane.classList.remove('swipe-back-dragging', 'swipe-back-animating');
        pane.style.transform = '';
      }
    };

    const scheduleTransform = (dx: number) => {
      state.pendingX = dx;
      if (state.rafId !== null) return;
      state.rafId = requestAnimationFrame(() => {
        state.rafId = null;
        const pane = getPane();
        if (!pane) return;
        pane.classList.remove('swipe-back-animating');
        pane.classList.add('swipe-back-dragging');
        pane.style.transform = `translate3d(${state.pendingX}px, 0, 0)`;
      });
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!optsRef.current.enabled) return;
      if (window.innerWidth > MOBILE_MAX_WIDTH) return;
      if (e.touches.length !== 1) {
        if (state.mode === 'dragging') clearStyles();
        state.mode = 'idle';
        return;
      }

      const t = e.touches[0];
      if (t.clientX > LEFT_EDGE_PX) return;

      const target = e.target as HTMLElement | null;
      if (target && (target.closest(EXCLUDED_SELECTOR) || hasHorizontalScrollableAncestor(target))) {
        return;
      }

      clearStyles();
      const now = performance.now();
      state.startX = t.clientX;
      state.startY = t.clientY;
      state.startTime = now;
      state.lastX = t.clientX;
      state.lastTime = now;
      state.velocity = 0;
      state.lastDx = 0;
      state.mode = 'pending';
    };

    const onTouchMove = (e: TouchEvent) => {
      if (state.mode === 'idle' || state.mode === 'cancelled') return;
      if (e.touches.length !== 1) {
        clearStyles();
        state.mode = 'cancelled';
        return;
      }

      const t = e.touches[0];
      const dx = t.clientX - state.startX;
      const dy = t.clientY - state.startY;
      const absDy = Math.abs(dy);
      const now = performance.now();
      const dt = now - state.lastTime;
      if (dt > 0) {
        state.velocity = (t.clientX - state.lastX) / dt;
      }
      state.lastX = t.clientX;
      state.lastTime = now;
      state.lastDx = dx;

      if (state.mode === 'pending') {
        if (dx < -6 || (absDy >= VERTICAL_CANCEL_PX && dx < absDy * HORIZONTAL_RATIO)) {
          state.mode = 'cancelled';
          return;
        }
        if (dx >= LOCK_DISTANCE_PX) {
          if (dx >= absDy * HORIZONTAL_RATIO) {
            state.mode = 'dragging';
          } else {
            state.mode = 'cancelled';
            return;
          }
        } else {
          return;
        }
      }

      if (state.mode === 'dragging') {
        const clamped = Math.max(0, Math.min(window.innerWidth, dx));
        scheduleTransform(clamped);
      }
    };

    const finishTouch = () => {
      if (state.mode !== 'dragging') {
        state.mode = 'idle';
        return;
      }
      const dx = state.lastDx;
      const elapsed = Math.max(1, performance.now() - state.startTime);
      const avgVelocity = dx / elapsed;
      const shouldBack =
        dx >= window.innerWidth * TRIGGER_WIDTH_RATIO ||
        (dx >= FLICK_MIN_DX_PX && Math.max(state.velocity, avgVelocity) >= FLICK_VELOCITY_PX_PER_MS);

      state.mode = 'idle';
      if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }

      const pane = getPane();
      if (!pane) {
        if (shouldBack) optsRef.current.onBack();
        return;
      }

      pane.classList.remove('swipe-back-dragging');
      pane.classList.add('swipe-back-animating');

      if (shouldBack) {
        pane.style.transform = `translate3d(${window.innerWidth}px, 0, 0)`;
        state.finishTimer = window.setTimeout(() => {
          state.finishTimer = null;
          clearStyles(pane);
          optsRef.current.onBack();
        }, 190);
      } else {
        pane.style.transform = 'translate3d(0, 0, 0)';
        state.finishTimer = window.setTimeout(() => {
          state.finishTimer = null;
          clearStyles(pane);
        }, 200);
      }
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('touchend', finishTouch, { passive: true });
    window.addEventListener('touchcancel', finishTouch, { passive: true });

    return () => {
      clearStyles();
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', finishTouch);
      window.removeEventListener('touchcancel', finishTouch);
    };
  }, []);
}
