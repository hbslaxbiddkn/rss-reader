import React, { useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, Check, Trash2 } from 'lucide-react';

interface SwipeSelectableItemProps {
  itemKey: string;
  index: number;
  selected: boolean;
  selectionMode: boolean;
  isActiveCard: boolean;
  isOpenSwipe: boolean;
  showMoveAction?: boolean;
  deleteLabel?: string;
  onOpenSwipeChange: (key: string | null) => void;
  onClickCard: () => void;
  onToggleSelect: () => void;
  onStartDragSelect: (index: number, targetSelected: boolean) => void;
  onRequestDelete: () => void;
  onRequestMove?: () => void;
  children: React.ReactNode;
}

const LONG_PRESS_MS = 420;
const MOVE_CANCEL_PX = 9;

export const SwipeSelectableItem: React.FC<SwipeSelectableItemProps> = ({
  itemKey,
  index,
  selected,
  selectionMode,
  isActiveCard,
  isOpenSwipe,
  showMoveAction = false,
  deleteLabel = '删除',
  onOpenSwipeChange,
  onClickCard,
  onToggleSelect,
  onStartDragSelect,
  onRequestDelete,
  onRequestMove,
  children,
}) => {
  const trayWidth = showMoveAction ? 144 : 80;
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const offset = selectionMode ? 0 : dragOffset !== null ? dragOffset : isOpenSwipe ? -trayWidth : 0;

  const stateRef = useRef<{
    touching: boolean;
    startX: number;
    startY: number;
    baseOffset: number;
    lock: 'none' | 'horizontal' | 'vertical' | 'drag-select';
    longPressTimer: number | null;
    suppressClickUntil: number;
    lastTouchAt: number;
  }>({
    touching: false,
    startX: 0,
    startY: 0,
    baseOffset: 0,
    lock: 'none',
    longPressTimer: null,
    suppressClickUntil: 0,
    lastTouchAt: 0,
  });

  const clearLongPress = () => {
    if (stateRef.current.longPressTimer !== null) {
      window.clearTimeout(stateRef.current.longPressTimer);
      stateRef.current.longPressTimer = null;
    }
  };

  useEffect(() => {
    return () => clearLongPress();
  }, []);

  // Reset drag offset if entering selectionMode
  useEffect(() => {
    if (selectionMode) setDragOffset(null);
  }, [selectionMode]);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    const now = Date.now();
    const t = e.touches[0];
    const target = e.target as HTMLElement;
    const onCheckboxRail = Boolean(target.closest('.select-rail'));

    clearLongPress();
    stateRef.current = {
      touching: true,
      startX: t.clientX,
      startY: t.clientY,
      baseOffset: isOpenSwipe ? -trayWidth : 0,
      lock: 'none',
      longPressTimer: null,
      suppressClickUntil: 0,
      lastTouchAt: now,
    };

    // In selection mode, touching the left checkbox rail immediately toggles this item
    // AND arms continuous vertical slide-select; suppress the trailing synthetic click.
    if (selectionMode && onCheckboxRail) {
      stateRef.current.lock = 'drag-select';
      stateRef.current.suppressClickUntil = now + 650;
      onStartDragSelect(index, !selected);
      return;
    }

    // Arm long-press timer (works both to enter selection mode AND to start hold-and-slide select while in selection mode)
    stateRef.current.longPressTimer = window.setTimeout(() => {
      if (!stateRef.current.touching || stateRef.current.lock !== 'none') return;
      stateRef.current.lock = 'drag-select';
      stateRef.current.suppressClickUntil = Date.now() + 900;
      setDragOffset(null);
      onOpenSwipeChange(null);
      try {
        navigator.vibrate?.(22);
      } catch {
        // ignore
      }
      onStartDragSelect(index, selectionMode ? !selected : true);
    }, LONG_PRESS_MS);
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!stateRef.current.touching || e.touches.length !== 1) return;
    stateRef.current.lastTouchAt = Date.now();
    const t = e.touches[0];
    const dx = t.clientX - stateRef.current.startX;
    const dy = t.clientY - stateRef.current.startY;

    if (stateRef.current.lock === 'drag-select') {
      // Handled by parent list's window/container non-passive touchmove listener
      return;
    }

    if (stateRef.current.lock === 'none') {
      if (Math.hypot(dx, dy) < MOVE_CANCEL_PX) return;
      clearLongPress();
      if (!selectionMode && Math.abs(dx) > Math.abs(dy) * 1.15) {
        stateRef.current.lock = 'horizontal';
        if (isOpenSwipe === false) onOpenSwipeChange(null);
      } else {
        stateRef.current.lock = 'vertical';
        if (isOpenSwipe) onOpenSwipeChange(null);
        return;
      }
    }

    if (stateRef.current.lock === 'horizontal' && !selectionMode) {
      const next = Math.max(-trayWidth, Math.min(0, stateRef.current.baseOffset + dx));
      setDragOffset(next);
      stateRef.current.suppressClickUntil = Date.now() + 500;
    }
  };

  const handleTouchEnd = () => {
    clearLongPress();
    const now = Date.now();
    stateRef.current.lastTouchAt = now;
    if (!stateRef.current.touching) return;
    const lock = stateRef.current.lock;
    stateRef.current.touching = false;

    if (lock === 'horizontal' && !selectionMode) {
      const finalOffset = dragOffset ?? offset;
      const shouldOpen = finalOffset <= -trayWidth * 0.38;
      setDragOffset(null);
      stateRef.current.suppressClickUntil = now + 500;
      onOpenSwipeChange(shouldOpen ? itemKey : null);
    } else if (lock === 'drag-select') {
      setDragOffset(null);
      stateRef.current.suppressClickUntil = now + 500;
    } else {
      setDragOffset(null);
    }
    stateRef.current.lock = 'none';
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    // Ignore browser-synthesized compatibility mouse events after touch (prevents double-toggle on mobile!)
    if (Date.now() - stateRef.current.lastTouchAt < 750) return;
    // Support desktop long-press with primary mouse button too
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, a, select, input')) return;
    clearLongPress();
    stateRef.current.startX = e.clientX;
    stateRef.current.startY = e.clientY;
    stateRef.current.touching = true;
    stateRef.current.lock = 'none';
    stateRef.current.longPressTimer = window.setTimeout(() => {
      if (!stateRef.current.touching) return;
      stateRef.current.lock = 'drag-select';
      stateRef.current.suppressClickUntil = Date.now() + 800;
      onOpenSwipeChange(null);
      onStartDragSelect(index, selectionMode ? !selected : true);
    }, LONG_PRESS_MS + 80);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() - stateRef.current.lastTouchAt < 750) return;
    if (!stateRef.current.touching) return;
    if (Math.hypot(e.clientX - stateRef.current.startX, e.clientY - stateRef.current.startY) >= MOVE_CANCEL_PX) {
      clearLongPress();
    }
  };

  const handleMouseUp = () => {
    if (Date.now() - stateRef.current.lastTouchAt < 750) return;
    clearLongPress();
    stateRef.current.touching = false;
  };

  const handleClick = () => {
    if (Date.now() < stateRef.current.suppressClickUntil) {
      stateRef.current.suppressClickUntil = 0;
      return;
    }
    if (selectionMode) {
      onToggleSelect();
      return;
    }
    if (isOpenSwipe) {
      onOpenSwipeChange(null);
      return;
    }
    onClickCard();
  };

  return (
    <div
      className={`swipe-row ${selected ? 'batch-selected' : ''}`}
      data-selectable-idx={index}
      data-swipe-open={isOpenSwipe ? '1' : undefined}
      data-selection-mode={selectionMode ? '1' : undefined}
      onContextMenu={(e) => {
        // Prevent browser long-press context menu from interrupting long-press batch selection
        e.preventDefault();
      }}
    >
      {/* Revealed Right Action Tray (Swipe right-to-left) */}
      {!selectionMode && (
        <div className="swipe-actions-tray" style={{ width: trayWidth }}>
          {showMoveAction && onRequestMove && (
            <button
              type="button"
              className="swipe-action-btn move"
              onClick={(e) => {
                e.stopPropagation();
                onOpenSwipeChange(null);
                onRequestMove();
              }}
            >
              <ArrowRightLeft size={16} />
              <span>移动</span>
            </button>
          )}
          <button
            type="button"
            className="swipe-action-btn delete"
            onClick={(e) => {
              e.stopPropagation();
              onOpenSwipeChange(null);
              onRequestDelete();
            }}
          >
            <Trash2 size={16} />
            <span>{deleteLabel}</span>
          </button>
        </div>
      )}

      {/* Foreground Card */}
      <div
        className={`swipe-row-content ${isActiveCard && !selectionMode ? 'selected' : ''} ${dragOffset !== null ? 'dragging' : ''}`}
        style={{ transform: `translateX(${offset}px)` }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onClick={handleClick}
      >
        {selectionMode && (
          <div className="select-rail">
            <span className={`select-circle ${selected ? 'checked' : ''}`}>
              {selected && <Check size={13} strokeWidth={3} />}
            </span>
          </div>
        )}
        <div className="swipe-row-inner">{children}</div>
      </div>
    </div>
  );
};

