import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Bookmark,
  CloudDownload,
  Loader2,
  Menu,
  PanelLeftOpen,
  RefreshCw,
  Search,
  WifiOff,
  X,
} from 'lucide-react';
import type { DownloadJob, FeedItem, MediaSource, NewsGroup } from '../types';
import { formatBytes, formatCjkSpacing, formatRelativeTime, resolveDisplayImage } from '../api/client';
import { useScrollHideSearch } from '../hooks/useScrollHideSearch';
import { useVirtualList } from '../hooks/useVirtualList';

interface FeedCardRowProps {
  item: FeedItem;
  isSelected: boolean;
  isRead: boolean;
  favFolderCount: number;
  onSelect: (item: FeedItem) => void;
  onMeasure: (key: string, el: HTMLElement | null) => void;
}

const FeedCardRow = memo<FeedCardRowProps>(
  ({ item, isSelected, isRead, favFolderCount, onSelect, onMeasure }) => {
    const isFav = favFolderCount > 0;
    const setRef = useCallback(
      (el: HTMLButtonElement | null) => {
        onMeasure(item.id, el);
      },
      [item.id, onMeasure]
    );
    const handleClick = useCallback(() => {
      onSelect(item);
    }, [item, onSelect]);

    return (
      <button
        ref={setRef}
        type="button"
        className={`feed-card ${isSelected ? 'selected' : ''} ${isRead ? 'read' : ''}`}
        onClick={handleClick}
      >
        <div className="feed-card-body">
          <div className="feed-card-title">{formatCjkSpacing(item.title)}</div>
          <div className="feed-card-meta">
            {!isRead && <span className="unread-dot" />}
            <span>{formatCjkSpacing(item.source || '未知来源')}</span>
            <span>·</span>
            <span>{formatRelativeTime(item.date)}</span>
            {isFav && (
              <span className="feed-card-badges">
                <span
                  className="feed-fav-badge"
                  title={`已收藏并离线保存 (${favFolderCount}个分组)`}
                >
                  <Bookmark size={12} fill="currentColor" />
                  <span>已收藏</span>
                </span>
              </span>
            )}
          </div>
        </div>
        {item.img && (
          <img
            className="feed-card-thumb"
            src={resolveDisplayImage(item.img)}
            alt=""
            width={84}
            height={62}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.display = 'none';
            }}
          />
        )}
      </button>
    );
  }
);
FeedCardRow.displayName = 'FeedCardRow';

