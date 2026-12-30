import { useEffect, useRef } from 'react';
import { getNativePlatform } from '../api/client';

interface UseEdgeSafeDrawerSwipeOptions {
  /** Only active on top-level views (disabled inside article reader, sub-editors, and modals) */
  enabled: boolean;
  drawerOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
}

const MOBILE_MAX_WIDTH = 1099;
/** Mobile system edge-back zone is ~0-36px from screen left; stay cleanly outside it */
const SYSTEM_EDGE_GUARD_PX = 40;
/** Gesture must begin in the left-to-mid portion of the screen */
const MAX_START_X_RATIO = 0.68;
/** Deadzone before locking horizontal drag (keeps sensitivity calm & non-twitchy) */
const LOCK_DISTANCE_PX = 28;
/** Vertical movement threshold that cancels drawer tracking in favor of normal list scrolling */
const VERTICAL_CANCEL_PX = 14;
/** Require strictly horizontal swipe: dx >= |dy| * 2.2 (within ~±24 deg cone) */
const HORIZONTAL_RATIO = 2.2;
/** Drawer close swipe distance when drawer is already open */
const CLOSE_THRESHOLD_PX = 76;

const EXCLUDED_TARGET_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]',
  '.folder-tabs',
  '.swipe-actions-tray',
  '.select-rail',
  '[data-swipe-open="1"]',
  '[data-selection-mode="1"]',
].join(', ');

/**
 * Edge-safe, conservative left-to-right swipe gesture to open the mobile sidebar drawer
 * (and right-to-left swipe to close when open).
 * - Never starts inside Android's 0-40px system edge-back zone.
 * - Uses passive touch listeners + direct DOM transforms inside rAF (zero React re-renders during scroll/drag).
 */