/**
 * Hook that drives vertical slide-to-multiselect across a list of items.
 * Works both immediately after a long-press (without lifting finger) AND when dragging along the left checkbox rail!
 */
export function useSlideMultiSelect(options: {
  itemKeys: string[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  onSelectionModeChange?: (active: boolean) => void;
}) {
  const { itemKeys, scrollContainerRef, onSelectionModeChange } = options;
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());

  const dragRef = useRef<{
    active: boolean;
    anchorIdx: number;
    targetSelected: boolean;
    baseKeys: Set<string>;
    lastIdx: number;
    autoScrollRaf: number | null;
    pointerY: number;
  }>({
    active: false,
    anchorIdx: -1,
    targetSelected: true,
    baseKeys: new Set(),
    lastIdx: -1,
    autoScrollRaf: null,
    pointerY: 0,
  });

  const itemKeysRef = useRef(itemKeys);
  itemKeysRef.current = itemKeys;

  const selectedKeysRef = useRef(selectedKeys);
  selectedKeysRef.current = selectedKeys;

  const setMode = (active: boolean) => {
    setSelectionMode(active);
    onSelectionModeChange?.(active);
    if (!active) {
      setSelectedKeys(new Set());
    }
  };

  // Prune removed keys when list shrinks
  useEffect(() => {
    const valid = new Set(itemKeys);
    setSelectedKeys((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const k of prev) {
        if (valid.has(k)) next.add(k);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [itemKeys]);

  const applyRange = (endIdx: number) => {
    const d = dragRef.current;
    if (!d.active || endIdx < 0 || endIdx === d.lastIdx) return;
    d.lastIdx = endIdx;
    const keys = itemKeysRef.current;
    const lo = Math.min(d.anchorIdx, endIdx);
    const hi = Math.max(d.anchorIdx, endIdx);
    const next = new Set(d.baseKeys);
    for (let i = lo; i <= hi; i++) {
      const k = keys[i];
      if (!k) continue;
      if (d.targetSelected) next.add(k);
      else next.delete(k);
    }
    setSelectedKeys(next);
  };

  const stopAutoScroll = () => {
    if (dragRef.current.autoScrollRaf !== null) {
      cancelAnimationFrame(dragRef.current.autoScrollRaf);
      dragRef.current.autoScrollRaf = null;
    }
  };

  const startDragSelect = (anchorIdx: number, targetSelected: boolean) => {
    const keys = itemKeysRef.current;
    const anchorKey = keys[anchorIdx];
    if (!anchorKey) return;

    const base = new Set(selectedKeysRef.current);
    const initial = new Set(base);
    if (targetSelected) initial.add(anchorKey);
    else initial.delete(anchorKey);

    setMode(true);
    setSelectedKeys(initial);

    dragRef.current = {
      active: true,
      anchorIdx,
      targetSelected,
      baseKeys: base,
      lastIdx: anchorIdx,
      autoScrollRaf: null,
      pointerY: 0,
    };
  };

  // Attach non-passive touchmove & touchend on window so hold-and-slide works without scrolling the page
  useEffect(() => {
    const findIndexAt = (x: number, y: number): number => {
      const el = document.elementFromPoint(x, y);
      const row = el?.closest('[data-selectable-idx]') as HTMLElement | null;
      if (!row) return -1;
      const idx = Number(row.dataset.selectableIdx);
      return Number.isFinite(idx) ? idx : -1;
    };

    const runAutoScroll = (clientX: number) => {
      stopAutoScroll();
      const step = () => {
        if (!dragRef.current.active) return;
        const container = scrollContainerRef.current;
        if (!container) return;
        const rect = container.getBoundingClientRect();
        const y = dragRef.current.pointerY;
        const edgeZone = 52;
        let delta = 0;
        if (y < rect.top + edgeZone) {
          delta = -Math.max(4, Math.round((rect.top + edgeZone - y) * 0.28));
        } else if (y > rect.bottom - edgeZone) {
          delta = Math.max(4, Math.round((y - (rect.bottom - edgeZone)) * 0.28));
        }
        if (delta !== 0) {
          container.scrollTop += delta;
          const idx = findIndexAt(clientX, y);
          if (idx >= 0) applyRange(idx);
          dragRef.current.autoScrollRaf = requestAnimationFrame(step);
        } else {
          dragRef.current.autoScrollRaf = null;
        }
      };
      dragRef.current.autoScrollRaf = requestAnimationFrame(step);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!dragRef.current.active || e.touches.length !== 1) return;
      e.preventDefault();
      const t = e.touches[0];
      dragRef.current.pointerY = t.clientY;
      const idx = findIndexAt(t.clientX, t.clientY);
      if (idx >= 0) applyRange(idx);
      runAutoScroll(t.clientX);
    };

    const onMouseMove = (e: MouseEvent) => {
      if (!dragRef.current.active) return;
      if ((e.buttons & 1) === 0) {
        dragRef.current.active = false;
        stopAutoScroll();
        return;
      }
      e.preventDefault();
      dragRef.current.pointerY = e.clientY;
      const idx = findIndexAt(e.clientX, e.clientY);
      if (idx >= 0) applyRange(idx);
    };

    const onEnd = () => {
      if (!dragRef.current.active) return;
      dragRef.current.active = false;
      stopAutoScroll();
    };

    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onEnd);
    window.addEventListener('touchcancel', onEnd);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onEnd);
    return () => {
      stopAutoScroll();
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('touchcancel', onEnd);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onEnd);
    };
  }, [scrollContainerRef]);

  const toggleKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedKeys.size >= itemKeys.length && itemKeys.length > 0) {
      setSelectedKeys(new Set());
    } else {
      setSelectedKeys(new Set(itemKeys));
    }
  };

  return {
    selectionMode,
    setSelectionMode: setMode,
    selectedKeys,
    setSelectedKeys,
    toggleKey,
    toggleSelectAll,
    startDragSelect,
  };
}
