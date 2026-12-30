import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface UseVirtualListOptions {
  itemKeys: string[];
  containerRef: React.RefObject<HTMLDivElement | null>;
  estimatedItemHeight?: number;
  overscan?: number;
  /** Below this item count, render all items directly with zero virtualization overhead */
  threshold?: number;
  resetKey?: string;
}

export interface VirtualListResult {
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  measureItem: (key: string, el: HTMLElement | null) => void;
  notifyScroll: (scrollTop: number) => void;
}

/**
 * Lightweight, zero-dependency dynamic-height virtual list hook designed for
 * 120Hz mobile WebView & desktop scrolling.
 * - Uses top/bottom spacer blocks (never overlapping absolute items).
 * - Coalesces scroll recalculations to 1 rAF and only triggers React state when
 *   [startIndex, endIndex] actually shifts.
 */
export function useVirtualList({
  itemKeys,
  containerRef,
  estimatedItemHeight = 92,
  overscan = 10,
  threshold = 36,
  resetKey,
}: UseVirtualListOptions): VirtualListResult {
  const count = itemKeys.length;
  const virtualActive = count > threshold;

  const heightMapRef = useRef<Map<string, number>>(new Map());
  const scrollTopRef = useRef(0);
  const viewportHeightRef = useRef(800);
  const rafRef = useRef<number | null>(null);
  const measureRafRef = useRef<number | null>(null);
  const rangeRef = useRef<[number, number]>([0, Math.min(count, 30)]);

  const [range, setRange] = useState<[number, number]>([0, Math.min(count, 30)]);
  const [measureTick, setMeasureTick] = useState(0);

  // Prefix sum of heights: offsets[i] = top y of item i, offsets[count] = total height
  const offsets = useMemo(() => {
    const arr = new Float64Array(count + 1);
    const map = heightMapRef.current;
    let sum = 0;
    for (let i = 0; i < count; i++) {
      arr[i] = sum;
      sum += map.get(itemKeys[i]) ?? estimatedItemHeight;
    }
    arr[count] = sum;
    return arr;
    // measureTick intentionally triggers offset recomputation when measured heights change
  }, [itemKeys, count, estimatedItemHeight, measureTick]);

  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;

  const computeRange = useCallback(
    (scrollTop: number, viewportH: number): [number, number] => {
      if (!virtualActive || count === 0) {
        return [0, count];
      }
      const off = offsetsRef.current;
      // Binary search first item whose bottom > scrollTop
      let lo = 0;
      let hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (off[mid + 1] <= scrollTop) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      const firstVisible = lo;

      const bottomEdge = scrollTop + Math.max(viewportH, 400);
      lo = firstVisible;
      hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (off[mid] < bottomEdge) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      const lastVisible = lo;

      const start = Math.max(0, firstVisible - overscan);
      const end = Math.min(count, lastVisible + overscan);
      return [start, end];
    },
    [virtualActive, count, overscan]
  );

  const syncRangeNow = useCallback(() => {
    const el = containerRef.current;
    if (el) {
      viewportHeightRef.current = el.clientHeight || 800;
      scrollTopRef.current = el.scrollTop;
    }
    const [nextStart, nextEnd] = computeRange(scrollTopRef.current, viewportHeightRef.current);
    const [prevStart, prevEnd] = rangeRef.current;
    if (nextStart !== prevStart || nextEnd !== prevEnd) {
      rangeRef.current = [nextStart, nextEnd];
      setRange([nextStart, nextEnd]);
    }
  }, [containerRef, computeRange]);

  // Reset on scope switch
  useEffect(() => {
    scrollTopRef.current = 0;
    const initEnd = virtualActive ? Math.min(count, 26) : count;
    rangeRef.current = [0, initEnd];
    setRange([0, initEnd]);
  }, [resetKey]);

  // Recompute when item count or virtualization threshold changes
  useEffect(() => {
    syncRangeNow();
  }, [count, virtualActive, syncRangeNow]);

  // Track container resizes (e.g., orientation change or desktop window resize)
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    viewportHeightRef.current = el.clientHeight || 800;
    const ro = new ResizeObserver(() => {
      viewportHeightRef.current = el.clientHeight || 800;
      syncRangeNow();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef, syncRangeNow]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (measureRafRef.current !== null) cancelAnimationFrame(measureRafRef.current);
    };
  }, []);

  const notifyScroll = useCallback(
    (scrollTop: number) => {
      scrollTopRef.current = scrollTop;
      if (!virtualActive) return;
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const [nextStart, nextEnd] = computeRange(scrollTopRef.current, viewportHeightRef.current);
        const [prevStart, prevEnd] = rangeRef.current;
        if (nextStart !== prevStart || nextEnd !== prevEnd) {
          rangeRef.current = [nextStart, nextEnd];
          setRange([nextStart, nextEnd]);
        }
      });
    },
    [virtualActive, computeRange]
  );

  const measureItem = useCallback((key: string, el: HTMLElement | null) => {
    if (!el) return;
    const h = el.getBoundingClientRect().height;
    if (h <= 0) return;
    const prev = heightMapRef.current.get(key);
    if (prev === undefined || Math.abs(prev - h) > 1.5) {
      heightMapRef.current.set(key, h);
      if (heightMapRef.current.size > 4000) {
        heightMapRef.current.clear();
        heightMapRef.current.set(key, h);
      }
      if (measureRafRef.current === null) {
        measureRafRef.current = requestAnimationFrame(() => {
          measureRafRef.current = null;
          setMeasureTick((t) => t + 1);
        });
      }
    }
  }, []);

  if (!virtualActive) {
    return {
      startIndex: 0,
      endIndex: count,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      measureItem,
      notifyScroll,
    };
  }

  const startIndex = Math.max(0, Math.min(range[0], count));
  const endIndex = Math.max(startIndex, Math.min(range[1], count));
  const topSpacerPx = offsets[startIndex] || 0;
  const totalHeight = offsets[count] || 0;
  const renderedBottom = offsets[endIndex] || 0;
  const bottomSpacerPx = Math.max(0, totalHeight - renderedBottom);

  return {
    startIndex,
    endIndex,
    topSpacerPx,
    bottomSpacerPx,
    measureItem,
    notifyScroll,
  };
}