export function useEdgeSafeDrawerSwipe({
  enabled,
  drawerOpen,
  onOpen,
  onClose,
}: UseEdgeSafeDrawerSwipeOptions): void {
  const optsRef = useRef({ enabled, drawerOpen, onOpen, onClose });
  optsRef.current = { enabled, drawerOpen, onOpen, onClose };

  useEffect(() => {
    const state = {
      mode: 'idle' as 'idle' | 'opening-pending' | 'opening-drag' | 'closing-pending' | 'closing-drag' | 'cancelled',
      startX: 0,
      startY: 0,
      lastDx: 0,
      drawerWidth: 280,
      rafId: null as number | null,
      pendingTranslate: 0,
      pendingOpacity: 0,
    };

    const getEls = () => ({
      sidebar: document.querySelector<HTMLElement>('.sidebar'),
      overlay: document.querySelector<HTMLElement>('.drawer-overlay'),
    });

    const resetVisualDrag = () => {
      if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }
      const { sidebar, overlay } = getEls();
      if (sidebar) {
        sidebar.classList.remove('drawer-dragging');
        sidebar.style.transform = '';
      }
      if (overlay) {
        overlay.classList.remove('dragging');
        overlay.style.opacity = '';
      }
    };

    const scheduleVisualDrag = (translateX: number, progress: number) => {
      state.pendingTranslate = translateX;
      state.pendingOpacity = Math.max(0, Math.min(1, progress));
      if (state.rafId !== null) return;
      state.rafId = requestAnimationFrame(() => {
        state.rafId = null;
        const { sidebar, overlay } = getEls();
        if (sidebar) {
          sidebar.classList.add('drawer-dragging');
          sidebar.style.transform = `translateX(${state.pendingTranslate}px)`;
        }
        if (overlay) {
          overlay.classList.add('dragging');
          overlay.style.opacity = String(state.pendingOpacity);
        }
      });
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        if (state.mode === 'opening-drag' || state.mode === 'closing-drag') {
          resetVisualDrag();
        }
        state.mode = 'idle';
        return;
      }
      if (window.innerWidth > MOBILE_MAX_WIDTH) return;

      const { enabled: isEnabled, drawerOpen: isOpen } = optsRef.current;
      const t = e.touches[0];
      const target = e.target as HTMLElement | null;

      // Case 1: Drawer is currently open -> allow right-to-left swipe to close
      if (isOpen) {
        const { sidebar } = getEls();
        state.drawerWidth = sidebar?.getBoundingClientRect().width || 280;
        state.startX = t.clientX;
        state.startY = t.clientY;
        state.lastDx = 0;
        state.mode = 'closing-pending';
        return;
      }

      // Case 2: Drawer is closed -> check guards before arming left-to-right open gesture
      if (!isEnabled) return;
      const edgeGuard = getNativePlatform() === 'ios' ? 0 : SYSTEM_EDGE_GUARD_PX;
      if (t.clientX < edgeGuard) return;
      if (t.clientX > window.innerWidth * MAX_START_X_RATIO) return;
      if (target && target.closest(EXCLUDED_TARGET_SELECTOR)) return;

      const { sidebar } = getEls();
      state.drawerWidth = sidebar?.getBoundingClientRect().width || 280;
      state.startX = t.clientX;
      state.startY = t.clientY;
      state.lastDx = 0;
      state.mode = 'opening-pending';
    };

    const onTouchMove = (e: TouchEvent) => {
      if (state.mode === 'idle' || state.mode === 'cancelled') return;
      if (e.touches.length !== 1) {
        resetVisualDrag();
        state.mode = 'cancelled';
        return;
      }

      const t = e.touches[0];
      const dx = t.clientX - state.startX;
      const dy = t.clientY - state.startY;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);
      state.lastDx = dx;

      if (state.mode === 'opening-pending') {
        // Cancel immediately on leftward or vertical scroll intent
        if (dx < -8 || (absDy >= VERTICAL_CANCEL_PX && dx < absDy * HORIZONTAL_RATIO)) {
          state.mode = 'cancelled';
          return;
        }
        // Only lock after deliberate strictly-horizontal movement past deadzone
        if (dx >= LOCK_DISTANCE_PX) {
          if (dx >= absDy * HORIZONTAL_RATIO) {
            state.mode = 'opening-drag';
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

      if (state.mode === 'opening-drag') {
        // Damped follow past deadzone so motion feels calm and intentional
        const effective = Math.max(0, (dx - LOCK_DISTANCE_PX) * 0.85);
        const clamped = Math.min(state.drawerWidth, effective);
        const translateX = -state.drawerWidth + clamped;
        scheduleVisualDrag(translateX, clamped / state.drawerWidth);
        return;
      }

      if (state.mode === 'closing-pending') {
        if (dx > 10 || (absDy >= VERTICAL_CANCEL_PX && absDx < absDy * 1.8)) {
          state.mode = 'cancelled';
          return;
        }
        if (dx <= -20 && absDx >= absDy * 1.8) {
          state.mode = 'closing-drag';
        } else {
          return;
        }
      }

      if (state.mode === 'closing-drag') {
        const clamped = Math.max(-state.drawerWidth, Math.min(0, dx));
        scheduleVisualDrag(clamped, 1 + clamped / state.drawerWidth);
      }
    };

    const finishTouch = () => {
      if (state.mode === 'opening-drag') {
        const openThreshold = Math.max(108, Math.min(140, Math.round(window.innerWidth * 0.3)));
        const shouldOpen = state.lastDx >= openThreshold;
        resetVisualDrag();
        state.mode = 'idle';
        if (shouldOpen) {
          optsRef.current.onOpen();
        }
        return;
      }
      if (state.mode === 'closing-drag') {
        const shouldClose = state.lastDx <= -CLOSE_THRESHOLD_PX;
        resetVisualDrag();
        state.mode = 'idle';
        if (shouldClose) {
          optsRef.current.onClose();
        }
        return;
      }
      state.mode = 'idle';
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('touchend', finishTouch, { passive: true });
    window.addEventListener('touchcancel', finishTouch, { passive: true });

    return () => {
      resetVisualDrag();
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', finishTouch);
      window.removeEventListener('touchcancel', finishTouch);
    };
  }, []);
}
