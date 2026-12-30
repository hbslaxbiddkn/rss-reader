import { useCallback, useEffect, useRef, useState } from 'react';

interface UseScrollHideSearchOptions {
  keepVisible: boolean;
  resetKey?: string;
}

export function useScrollHideSearch({ keepVisible, resetKey }: UseScrollHideSearchOptions) {
  const [hidden, setHidden] = useState(false);
  const [focused, setFocused] = useState(false);

  const lastScrollTopRef = useRef(0);
  const lastToggleAtRef = useRef(0);
  const hiddenRef = useRef(false);
  hiddenRef.current = hidden;

  const showSearch = useCallback(() => {
    lastScrollTopRef.current = 0;
    lastToggleAtRef.current = performance.now();
    setHidden(false);
  }, []);

  useEffect(() => {
    showSearch();
  }, [resetKey, showSearch]);

  useEffect(() => {
    if (keepVisible || focused) {
      setHidden(false);
    }
  }, [keepVisible, focused]);

  const handleListScroll = useCallback(
    (scrollTop: number) => {
      const clampedTop = Math.max(0, scrollTop);
      const prev = lastScrollTopRef.current;
      const delta = clampedTop - prev;
      lastScrollTopRef.current = clampedTop;

      if (keepVisible || focused) {
        if (hiddenRef.current) setHidden(false);
        return;
      }

      if (clampedTop <= 16) {
        if (hiddenRef.current) {
          lastToggleAtRef.current = performance.now();
          setHidden(false);
        }
        return;
      }

      const now = performance.now();
      if (now - lastToggleAtRef.current < 240) return;

      if (delta > 10 && clampedTop > 28 && !hiddenRef.current) {
        lastToggleAtRef.current = now;
        setHidden(true);
      } else if (delta < -16 && hiddenRef.current) {
        lastToggleAtRef.current = now;
        setHidden(false);
      }
    },
    [keepVisible, focused]
  );

  return {
    searchHidden: hidden && !keepVisible && !focused,
    handleListScroll,
    showSearch,
    onSearchFocus: () => setFocused(true),
    onSearchBlur: () => setFocused(false),
  };
}