interface FeedListProps {
  group: NewsGroup | null;
  adHocSource: MediaSource | null;
  items: FeedItem[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  autoPrefetchPaused?: boolean;
  offlineFallback: boolean;
  selectedArticleId: string | null;
  readIds: Set<string>;
  favoriteMap: Record<string, string[]>;
  offlineCacheIds: Set<string>;
  activeJob: DownloadJob | null;
  initialScrollTop?: number;
  scrollTopTrigger?: number;
  onScrollTopChange?: (scrollTop: number) => void;
  onOpenDrawer: () => void;
  onRefresh: () => void;
  onLoadMore: (manual?: boolean) => void;
  onSelectArticle: (item: FeedItem) => void;
  onOpenCacheModal: (group: NewsGroup) => void;
  onCancelJob: (jobId: string) => void;
  onGlobalKeywordSearch: (keyword: string) => void;
  activeSearchKeyword: string;
  onClearSearchKeyword: () => void;
}

const PULL_THRESHOLD = 52;

export const FeedList: React.FC<FeedListProps> = ({
  group,
  adHocSource,
  items,
  loading,
  loadingMore,
  hasMore,
  autoPrefetchPaused = false,
  offlineFallback,
  selectedArticleId,
  readIds,
  favoriteMap,
  offlineCacheIds,
  activeJob,
  initialScrollTop = 0,
  scrollTopTrigger = 0,
  onScrollTopChange,
  onOpenDrawer,
  onRefresh,
  onLoadMore,
  onSelectArticle,
  onOpenCacheModal,
  onCancelJob,
  onGlobalKeywordSearch,
  activeSearchKeyword,
  onClearSearchKeyword,
}) => {
  const [filterText, setFilterText] = useState(activeSearchKeyword);
  const [pullPx, setPullPx] = useState(0);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const prevActiveSearchRef = useRef(activeSearchKeyword);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const onSelectArticleRef = useRef(onSelectArticle);
  onSelectArticleRef.current = onSelectArticle;
  const stableSelectArticle = useCallback((item: FeedItem) => {
    onSelectArticleRef.current(item);
  }, []);

  const touchRef = useRef<{ active: boolean; startX: number; startY: number }>({
    active: false,
    startX: 0,
    startY: 0,
  });
  const pullPxRef = useRef(0);
  const pullRafRef = useRef<number | null>(null);
  const prefetchRafRef = useRef<number | null>(null);
  const scrollSaveTimerRef = useRef<number | null>(null);
  const pendingScrollTopRef = useRef(0);
  const prevScopeRef = useRef<string | null>(null);
  const restoredScrollRef = useRef(false);

  // Sync input when global search keyword changes externally (e.g., cleared via sidebar)
  useEffect(() => {
    if (prevActiveSearchRef.current !== activeSearchKeyword) {
      prevActiveSearchRef.current = activeSearchKeyword;
      setFilterText(activeSearchKeyword);
    }
  }, [activeSearchKeyword]);

  const baseScopeKey = adHocSource ? `src:${adHocSource.id}` : `grp:${group?.id || ''}`;
  const listScopeKey = activeSearchKeyword ? `${baseScopeKey}|kw:${activeSearchKeyword}` : baseScopeKey;
  const scopedSearchName = adHocSource?.name || (group && group.mediaIds.length > 0 ? group.name : '');
  const isScopedMediaSearch = Boolean(activeSearchKeyword && scopedSearchName);

  const normalizedFilter = filterText.trim().toLowerCase();
  const normalizedKeyword = activeSearchKeyword.trim().toLowerCase();
  // Only apply local client-side filtering when typing a term not yet committed as global search
  const isLocalFilterOnly = Boolean(normalizedFilter) && normalizedFilter !== normalizedKeyword;

  const {
    searchHidden,
    handleListScroll,
    showSearch,
    onSearchFocus,
    onSearchBlur,
  } = useScrollHideSearch({
    keepVisible: Boolean(filterText.trim() || activeSearchKeyword),
    resetKey: listScopeKey,
  });

  useEffect(() => {
    return () => {
      if (pullRafRef.current !== null) cancelAnimationFrame(pullRafRef.current);
      if (prefetchRafRef.current !== null) cancelAnimationFrame(prefetchRafRef.current);
      if (scrollSaveTimerRef.current !== null) window.clearTimeout(scrollSaveTimerRef.current);
    };
  }, []);

  // Restore last scroll position once on cold start; reset to top only when user switches scope
  useEffect(() => {
    const el = listScrollRef.current;
    if (!el) return;
    if (prevScopeRef.current === null) {
      prevScopeRef.current = listScopeKey;
      if (!restoredScrollRef.current && initialScrollTop > 0 && items.length > 0) {
        restoredScrollRef.current = true;
        requestAnimationFrame(() => {
          if (listScrollRef.current) listScrollRef.current.scrollTop = initialScrollTop;
        });
      }
      return;
    }
    if (prevScopeRef.current !== listScopeKey) {
      prevScopeRef.current = listScopeKey;
      el.scrollTop = 0;
    }
  }, [listScopeKey, initialScrollTop, items.length]);

  const filteredItems = useMemo(() => {
    if (!isLocalFilterOnly) return items;
    return items.filter(
      (it) => it.title.toLowerCase().includes(normalizedFilter) || it.source.toLowerCase().includes(normalizedFilter)
    );
  }, [items, isLocalFilterOnly, normalizedFilter]);

  const filteredItemKeys = useMemo(() => filteredItems.map((it) => it.id), [filteredItems]);

  const {
    startIndex,
    endIndex,
    topSpacerPx,
    bottomSpacerPx,
    measureItem,
    notifyScroll,
  } = useVirtualList({
    itemKeys: filteredItemKeys,
    containerRef: listScrollRef,
    estimatedItemHeight: 92,
    overscan: 12,
    threshold: 36,
    resetKey: `${listScopeKey}|${isLocalFilterOnly ? normalizedFilter : ''}`,
  });

  const prefetchStateRef = useRef({
    hasMore,
    autoPrefetchPaused,
    loading,
    loadingMore,
    isLocalFilterOnly,
    activeSearchKeyword,
    isScopedMediaSearch,
    itemCount: filteredItems.length,
  });
  prefetchStateRef.current = {
    hasMore,
    autoPrefetchPaused,
    loading,
    loadingMore,
    isLocalFilterOnly,
    activeSearchKeyword,
    isScopedMediaSearch,
    itemCount: filteredItems.length,
  };

  // Proactive lookahead prefetch so continuous scrolling never hits a loading wall
  const maybePrefetchMore = useCallback(() => {
    const st = prefetchStateRef.current;
    if (!st.hasMore || st.autoPrefetchPaused || st.loading || st.loadingMore || st.isLocalFilterOnly || st.itemCount === 0) {
      return;
    }
    const el = listScrollRef.current;
    const viewportH = el ? el.clientHeight || 800 : 800;
    const scrollTop = el ? el.scrollTop : 0;
    const scrollHeight = el ? el.scrollHeight : 0;
    const distanceToBottom = scrollHeight > 0 ? scrollHeight - (scrollTop + viewportH) : 0;
    const approxVisibleEnd = Math.ceil((scrollTop + viewportH) / 92);
    const remainingItems = st.itemCount - approxVisibleEnd;

    // Global keyword search takes ~13s upstream (deeper 5-screen runway); scoped media search & normal feeds are fast (~0.5-2s)
    const isSlowGlobalSearch = Boolean(st.activeSearchKeyword && !st.isScopedMediaSearch);
    const runwayPx = isSlowGlobalSearch
      ? Math.max(viewportH * 5, 4200)
      : Math.max(viewportH * 3, 2400);
    const runwayItems = isSlowGlobalSearch ? 55 : st.isScopedMediaSearch ? 25 : 30;

    if (distanceToBottom <= runwayPx || remainingItems <= runwayItems) {
      onLoadMoreRef.current(false);
    }
  }, []);

  // Re-evaluate runway after items load, virtual range shifts, or scope updates
  useEffect(() => {
    if (!hasMore || autoPrefetchPaused || loading || loadingMore || isLocalFilterOnly || filteredItems.length === 0) return;
    const raf = requestAnimationFrame(() => {
      maybePrefetchMore();
    });
    return () => cancelAnimationFrame(raf);
  }, [endIndex, filteredItems.length, hasMore, autoPrefetchPaused, loading, loadingMore, isLocalFilterOnly, activeSearchKeyword, isScopedMediaSearch, listScopeKey, maybePrefetchMore]);

  // IntersectionObserver fallback with wide lookahead margin
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = listScrollRef.current;
    if (!sentinel || !root) return;
    if (!hasMore || autoPrefetchPaused || loading || loadingMore || isLocalFilterOnly || items.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          onLoadMoreRef.current(false);
        }
      },
      {
        root,
        rootMargin: '0px 0px 2400px 0px',
        threshold: 0,
      }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, autoPrefetchPaused, loading, loadingMore, isLocalFilterOnly, items.length, listScopeKey]);

  const headerTitle = activeSearchKeyword
    ? scopedSearchName
      ? `${scopedSearchName} · 搜：${activeSearchKeyword}`
      : `全站搜索：${activeSearchKeyword}`
    : adHocSource
      ? adHocSource.name
      : group?.name || '全部';

  const progressPct =
    activeJob && activeJob.totalArticles > 0
      ? Math.min(100, Math.round((activeJob.processedArticles / activeJob.totalArticles) * 100))
      : 0;

  const scrollToTopSmooth = useCallback(() => {
    showSearch();
    listScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [showSearch]);

  // Respond only to new external scroll-to-top ticks (never jump on mount/remount)
  const lastScrollTriggerRef = useRef(scrollTopTrigger);
  useEffect(() => {
    if (scrollTopTrigger !== lastScrollTriggerRef.current) {
      lastScrollTriggerRef.current = scrollTopTrigger;
      scrollToTopSmooth();
    }
  }, [scrollTopTrigger, scrollToTopSmooth]);

  // Tap top header area (outside buttons & search input) -> scroll smoothly to top
  const handleHeaderTap = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input, form, .search-box')) return;
    scrollToTopSmooth();
  };

  // Top-right refresh button -> scroll smoothly to top AND refresh
  const handleRefreshButtonClick = () => {
    scrollToTopSmooth();
    onRefresh();
  };

  const updatePullPx = useCallback((next: number) => {
    if (pullPxRef.current === next) return;
    pullPxRef.current = next;
    if (pullRafRef.current === null) {
      pullRafRef.current = requestAnimationFrame(() => {
        pullRafRef.current = null;
        setPullPx(pullPxRef.current);
      });
    }
  }, []);

  // Pull-to-refresh touch handlers (zero React updates during normal downward scrolling)
  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (loading || e.touches.length !== 1) return;
    const el = listScrollRef.current;
    if (!el || el.scrollTop > 1) return;
    touchRef.current = {
      active: true,
      startX: e.touches[0].clientX,
      startY: e.touches[0].clientY,
    };
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchRef.current.active || loading) return;
    const el = listScrollRef.current;
    if (!el || el.scrollTop > 1) {
      touchRef.current.active = false;
      updatePullPx(0);
      return;
    }
    const dx = e.touches[0].clientX - touchRef.current.startX;
    const dy = e.touches[0].clientY - touchRef.current.startY;
    if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) {
      updatePullPx(0);
      if (dy < -8) touchRef.current.active = false;
      return;
    }
    const damped = Math.min(92, Math.round(dy * 0.46));
    updatePullPx(damped);
  };

  const handleTouchEnd = () => {
    if (!touchRef.current.active) return;
    touchRef.current.active = false;
    const finalPull = pullPxRef.current;
    pullPxRef.current = 0;
    if (pullRafRef.current !== null) {
      cancelAnimationFrame(pullRafRef.current);
      pullRafRef.current = null;
    }
    setPullPx(0);
    if (finalPull >= PULL_THRESHOLD && !loading) {
      onRefresh();
    }
  };

  const handleScroll = () => {
    const el = listScrollRef.current;
    if (!el) return;
    const top = el.scrollTop;
    notifyScroll(top);
    handleListScroll(top);
    if (prefetchRafRef.current === null) {
      prefetchRafRef.current = requestAnimationFrame(() => {
        prefetchRafRef.current = null;
        maybePrefetchMore();
      });
    }
    if (!onScrollTopChange) return;
    pendingScrollTopRef.current = top;
    if (scrollSaveTimerRef.current === null) {
      scrollSaveTimerRef.current = window.setTimeout(() => {
        scrollSaveTimerRef.current = null;
        onScrollTopChange(pendingScrollTopRef.current);
      }, 300);
    }
  };

  const showRefreshBar = pullPx > 8 || (loading && items.length > 0);
  const refreshBarHeight = loading && items.length > 0 ? 40 : pullPx;

  return (
    <section className="list-pane" aria-label="新闻列表">
      <div className="pane-header" onClick={handleHeaderTap} title="点击顶部区域自动回到顶部">
        <div className="pane-header-top">
          <div className="pane-title-wrap">
            <button
              type="button"
              className="topbar-action sidebar-expand-trigger"
              onClick={onOpenDrawer}
              title="展开侧栏 (Ctrl+B)"
              aria-label="打开分组菜单"
            >
              <Menu size={19} className="tablet-mobile-icon" />
              <PanelLeftOpen size={18} className="desktop-expand-icon" />
            </button>
            <h2 className="pane-title" style={{ cursor: 'pointer' }}>
              {headerTitle}
            </h2>
          </div>

          <div className="pane-actions">
            {group && !adHocSource && !activeSearchKeyword && (
              <button
                type="button"
                className="topbar-action"
                title="离线缓存此分组最新文章与图片"
                onClick={() => onOpenCacheModal(group)}
              >
                <CloudDownload size={17} />
                <span>缓存</span>
              </button>
            )}
            <button
              type="button"
              className="topbar-action"
              title="回到顶部并刷新"
              onClick={handleRefreshButtonClick}
              disabled={loading}
              aria-label="刷新"
            >
              <RefreshCw size={16} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div className={`search-collapsible ${searchHidden ? 'collapsed' : ''}`}>
          <form
            className="search-box"
            onSubmit={(e) => {
              e.preventDefault();
              if (filterText.trim()) {
                (document.activeElement as HTMLElement | null)?.blur();
                onGlobalKeywordSearch(filterText.trim());
              }
            }}
          >
            <Search size={14} color="var(--text-muted)" />
            <input
              type="search"
              enterKeyHint="search"
              value={filterText}
              onFocus={onSearchFocus}
              onBlur={onSearchBlur}
              onChange={(e) => {
                const next = e.target.value;
                setFilterText(next);
                if (!next && activeSearchKeyword) {
                  onClearSearchKeyword();
                }
              }}
              placeholder="搜索"
            />
            {(filterText || activeSearchKeyword) && (
              <button
                type="button"
                className="mini-icon-btn"
                onClick={() => {
                  setFilterText('');
                  if (activeSearchKeyword) onClearSearchKeyword();
                }}
                aria-label="清空输入"
              >
                <X size={15} />
              </button>
            )}
          </form>
        </div>
      </div>

      {offlineFallback && (
        <div className="offline-notice">
          <WifiOff size={14} />
          <span>当前网络不可达，已自动切换为本分组本地离线缓存。</span>
        </div>
      )}

      {activeJob && activeJob.status === 'running' && (
        <div className="job-banner">
          <div className="job-banner-row">
            <strong>
              正在离线缓存「{activeJob.groupName}」({activeJob.processedArticles}/
              {activeJob.totalArticles || activeJob.requestedCount})
            </strong>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => onCancelJob(activeJob.jobId)}
            >
              取消
            </button>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
          <div className="job-banner-row" style={{ color: 'var(--text-secondary)', fontSize: 11.5 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {activeJob.currentTitle}
            </span>
            <span>
              图片 {activeJob.downloadedImages} · {formatBytes(activeJob.totalBytes)}
            </span>
          </div>
        </div>
      )}

      <div
        className="list-scroll"
        ref={listScrollRef}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        onScroll={handleScroll}
      >
        {/* Pull-to-refresh indicator */}
        <div
          className="ptr-indicator"
          style={{
            height: showRefreshBar ? refreshBarHeight : 0,
            opacity: showRefreshBar ? 1 : 0,
          }}
        >
          {loading ? (
            <>
              <Loader2 size={14} className="spin" />
              <span>正在刷新最新资讯…</span>
            </>
          ) : (
            <>
              <ArrowDown
                size={14}
                style={{
                  transform: pullPx >= PULL_THRESHOLD ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: 'transform 0.16s ease',
                }}
              />
              <span>{pullPx >= PULL_THRESHOLD ? '释放立即刷新' : '下拉刷新'}</span>
            </>
          )}
        </div>

        {loading && items.length === 0 ? (
          <div className="reader-empty" style={{ minHeight: 240 }}>
            <Loader2 size={24} className="spin" />
            <span>
              {activeSearchKeyword
                ? scopedSearchName
                  ? `正在「${scopedSearchName}」内搜索「${activeSearchKeyword}」…`
                  : `正在搜索「${activeSearchKeyword}」…`
                : '正在加载分组新闻…'}
            </span>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="reader-empty" style={{ minHeight: 240 }}>
            {isScopedMediaSearch && hasMore && !isLocalFilterOnly ? (
              <>
                <span>「{scopedSearchName}」近期文章中暂无「{activeSearchKeyword}」</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={loadingMore}
                  onClick={() => onLoadMore(true)}
                >
                  {loadingMore ? (
                    <>
                      <Loader2 size={14} className="spin" />
                      <span>正在搜索更早历史…</span>
                    </>
                  ) : (
                    <span>继续向更早历史搜索</span>
                  )}
                </button>
              </>
            ) : (
              <span>暂无匹配新闻，下拉或点击右上角刷新获取最新资讯</span>
            )}
          </div>
        ) : (
          <>
            {topSpacerPx > 0 && <div style={{ height: topSpacerPx }} aria-hidden="true" />}
            {filteredItems.slice(startIndex, endIndex).map((item) => (
              <FeedCardRow
                key={item.id}
                item={item}
                isSelected={selectedArticleId === item.id}
                isRead={readIds.has(item.id)}
                favFolderCount={(favoriteMap[item.id] || []).length}
                onSelect={stableSelectArticle}
                onMeasure={measureItem}
              />
            ))}
            {bottomSpacerPx > 0 && <div style={{ height: bottomSpacerPx }} aria-hidden="true" />}

            {!isLocalFilterOnly && (
              <div
                ref={sentinelRef}
                style={{
                  padding: '16px 8px 20px',
                  textAlign: 'center',
                  fontSize: 12.5,
                  color: 'var(--text-muted)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
              >
                {loadingMore ? (
                  <>
                    <Loader2 size={14} className="spin" />
                    <span>正在加载更多…</span>
                  </>
                ) : hasMore ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ color: 'var(--text-muted)' }}
                    onClick={() => onLoadMore(true)}
                  >
                    {autoPrefetchPaused ? '继续向更早历史搜索' : '继续滑动自动加载更多'}
                  </button>
                ) : (
                  <span>— 已经到底了 —</span>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
};
