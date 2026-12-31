import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';

interface UseMobileSwipeBackOptions {
  /** Whether swipe-back is currently active (e.g. mobile reader or subpage is open) */
  enabled: boolean;
  /** CSS selector of the foreground pane that follows the finger */
  paneSelector: string;
  /** Optional CSS selector of the underlying previous-page pane for iOS parallax preview */
  underlaySelector?: string;
  /** Called once swipe-back completes */
  onBack: () => void;
}

/** Matches @media (max-width: 767px) single-column stacked mobile layout */
const MOBILE_STACK_MAX_WIDTH = 767;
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
/** Native iOS UINavigationController underlying view parallax offset ratio */
const UNDERLAY_PARALLAX_RATIO = 0.24;
const SCRIM_MAX_OPACITY = 0.16;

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
 * Native iOS-style left-edge interactive swipe-back gesture with live underlying
 * page preview, parallax reveal, and dynamic dimming scrim.
 */
export function useMobileSwipeBack({
  enabled,
  paneSelector,
  underlaySelector,
  onBack,
}: UseMobileSwipeBackOptions): void {
  const optsRef = useRef({ enabled, paneSelector, underlaySelector, onBack });
  optsRef.current = { enabled, paneSelector, underlaySelector, onBack };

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
      underlayRafId: null as number | null,
      pendingX: 0,
      finishTimer: null as number | null,
      finishListener: null as (() => void) | null,
      scrimEl: null as HTMLDivElement | null,
    };

    const getPane = () => document.querySelector<HTMLElement>(optsRef.current.paneSelector);
    const getUnderlay = () =>
      optsRef.current.underlaySelector
        ? document.querySelector<HTMLElement>(optsRef.current.underlaySelector)
        : null;

    const ensureScrim = (): HTMLDivElement => {
      if (state.scrimEl && state.scrimEl.isConnected) return state.scrimEl;
      const el = document.createElement('div');
      el.className = 'swipe-back-scrim';
      document.body.appendChild(el);
      state.scrimEl = el;
      return el;
    };

    const removeScrim = () => {
      if (state.scrimEl) {
        state.scrimEl.remove();
        state.scrimEl = null;
      }
    };

    const cancelPendingFinish = () => {
      if (state.finishTimer !== null) {
        window.clearTimeout(state.finishTimer);
        state.finishTimer = null;
      }
      if (state.finishListener) {
        state.finishListener();
        state.finishListener = null;
      }
      if (state.underlayRafId !== null) {
        cancelAnimationFrame(state.underlayRafId);
        state.underlayRafId = null;
      }
    };

    const clearStyles = (el?: HTMLElement | null, underlayEl?: HTMLElement | null) => {
      if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }
      cancelPendingFinish();
      const pane = el ?? getPane();
      if (pane) {
        pane.classList.remove('swipe-back-dragging', 'swipe-back-animating');
        pane.style.transform = '';
        pane.style.visibility = '';
        pane.style.pointerEvents = '';
      }
      const underlay = underlayEl ?? getUnderlay();
      if (underlay) {
        underlay.classList.remove('swipe-back-underlay-dragging', 'swipe-back-underlay-animating');
        underlay.style.transform = '';
      }
      removeScrim();
    };

    const scheduleTransform = (dx: number) => {
      state.pendingX = dx;
      if (state.rafId !== null) return;
      state.rafId = requestAnimationFrame(() => {
        state.rafId = null;
        const pane = getPane();
        if (!pane) return;
        const width = Math.max(1, window.innerWidth);
        const progress = Math.max(0, Math.min(1, state.pendingX / width));

        pane.classList.remove('swipe-back-animating');
        pane.classList.add('swipe-back-dragging');
        pane.style.transform = `translate3d(${state.pendingX}px, 0, 0)`;

        const underlay = getUnderlay();
        if (underlay) {
          const offsetPx = -(1 - progress) * width * UNDERLAY_PARALLAX_RATIO;
          underlay.classList.remove('swipe-back-underlay-animating');
          underlay.classList.add('swipe-back-underlay-dragging');
          underlay.style.transform = `translate3d(${offsetPx}px, 0, 0)`;
        }

        const scrim = ensureScrim();
        scrim.classList.remove('animating');
        scrim.style.opacity = String((1 - progress) * SCRIM_MAX_OPACITY);
      });
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!optsRef.current.enabled) return;
      if (window.innerWidth > MOBILE_STACK_MAX_WIDTH) return;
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
            const active = document.activeElement as HTMLElement | null;
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
              active.blur();
            }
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
      const width = Math.max(1, window.innerWidth);
      const elapsed = Math.max(1, performance.now() - state.startTime);
      const avgVelocity = dx / elapsed;
      const shouldBack =
        dx >= width * TRIGGER_WIDTH_RATIO ||
        (dx >= FLICK_MIN_DX_PX && Math.max(state.velocity, avgVelocity) >= FLICK_VELOCITY_PX_PER_MS);

      state.mode = 'idle';
      if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }

      const pane = getPane();
      const underlay = getUnderlay();
      if (!pane) {
        clearStyles(pane, underlay);
        if (shouldBack) optsRef.current.onBack();
        return;
      }

      pane.classList.remove('swipe-back-dragging');
      pane.classList.add('swipe-back-animating');
      if (underlay) {
        underlay.classList.remove('swipe-back-underlay-dragging');
        underlay.classList.add('swipe-back-underlay-animating');
      }
      if (state.scrimEl) {
        state.scrimEl.classList.add('animating');
      }
      // Flush class swap before writing target transform so iOS WebKit never coalesces & skips the transition
      void pane.offsetWidth;

      const waitTransitionEnd = (onDone: () => void) => {
        cancelPendingFinish();
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          cancelPendingFinish();
          onDone();
        };
        const onEnd = (ev: TransitionEvent) => {
          if (ev.target === pane && ev.propertyName === 'transform') {
            done();
          }
        };
        pane.addEventListener('transitionend', onEnd);
        state.finishListener = () => pane.removeEventListener('transitionend', onEnd);
        // Fallback strictly > 200ms CSS transition duration so slide-out completes before teardown
        state.finishTimer = window.setTimeout(done, 260);
      };

      if (shouldBack) {
        pane.style.transform = `translate3d(${width}px, 0, 0)`;
        if (underlay) underlay.style.transform = 'translate3d(0, 0, 0)';
        if (state.scrimEl) state.scrimEl.style.opacity = '0';

        waitTransitionEnd(() => {
          // 1. Freeze pane off-screen & invisible BEFORE React commits display:none (eliminates 1-frame snap-back flash)
          pane.classList.remove('swipe-back-dragging', 'swipe-back-animating');
          pane.style.visibility = 'hidden';
          pane.style.pointerEvents = 'none';
          removeScrim();

          // 2. Synchronously flush React state so .reader-pane becomes display:none within this exact frame
          try {
            flushSync(() => {
              optsRef.current.onBack();
            });
          } catch {
            optsRef.current.onBack();
          }

          // 3. Reset pane inline styles safely now that .reader-pane is already display:none
          pane.style.transform = '';
          pane.style.visibility = '';
          pane.style.pointerEvents = '';

          // 4. Release underlay compositing layer on the next animation frame after transition settled at 0,0,0
          if (underlay) {
            state.underlayRafId = requestAnimationFrame(() => {
              state.underlayRafId = null;
              underlay.classList.remove('swipe-back-underlay-dragging', 'swipe-back-underlay-animating');
              underlay.style.transform = '';
            });
          }
        });
      } else {
        pane.style.transform = 'translate3d(0, 0, 0)';
        if (underlay) {
          underlay.style.transform = `translate3d(${-width * UNDERLAY_PARALLAX_RATIO}px, 0, 0)`;
        }
        if (state.scrimEl) state.scrimEl.style.opacity = String(SCRIM_MAX_OPACITY);
        waitTransitionEnd(() => {
          clearStyles(pane, underlay);
        });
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

  // Ensure pane always starts clean when newly opened
  useEffect(() => {
    if (!enabled) return;
    const pane = document.querySelector<HTMLElement>(paneSelector);
    if (pane) {
      pane.classList.remove('swipe-back-dragging', 'swipe-back-animating');
      pane.style.transform = '';
      pane.style.visibility = '';
      pane.style.pointerEvents = '';
    }
  }, [enabled, paneSelector]);
}
