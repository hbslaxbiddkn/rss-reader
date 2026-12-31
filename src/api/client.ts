import { Capacitor } from '@capacitor/core';
import type {
  ArticleDetail,
  ColdStagingStats,
  ColdWeekSummary,
  DownloadFolder,
  DownloadJob,
  FavoriteArticle,
  FavoriteFolder,
  FeedItem,
  LanSyncStatus,
  MediaSource,
  NewsGroup,
  OfflineArticleSummary,
  OfflineGroupSummary,
  ReadHistoryContent,
  ReadHistoryItem,
  SavedDownloadArticleSummary,
} from '../types';
import { nativeDriver } from './nativeDriver';

export const getNativePlatform = (): 'ios' | 'android' | 'web' => {
  try {
    const platform = Capacitor.getPlatform();
    if (platform === 'ios' || platform === 'android') return platform;
    return 'web';
  } catch {
    return 'web';
  }
};

export const isNativeApp = (): boolean => {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
};

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `请求失败 (HTTP ${res.status})`);
  }
  return data as T;
}

function triggerBrowserDownload(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const webApi = {
  getNetworkInfo: () =>
    apiJson<{ ok: true; port: number; urls: string[]; dataDir: string }>('/api/system/network'),

  getSources: (refresh = false) =>
    apiJson<{ ok: true; items: MediaSource[]; stale: boolean }>(`/api/sources${refresh ? '?refresh=1' : ''}`),

  addCustomRssSource: (payload: { url: string; name?: string }) =>
    apiJson<{ ok: true; item: MediaSource; fetchedCount: number }>('/api/sources/custom', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteCustomRssSource: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/sources/custom/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getGroups: (refresh = false) =>
    apiJson<{ ok: true; items: NewsGroup[]; stale: boolean }>(`/api/groups${refresh ? '?refresh=1' : ''}`),

  createCustomGroup: (payload: { name: string; mediaIds: string[]; keywords: string[] }) =>
    apiJson<{ ok: true; item: NewsGroup }>('/api/groups/custom', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateCustomGroup: (id: string, payload: { name: string; mediaIds: string[]; keywords: string[] }) =>
    apiJson<{ ok: true; item: NewsGroup }>(`/api/groups/custom/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deleteCustomGroup: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/groups/custom/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  updateOfficialGroup: (id: string, payload: { name: string; mediaIds: string[]; keywords: string[] }) =>
    apiJson<{ ok: true; item: NewsGroup }>(`/api/groups/official/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  resetOfficialGroupOverride: (id: string) =>
    apiJson<{ ok: true; item: NewsGroup | null }>(
      `/api/groups/official/${encodeURIComponent(id)}/override`,
      { method: 'DELETE' }
    ),

  setGroupPinned: (groupId: string, pinned: boolean) =>
    apiJson<{ ok: true; groupId: string; pinned: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}/pin`,
      {
        method: 'POST',
        body: JSON.stringify({ pinned }),
      }
    ),

  getFeed: (params: {
    groupId?: string;
    limit?: number;
    cursor?: string;
    media?: string;
    keyword?: string;
    search?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params.groupId) qs.set('groupId', params.groupId);
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.media) qs.set('media', params.media);
    if (params.keyword) qs.set('keyword', params.keyword);
    if (params.search) qs.set('search', params.search);
    return apiJson<{
      ok: true;
      items: FeedItem[];
      nextCursor: string | null;
      groupName: string;
      offlineFallback: boolean;
    }>(`/api/feed?${qs.toString()}`);
  },

  getArticle: (articleId: string, opts?: { offline?: boolean; groupId?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.offline) qs.set('offline', '1');
    if (opts?.groupId) qs.set('groupId', opts.groupId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiJson<{ ok: true; item: ArticleDetail }>(`/api/articles/${encodeURIComponent(articleId)}${suffix}`);
  },

  getReadHistory: (opts?: {
    full?: boolean;
    q?: string;
    fulltext?: boolean;
    sourceId?: string;
    weekKey?: string;
    monthKey?: string;
  }) => {
    const qs = new URLSearchParams();
    if (opts?.full) qs.set('full', '1');
    if (opts?.q) qs.set('q', opts.q);
    if (opts?.fulltext) qs.set('fulltext', '1');
    if (opts?.sourceId) qs.set('sourceId', opts.sourceId);
    if (opts?.weekKey) qs.set('weekKey', opts.weekKey);
    if (opts?.monthKey) qs.set('monthKey', opts.monthKey);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiJson<{ ok: true; ids: string[]; items?: ReadHistoryItem[] }>(`/api/read-history${suffix}`);
  },
  markRead: (payload: {
    articleId: string;
    title: string;
    source: string;
    sourceId?: string;
    url?: string;
    publishedAt?: string;
  }) => apiJson<{ ok: true }>('/api/read-history', { method: 'POST', body: JSON.stringify(payload) }),
  saveHistorySnapshot: (payload: {
    articleId: string;
    title: string;
    sourceId?: string;
    source: string;
    url?: string;
    publishedAt?: string;
    contentText?: string;
    imageUrls?: string[];
    charCount?: number;
    rawHtml?: string;
    saveColdImages?: boolean;
  }) => apiJson<{ ok: true }>('/api/read-history/snapshot', { method: 'POST', body: JSON.stringify(payload) }),
  getHistoryContent: (articleId: string) =>
    apiJson<{
      ok: true;
      item: ReadHistoryItem | null;
      content: ReadHistoryContent | null;
      coldHtml: string | null;
    }>(`/api/read-history/${encodeURIComponent(articleId)}/content`),
  deleteReadHistoryItem: (articleId: string) =>
    apiJson<{ ok: boolean }>(`/api/read-history/${encodeURIComponent(articleId)}`, { method: 'DELETE' }),
  clearReadHistory: () => apiJson<{ ok: true }>('/api/read-history', { method: 'DELETE' }),
  importHistoryJsonl: (text: string, mode: 'merge' | 'replace' = 'merge') =>
    apiJson<{ ok: true; mergedCount: number; contentCount: number; mode: string }>('/api/read-history/import/jsonl', {
      method: 'POST',
      body: JSON.stringify({ text, mode }),
    }),
  importColdBundleFile: async (file: File, mode: 'merge' | 'replace' = 'merge') => {
    const buf = await file.arrayBuffer();
    const res = await fetch(`/api/read-history/import/cold-bundle?mode=${encodeURIComponent(mode)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.error || `导入失败 (HTTP ${res.status})`);
    }
    return data as { ok: true; mergedCount: number; contentCount: number; importedImages: number; mode: string };
  },
  getColdStagingStats: () => apiJson<{ ok: true; stats: ColdStagingStats }>('/api/read-history/cold/stats'),
  listColdWeeks: () =>
    apiJson<{ ok: true; items: ColdWeekSummary[]; archiveDir?: string }>('/api/read-history/cold/weeks'),
  backfillWeekImages: (weekKey: string) =>
    apiJson<{ ok: true; weekKey: string; processedArticles: number; downloadedImages: number; failedImages: number }>(
      `/api/read-history/cold/weeks/${encodeURIComponent(weekKey)}/backfill`,
      { method: 'POST' }
    ),
  archiveColdWeek: (weekKey: string, opts?: { excludeArticleIds?: string[]; cleanStagingAfter?: boolean }) =>
    apiJson<{
      ok: true;
      filename: string;
      archivePath: string;
      articleCount: number;
      imageCount: number;
      archiveBytes: number;
      cleaned?: { freedBytes: number; clearedArticles: number };
    }>(`/api/read-history/cold/weeks/${encodeURIComponent(weekKey)}/archive`, {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    }),
  cleanWeekColdStaging: (weekKey: string) =>
    apiJson<{ ok: true; weekKey: string; freedBytes: number; clearedArticles: number }>(
      `/api/read-history/cold/weeks/${encodeURIComponent(weekKey)}/staging`,
      { method: 'DELETE' }
    ),
  openColdArchiveDir: () => apiJson<{ ok: true; path: string }>('/api/read-history/cold/open-dir', { method: 'POST' }),
  getLanSyncStatus: () => apiJson<{ ok: true; status: LanSyncStatus }>('/api/read-history/lan-sync/status'),
  startLanSync: (port?: number) =>
    apiJson<{ ok: true; status: LanSyncStatus }>('/api/read-history/lan-sync/start', {
      method: 'POST',
      body: JSON.stringify({ port: port || 13457 }),
    }),
  stopLanSync: () =>
    apiJson<{ ok: true; status: LanSyncStatus }>('/api/read-history/lan-sync/stop', { method: 'POST' }),

  getFavoriteFolders: () => apiJson<{ ok: true; items: FavoriteFolder[] }>('/api/favorites/folders'),
  createFavoriteFolder: (name: string, color?: string) =>
    apiJson<{ ok: true; item: FavoriteFolder }>('/api/favorites/folders', {
      method: 'POST',
      body: JSON.stringify({ name, color }),
    }),
  updateFavoriteFolder: (id: string, name: string, color?: string) =>
    apiJson<{ ok: true; item: FavoriteFolder }>(`/api/favorites/folders/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ name, color }),
    }),
  deleteFavoriteFolder: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/favorites/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getFavoriteMembership: () => apiJson<{ ok: true; map: Record<string, string[]> }>('/api/favorites/membership'),
  getFavoriteArticles: (folderId?: string, q?: string) => {
    const qs = new URLSearchParams();
    if (folderId) qs.set('folderId', folderId);
    if (q) qs.set('q', q);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiJson<{ ok: true; items: FavoriteArticle[] }>(`/api/favorites/articles${suffix}`);
  },
  saveFavoriteArticle: (payload: {
    folderId?: string;
    folderName?: string;
    articleId: string;
    title: string;
    sourceId?: string;
    source?: string;
    img?: string;
    date?: string;
    url?: string;
    contentHtml?: string | null;
    note?: string;
    includeImages?: boolean;
    backgroundImages?: boolean;
  }) =>
    apiJson<{ ok: true; item: FavoriteArticle }>('/api/favorites/articles', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  moveFavoriteArticle: (articleId: string, fromFolderId: string, toFolderId: string) =>
    apiJson<{ ok: boolean }>('/api/favorites/articles/move', {
      method: 'POST',
      body: JSON.stringify({ articleId, fromFolderId, toFolderId }),
    }),
  removeFavoriteArticle: (articleId: string, folderId?: string) => {
    const qs = folderId ? `?folderId=${encodeURIComponent(folderId)}` : '';
    return apiJson<{ ok: boolean }>(`/api/favorites/articles/${encodeURIComponent(articleId)}${qs}`, {
      method: 'DELETE',
    });
  },

  getOfflineGroups: () =>
    apiJson<{ ok: true; items: OfflineGroupSummary[]; offlineArticleIds: string[] }>('/api/downloads/groups'),
  getOfflineGroupArticles: (groupId: string, q?: string) => {
    const qs = q ? `?q=${encodeURIComponent(q)}` : '';
    return apiJson<{ ok: true; items: OfflineArticleSummary[] }>(
      `/api/downloads/groups/${encodeURIComponent(groupId)}/articles${qs}`
    );
  },
  deleteOfflineGroup: (groupId: string) =>
    apiJson<{ ok: true; deleted: number }>(`/api/downloads/groups/${encodeURIComponent(groupId)}`, {
      method: 'DELETE',
    }),
  clearAllOfflineCache: () =>
    apiJson<{ ok: true; deleted: number }>('/api/downloads/groups', { method: 'DELETE' }),
  deleteOfflineArticle: (groupId: string, articleId: string) =>
    apiJson<{ ok: boolean }>(
      `/api/downloads/groups/${encodeURIComponent(groupId)}/articles/${encodeURIComponent(articleId)}`,
      { method: 'DELETE' }
    ),

  // Saved Download Folders & Articles
  getDownloadFolders: () => apiJson<{ ok: true; items: DownloadFolder[] }>('/api/saved-downloads/folders'),
  createDownloadFolder: (name: string, color?: string) =>
    apiJson<{ ok: true; item: DownloadFolder }>('/api/saved-downloads/folders', {
      method: 'POST',
      body: JSON.stringify({ name, color }),
    }),
  updateDownloadFolder: (id: string, name: string, color?: string) =>
    apiJson<{ ok: true; item: DownloadFolder }>(`/api/saved-downloads/folders/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ name, color }),
    }),
  deleteDownloadFolder: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/saved-downloads/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getSavedDownloadMembership: () =>
    apiJson<{ ok: true; map: Record<string, string[]> }>('/api/saved-downloads/membership'),
  getSavedDownloadArticles: (folderId?: string, q?: string) => {
    const qs = new URLSearchParams();
    if (folderId) qs.set('folderId', folderId);
    if (q) qs.set('q', q);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiJson<{ ok: true; items: SavedDownloadArticleSummary[] }>(`/api/saved-downloads/articles${suffix}`);
  },
  saveArticleToDownloadFolder: (payload: {
    folderId?: string;
    folderName?: string;
    articleId: string;
    item?: Partial<FeedItem>;
    includeImages?: boolean;
  }) =>
    apiJson<{ ok: true; item: SavedDownloadArticleSummary }>('/api/saved-downloads/articles', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  moveSavedDownloadArticle: (articleId: string, fromFolderId: string, toFolderId: string) =>
    apiJson<{ ok: boolean }>('/api/saved-downloads/articles/move', {
      method: 'POST',
      body: JSON.stringify({ articleId, fromFolderId, toFolderId }),
    }),
  removeSavedDownloadArticle: (articleId: string, folderId?: string) => {
    const qs = folderId ? `?folderId=${encodeURIComponent(folderId)}` : '';
    return apiJson<{ ok: boolean }>(`/api/saved-downloads/articles/${encodeURIComponent(articleId)}${qs}`, {
      method: 'DELETE',
    });
  },
  startGroupDownload: (payload: {
    groupId: string;
    count: number;
    includeImages: boolean;
    forceRefresh?: boolean;
  }) =>
    apiJson<{ ok: true; job: DownloadJob }>('/api/downloads/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  downloadSingleArticle: (payload: {
    groupId: string;
    groupName: string;
    articleId: string;
    item?: Partial<FeedItem>;
    includeImages?: boolean;
  }) =>
    apiJson<{ ok: true; result: { articleId: string; assetCount: number; totalBytes: number } }>(
      '/api/downloads/article',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  getDownloadJobs: () => apiJson<{ ok: true; items: DownloadJob[] }>('/api/downloads/jobs'),
  cancelDownloadJob: (jobId: string) =>
    apiJson<{ ok: boolean }>(`/api/downloads/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),

  importBackup: (data: unknown, mode: 'merge' | 'replace') =>
    apiJson<{
      ok: true;
      summary: {
        customGroups: number;
        pinnedGroups: number;
        favoriteFolders: number;
        favoriteArticles: number;
        readHistory: number;
      };
      mode: string;
    }>('/api/backup/import', {
      method: 'POST',
      body: JSON.stringify({ data, mode }),
    }),
};

export const api = {
  getNetworkInfo: () => (isNativeApp() ? nativeDriver.getNetworkInfo() : webApi.getNetworkInfo()),
  getSources: (refresh = false) => (isNativeApp() ? nativeDriver.getSources(refresh) : webApi.getSources(refresh)),
  addCustomRssSource: (payload: { url: string; name?: string }) =>
    isNativeApp() ? nativeDriver.addCustomRssSource(payload) : webApi.addCustomRssSource(payload),
  deleteCustomRssSource: (id: string) =>
    isNativeApp() ? nativeDriver.deleteCustomRssSource(id) : webApi.deleteCustomRssSource(id),
  getGroups: (refresh = false) => (isNativeApp() ? nativeDriver.getGroups(refresh) : webApi.getGroups(refresh)),
  createCustomGroup: (payload: { name: string; mediaIds: string[]; keywords: string[] }) =>
    isNativeApp() ? nativeDriver.createCustomGroup(payload) : webApi.createCustomGroup(payload),
  updateCustomGroup: (id: string, payload: { name: string; mediaIds: string[]; keywords: string[] }) =>
    isNativeApp() ? nativeDriver.updateCustomGroup(id, payload) : webApi.updateCustomGroup(id, payload),
  deleteCustomGroup: (id: string) =>
    isNativeApp() ? nativeDriver.deleteCustomGroup(id) : webApi.deleteCustomGroup(id),
  updateOfficialGroup: (id: string, payload: { name: string; mediaIds: string[]; keywords: string[] }) =>
    isNativeApp() ? nativeDriver.updateOfficialGroup(id, payload) : webApi.updateOfficialGroup(id, payload),
  resetOfficialGroupOverride: (id: string) =>
    isNativeApp() ? nativeDriver.resetOfficialGroupOverride(id) : webApi.resetOfficialGroupOverride(id),
  setGroupPinned: (groupId: string, pinned: boolean) =>
    isNativeApp() ? nativeDriver.setGroupPinned(groupId, pinned) : webApi.setGroupPinned(groupId, pinned),
  getFeed: (params: { groupId?: string; limit?: number; cursor?: string; media?: string; keyword?: string; search?: string }) =>
    isNativeApp() ? nativeDriver.getFeed(params) : webApi.getFeed(params),
  getArticle: (articleId: string, opts?: { offline?: boolean; groupId?: string }) =>
    isNativeApp() ? nativeDriver.getArticle(articleId, opts) : webApi.getArticle(articleId, opts),

  getReadHistory: (opts?: {
    full?: boolean;
    q?: string;
    fulltext?: boolean;
    sourceId?: string;
    weekKey?: string;
    monthKey?: string;
  }) => (isNativeApp() ? nativeDriver.getReadHistory(opts) : webApi.getReadHistory(opts)),
  markRead: (payload: {
    articleId: string;
    title: string;
    source: string;
    sourceId?: string;
    url?: string;
    publishedAt?: string;
  }) => (isNativeApp() ? nativeDriver.markRead(payload) : webApi.markRead(payload)),
  saveHistorySnapshot: (payload: {
    articleId: string;
    title: string;
    sourceId?: string;
    source: string;
    url?: string;
    publishedAt?: string;
    contentText?: string;
    imageUrls?: string[];
    charCount?: number;
    rawHtml?: string;
    saveColdImages?: boolean;
  }) => (isNativeApp() ? nativeDriver.saveHistorySnapshot(payload) : webApi.saveHistorySnapshot(payload)),
  getHistoryContent: (articleId: string) =>
    isNativeApp() ? nativeDriver.getHistoryContent(articleId) : webApi.getHistoryContent(articleId),
  deleteReadHistoryItem: (articleId: string) =>
    isNativeApp() ? nativeDriver.deleteReadHistoryItem(articleId) : webApi.deleteReadHistoryItem(articleId),
  clearReadHistory: () => (isNativeApp() ? nativeDriver.clearReadHistory() : webApi.clearReadHistory()),
  exportHistoryJsonl: async (opts?: { weekKey?: string; monthKey?: string; year?: string }): Promise<string | void> => {
    if (isNativeApp()) {
      return nativeDriver.exportHistoryJsonlFile(opts);
    }
    const qs = new URLSearchParams();
    if (opts?.weekKey) qs.set('weekKey', opts.weekKey);
    if (opts?.monthKey) qs.set('monthKey', opts.monthKey);
    if (opts?.year) qs.set('year', opts.year);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    triggerBrowserDownload(`/api/read-history/export/jsonl${suffix}`);
  },
  importHistoryJsonl: (text: string, mode: 'merge' | 'replace' = 'merge') =>
    isNativeApp() ? nativeDriver.importHistoryJsonl(text, mode) : webApi.importHistoryJsonl(text, mode),
  exportColdBundle: async (weekKey?: string): Promise<string | void> => {
    if (isNativeApp()) {
      return nativeDriver.exportColdBundleFile(weekKey);
    }
    const qs = weekKey ? `?weekKey=${encodeURIComponent(weekKey)}` : '';
    triggerBrowserDownload(`/api/read-history/export/cold-bundle${qs}`);
  },
  importColdBundleFile: (file: File, mode: 'merge' | 'replace' = 'merge') =>
    isNativeApp() ? nativeDriver.importColdBundleFile(file, mode) : webApi.importColdBundleFile(file, mode),
  getColdStagingStats: () =>
    isNativeApp() ? nativeDriver.getColdStagingStats() : webApi.getColdStagingStats(),
  clearColdStaging: (articleIds?: string[]) =>
    isNativeApp()
      ? nativeDriver.clearColdStaging(articleIds)
      : Promise.resolve({ ok: true as const, freedBytes: 0, clearedArticles: 0 }),
  listColdWeeks: () => (isNativeApp() ? nativeDriver.listColdWeeks() : webApi.listColdWeeks()),
  backfillWeekImages: (weekKey: string) => webApi.backfillWeekImages(weekKey),
  archiveColdWeek: (weekKey: string, opts?: { excludeArticleIds?: string[]; cleanStagingAfter?: boolean }) =>
    webApi.archiveColdWeek(weekKey, opts),
  downloadColdWeekArchive: (weekKey: string) => {
    triggerBrowserDownload(`/api/read-history/cold/weeks/${encodeURIComponent(weekKey)}/download`);
  },
  cleanWeekColdStaging: (weekKey: string) => webApi.cleanWeekColdStaging(weekKey),
  openColdArchiveDir: () => webApi.openColdArchiveDir(),
  getLanSyncStatus: () => webApi.getLanSyncStatus(),
  startLanSync: (port?: number) => webApi.startLanSync(port),
  stopLanSync: () => webApi.stopLanSync(),
  syncToLanPc: (opts: { baseUrl: string; pin: string; onProgress?: (msg: string, pct: number) => void }) =>
    nativeDriver.syncToLanPc(opts),

  getFavoriteFolders: () => (isNativeApp() ? nativeDriver.getFavoriteFolders() : webApi.getFavoriteFolders()),
  createFavoriteFolder: (name: string, color?: string) =>
    isNativeApp() ? nativeDriver.createFavoriteFolder(name, color) : webApi.createFavoriteFolder(name, color),
  updateFavoriteFolder: (id: string, name: string, color?: string) =>
    isNativeApp() ? nativeDriver.updateFavoriteFolder(id, name, color) : webApi.updateFavoriteFolder(id, name, color),
  deleteFavoriteFolder: (id: string) =>
    isNativeApp() ? nativeDriver.deleteFavoriteFolder(id) : webApi.deleteFavoriteFolder(id),
  getFavoriteMembership: () =>
    isNativeApp() ? nativeDriver.getFavoriteMembership() : webApi.getFavoriteMembership(),
  getFavoriteArticles: (folderId?: string, q?: string) =>
    isNativeApp() ? nativeDriver.getFavoriteArticles(folderId, q) : webApi.getFavoriteArticles(folderId, q),
  saveFavoriteArticle: (payload: Parameters<typeof webApi.saveFavoriteArticle>[0]) =>
    isNativeApp() ? nativeDriver.saveFavoriteArticle(payload) : webApi.saveFavoriteArticle(payload),
  moveFavoriteArticle: (articleId: string, fromFolderId: string, toFolderId: string) =>
    isNativeApp()
      ? nativeDriver.moveFavoriteArticle(articleId, fromFolderId, toFolderId)
      : webApi.moveFavoriteArticle(articleId, fromFolderId, toFolderId),
  removeFavoriteArticle: (articleId: string, folderId?: string) =>
    isNativeApp() ? nativeDriver.removeFavoriteArticle(articleId, folderId) : webApi.removeFavoriteArticle(articleId, folderId),

  getOfflineGroups: () => (isNativeApp() ? nativeDriver.getOfflineGroups() : webApi.getOfflineGroups()),
  getOfflineGroupArticles: (groupId: string, q?: string) =>
    isNativeApp() ? nativeDriver.getOfflineGroupArticles(groupId, q) : webApi.getOfflineGroupArticles(groupId, q),
  deleteOfflineGroup: (groupId: string) =>
    isNativeApp() ? nativeDriver.deleteOfflineGroup(groupId) : webApi.deleteOfflineGroup(groupId),
  clearAllOfflineCache: () =>
    isNativeApp() ? nativeDriver.clearAllOfflineCache() : webApi.clearAllOfflineCache(),
  deleteOfflineArticle: (groupId: string, articleId: string) =>
    isNativeApp() ? nativeDriver.deleteOfflineArticle(groupId, articleId) : webApi.deleteOfflineArticle(groupId, articleId),

  // Saved Download Folders & Articles (Tab 3 "下载")
  getDownloadFolders: () =>
    isNativeApp() ? nativeDriver.getDownloadFolders() : webApi.getDownloadFolders(),
  createDownloadFolder: (name: string, color?: string) =>
    isNativeApp() ? nativeDriver.createDownloadFolder(name, color) : webApi.createDownloadFolder(name, color),
  updateDownloadFolder: (id: string, name: string, color?: string) =>
    isNativeApp() ? nativeDriver.updateDownloadFolder(id, name, color) : webApi.updateDownloadFolder(id, name, color),
  deleteDownloadFolder: (id: string) =>
    isNativeApp() ? nativeDriver.deleteDownloadFolder(id) : webApi.deleteDownloadFolder(id),
  getSavedDownloadMembership: () =>
    isNativeApp() ? nativeDriver.getSavedDownloadMembership() : webApi.getSavedDownloadMembership(),
  getSavedDownloadArticles: (folderId?: string, q?: string) =>
    isNativeApp() ? nativeDriver.getSavedDownloadArticles(folderId, q) : webApi.getSavedDownloadArticles(folderId, q),
  saveArticleToDownloadFolder: (payload: {
    folderId?: string;
    folderName?: string;
    articleId: string;
    item?: Partial<FeedItem>;
    includeImages?: boolean;
  }) =>
    isNativeApp()
      ? nativeDriver.saveArticleToDownloadFolder(payload)
      : webApi.saveArticleToDownloadFolder(payload),
  moveSavedDownloadArticle: (articleId: string, fromFolderId: string, toFolderId: string) =>
    isNativeApp()
      ? nativeDriver.moveSavedDownloadArticle(articleId, fromFolderId, toFolderId)
      : webApi.moveSavedDownloadArticle(articleId, fromFolderId, toFolderId),
  removeSavedDownloadArticle: (articleId: string, folderId?: string) =>
    isNativeApp()
      ? nativeDriver.removeSavedDownloadArticle(articleId, folderId)
      : webApi.removeSavedDownloadArticle(articleId, folderId),
  exportSavedDownloadFolderZip: async (folderId: string, format: 'markdown' | 'html'): Promise<string | void> => {
    if (isNativeApp()) {
      return nativeDriver.exportSavedDownloadFolderZip(folderId, format);
    }
    triggerBrowserDownload(`/api/saved-downloads/folders/${encodeURIComponent(folderId)}/export?format=${format}`);
  },
  shareArticle: async (article: { title: string; url: string }): Promise<'shared' | 'copied'> => {
    if (isNativeApp()) {
      await nativeDriver.shareArticleNative(article);
      return 'shared';
    }
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: article.title, text: article.title, url: article.url });
        return 'shared';
      } catch {
        // user cancelled or unsupported -> fall back to clipboard
      }
    }
    const text = article.url ? `${article.title}\n${article.url}` : article.title;
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
    }
    return 'copied';
  },
  startGroupDownload: (payload: { groupId: string; count: number; includeImages: boolean; forceRefresh?: boolean }) =>
    isNativeApp() ? nativeDriver.startGroupDownload(payload) : webApi.startGroupDownload(payload),
  downloadSingleArticle: (payload: {
    groupId: string;
    groupName: string;
    articleId: string;
    item?: Partial<FeedItem>;
    includeImages?: boolean;
  }) => (isNativeApp() ? nativeDriver.downloadSingleArticle(payload) : webApi.downloadSingleArticle(payload)),
  getDownloadJobs: () => (isNativeApp() ? nativeDriver.getDownloadJobs() : webApi.getDownloadJobs()),
  cancelDownloadJob: (jobId: string) =>
    isNativeApp() ? nativeDriver.cancelDownloadJob(jobId) : webApi.cancelDownloadJob(jobId),

  exportOfflineZip: async (groupId: string, format: 'markdown' | 'html'): Promise<string | void> => {
    if (isNativeApp()) {
      return nativeDriver.exportOfflineZip(groupId, format);
    }
    triggerBrowserDownload(`/api/downloads/groups/${encodeURIComponent(groupId)}/export?format=${format}`);
  },

  exportFavoriteZip: async (folderId: string, format: 'markdown' | 'html'): Promise<string | void> => {
    if (isNativeApp()) {
      return nativeDriver.exportFavoriteZip(folderId, format);
    }
    triggerBrowserDownload(`/api/favorites/folders/${encodeURIComponent(folderId)}/export?format=${format}`);
  },

  exportBackup: async (): Promise<string | void> => {
    if (isNativeApp()) {
      return nativeDriver.exportBackupFile();
    }
    triggerBrowserDownload('/api/backup/export');
  },

  importBackup: (data: unknown, mode: 'merge' | 'replace') =>
    isNativeApp() ? nativeDriver.importBackup(data, mode) : webApi.importBackup(data, mode),
};

export function formatRelativeTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatCjkSpacing(text: string): string {
  if (!text) return '';
  return text
    .replace(/([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9%])([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])/g, '$1 $2');
}

export function formatDateTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

export function formatCombinedTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const exact = formatDateTime(iso);
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 86400 * 7) {
    const rel =
      diffSec < 60
        ? '刚刚'
        : diffSec < 3600
          ? `${Math.floor(diffSec / 60)} 分钟前`
          : diffSec < 86400
            ? `${Math.floor(diffSec / 3600)} 小时前`
            : `${Math.floor(diffSec / 86400)} 天前`;
    return `${exact} · ${rel}`;
  }
  return exact;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function resolveDisplayImage(img?: string | null): string {
  if (!img) return '';
  if (img.startsWith('blob:') || img.startsWith('data:') || img.startsWith('/offline-media/') || img.startsWith('/api/')) {
    return img;
  }
  if (isNativeApp()) {
    return img.startsWith('//') ? `https:${img}` : img;
  }
  if (img.startsWith('http://') || img.startsWith('https://')) {
    return `/api/image-proxy?url=${encodeURIComponent(img)}`;
  }
  return img;
}
