import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SystemBars, SystemBarsStyle } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Bookmark, Clock, Newspaper, Settings } from 'lucide-react';
import type {
  ActiveTab,
  ArticleDetail,
  ColdImageMode,
  DownloadJob,
  FavoriteArticle,
  FavoriteFolder,
  FeedItem,
  FontScale,
  HistoryFilter,
  MediaSource,
  NewsGroup,
  OfflineGroupSummary,
  ReadHistoryItem,
  ThemeMode,
} from './types';
import { api, formatBytes, getNativePlatform, isNativeApp } from './api/client';
import {
  extractPlainTextAndImages,
  isWifiConnection,
  plainTextToArticleHtml,
} from './utils/historyText';
import { Sidebar } from './components/Sidebar';
import { FeedList } from './components/FeedList';
import { HistoryView } from './components/HistoryView';
import { HistorySyncModal } from './components/HistorySyncModal';
import { ArticleReader } from './components/ArticleReader';
import { FavoritesView } from './components/FavoritesView';
import { CustomGroupsView } from './components/CustomGroupsView';
import { useEdgeSafeDrawerSwipe } from './hooks/useEdgeSafeDrawerSwipe';
import { useMobileSwipeBack } from './hooks/useMobileSwipeBack';
import { SettingsView } from './components/SettingsView';
import {
  AddRssSourceModal,
  DownloadModal,
  FavoriteModal,
} from './components/Modals';
import { ConfirmModal } from './components/ConfirmModal';

const FONT_CYCLE: FontScale[] = ['sm', 'md', 'lg', 'xl'];
const FEED_PAGE_LIMIT = 50;
const SESSION_KEY = 'rss_last_session_v1';
const THEME_KEY = 'rss_theme';
const FONT_KEY = 'rss_font';
const SIDEBAR_COLLAPSED_KEY = 'rss_sidebar_collapsed';
const COLD_IMAGE_MODE_KEY = 'rss_cold_image_mode';
const HISTORY_ONLINE_TIMEOUT_MS = 6000;

interface SessionSnapshot {
  groups: NewsGroup[];
  sources?: MediaSource[];
  selectedGroupId: string;
  adHocSource: MediaSource | null;
  activeSearchKeyword: string;
  feedItems: FeedItem[];
  feedCursor: string | null;
  scrollTop: number;
  savedAt: string;
}

function loadSessionSnapshot(): SessionSnapshot | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SessionSnapshot>;
    if (!parsed || typeof parsed !== 'object') return null;
    const isBlockedHk01 = (id?: string, name?: string) =>
      String(id || '').trim() === '114' || String(name || '').trim() === '香港01';
    const rawAdHoc =
      parsed.adHocSource && typeof parsed.adHocSource === 'object' ? parsed.adHocSource : null;
    const cleanAdHoc = rawAdHoc && !isBlockedHk01(rawAdHoc.id, rawAdHoc.name) ? rawAdHoc : null;
    return {
      groups: Array.isArray(parsed.groups) ? parsed.groups : [],
      sources: Array.isArray(parsed.sources)
        ? parsed.sources.filter((s) => !isBlockedHk01(s.id, s.name))
        : [],
      selectedGroupId: typeof parsed.selectedGroupId === 'string' && parsed.selectedGroupId ? parsed.selectedGroupId : 'official:1',
      adHocSource: cleanAdHoc,
      activeSearchKeyword: typeof parsed.activeSearchKeyword === 'string' ? parsed.activeSearchKeyword : '',
      feedItems: Array.isArray(parsed.feedItems)
        ? parsed.feedItems.filter((it) => !isBlockedHk01(it.sourceId, it.source))
        : [],
      feedCursor: typeof parsed.feedCursor === 'string' ? parsed.feedCursor : null,
      scrollTop: typeof parsed.scrollTop === 'number' ? parsed.scrollTop : 0,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
    };
  } catch {
    return null;
  }
}

function saveSessionSnapshot(snap: SessionSnapshot): void {
  try {
    const trimmedItems = snap.feedItems.slice(0, 150);
    const trimmedCursor =
      trimmedItems.length > 0 && trimmedItems.length < snap.feedItems.length
        ? trimmedItems[trimmedItems.length - 1].id
        : snap.feedCursor;
    const trimmed: SessionSnapshot = {
      ...snap,
      feedItems: trimmedItems,
      feedCursor: trimmedCursor,
      savedAt: new Date().toISOString(),
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage quota error
  }
}

function dismissActiveInput(): void {
  try {
    const active = document.activeElement as HTMLElement | null;
    if (
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT' ||
        active.isContentEditable)
    ) {
      active.blur();
    }
  } catch {
    // ignore
  }
}

export default function App() {
  // Synchronously restore last session BEFORE first frame renders (zero blank start!)
  const initialSnapRef = useRef<SessionSnapshot | null | undefined>(undefined);
  if (initialSnapRef.current === undefined) {
    initialSnapRef.current = loadSessionSnapshot();
  }
  const initialSnap = initialSnapRef.current;

  // Preferences
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === 'light' || saved === 'paper' || saved === 'dark' ? saved : 'light';
  });
  const [fontScale, setFontScale] = useState<FontScale>(
    () => (localStorage.getItem(FONT_KEY) as FontScale) || 'md'
  );
  const [coldImageMode, setColdImageMode] = useState<ColdImageMode>(() => {
    const saved = localStorage.getItem(COLD_IMAGE_MODE_KEY);
    return saved === 'wifi' || saved === 'always' || saved === 'off' ? saved : 'wifi';
  });

  // Navigation & Responsive UI
  const [activeTab, setActiveTab] = useState<ActiveTab>('feed');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
  );
  const [mobileReaderOpen, setMobileReaderOpen] = useState(false);

  // Core Data (hydrated from last session immediately)
  const [groups, setGroups] = useState<NewsGroup[]>(() => initialSnap?.groups || []);
  const [sources, setSources] = useState<MediaSource[]>(() => initialSnap?.sources || []);
  const [metadataLoading, setMetadataLoading] = useState(false);
  const [metadataError, setMetadataError] = useState<string | null>(null);
  const metadataInFlightRef = useRef<Promise<void> | null>(null);
  const [selectedGroupId, setSelectedGroupId] = useState<string>(() => initialSnap?.selectedGroupId || 'official:1');
  const [adHocSource, setAdHocSource] = useState<MediaSource | null>(() => initialSnap?.adHocSource || null);
  const [activeSearchKeyword, setActiveSearchKeyword] = useState<string>(() => initialSnap?.activeSearchKeyword || '');

  // Feed State (hydrated from last session; NO auto-refresh on boot if snapshot exists!)
  const [feedItems, setFeedItems] = useState<FeedItem[]>(() => initialSnap?.feedItems || []);
  const [feedCursor, setFeedCursor] = useState<string | null>(() => initialSnap?.feedCursor || null);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedLoadingMore, setFeedLoadingMore] = useState(false);
  const [autoPrefetchPaused, setAutoPrefetchPaused] = useState(false);
  const [offlineFallback, setOfflineFallback] = useState(false);
  const scrollTopRef = useRef<number>(initialSnap?.scrollTop || 0);

  // Article Reader State
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [articleDetail, setArticleDetail] = useState<ArticleDetail | null>(null);
  const [articleLoading, setArticleLoading] = useState(false);
  const [articleError, setArticleError] = useState<string | null>(null);
  const [articleFallbackNotice, setArticleFallbackNotice] = useState<string | null>(null);
  const retryHistoryItemRef = useRef<ReadHistoryItem | null>(null);

  // Read History (Hot metadata + Warm Scheme B + Cold staging)
  const [readIds, setReadIds] = useState<Set<string>>(new Set());
  const [historyItems, setHistoryItems] = useState<ReadHistoryItem[]>([]);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>({ kind: 'all' });
  const [historySyncModalOpen, setHistorySyncModalOpen] = useState(false);
  const [historyScrollTopTick, setHistoryScrollTopTick] = useState(0);

  // Favorites State (Tab 2: 收藏 — automatically downloads full text + images locally)
  const [favoriteFolders, setFavoriteFolders] = useState<FavoriteFolder[]>([]);
  const [favoriteMap, setFavoriteMap] = useState<Record<string, string[]>>({});
  const [selectedFavFolderId, setSelectedFavFolderId] = useState<string>('all');
  const [favoriteArticles, setFavoriteArticles] = useState<FavoriteArticle[]>([]);

  // Offline Cache State (新闻页批量离线缓存 — managed in Settings)
  const [offlineCacheGroups, setOfflineCacheGroups] = useState<OfflineGroupSummary[]>([]);
  const [offlineCacheIds, setOfflineCacheIds] = useState<Set<string>>(new Set());
  const [jobs, setJobs] = useState<DownloadJob[]>([]);

  // Full-page Group Editor & Modals
  const [groupEditor, setGroupEditor] = useState<{
    editing: NewsGroup | null;
    returnTab: ActiveTab;
    returnDrawerOpen: boolean;
  }>({ editing: null, returnTab: 'feed', returnDrawerOpen: false });
  const [favoriteModalOpen, setFavoriteModalOpen] = useState(false);
  const [cacheModalGroup, setCacheModalGroup] = useState<NewsGroup | null>(null);
  const [addRssModalOpen, setAddRssModalOpen] = useState(false);
  const [deleteRssTarget, setDeleteRssTarget] = useState<MediaSource | null>(null);
  const [feedScrollTopTick, setFeedScrollTopTick] = useState(0);
  const lastNewsTapAtRef = useRef(0);

  // Toasts & concurrency guards
  const [toasts, setToasts] = useState<Array<{ id: number; text: string }>>([]);
  const toastIdRef = useRef(1);
  const prevRunningJobsRef = useRef<Set<string>>(new Set());
  const feedItemsRef = useRef<FeedItem[]>(feedItems);
  feedItemsRef.current = feedItems;
  const feedCursorRef = useRef<string | null>(initialSnap?.feedCursor || null);
  const consecutiveEmptyAppendRef = useRef(0);
  const loadMoreBackoffUntilRef = useRef(0);
  const feedLoadingMoreRef = useRef(false);
  const feedReqGenRef = useRef(0);
  const articleReqGenRef = useRef(0);
  const cancellingFavRef = useRef(false);
  const exitSelectionRef = useRef<(() => boolean) | null>(null);

  const initialBaseScope = initialSnap?.adHocSource
    ? `src:${initialSnap.adHocSource.id}`
    : `grp:${initialSnap?.selectedGroupId || 'official:1'}`;
  const initialScopeKey = initialSnap?.activeSearchKeyword
    ? `${initialBaseScope}|kw:${initialSnap.activeSearchKeyword}`
    : initialBaseScope;
  const lastFetchedScopeRef = useRef<string>(
    initialSnap && initialSnap.feedItems.length > 0 ? initialScopeKey : ''
  );

  const showToast = useCallback((text: string) => {
    const id = toastIdRef.current++;
    setToasts((prev) => [...prev.slice(-2), { id, text }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3000);
  }, []);

  // Persist last session snapshot automatically whenever news list/group state changes
  const latestSnapRef = useRef<SessionSnapshot>({
    groups,
    sources,
    selectedGroupId,
    adHocSource,
    activeSearchKeyword,
    feedItems,
    feedCursor,
    scrollTop: scrollTopRef.current,
    savedAt: '',
  });
  latestSnapRef.current = {
    groups,
    sources,
    selectedGroupId,
    adHocSource,
    activeSearchKeyword,
    feedItems,
    feedCursor,
    scrollTop: scrollTopRef.current,
    savedAt: '',
  };

  useEffect(() => {
    if (groups.length > 0 || feedItems.length > 0) {
      saveSessionSnapshot(latestSnapRef.current);
    }
  }, [groups, sources, selectedGroupId, adHocSource, activeSearchKeyword, feedItems, feedCursor]);

  useEffect(() => {
    const flush = () => {
      if (latestSnapRef.current.groups.length > 0 || latestSnapRef.current.feedItems.length > 0) {
        saveSessionSnapshot({ ...latestSnapRef.current, scrollTop: scrollTopRef.current });
      }
    };
    window.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', flush);
    let capHandle: { remove: () => Promise<void> } | null = null;
    if (isNativeApp()) {
      void CapApp.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) {
          flush();
        } else if (
          latestSnapRef.current.groups.length === 0 ||
          latestSnapRef.current.sources?.length === 0
        ) {
          // Recover automatically after iOS first-launch wireless data permission prompt
          window.dispatchEvent(new Event('rss:recover-metadata'));
        }
      }).then((h) => {
        capHandle = h;
      });
    }
    return () => {
      window.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', flush);
      void capHandle?.remove();
    };
  }, []);

  // Atomic single-frame theme application (zero staggered per-divider transition flicker)
  useLayoutEffect(() => {
    localStorage.setItem(THEME_KEY, theme);
    const root = document.documentElement;
    root.classList.add('theme-switching');
    root.dataset.theme = theme;
    root.style.colorScheme = theme === 'dark' ? 'dark' : 'light';

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute(
        'content',
        theme === 'dark' ? '#18191e' : theme === 'paper' ? '#f5efe0' : '#ffffff'
      );
    }

    if (isNativeApp()) {
      const lightBars = theme !== 'dark';
      const applyNativeBars = () => {
        try {
          (window as unknown as { NativeSystemBars?: { setLightBars?: (light: boolean) => void } })
            .NativeSystemBars?.setLightBars?.(lightBars);
        } catch {
          // ignore
        }
      };
      applyNativeBars();
      void SystemBars.setStyle({
        style: theme === 'dark' ? SystemBarsStyle.Dark : SystemBarsStyle.Light,
      })
        .catch(() => undefined)
        .finally(applyNativeBars);
    }

    // Flush styles synchronously so entire page repaints in one atomic frame
    void root.offsetHeight;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        root.classList.remove('theme-switching');
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      root.classList.remove('theme-switching');
    };
  }, [theme]);

  useEffect(() => {
    localStorage.setItem(FONT_KEY, fontScale);
  }, [fontScale]);

  useEffect(() => {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? '1' : '0');
  }, [sidebarCollapsed]);

  useEffect(() => {
    localStorage.setItem(COLD_IMAGE_MODE_KEY, coldImageMode);
  }, [coldImageMode]);

  // Desktop keyboard shortcut: Ctrl+B / Cmd+B toggles sidebar collapse
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        const target = e.target as HTMLElement | null;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
          return;
        }
        if (window.matchMedia('(min-width: 1100px)').matches) {
          e.preventDefault();
          setSidebarCollapsed((v) => !v);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleOpenSidebar = useCallback(() => {
    dismissActiveInput();
    if (window.matchMedia('(min-width: 1100px)').matches) {
      setSidebarCollapsed(false);
    } else {
      setDrawerOpen(true);
    }
  }, []);

  // Dismiss active input focus & soft keyboard when drawer, detail reader, or tab changes (prevents iOS caret bleed-through)
  useEffect(() => {
    if (drawerOpen || mobileReaderOpen) {
      dismissActiveInput();
    }
  }, [drawerOpen, mobileReaderOpen, activeTab]);

  const closeGroupEditor = useCallback(() => {
    setActiveTab(groupEditor.returnTab === 'custom-groups' ? 'feed' : groupEditor.returnTab);
    if (groupEditor.returnDrawerOpen) {
      setDrawerOpen(true);
    }
  }, [groupEditor.returnTab, groupEditor.returnDrawerOpen]);

  // Android hardware back button handling
  useEffect(() => {
    if (getNativePlatform() !== 'android') return;
    let handle: { remove: () => Promise<void> } | null = null;
    void CapApp.addListener('backButton', () => {
      if (deleteRssTarget) {
        setDeleteRssTarget(null);
      } else if (historySyncModalOpen) {
        setHistorySyncModalOpen(false);
      } else if (addRssModalOpen) {
        setAddRssModalOpen(false);
      } else if (cacheModalGroup) {
        setCacheModalGroup(null);
      } else if (favoriteModalOpen) {
        setFavoriteModalOpen(false);
      } else if (drawerOpen) {
        setDrawerOpen(false);
      } else if (activeTab === 'custom-groups') {
        closeGroupEditor();
      } else if (mobileReaderOpen) {
        setMobileReaderOpen(false);
      } else if (exitSelectionRef.current && exitSelectionRef.current()) {
        // Exited batch selection mode cleanly
      } else if (activeTab !== 'feed') {
        setActiveTab('feed');
      } else {
        void CapApp.minimizeApp();
      }
    }).then((h) => {
      handle = h;
    });
    return () => {
      void handle?.remove();
    };
  }, [
    deleteRssTarget,
    historySyncModalOpen,
    addRssModalOpen,
    cacheModalGroup,
    favoriteModalOpen,
    closeGroupEditor,
    drawerOpen,
    mobileReaderOpen,
    activeTab,
  ]);

  // Refresh metadata helpers
  const refreshGroups = useCallback(async (force = false) => {
    const res = await api.getGroups(force);
    setGroups(res.items);
    return res.items;
  }, []);

  const refreshSources = useCallback(async (force = false) => {
    const res = await api.getSources(force);
    setSources(res.items);
    return res.items;
  }, []);

  const ensureMetadataLoaded = useCallback(
    async (opts?: { force?: boolean; silent?: boolean }) => {
      if (metadataInFlightRef.current) {
        return metadataInFlightRef.current;
      }
      const force = Boolean(opts?.force);
      const silent = Boolean(opts?.silent);
      const needGroups = force || latestSnapRef.current.groups.length === 0;
      const needSources = force || (latestSnapRef.current.sources?.length ?? 0) === 0;
      if (!needGroups && !needSources) return;

      const task = (async () => {
        setMetadataLoading(true);
        setMetadataError(null);
        const errs: string[] = [];

        const [grpOutcome, srcOutcome] = await Promise.allSettled([
          needGroups ? api.getGroups(force) : Promise.resolve(null),
          needSources ? api.getSources(force) : Promise.resolve(null),
        ]);

        if (grpOutcome.status === 'fulfilled' && grpOutcome.value) {
          const items = grpOutcome.value.items;
          if (items.length > 0) {
            setGroups(items);
            if (!initialSnap) {
              setSelectedGroupId((prev) => prev || items[0].id);
            }
          }
        } else if (grpOutcome.status === 'rejected') {
          errs.push(grpOutcome.reason instanceof Error ? grpOutcome.reason.message : String(grpOutcome.reason));
        }

        if (srcOutcome.status === 'fulfilled' && srcOutcome.value) {
          const items = srcOutcome.value.items;
          if (items.length > 0) {
            setSources(items);
          } else if (needSources) {
            errs.push('未获取到媒体列表');
          }
        } else if (srcOutcome.status === 'rejected') {
          errs.push(srcOutcome.reason instanceof Error ? srcOutcome.reason.message : String(srcOutcome.reason));
        }

        if (errs.length > 0) {
          const msg = errs[0];
          setMetadataError(msg);
          if (!silent) {
            showToast(`加载媒体/分组失败：${msg}`);
          }
        } else {
          setMetadataError(null);
        }
      })().finally(() => {
        setMetadataLoading(false);
        metadataInFlightRef.current = null;
      });

      metadataInFlightRef.current = task;
      return task;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showToast]
  );

  const refreshFavorites = useCallback(
    async (folderId?: string) => {
      const targetFolder = folderId ?? selectedFavFolderId;
      const [foldersRes, mapRes, articlesRes] = await Promise.all([
        api.getFavoriteFolders(),
        api.getFavoriteMembership(),
        api.getFavoriteArticles(targetFolder),
      ]);
      setFavoriteFolders(foldersRes.items);
      setFavoriteMap(mapRes.map);
      setFavoriteArticles(articlesRes.items);
    },
    [selectedFavFolderId]
  );

  const refreshOfflineCache = useCallback(async () => {
    const res = await api.getOfflineGroups();
    setOfflineCacheGroups(res.items);
    setOfflineCacheIds(new Set(res.offlineArticleIds));
    return res.items;
  }, []);

  const refreshHistory = useCallback(async () => {
    try {
      const res = await api.getReadHistory({ full: true });
      setReadIds(new Set(res.ids));
      if (Array.isArray(res.items)) {
        setHistoryItems(res.items);
      }
    } catch {
      // ignore transient error
    }
  }, []);

  const shouldSaveColdImagesNow = useCallback(() => {
    if (coldImageMode === 'off') return false;
    if (coldImageMode === 'always') return true;
    return !isNativeApp() || isWifiConnection();
  }, [coldImageMode]);

  const captureHistorySnapshot = useCallback(
    (detail: ArticleDetail) => {
      if (!detail?.id || !detail.content) return;
      const { contentText, imageUrls, charCount } = extractPlainTextAndImages(detail.content, detail.url);
      if (!contentText && imageUrls.length === 0) return;
      const saveColdImages = shouldSaveColdImagesNow();
      void api
        .saveHistorySnapshot({
          articleId: detail.id,
          title: detail.title,
          sourceId: detail.sourceId,
          source: detail.source,
          url: detail.url,
          publishedAt: detail.date,
          contentText,
          imageUrls,
          charCount,
          rawHtml: detail.content,
          saveColdImages,
        })
        .catch(() => undefined);
    },
    [shouldSaveColdImagesNow]
  );

  // Load feed for current scope:
  // - In a media group or single media, keyword search strictly scans that media stream (fast, no 15s global scan)
  // - In "全部" or pure-keyword groups (no fixed mediaIds), keyword search runs global search
  const loadFeed = useCallback(
    async (append = false, opts?: { manual?: boolean }) => {
      const activeCursor = feedCursorRef.current;
      if (append) {
        if (!activeCursor || feedLoadingMoreRef.current) return;
        if (!opts?.manual) {
          if (Date.now() < loadMoreBackoffUntilRef.current) return;
          if (consecutiveEmptyAppendRef.current >= 2) return;
        } else {
          consecutiveEmptyAppendRef.current = 0;
          setAutoPrefetchPaused(false);
        }
        feedLoadingMoreRef.current = true;
        setFeedLoadingMore(true);
      } else {
        feedReqGenRef.current++;
        loadMoreBackoffUntilRef.current = 0;
        consecutiveEmptyAppendRef.current = 0;
        setAutoPrefetchPaused(false);
        feedLoadingMoreRef.current = false;
        setFeedLoadingMore(false);
        setFeedLoading(true);
      }
      const reqGen = feedReqGenRef.current;
      const activeGroup = groups.find((g) => g.id === selectedGroupId) || null;
      const hasMediaScope = Boolean(adHocSource || (activeGroup && activeGroup.mediaIds.length > 0));
      const isScopedSearch = Boolean(activeSearchKeyword && hasMediaScope);

      try {
        const cursorParam = append ? activeCursor || undefined : undefined;
        const params = activeSearchKeyword
          ? adHocSource
            ? { media: adHocSource.id, search: activeSearchKeyword, limit: 20, cursor: cursorParam }
            : hasMediaScope
              ? { groupId: selectedGroupId, search: activeSearchKeyword, limit: 20, cursor: cursorParam }
              : { keyword: activeSearchKeyword, limit: FEED_PAGE_LIMIT, cursor: cursorParam }
          : adHocSource
            ? { media: adHocSource.id, limit: FEED_PAGE_LIMIT, cursor: cursorParam }
            : { groupId: selectedGroupId, limit: FEED_PAGE_LIMIT, cursor: cursorParam };

        const res = await api.getFeed(params);
        if (reqGen !== feedReqGenRef.current) return;

        loadMoreBackoffUntilRef.current = 0;
        setOfflineFallback(Boolean(res.offlineFallback));
        const reachedEnd = isScopedSearch
          ? !res.nextCursor || (append && res.nextCursor === activeCursor)
          : res.items.length === 0 || !res.nextCursor || (append && res.nextCursor === activeCursor);
        const nextCur = reachedEnd ? null : res.nextCursor;
        feedCursorRef.current = nextCur;
        setFeedCursor(nextCur);

        if (!append) {
          consecutiveEmptyAppendRef.current = 0;
          setAutoPrefetchPaused(false);
          setFeedItems(res.items);
        } else {
          const existingIds = new Set(feedItemsRef.current.map((x) => x.id));
          const added = res.items.filter((x) => !existingIds.has(x.id));
          if (added.length > 0) {
            consecutiveEmptyAppendRef.current = 0;
            setAutoPrefetchPaused(false);
            setFeedItems((prev) => {
              const seen = new Set(prev.map((x) => x.id));
              const fresh = res.items.filter((x) => !seen.has(x.id));
              return fresh.length > 0 ? [...prev, ...fresh] : prev;
            });
          } else if (isScopedSearch && !reachedEnd) {
            // Empty scan window in older history: advance frontier cursor, cap auto-chaining at 2 windows
            consecutiveEmptyAppendRef.current += 1;
            if (consecutiveEmptyAppendRef.current >= 2) {
              setAutoPrefetchPaused(true);
            }
          } else {
            feedCursorRef.current = null;
            setFeedCursor(null);
          }
        }
      } catch (err) {
        if (reqGen === feedReqGenRef.current) {
          if (append) {
            loadMoreBackoffUntilRef.current = Date.now() + 4000;
          }
          showToast(`拉取新闻失败：${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        if (reqGen === feedReqGenRef.current) {
          setFeedLoading(false);
          feedLoadingMoreRef.current = false;
          setFeedLoadingMore(false);
        }
      }
    },
    [activeSearchKeyword, adHocSource, groups, selectedGroupId, showToast]
  );

  // Initial bootstrap: load local state & metadata WITHOUT auto-refreshing restored feed!
  useEffect(() => {
    void (async () => {
      try {
        const [readRes, favF, favM, offRes, jobRes] = await Promise.all([
          api.getReadHistory(),
          api.getFavoriteFolders(),
          api.getFavoriteMembership(),
          api.getOfflineGroups(),
          api.getDownloadJobs(),
        ]);
        setReadIds(new Set(readRes.ids));
        setFavoriteFolders(favF.items);
        setFavoriteMap(favM.map);
        setOfflineCacheGroups(offRes.items);
        setOfflineCacheIds(new Set(offRes.offlineArticleIds));
        setJobs(jobRes.items);

        // Fetch groups & sources independently so one failure never wipes out the other
        await ensureMetadataLoaded({
          force: false,
          silent: Boolean(initialSnap && initialSnap.feedItems.length > 0),
        });
      } catch (err) {
        // If we already restored the last session snapshot, stay silent and keep showing it
        if (!initialSnap || initialSnap.feedItems.length === 0) {
          showToast(`初始化失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-recover missing groups/sources on network online, foreground return, drawer open, or group editor open
  useEffect(() => {
    const recover = () => {
      if (
        latestSnapRef.current.groups.length === 0 ||
        (latestSnapRef.current.sources?.length ?? 0) === 0
      ) {
        void ensureMetadataLoaded({ force: true, silent: true });
      }
    };
    window.addEventListener('online', recover);
    window.addEventListener('rss:recover-metadata', recover);
    return () => {
      window.removeEventListener('online', recover);
      window.removeEventListener('rss:recover-metadata', recover);
    };
  }, [ensureMetadataLoaded]);

  useEffect(() => {
    if ((drawerOpen || activeTab === 'custom-groups') && (groups.length === 0 || sources.length === 0)) {
      void ensureMetadataLoaded({ force: false, silent: true });
    }
  }, [drawerOpen, activeTab, groups.length, sources.length, ensureMetadataLoaded]);

  // Only fetch feed when scope actually changes (or on first brand-new install with 0 cached items)
  const baseScopeKey = adHocSource ? `src:${adHocSource.id}` : `grp:${selectedGroupId}`;
  const currentScopeKey = activeSearchKeyword ? `${baseScopeKey}|kw:${activeSearchKeyword}` : baseScopeKey;

  useEffect(() => {
    if (groups.length === 0 && !adHocSource && !activeSearchKeyword) return;
    if (lastFetchedScopeRef.current === currentScopeKey) {
      // Restored from last session snapshot — DO NOT auto-refresh on launch!
      return;
    }
    lastFetchedScopeRef.current = currentScopeKey;
    scrollTopRef.current = 0;
    feedCursorRef.current = null;
    consecutiveEmptyAppendRef.current = 0;
    setAutoPrefetchPaused(false);
    setFeedCursor(null);
    setFeedItems([]);
    void loadFeed(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentScopeKey, groups.length > 0]);

  // Sync favorite articles & history list when switching tabs
  useEffect(() => {
    if (activeTab === 'favorites') {
      void api.getFavoriteArticles(selectedFavFolderId).then((res) => setFavoriteArticles(res.items));
    } else if (activeTab === 'history') {
      void refreshHistory();
    }
  }, [activeTab, selectedFavFolderId, refreshHistory]);

  useEffect(() => {
    const onAssetsUpdated = () => {
      void refreshFavorites();
    };
    window.addEventListener('rss-fav-assets-updated', onAssetsUpdated);
    return () => window.removeEventListener('rss-fav-assets-updated', onAssetsUpdated);
  }, [refreshFavorites]);

  // Poll running offline-cache jobs
  const hasRunningJob = useMemo(() => jobs.some((j) => j.status === 'running'), [jobs]);
  useEffect(() => {
    const currentRunning = new Set(jobs.filter((j) => j.status === 'running').map((j) => j.jobId));
    const finished = Array.from(prevRunningJobsRef.current).filter((id) => !currentRunning.has(id));
    prevRunningJobsRef.current = currentRunning;

    if (finished.length > 0) {
      for (const jid of finished) {
        const doneJob = jobs.find((j) => j.jobId === jid);
        if (doneJob) {
          if (doneJob.status === 'completed') {
            showToast(
              `「${doneJob.groupName}」离线缓存完成：新增 ${doneJob.downloadedArticles} 篇，图片 ${doneJob.downloadedImages} 张`
            );
          } else if (doneJob.status === 'cancelled') {
            showToast(`已取消「${doneJob.groupName}」离线缓存`);
          } else if (doneJob.status === 'failed') {
            showToast(`「${doneJob.groupName}」缓存失败：${doneJob.error || '未知错误'}`);
          }
        }
      }
      void refreshOfflineCache();
    }
  }, [jobs, refreshOfflineCache, showToast]);

  useEffect(() => {
    if (!hasRunningJob) return;
    const timer = setInterval(() => {
      void api.getDownloadJobs().then((res) => setJobs(res.items)).catch(() => undefined);
    }, 800);
    return () => clearInterval(timer);
  }, [hasRunningJob]);

  // Open an article in the reader
  const openArticle = useCallback(
    async (
      meta: { id: string; title: string; source?: string; sourceId?: string; date?: string; url?: string; img?: string },
      opts?: { preferOffline?: boolean; groupId?: string; fallbackHtml?: string | null }
    ) => {
      const reqGen = ++articleReqGenRef.current;
      setSelectedArticleId(meta.id);
      setArticleDetail((prev) => (prev && prev.id === meta.id ? prev : null));
      setMobileReaderOpen(true);
      setArticleLoading(true);
      setArticleError(null);
      setArticleFallbackNotice(null);
      retryHistoryItemRef.current = null;

      setReadIds((prev) => {
        if (prev.has(meta.id)) return prev;
        const next = new Set(prev);
        next.add(meta.id);
        return next;
      });
      void api
        .markRead({
          articleId: meta.id,
          title: meta.title,
          source: meta.source || '',
          sourceId: meta.sourceId || '',
          url: meta.url || '',
          publishedAt: meta.date || '',
        })
        .catch(() => undefined);

      try {
        const res = await api.getArticle(meta.id, {
          offline: opts?.preferOffline,
          groupId: opts?.groupId,
        });
        if (articleReqGenRef.current !== reqGen) return;
        const mergedDetail: ArticleDetail = {
          ...res.item,
          title: res.item.title || meta.title,
          sourceId: res.item.sourceId || meta.sourceId || '',
          source: res.item.source || meta.source || '',
          date: res.item.date || meta.date || '',
          url: res.item.url || meta.url || '',
          img: res.item.img || meta.img || '',
        };
        setArticleDetail(mergedDetail);
        captureHistorySnapshot(mergedDetail);
      } catch (err) {
        if (articleReqGenRef.current !== reqGen) return;
        if (opts?.fallbackHtml) {
          const fallbackDetail: ArticleDetail = {
            id: meta.id,
            title: meta.title,
            sourceId: meta.sourceId || '',
            source: meta.source || '',
            date: meta.date || '',
            url: meta.url || '',
            img: meta.img || '',
            content: opts.fallbackHtml,
            isOffline: true,
          };
          setArticleDetail(fallbackDetail);
          captureHistorySnapshot(fallbackDetail);
        } else {
          setArticleDetail(null);
          setArticleError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (articleReqGenRef.current === reqGen) {
          setArticleLoading(false);
        }
      }
    },
    [captureHistorySnapshot]
  );

  // Open an article from History: online-first with strict 6-second timeout -> Scheme B plain-text fallback
  const openHistoryArticle = useCallback(
    async (item: ReadHistoryItem, forceOnlineRetry = false) => {
      const reqGen = ++articleReqGenRef.current;
      setSelectedArticleId(item.articleId);
      setArticleDetail((prev) => (prev && prev.id === item.articleId ? prev : null));
      setMobileReaderOpen(true);
      setArticleLoading(true);
      setArticleError(null);
      setArticleFallbackNotice(null);
      retryHistoryItemRef.current = item;

      const loadLocalFallback = async (reason: string) => {
        try {
          const local = await api.getHistoryContent(item.articleId);
          if (articleReqGenRef.current !== reqGen) return;
          const plainText = local.content?.contentText || '';
          if (plainText.trim()) {
            setArticleDetail({
              id: item.articleId,
              title: item.title,
              sourceId: item.sourceId,
              source: item.source,
              date: item.publishedAt || item.lastReadAt,
              url: item.url,
              content: plainTextToArticleHtml(plainText),
              isOffline: true,
            });
            setArticleFallbackNotice(reason);
            return;
          }
          if (local.coldHtml && local.coldHtml.trim()) {
            setArticleDetail({
              id: item.articleId,
              title: item.title,
              sourceId: item.sourceId,
              source: item.source,
              date: item.publishedAt || item.lastReadAt,
              url: item.url,
              content: local.coldHtml,
              isOffline: true,
            });
            setArticleFallbackNotice(reason);
            return;
          }
          setArticleDetail(null);
          setArticleError(`${reason}，且该条历史尚未保存本地全文快照`);
        } catch (e) {
          if (articleReqGenRef.current !== reqGen) return;
          setArticleDetail(null);
          setArticleError(e instanceof Error ? e.message : String(e));
        }
      };

      const isOfflineNow = !forceOnlineRetry && typeof navigator !== 'undefined' && navigator.onLine === false;
      if (isOfflineNow) {
        await loadLocalFallback('当前处于离线状态，已切换本地纯文本快照');
        if (articleReqGenRef.current === reqGen) setArticleLoading(false);
        return;
      }

      let timeoutHandle: number | null = null;
      try {
        const res = await Promise.race([
          api.getArticle(item.articleId),
          new Promise<never>((_resolve, reject) => {
            timeoutHandle = window.setTimeout(() => reject(new Error('HISTORY_TIMEOUT_6S')), HISTORY_ONLINE_TIMEOUT_MS);
          }),
        ]);
        if (timeoutHandle !== null) window.clearTimeout(timeoutHandle);
        if (articleReqGenRef.current !== reqGen) return;

        if (res.item && res.item.content && res.item.content.trim()) {
          const loaded: ArticleDetail = {
            ...res.item,
            title: res.item.title || item.title,
            sourceId: res.item.sourceId || item.sourceId,
            source: res.item.source || item.source,
            date: res.item.date || item.publishedAt || item.lastReadAt,
            url: res.item.url || item.url,
          };
          setArticleDetail(loaded);
          setArticleFallbackNotice(null);
          captureHistorySnapshot(loaded);
        } else {
          await loadLocalFallback('原文正文为空或已下线，已切换本地纯文本快照');
        }
      } catch (err) {
        if (timeoutHandle !== null) window.clearTimeout(timeoutHandle);
        if (articleReqGenRef.current !== reqGen) return;
        const timedOut = err instanceof Error && err.message === 'HISTORY_TIMEOUT_6S';
        await loadLocalFallback(
          timedOut
            ? '联网加载超时（6 秒），已自动切换本地纯文本快照'
            : '网络异常或原文已失效，已自动切换本地纯文本快照'
        );
      } finally {
        if (articleReqGenRef.current === reqGen) {
          setArticleLoading(false);
        }
      }
    },
    [captureHistorySnapshot]
  );

  const handleDeleteHistoryItem = useCallback(
    async (articleId: string) => {
      await api.deleteReadHistoryItem(articleId);
      setHistoryItems((prev) => prev.filter((it) => it.articleId !== articleId));
      setReadIds((prev) => {
        if (!prev.has(articleId)) return prev;
        const next = new Set(prev);
        next.delete(articleId);
        return next;
      });
      showToast('已删除该条历史，文章已恢复未读状态');
    },
    [showToast]
  );

  const handleClearAllHistory = useCallback(async () => {
    await api.clearReadHistory();
    setHistoryItems([]);
    setReadIds(new Set());
    setHistoryFilter({ kind: 'all' });
    showToast('已清空全部浏览历史，列表已恢复未读状态');
  }, [showToast]);

  // Derived objects
  const selectedGroup = useMemo(
    () => groups.find((g) => g.id === selectedGroupId) || null,
    [groups, selectedGroupId]
  );

  const totalFavoriteCount = useMemo(
    () => favoriteFolders.reduce((sum, f) => sum + f.count, 0),
    [favoriteFolders]
  );

  const activeFeedJob = useMemo(
    () => jobs.find((j) => j.groupId === selectedGroupId && j.status === 'running') || null,
    [jobs, selectedGroupId]
  );

  const currentArticleFavFolderIds = useMemo(
    () => (articleDetail ? favoriteMap[articleDetail.id] || [] : []),
    [articleDetail, favoriteMap]
  );

  const currentArticleFavFolderNames = useMemo(
    () =>
      currentArticleFavFolderIds
        .map((fid) => favoriteFolders.find((f) => f.id === fid)?.name)
        .filter((x): x is string => Boolean(x)),
    [currentArticleFavFolderIds, favoriteFolders]
  );

  // Actions
  const openGroupEditor = (
    editing: NewsGroup | null,
    returnTab: ActiveTab,
    fromDrawer = false
  ) => {
    setGroupEditor({
      editing,
      returnTab: returnTab === 'custom-groups' ? 'feed' : returnTab,
      returnDrawerOpen: fromDrawer,
    });
    setActiveTab('custom-groups');
    setMobileReaderOpen(false);
  };

  const handleSaveGroup = async (payload: {
    id?: string;
    kind: 'custom' | 'official';
    name: string;
    mediaIds: string[];
    keywords: string[];
  }) => {
    if (payload.kind === 'official' && payload.id) {
      await api.updateOfficialGroup(payload.id, {
        name: payload.name,
        mediaIds: payload.mediaIds,
        keywords: payload.keywords,
      });
      await refreshGroups();
      if (selectedGroupId === payload.id) {
        lastFetchedScopeRef.current = '';
      }
      showToast(`已保存默认分组「${payload.name}」本地配置`);
      closeGroupEditor();
      return;
    }

    if (payload.id) {
      await api.updateCustomGroup(payload.id, {
        name: payload.name,
        mediaIds: payload.mediaIds,
        keywords: payload.keywords,
      });
      await refreshGroups();
      if (selectedGroupId === payload.id) {
        lastFetchedScopeRef.current = '';
      }
      showToast(`已更新分组「${payload.name}」`);
      closeGroupEditor();
    } else {
      const res = await api.createCustomGroup({
        name: payload.name,
        mediaIds: payload.mediaIds,
        keywords: payload.keywords,
      });
      await refreshGroups();
      setSelectedGroupId(res.item.id);
      setAdHocSource(null);
      setActiveSearchKeyword('');
      lastFetchedScopeRef.current = '';
      showToast(`已添加分组「${payload.name}」`);
      setActiveTab('feed');
    }
  };

  const handleDeleteCustomGroup = async (g: NewsGroup) => {
    await api.deleteCustomGroup(g.id);
    const updated = await refreshGroups();
    if (selectedGroupId === g.id && updated.length > 0) {
      setSelectedGroupId(updated[0].id);
      lastFetchedScopeRef.current = '';
    }
    showToast(`已删除分组「${g.name}」`);
    closeGroupEditor();
  };

  const handleResetOfficialGroup = async (g: NewsGroup) => {
    const res = await api.resetOfficialGroupOverride(g.id);
    await refreshGroups();
    if (selectedGroupId === g.id) {
      lastFetchedScopeRef.current = '';
    }
    showToast(`已恢复「${res.item?.name || g.name}」默认配置`);
    closeGroupEditor();
  };

  const handleStartBatchOfflineCache = async (opts: {
    groupId: string;
    count: number;
    includeImages: boolean;
    forceRefresh: boolean;
  }) => {
    const res = await api.startGroupDownload(opts);
    setJobs((prev) => [res.job, ...prev.filter((j) => j.jobId !== res.job.jobId)]);
    showToast(`已启动「${res.job.groupName}」离线缓存（最多 ${opts.count} 篇）`);
  };

  const handleCancelJob = async (jobId: string) => {
    await api.cancelDownloadJob(jobId);
    const res = await api.getDownloadJobs();
    setJobs(res.items);
  };

  const handleShareArticle = async () => {
    if (!articleDetail) return;
    try {
      const outcome = await api.shareArticle({
        title: articleDetail.title,
        url: articleDetail.url,
      });
      if (outcome === 'copied') {
        showToast('已复制文章标题和链接，可直接粘贴分享');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        showToast(`分享失败：${msg}`);
      }
    }
  };

  const handleSaveFavoriteToFolder = async (opts: { folderId?: string; folderName?: string; note: string }) => {
    if (!articleDetail) return;
    const hasImages = Boolean(articleDetail.img) || /<img\b/i.test(articleDetail.content || '');
    const saved = await api.saveFavoriteArticle({
      folderId: opts.folderId,
      folderName: opts.folderName,
      articleId: articleDetail.id,
      title: articleDetail.title,
      sourceId: articleDetail.sourceId,
      source: articleDetail.source,
      img: articleDetail.img || '',
      date: articleDetail.date,
      url: articleDetail.url,
      contentHtml: articleDetail.content,
      note: opts.note,
      includeImages: true,
      backgroundImages: true,
    });
    await refreshFavorites();
    setArticleDetail((prev) => (prev ? { ...prev, isOffline: true } : prev));
    if (saved.item.assetCount > 0) {
      showToast(
        `已收藏至「${saved.item.folderName}」（已离线 ${formatBytes(saved.item.totalBytes)}，含 ${saved.item.assetCount} 图）`
      );
    } else if (hasImages) {
      showToast(`已收藏至「${saved.item.folderName}」（配图正在后台离线）`);
      if (!isNativeApp()) {
        window.setTimeout(() => {
          void refreshFavorites();
        }, 3000);
      }
    } else {
      showToast(`已收藏至「${saved.item.folderName}」`);
    }
  };

  const handleRemoveFavoriteFromFolder = async (articleId: string, folderId: string) => {
    await api.removeFavoriteArticle(articleId, folderId);
    await refreshFavorites();
    showToast('已移除收藏并清理本地文件');
  };

  const handleCancelCurrentFavorite = async () => {
    if (!articleDetail || currentArticleFavFolderIds.length === 0 || cancellingFavRef.current) return;
    cancellingFavRef.current = true;
    try {
      const targetId = articleDetail.id;
      const folderIds = [...currentArticleFavFolderIds];
      for (const fid of folderIds) {
        await api.removeFavoriteArticle(targetId, fid);
      }
      await refreshFavorites();
      showToast('已取消收藏并清理本地文件');
    } finally {
      cancellingFavRef.current = false;
    }
  };

  const handleBatchRemoveFavorites = async (items: Array<{ articleId: string; folderId: string }>) => {
    for (const it of items) {
      await api.removeFavoriteArticle(it.articleId, it.folderId);
    }
    await refreshFavorites();
    showToast(items.length === 1 ? '已移除该篇收藏并清理本地文件' : `已批量移除 ${items.length} 篇收藏`);
  };

  const handleBatchMoveFavorites = async (
    items: Array<{ articleId: string; folderId: string }>,
    toFolderId: string
  ) => {
    for (const it of items) {
      await api.moveFavoriteArticle(it.articleId, it.folderId, toFolderId);
    }
    await refreshFavorites();
    showToast(items.length === 1 ? '已移动至目标收藏分组' : `已移动 ${items.length} 篇至目标收藏分组`);
  };

  const handleAddCustomRssSource = async (payload: { url: string; name?: string }) => {
    const res = await api.addCustomRssSource(payload);
    await refreshSources(false);
    setAdHocSource(res.item);
    setActiveSearchKeyword('');
    setActiveTab('feed');
    setMobileReaderOpen(false);
    lastFetchedScopeRef.current = '';
    showToast(`已添加「${res.item.name}」（获取 ${res.fetchedCount} 篇资讯）`);
  };

  const handleConfirmDeleteCustomRss = async () => {
    if (!deleteRssTarget) return;
    const target = deleteRssTarget;
    setDeleteRssTarget(null);
    await api.deleteCustomRssSource(target.id);
    await refreshSources(false);
    if (adHocSource?.id === target.id) {
      setAdHocSource(null);
      lastFetchedScopeRef.current = '';
    }
    showToast(`已删除自定义源「${target.name}」`);
  };

  const handleImportBackup = async (data: unknown, mode: 'merge' | 'replace') => {
    const res = await api.importBackup(data, mode);
    await Promise.all([
      refreshGroups(),
      refreshSources(),
      refreshFavorites(),
      refreshHistory(),
    ]);
    showToast(
      `备份导入完成：分组 ${res.summary.customGroups}，收藏夹 ${res.summary.favoriteFolders}，收藏文章 ${res.summary.favoriteArticles}`
    );
  };

  const cycleFontScale = () => {
    const idx = FONT_CYCLE.indexOf(fontScale);
    setFontScale(FONT_CYCLE[(idx + 1) % FONT_CYCLE.length]);
  };

  const isWideMiddle = activeTab === 'settings' || activeTab === 'custom-groups';
  const effectiveBaseTab: ActiveTab =
    activeTab === 'custom-groups'
      ? groupEditor.returnTab === 'custom-groups'
        ? 'feed'
        : groupEditor.returnTab
      : activeTab;
  const showFeedPane = effectiveBaseTab === 'feed';
  const showHistoryPane = effectiveBaseTab === 'history';
  const showFavoritesPane = effectiveBaseTab === 'favorites';
  const showSettingsPane = effectiveBaseTab === 'settings';

  useEdgeSafeDrawerSwipe({
    enabled:
      !mobileReaderOpen &&
      activeTab !== 'custom-groups' &&
      !favoriteModalOpen &&
      !cacheModalGroup &&
      !addRssModalOpen &&
      !historySyncModalOpen &&
      !deleteRssTarget,
    drawerOpen,
    onOpen: () => setDrawerOpen(true),
    onClose: () => setDrawerOpen(false),
  });

  // Native iOS-style left-edge interactive swipe-back for article reader and group editor
  const noBlockingModal =
    !favoriteModalOpen && !cacheModalGroup && !addRssModalOpen && !historySyncModalOpen && !deleteRssTarget;

  useMobileSwipeBack({
    enabled: mobileReaderOpen && !isWideMiddle && !drawerOpen && noBlockingModal,
    paneSelector: '.reader-pane',
    underlaySelector: '.list-pane:not(.custom-groups-page)',
    onBack: () => setMobileReaderOpen(false),
  });

  useMobileSwipeBack({
    enabled: activeTab === 'custom-groups' && !drawerOpen && noBlockingModal,
    paneSelector: '.custom-groups-page',
    underlaySelector: '.list-pane:not(.custom-groups-page)',
    onBack: closeGroupEditor,
  });

  // Single tap on active "新闻" button -> smooth scroll to top; double tap (<= 320ms) -> scroll to top & refresh
  const handleNewsTabClick = useCallback(() => {
    if (activeTab !== 'feed' || mobileReaderOpen) {
      lastNewsTapAtRef.current = 0;
      setActiveTab('feed');
      setMobileReaderOpen(false);
      return;
    }
    const now = Date.now();
    if (now - lastNewsTapAtRef.current <= 320) {
      lastNewsTapAtRef.current = 0;
      setFeedScrollTopTick((n) => n + 1);
      if (!feedLoading) {
        void loadFeed(false);
      }
    } else {
      lastNewsTapAtRef.current = now;
      setFeedScrollTopTick((n) => n + 1);
    }
  }, [activeTab, mobileReaderOpen, feedLoading, loadFeed]);

  return (
    <>
      <div
        className={`app-shell ${isWideMiddle ? 'wide-middle' : ''} ${
          sidebarCollapsed ? 'sidebar-collapsed' : ''
        } ${mobileReaderOpen && !isWideMiddle ? 'reader-open' : ''} ${
          activeTab === 'custom-groups' ? 'subpage-open' : ''
        }`}
      >
        <Sidebar
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          onCollapseDesktop={() => setSidebarCollapsed(true)}
          activeTab={activeTab}
          onSelectTab={(tab) => {
            setActiveTab(tab);
            setMobileReaderOpen(false);
          }}
          onNewsTabClick={handleNewsTabClick}
          groups={groups}
          sources={sources}
          selectedGroupId={selectedGroupId}
          adHocSourceId={adHocSource?.id || null}
          onSelectGroup={(id) => {
            setSelectedGroupId(id);
            setAdHocSource(null);
            setActiveSearchKeyword('');
            setMobileReaderOpen(false);
          }}
          onSelectSource={(src) => {
            setAdHocSource(src);
            setActiveSearchKeyword('');
            setActiveTab('feed');
            setMobileReaderOpen(false);
          }}
          onOpenAddRssSource={() => setAddRssModalOpen(true)}
          onDeleteCustomSource={(src) => setDeleteRssTarget(src)}
          onCreateGroup={() => openGroupEditor(null, activeTab, drawerOpen)}
          onEditGroup={(g) => openGroupEditor(g, activeTab, drawerOpen)}
          onOpenSettings={() => {
            setActiveTab('settings');
            setMobileReaderOpen(false);
          }}
          favoriteCount={totalFavoriteCount}
          historyItems={historyItems}
          historyFilter={historyFilter}
          onSelectHistoryFilter={(f) => {
            setHistoryFilter(f);
            setMobileReaderOpen(false);
          }}
          metadataLoading={metadataLoading}
          metadataError={metadataError}
          onRetryMetadata={() => void ensureMetadataLoaded({ force: true, silent: false })}
        />

        {showFeedPane && (
          <FeedList
            group={selectedGroup}
            adHocSource={adHocSource}
            items={feedItems}
            loading={feedLoading}
            loadingMore={feedLoadingMore}
            hasMore={Boolean(feedCursor) && !offlineFallback}
            autoPrefetchPaused={autoPrefetchPaused}
            offlineFallback={offlineFallback}
            selectedArticleId={selectedArticleId}
            readIds={readIds}
            favoriteMap={favoriteMap}
            offlineCacheIds={offlineCacheIds}
            activeJob={activeFeedJob}
            initialScrollTop={scrollTopRef.current}
            scrollTopTrigger={feedScrollTopTick}
            onScrollTopChange={(top) => {
              scrollTopRef.current = top;
            }}
            onOpenDrawer={handleOpenSidebar}
            onRefresh={() => {
              void loadFeed(false);
              if (groups.length === 0 || sources.length === 0) {
                void ensureMetadataLoaded({ force: true, silent: true });
              }
            }}
            onLoadMore={(manual) => void loadFeed(true, { manual })}
            onSelectArticle={(it) => void openArticle(it)}
            onOpenCacheModal={(g) => setCacheModalGroup(g)}
            onCancelJob={(jid) => void handleCancelJob(jid)}
            onGlobalKeywordSearch={(kw) => setActiveSearchKeyword(kw)}
            activeSearchKeyword={activeSearchKeyword}
            onClearSearchKeyword={() => setActiveSearchKeyword('')}
          />
        )}

        {showHistoryPane && (
          <HistoryView
            items={historyItems}
            groups={groups}
            filter={historyFilter}
            onChangeFilter={setHistoryFilter}
            selectedArticleId={selectedArticleId}
            onSelectItem={(it) => void openHistoryArticle(it, false)}
            onDeleteItem={handleDeleteHistoryItem}
            onClearAll={handleClearAllHistory}
            onOpenSyncModal={() => setHistorySyncModalOpen(true)}
            onOpenDrawer={handleOpenSidebar}
            scrollTopTrigger={historyScrollTopTick}
          />
        )}

        {showFavoritesPane && (
          <FavoritesView
            folders={favoriteFolders}
            selectedFolderId={selectedFavFolderId}
            onSelectFolder={setSelectedFavFolderId}
            articles={favoriteArticles}
            selectedArticleId={selectedArticleId}
            onSelectArticle={(fav) =>
              void openArticle(
                {
                  id: fav.articleId,
                  title: fav.title,
                  sourceId: fav.sourceId,
                  source: fav.source,
                  date: fav.date,
                  url: fav.url,
                  img: fav.localCover || fav.img,
                },
                { preferOffline: true, groupId: fav.folderId, fallbackHtml: fav.contentHtml }
              )
            }
            onCreateFolder={async (name, color) => {
              await api.createFavoriteFolder(name, color);
              await refreshFavorites();
              showToast(`已创建收藏分组「${name}」`);
            }}
            onDeleteFolder={async (folder) => {
              await api.deleteFavoriteFolder(folder.id);
              setSelectedFavFolderId('all');
              await refreshFavorites('all');
              showToast(`已删除收藏分组「${folder.name}」`);
            }}
            onBatchMoveArticles={handleBatchMoveFavorites}
            onBatchRemoveArticles={handleBatchRemoveFavorites}
            onOpenDrawer={handleOpenSidebar}
            registerExitSelection={(fn) => {
              exitSelectionRef.current = fn;
            }}
          />
        )}

        {activeTab === 'custom-groups' && (
          <CustomGroupsView
            editing={groupEditor.editing}
            sources={sources}
            sourcesLoading={metadataLoading}
            sourcesError={metadataError}
            onRetrySources={() => void ensureMetadataLoaded({ force: true, silent: false })}
            onBack={closeGroupEditor}
            onSaveGroup={handleSaveGroup}
            onDeleteCustomGroup={handleDeleteCustomGroup}
            onResetOfficialGroup={handleResetOfficialGroup}
          />
        )}

        {showSettingsPane && (
          <SettingsView
            theme={theme}
            onChangeTheme={setTheme}
            fontScale={fontScale}
            onChangeFontScale={setFontScale}
            coldImageMode={coldImageMode}
            onChangeColdImageMode={setColdImageMode}
            offlineCacheGroups={offlineCacheGroups}
            onDeleteOfflineCacheGroup={async (gid, gname) => {
              await api.deleteOfflineGroup(gid);
              await refreshOfflineCache();
              showToast(`已清理「${gname}」离线缓存`);
            }}
            onClearAllOfflineCache={async () => {
              await api.clearAllOfflineCache();
              await refreshOfflineCache();
              showToast('已清空全部离线缓存');
            }}
            onImportBackup={handleImportBackup}
            onClearHistory={handleClearAllHistory}
            onOpenDrawer={handleOpenSidebar}
          />
        )}

        {!isWideMiddle && (
          <ArticleReader
            article={articleDetail}
            loading={articleLoading}
            error={articleError}
            mobileOpen={mobileReaderOpen}
            fontScale={fontScale}
            onCycleFontScale={cycleFontScale}
            isFavorited={currentArticleFavFolderIds.length > 0}
            favoriteFolderNames={currentArticleFavFolderNames}
            isCachedOffline={Boolean(articleDetail && offlineCacheIds.has(articleDetail.id))}
            onOpenFavoriteModal={() => setFavoriteModalOpen(true)}
            onCancelFavorite={() => void handleCancelCurrentFavorite()}
            onShareArticle={() => void handleShareArticle()}
            onBackMobile={() => setMobileReaderOpen(false)}
            fallbackNotice={articleFallbackNotice}
            onRetryOnline={
              retryHistoryItemRef.current
                ? () => {
                    if (retryHistoryItemRef.current) {
                      void openHistoryArticle(retryHistoryItemRef.current, true);
                    }
                  }
                : undefined
            }
          />
        )}
      </div>

      {/* Mobile Bottom Navigation (4 Tabs: 新闻 / 历史 / 收藏 / 设置) */}
      <nav className="mobile-bottom-nav" aria-label="移动端底部导航">
          <button
            type="button"
            className={`mobile-nav-btn ${activeTab === 'feed' ? 'active' : ''}`}
            onClick={handleNewsTabClick}
          >
            <Newspaper size={getNativePlatform() === 'ios' ? 18 : 19} />
            <span>新闻</span>
          </button>
          <button
            type="button"
            className={`mobile-nav-btn ${activeTab === 'history' ? 'active' : ''}`}
            onClick={() => {
              if (activeTab === 'history' && !mobileReaderOpen) {
                setHistoryScrollTopTick((n) => n + 1);
              } else {
                setActiveTab('history');
                setMobileReaderOpen(false);
              }
            }}
          >
            <Clock size={getNativePlatform() === 'ios' ? 18 : 19} />
            <span>历史</span>
          </button>
          <button
            type="button"
            className={`mobile-nav-btn ${activeTab === 'favorites' ? 'active' : ''}`}
            onClick={() => {
              setActiveTab('favorites');
              setMobileReaderOpen(false);
            }}
          >
            <Bookmark size={getNativePlatform() === 'ios' ? 18 : 19} />
            <span>收藏</span>
          </button>
          <button
            type="button"
            className={`mobile-nav-btn ${activeTab === 'settings' ? 'active' : ''}`}
            onClick={() => {
              setActiveTab('settings');
              setMobileReaderOpen(false);
            }}
          >
            <Settings size={getNativePlatform() === 'ios' ? 18 : 19} />
            <span>设置</span>
          </button>
        </nav>

      {/* Modals */}
      {historySyncModalOpen && (
        <HistorySyncModal
          onClose={() => setHistorySyncModalOpen(false)}
          onHistoryChanged={refreshHistory}
          onToast={showToast}
        />
      )}
      {favoriteModalOpen && articleDetail && (
        <FavoriteModal
          article={articleDetail}
          currentGroupName={adHocSource?.name || selectedGroup?.name || ''}
          folders={favoriteFolders}
          currentFolderIds={currentArticleFavFolderIds}
          onClose={() => setFavoriteModalOpen(false)}
          onSaveToFolder={handleSaveFavoriteToFolder}
          onRemoveFromFolder={(fid) => handleRemoveFavoriteFromFolder(articleDetail.id, fid)}
        />
      )}

      {cacheModalGroup && (
        <DownloadModal
          group={cacheModalGroup}
          onClose={() => setCacheModalGroup(null)}
          onStart={handleStartBatchOfflineCache}
        />
      )}

      {addRssModalOpen && (
        <AddRssSourceModal
          onClose={() => setAddRssModalOpen(false)}
          onAdd={handleAddCustomRssSource}
        />
      )}

      {deleteRssTarget && (
        <ConfirmModal
          title="删除自定义 RSS 源"
          message={`确定删除「${deleteRssTarget.name}」吗？已收藏的文章会保留在收藏夹中不受影响。`}
          confirmText="确认删除"
          danger
          onCancel={() => setDeleteRssTarget(null)}
          onConfirm={() => void handleConfirmDeleteCustomRss()}
        />
      )}

      {/* Toasts */}
      <div className="toast-container" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            {t.text}
          </div>
        ))}
      </div>
    </>
  );
}
