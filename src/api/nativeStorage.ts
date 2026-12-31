/**
 * IndexedDB persistence layer for standalone Capacitor (Android/iOS) runtime.
 * Mirrors the exact data model of server/db.ts without needing a local Node server.
 */
import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import type {
  ColdImageMeta,
  ColdStagingStats,
  ColdWeekSummary,
  DownloadFolder,
  FavoriteArticle,
  FavoriteFolder,
  HistorySyncRecord,
  OfflineArticleSummary,
  OfflineGroupSummary,
  ReadHistoryContent,
  ReadHistoryItem,
  SavedDownloadArticleSummary,
} from '../types';
import { getIsoWeekKey, getLocalMonthKey, getWeekDateRangeLabel } from '../utils/historyText';

const DB_NAME = 'rss_reader_v1';
const DB_VERSION = 3;
let legacyMigrated = false;

export interface NativeCustomGroup {
  id: string;
  name: string;
  mediaIds: string[];
  keywords: string[];
  createdAt: string;
  updatedAt: string;
}

export interface NativePinnedGroup {
  groupId: string;
  pinOrder: number;
  pinnedAt: string;
}

export interface NativeOfficialGroupOverride {
  groupId: string;
  name: string;
  mediaIds: string[];
  keywords: string[];
  updatedAt: string;
}

export interface NativeCustomRssSource {
  id: string;
  name: string;
  url: string;
  siteUrl: string;
  logo: string;
  createdAt: string;
  updatedAt: string;
}

export interface NativeCustomRssItem {
  id: string;
  sourceId: string;
  sourceName: string;
  title: string;
  link: string;
  img: string;
  publishedAt: string;
  contentHtml: string;
  fetchedAt: string;
}

export interface NativeOfflineAsset {
  originalUrl: string;
  filename: string;
  bytes: number;
}

export interface NativeOfflineRecord {
  key: string; // `${groupId}::${articleId}`
  groupId: string;
  groupName: string;
  articleId: string;
  title: string;
  sourceId: string;
  source: string;
  img: string;
  localCover: string | null; // `/offline-media/<filename>`
  date: string;
  url: string;
  rawHtml: string;
  offlineHtml: string;
  assets: NativeOfflineAsset[];
  totalBytes: number;
  downloadedAt: string;
}

export interface NativeSavedDownloadRecord {
  key: string; // `${folderId}::${articleId}`
  id: number;
  folderId: string;
  articleId: string;
  title: string;
  sourceId: string;
  source: string;
  img: string;
  localCover: string | null;
  date: string;
  url: string;
  rawHtml: string;
  offlineHtml: string;
  assets: NativeOfflineAsset[];
  totalBytes: number;
  downloadedAt: string;
}

export interface NativeMediaBlob {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface NativeReadEntry {
  articleId: string;
  title: string;
  source: string;
  sourceId?: string;
  url?: string;
  publishedAt?: string;
  firstReadAt?: string;
  lastReadAt?: string;
  readCount?: number;
  devices?: string[];
  readAt: string;
}

interface StoredReadHistoryRow {
  articleId: string;
  title: string;
  sourceId: string;
  source: string;
  url: string;
  publishedAt: string;
  firstReadAt: string;
  lastReadAt: string;
  readCount: number;
  charCount: number;
  hasContent: boolean;
  hasColdHtml: boolean;
  coldImages: ColdImageMeta[];
  coldImageBytes: number;
  coldPendingImages: boolean;
  devices: string[];
  weekKey: string;
}

interface StoredColdArchiveRow {
  weekKey: string;
  articleCount: number;
  imageCount: number;
  archiveBytes: number;
  filename: string;
  archivePath: string;
  archivedAt: string;
}

export interface NativeBackupData {
  schemaVersion: number;
  exportedAt: string;
  customGroups: NativeCustomGroup[];
  pinnedGroups: NativePinnedGroup[];
  officialGroupOverrides?: NativeOfficialGroupOverride[];
  customRssSources?: NativeCustomRssSource[];
  favoriteFolders: Array<{ id: string; name: string; color: string; createdAt: string; updatedAt: string }>;
  favoriteArticles: Array<{
    folderId: string;
    articleId: string;
    title: string;
    sourceId: string;
    source: string;
    img: string;
    date: string;
    url: string;
    contentHtml: string | null;
    note: string;
    createdAt: string;
  }>;
  readHistory: NativeReadEntry[];
}

interface StoredFavFolder {
  id: string;
  name: string;
  color: string;
  createdAt: string;
  updatedAt: string;
}

interface StoredFavArticle {
  id: number;
  folderId: string;
  articleId: string;
  title: string;
  sourceId: string;
  source: string;
  img: string;
  localCover?: string | null;
  date: string;
  url: string;
  contentHtml: string | null;
  assets?: NativeOfflineAsset[];
  totalBytes?: number;
  note: string;
  createdAt: string;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let historyMigrated = false;

function hashArticleKey(articleId: string): string {
  // Fast deterministic 64-bit hex fingerprint safe for filenames on iOS/Android/Windows
  let h1 = 0xdeadbeef ^ articleId.length;
  let h2 = 0x41c6ce57 ^ articleId.length;
  for (let i = 0; i < articleId.length; i++) {
    const ch = articleId.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

function coldHtmlRelPath(articleId: string): string {
  return `history-cold/articles/${hashArticleKey(articleId)}.html`;
}

function coldImageRelPath(sha1: string, ext: string): string {
  const safeExt = (ext || 'jpg').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'jpg';
  return `history-cold/images/${sha1}.${safeExt}`;
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('offline_articles')) {
        const store = db.createObjectStore('offline_articles', { keyPath: 'key' });
        store.createIndex('by_group', 'groupId', { unique: false });
        store.createIndex('by_article', 'articleId', { unique: false });
      }
      if (!db.objectStoreNames.contains('media_blobs')) {
        db.createObjectStore('media_blobs', { keyPath: 'filename' });
      }
      if (!db.objectStoreNames.contains('saved_downloads')) {
        const dlStore = db.createObjectStore('saved_downloads', { keyPath: 'key' });
        dlStore.createIndex('by_folder', 'folderId', { unique: false });
        dlStore.createIndex('by_article', 'articleId', { unique: false });
      }
      if (!db.objectStoreNames.contains('read_history')) {
        const rh = db.createObjectStore('read_history', { keyPath: 'articleId' });
        rh.createIndex('by_read_at', 'lastReadAt', { unique: false });
        rh.createIndex('by_week', 'weekKey', { unique: false });
        rh.createIndex('by_source', 'sourceId', { unique: false });
      }
      if (!db.objectStoreNames.contains('read_history_content')) {
        db.createObjectStore('read_history_content', { keyPath: 'articleId' });
      }
      if (!db.objectStoreNames.contains('cold_archives')) {
        db.createObjectStore('cold_archives', { keyPath: 'weekKey' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function storedToReadHistoryItem(r: StoredReadHistoryRow): ReadHistoryItem {
  const lastReadAt = r.lastReadAt || r.firstReadAt || new Date().toISOString();
  return {
    articleId: r.articleId,
    title: r.title || '',
    sourceId: r.sourceId || '',
    source: r.source || '',
    url: r.url || '',
    publishedAt: r.publishedAt || '',
    firstReadAt: r.firstReadAt || lastReadAt,
    lastReadAt,
    readAt: lastReadAt,
    readCount: r.readCount || 1,
    charCount: r.charCount || 0,
    hasContent: Boolean(r.hasContent),
    hasColdHtml: Boolean(r.hasColdHtml),
    coldImageCount: Array.isArray(r.coldImages) ? r.coldImages.length : 0,
    coldImageBytes: r.coldImageBytes || 0,
    coldPendingImages: Boolean(r.coldPendingImages),
    devices: Array.isArray(r.devices) ? r.devices : [],
    weekKey: r.weekKey || getIsoWeekKey(lastReadAt),
  };
}

async function ensureHistoryMigrated(): Promise<void> {
  if (historyMigrated) return;
  historyMigrated = true;
  const legacy = await kvGet<NativeReadEntry[]>('read_history', []);
  if (!Array.isArray(legacy) || legacy.length === 0) return;
  const db = await openDb();
  const tx = db.transaction(['read_history', 'kv'], 'readwrite');
  const store = tx.objectStore('read_history');
  const platform = Capacitor.getPlatform();
  for (const item of legacy) {
    if (!item?.articleId) continue;
    const readAt = item.readAt || item.lastReadAt || new Date().toISOString();
    const existing = (await idbReq(store.get(String(item.articleId)))) as StoredReadHistoryRow | undefined;
    if (!existing) {
      store.put({
        articleId: String(item.articleId),
        title: String(item.title || ''),
        sourceId: String(item.sourceId || ''),
        source: String(item.source || ''),
        url: String(item.url || ''),
        publishedAt: String(item.publishedAt || ''),
        firstReadAt: item.firstReadAt || readAt,
        lastReadAt: readAt,
        readCount: item.readCount || 1,
        charCount: 0,
        hasContent: false,
        hasColdHtml: false,
        coldImages: [],
        coldImageBytes: 0,
        coldPendingImages: false,
        devices: Array.isArray(item.devices) && item.devices.length > 0 ? item.devices : [platform],
        weekKey: getIsoWeekKey(readAt),
      } satisfies StoredReadHistoryRow);
    }
  }
  tx.objectStore('kv').put({ key: 'read_history', value: [] });
  await new Promise<void>((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function kvGet<T>(key: string, fallback: T): Promise<T> {
  const db = await openDb();
  const tx = db.transaction('kv', 'readonly');
  const row = (await idbReq(tx.objectStore('kv').get(key))) as { key: string; value: T } | undefined;
  return row ? row.value : fallback;
}

async function kvSet<T>(key: string, value: T): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('kv', 'readwrite');
  await idbReq(tx.objectStore('kv').put({ key, value }));
}

function makeUuidShort(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(36).slice(2, 10);
}

function dedupe(arr: string[]): string[] {
  return Array.from(new Set(arr.map((s) => String(s ?? '').trim()).filter(Boolean)));
}

export const nativeStorage = {
  // ---------- Upstream Cache ----------
  async getUpstreamCache<T>(key: string): Promise<T | null> {
    const val = await kvGet<{ payload: T; updatedAt: string } | null>(`cache:${key}`, null);
    return val ? val.payload : null;
  },

  async setUpstreamCache<T>(key: string, payload: T): Promise<void> {
    await kvSet(`cache:${key}`, { payload, updatedAt: new Date().toISOString() });
  },

  // ---------- Custom Groups ----------
  async listCustomGroups(): Promise<NativeCustomGroup[]> {
    return kvGet<NativeCustomGroup[]>('custom_groups', []);
  },

  async createCustomGroup(name: string, mediaIds: string[], keywords: string[]): Promise<NativeCustomGroup> {
    const list = await this.listCustomGroups();
    const now = new Date().toISOString();
    const item: NativeCustomGroup = {
      id: `custom:${makeUuidShort()}`,
      name: name.trim(),
      mediaIds: dedupe(mediaIds).slice(0, 100),
      keywords: dedupe(keywords).slice(0, 100),
      createdAt: now,
      updatedAt: now,
    };
    await kvSet('custom_groups', [item, ...list]);
    return item;
  },

  async updateCustomGroup(
    id: string,
    name: string,
    mediaIds: string[],
    keywords: string[]
  ): Promise<NativeCustomGroup | null> {
    const list = await this.listCustomGroups();
    const idx = list.findIndex((g) => g.id === id);
    if (idx < 0) return null;
    const updated: NativeCustomGroup = {
      ...list[idx],
      name: name.trim(),
      mediaIds: dedupe(mediaIds).slice(0, 100),
      keywords: dedupe(keywords).slice(0, 100),
      updatedAt: new Date().toISOString(),
    };
    list[idx] = updated;
    await kvSet('custom_groups', list);
    return updated;
  },

  async deleteCustomGroup(id: string): Promise<boolean> {
    const list = await this.listCustomGroups();
    const next = list.filter((g) => g.id !== id);
    await kvSet('custom_groups', next);
    await this.setGroupPinned(id, false);
    return next.length !== list.length;
  },

  // ---------- Official Group Local Overrides ----------
  async listOfficialGroupOverrides(): Promise<NativeOfficialGroupOverride[]> {
    return kvGet<NativeOfficialGroupOverride[]>('official_group_overrides', []);
  },

  async saveOfficialGroupOverride(
    groupId: string,
    name: string,
    mediaIds: string[],
    keywords: string[]
  ): Promise<NativeOfficialGroupOverride> {
    const list = await this.listOfficialGroupOverrides();
    const item: NativeOfficialGroupOverride = {
      groupId,
      name: name.trim(),
      mediaIds: dedupe(mediaIds).slice(0, 100),
      keywords: dedupe(keywords).slice(0, 100),
      updatedAt: new Date().toISOString(),
    };
    const next = [...list.filter((o) => o.groupId !== groupId), item];
    await kvSet('official_group_overrides', next);
    return item;
  },

  async deleteOfficialGroupOverride(groupId: string): Promise<boolean> {
    const list = await this.listOfficialGroupOverrides();
    const next = list.filter((o) => o.groupId !== groupId);
    await kvSet('official_group_overrides', next);
    return next.length !== list.length;
  },

  // ---------- Custom RSS Sources & Cached Items ----------
  async listCustomRssSources(): Promise<NativeCustomRssSource[]> {
    return kvGet<NativeCustomRssSource[]>('custom_rss_sources', []);
  },

  async upsertCustomRssSource(input: {
    id?: string;
    name: string;
    url: string;
    siteUrl?: string;
    logo?: string;
  }): Promise<NativeCustomRssSource> {
    const list = await this.listCustomRssSources();
    const now = new Date().toISOString();
    const existingIdx = list.findIndex((s) => s.url === input.url);
    if (existingIdx >= 0) {
      const updated: NativeCustomRssSource = {
        ...list[existingIdx],
        name: input.name.trim(),
        siteUrl: input.siteUrl ?? list[existingIdx].siteUrl,
        logo: input.logo ?? list[existingIdx].logo,
        updatedAt: now,
      };
      list[existingIdx] = updated;
      await kvSet('custom_rss_sources', list);
      return updated;
    }
    const created: NativeCustomRssSource = {
      id: input.id || `rss:${makeUuidShort()}`,
      name: input.name.trim(),
      url: input.url,
      siteUrl: input.siteUrl || '',
      logo: input.logo || '',
      createdAt: now,
      updatedAt: now,
    };
    await kvSet('custom_rss_sources', [created, ...list]);
    return created;
  },

  async deleteCustomRssSource(id: string): Promise<boolean> {
    const list = await this.listCustomRssSources();
    const next = list.filter((s) => s.id !== id);
    await kvSet('custom_rss_sources', next);
    const items = await kvGet<NativeCustomRssItem[]>('custom_rss_items', []);
    await kvSet(
      'custom_rss_items',
      items.filter((it) => it.sourceId !== id)
    );
    return next.length !== list.length;
  },

  async saveCustomRssItems(sourceId: string, newItems: NativeCustomRssItem[]): Promise<void> {
    const existing = await kvGet<NativeCustomRssItem[]>('custom_rss_items', []);
    const others = existing.filter((it) => it.sourceId !== sourceId);
    const mergedMap = new Map<string, NativeCustomRssItem>();
    for (const old of existing) {
      if (old.sourceId === sourceId) mergedMap.set(old.id, old);
    }
    for (const item of newItems) {
      mergedMap.set(item.id, item);
    }
    const forSource = Array.from(mergedMap.values())
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
      .slice(0, 120);
    await kvSet('custom_rss_items', [...forSource, ...others]);
  },

  async listCustomRssItems(sourceIds: string[]): Promise<NativeCustomRssItem[]> {
    if (sourceIds.length === 0) return [];
    const set = new Set(sourceIds);
    const all = await kvGet<NativeCustomRssItem[]>('custom_rss_items', []);
    return all
      .filter((it) => set.has(it.sourceId))
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  },

  async getCustomRssItem(id: string): Promise<NativeCustomRssItem | null> {
    const all = await kvGet<NativeCustomRssItem[]>('custom_rss_items', []);
    return all.find((it) => it.id === id) || null;
  },

  // ---------- Pinned Groups ----------
  async listPinnedGroups(): Promise<NativePinnedGroup[]> {
    const list = await kvGet<NativePinnedGroup[]>('pinned_groups', []);
    return list.sort((a, b) => a.pinOrder - b.pinOrder);
  },

  async setGroupPinned(groupId: string, pinned: boolean): Promise<void> {
    const list = await this.listPinnedGroups();
    if (pinned) {
      if (list.some((p) => p.groupId === groupId)) return;
      const maxOrder = list.reduce((m, p) => Math.max(m, p.pinOrder), 0);
      list.push({ groupId, pinOrder: maxOrder + 1, pinnedAt: new Date().toISOString() });
      await kvSet('pinned_groups', list);
    } else {
      await kvSet(
        'pinned_groups',
        list.filter((p) => p.groupId !== groupId)
      );
    }
  },

  // ---------- Favorite Folders ----------
  async migrateLegacySavedDownloadsOnce(): Promise<void> {
    if (legacyMigrated) return;
    legacyMigrated = true;
    try {
      const legacyRecords = await this.getAllSavedDownloadRecords();
      if (legacyRecords.length === 0) return;

      const dlFolders = await kvGet<StoredFavFolder[]>('download_folders', []);
      const dlFolderMap = new Map(dlFolders.map((f) => [f.id, f.name]));

      for (const rec of legacyRecords) {
        const dlName = dlFolderMap.get(rec.folderId) || '';
        const targetFolderId = rec.folderId === 'default' || !dlName ? 'default' : undefined;
        await this.saveFavoriteArticle({
          folderId: targetFolderId,
          folderName: targetFolderId ? undefined : dlName,
          articleId: rec.articleId,
          title: rec.title,
          sourceId: rec.sourceId,
          source: rec.source,
          img: rec.img,
          localCover: rec.localCover,
          date: rec.date,
          url: rec.url,
          contentHtml: rec.offlineHtml || rec.rawHtml || null,
          assets: rec.assets,
          totalBytes: rec.totalBytes,
          note: '',
        });
      }

      const db = await openDb();
      const tx = db.transaction('saved_downloads', 'readwrite');
      tx.objectStore('saved_downloads').clear();
      await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    } catch {
      // ignore non-fatal migration issues
    }
  },

  async ensureFolders(): Promise<StoredFavFolder[]> {
    const list = await kvGet<StoredFavFolder[]>('favorite_folders', []);
    if (list.length === 0) {
      const now = new Date().toISOString();
      const def: StoredFavFolder = {
        id: 'default',
        name: '默认收藏',
        color: '#18181b',
        createdAt: now,
        updatedAt: now,
      };
      await kvSet('favorite_folders', [def]);
      return [def];
    }
    return list;
  },

  async listFavoriteFolders(): Promise<FavoriteFolder[]> {
    await this.migrateLegacySavedDownloadsOnce();
    const folders = await this.ensureFolders();
    const articles = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    const stats = new Map<string, { count: number; totalBytes: number }>();
    for (const a of articles) {
      const s = stats.get(a.folderId) || { count: 0, totalBytes: 0 };
      s.count++;
      s.totalBytes += Number(a.totalBytes || 0);
      stats.set(a.folderId, s);
    }
    return folders.map((f) => ({
      ...f,
      count: stats.get(f.id)?.count || 0,
      totalBytes: stats.get(f.id)?.totalBytes || 0,
    }));
  },

  async createFavoriteFolder(name: string, color = '#18181b'): Promise<FavoriteFolder> {
    const folders = await this.ensureFolders();
    const trimmed = name.trim();
    const existing = folders.find((f) => f.name === trimmed);
    if (existing) {
      const all = await this.listFavoriteFolders();
      return all.find((f) => f.id === existing.id)!;
    }
    const now = new Date().toISOString();
    const created: StoredFavFolder = {
      id: `fav:${makeUuidShort()}`,
      name: trimmed,
      color,
      createdAt: now,
      updatedAt: now,
    };
    await kvSet('favorite_folders', [...folders, created]);
    return { ...created, count: 0, totalBytes: 0 };
  },

  async updateFavoriteFolder(id: string, name: string, color?: string): Promise<FavoriteFolder | null> {
    const folders = await this.ensureFolders();
    const idx = folders.findIndex((f) => f.id === id);
    if (idx < 0) return null;
    folders[idx] = {
      ...folders[idx],
      name: name.trim(),
      color: color || folders[idx].color,
      updatedAt: new Date().toISOString(),
    };
    await kvSet('favorite_folders', folders);
    const all = await this.listFavoriteFolders();
    return all.find((f) => f.id === id) || null;
  },

  async deleteFavoriteFolder(id: string): Promise<boolean> {
    if (id === 'default') throw new Error('默认收藏夹不可删除');
    const folders = await this.ensureFolders();
    const nextFolders = folders.filter((f) => f.id !== id);
    await kvSet('favorite_folders', nextFolders);
    const articles = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    await kvSet(
      'favorite_articles',
      articles.filter((a) => a.folderId !== id)
    );
    await this.gcOrphanMediaBlobs();
    return nextFolders.length !== folders.length;
  },

  // ---------- Favorite Articles (Auto-Downloaded Offline) ----------
  async listFavoriteArticles(folderId?: string, query?: string): Promise<FavoriteArticle[]> {
    await this.migrateLegacySavedDownloadsOnce();
    const folders = await this.ensureFolders();
    const folderMap = new Map(folders.map((f) => [f.id, f.name]));
    let list = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    if (folderId && folderId !== 'all') {
      list = list.filter((a) => a.folderId === folderId);
    }
    if (query && query.trim()) {
      const q = query.trim().toLowerCase();
      list = list.filter(
        (a) =>
          a.title.toLowerCase().includes(q) ||
          a.source.toLowerCase().includes(q) ||
          a.note.toLowerCase().includes(q)
      );
    }
    return list
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((a) => ({
        id: a.id,
        folderId: a.folderId,
        folderName: folderMap.get(a.folderId) || '默认收藏',
        articleId: a.articleId,
        title: a.title,
        sourceId: a.sourceId,
        source: a.source,
        img: a.img,
        localCover: a.localCover ?? null,
        date: a.date,
        url: a.url,
        contentHtml: a.contentHtml,
        assetCount: Array.isArray(a.assets) ? a.assets.length : 0,
        totalBytes: Number(a.totalBytes || 0),
        note: a.note,
        createdAt: a.createdAt,
      }));
  },

  async listFavoriteArticlesFull(folderId: string): Promise<Array<StoredFavArticle & { folderName: string }>> {
    await this.migrateLegacySavedDownloadsOnce();
    const folders = await this.ensureFolders();
    const folderMap = new Map(folders.map((f) => [f.id, f.name]));
    const list = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    return list
      .filter((a) => a.folderId === folderId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((a) => ({
        ...a,
        folderName: folderMap.get(a.folderId) || '默认收藏',
      }));
  },

  async getFavoriteArticleFull(articleId: string, folderId?: string): Promise<StoredFavArticle | null> {
    const list = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    const matches = list.filter((a) =>
      folderId ? a.articleId === articleId && a.folderId === folderId : a.articleId === articleId
    );
    if (matches.length === 0) return null;
    matches.sort((a, b) => Number(b.totalBytes || 0) - Number(a.totalBytes || 0) || b.createdAt.localeCompare(a.createdAt));
    return matches[0];
  },

  async getFavoriteMembershipMap(): Promise<Record<string, string[]>> {
    await this.migrateLegacySavedDownloadsOnce();
    const list = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    const map: Record<string, string[]> = {};
    for (const a of list) {
      if (!map[a.articleId]) map[a.articleId] = [];
      if (!map[a.articleId].includes(a.folderId)) map[a.articleId].push(a.folderId);
    }
    return map;
  },

  async saveFavoriteArticle(input: {
    folderId?: string;
    folderName?: string;
    articleId: string;
    title: string;
    sourceId?: string;
    source?: string;
    img?: string;
    localCover?: string | null;
    date?: string;
    url?: string;
    contentHtml?: string | null;
    assets?: NativeOfflineAsset[];
    totalBytes?: number;
    note?: string;
  }): Promise<FavoriteArticle> {
    let targetFolderId = input.folderId;
    if (!targetFolderId && input.folderName) {
      const f = await this.createFavoriteFolder(input.folderName);
      targetFolderId = f.id;
    }
    if (!targetFolderId) targetFolderId = 'default';

    const folders = await this.ensureFolders();
    const folder = folders.find((f) => f.id === targetFolderId);
    if (!folder) throw new Error('目标收藏分组不存在');

    const list = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    const existingIdx = list.findIndex(
      (a) => a.folderId === targetFolderId && a.articleId === String(input.articleId)
    );
    const now = new Date().toISOString();
    const incomingAssets = Array.isArray(input.assets) ? input.assets : [];
    const htmlStr = input.contentHtml ?? null;
    const computedBytes =
      typeof input.totalBytes === 'number' && input.totalBytes > 0
        ? input.totalBytes
        : (htmlStr ? new TextEncoder().encode(htmlStr).byteLength : 0) +
          incomingAssets.reduce((sum, a) => sum + Number(a.bytes || 0), 0);

    let saved: StoredFavArticle;
    if (existingIdx >= 0) {
      const prev = list[existingIdx];
      saved = {
        ...prev,
        title: input.title,
        sourceId: input.sourceId ?? prev.sourceId,
        source: input.source ?? prev.source,
        img: input.img ?? prev.img,
        localCover: input.localCover ?? prev.localCover ?? null,
        date: input.date ?? prev.date,
        url: input.url ?? prev.url,
        contentHtml: htmlStr ?? prev.contentHtml,
        assets: incomingAssets.length > 0 ? incomingAssets : prev.assets || [],
        totalBytes: computedBytes > 0 ? computedBytes : Number(prev.totalBytes || 0),
        note: input.note ? input.note : prev.note,
      };
      list[existingIdx] = saved;
    } else {
      const nextId = list.reduce((m, a) => Math.max(m, a.id), 0) + 1;
      saved = {
        id: nextId,
        folderId: targetFolderId,
        articleId: String(input.articleId),
        title: input.title,
        sourceId: String(input.sourceId ?? ''),
        source: input.source ?? '',
        img: input.img ?? '',
        localCover: input.localCover ?? null,
        date: input.date ?? '',
        url: input.url ?? '',
        contentHtml: htmlStr,
        assets: incomingAssets,
        totalBytes: computedBytes,
        note: input.note ?? '',
        createdAt: now,
      };
      list.unshift(saved);
    }

    await kvSet('favorite_articles', list);
    return {
      id: saved.id,
      folderId: saved.folderId,
      folderName: folder.name,
      articleId: saved.articleId,
      title: saved.title,
      sourceId: saved.sourceId,
      source: saved.source,
      img: saved.img,
      localCover: saved.localCover ?? null,
      date: saved.date,
      url: saved.url,
      contentHtml: saved.contentHtml,
      assetCount: Array.isArray(saved.assets) ? saved.assets.length : 0,
      totalBytes: Number(saved.totalBytes || 0),
      note: saved.note,
      createdAt: saved.createdAt,
    };
  },

  async moveFavoriteArticle(articleId: string, fromFolderId: string, toFolderId: string): Promise<boolean> {
    if (fromFolderId === toFolderId) return true;
    const list = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    const alreadyInTarget = list.some((a) => a.folderId === toFolderId && a.articleId === articleId);
    let next: StoredFavArticle[];
    if (alreadyInTarget) {
      next = list.filter((a) => !(a.folderId === fromFolderId && a.articleId === articleId));
    } else {
      next = list.map((a) =>
        a.folderId === fromFolderId && a.articleId === articleId ? { ...a, folderId: toFolderId } : a
      );
    }
    await kvSet('favorite_articles', next);
    return true;
  },

  async removeFavoriteArticle(articleId: string, folderId?: string): Promise<boolean> {
    const list = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    const next = list.filter((a) =>
      folderId ? !(a.articleId === articleId && a.folderId === folderId) : a.articleId !== articleId
    );
    await kvSet('favorite_articles', next);
    if (next.length !== list.length) {
      await this.gcOrphanMediaBlobs();
      return true;
    }
    return false;
  },

  async updateFavoriteArticleMedia(
    articleId: string,
    media: {
      localCover: string | null;
      contentHtml: string;
      assets: NativeOfflineAsset[];
      totalBytes: number;
    }
  ): Promise<boolean> {
    const list = await kvGet<StoredFavArticle[]>('favorite_articles', []);
    let matched = false;
    const next = list.map((a) => {
      if (a.articleId !== String(articleId)) return a;
      matched = true;
      return {
        ...a,
        localCover: media.localCover ?? a.localCover ?? null,
        contentHtml: media.contentHtml || a.contentHtml,
        assets: media.assets.length > 0 ? media.assets : a.assets || [],
        totalBytes: media.totalBytes > 0 ? media.totalBytes : Number(a.totalBytes || 0),
      };
    });
    if (!matched) {
      await this.gcOrphanMediaBlobs();
      return false;
    }
    await kvSet('favorite_articles', next);
    return true;
  },

  // ---------- Offline Articles & Media Blobs ----------
  async hasOfflineArticle(groupId: string, articleId: string): Promise<boolean> {
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readonly');
    const row = await idbReq(tx.objectStore('offline_articles').get(`${groupId}::${articleId}`));
    return Boolean(row);
  },

  async saveOfflineArticle(record: Omit<NativeOfflineRecord, 'key'>): Promise<void> {
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readwrite');
    await idbReq(
      tx.objectStore('offline_articles').put({
        ...record,
        key: `${record.groupId}::${record.articleId}`,
      })
    );
  },

  async getAllOfflineRecords(): Promise<NativeOfflineRecord[]> {
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readonly');
    return (await idbReq(tx.objectStore('offline_articles').getAll())) as NativeOfflineRecord[];
  },

  async listOfflineGroups(): Promise<{ items: OfflineGroupSummary[]; offlineArticleIds: string[] }> {
    const all = await this.getAllOfflineRecords();
    const byGroup = new Map<string, OfflineGroupSummary>();
    const ids = new Set<string>();

    for (const r of all) {
      ids.add(r.articleId);
      const existing = byGroup.get(r.groupId);
      if (!existing) {
        byGroup.set(r.groupId, {
          groupId: r.groupId,
          groupName: r.groupName,
          articleCount: 1,
          totalBytes: r.totalBytes,
          lastDownloadedAt: r.downloadedAt,
        });
      } else {
        existing.articleCount++;
        existing.totalBytes += r.totalBytes;
        if (r.downloadedAt > existing.lastDownloadedAt) {
          existing.lastDownloadedAt = r.downloadedAt;
          existing.groupName = r.groupName;
        }
      }
    }

    return {
      items: Array.from(byGroup.values()).sort((a, b) => b.lastDownloadedAt.localeCompare(a.lastDownloadedAt)),
      offlineArticleIds: Array.from(ids),
    };
  },

  async listOfflineArticles(groupId: string, query?: string): Promise<OfflineArticleSummary[]> {
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readonly');
    const idx = tx.objectStore('offline_articles').index('by_group');
    let rows = (await idbReq(idx.getAll(groupId))) as NativeOfflineRecord[];
    if (query && query.trim()) {
      const q = query.trim().toLowerCase();
      rows = rows.filter((r) => r.title.toLowerCase().includes(q) || r.source.toLowerCase().includes(q));
    }
    return rows
      .sort((a, b) => (b.date || b.downloadedAt).localeCompare(a.date || a.downloadedAt))
      .map((r) => ({
        groupId: r.groupId,
        groupName: r.groupName,
        articleId: r.articleId,
        title: r.title,
        sourceId: r.sourceId,
        source: r.source,
        img: r.img,
        localCover: r.localCover,
        date: r.date,
        url: r.url,
        totalBytes: r.totalBytes,
        assetCount: r.assets.length,
        downloadedAt: r.downloadedAt,
      }));
  },

  async listOfflineArticlesFull(groupId: string): Promise<NativeOfflineRecord[]> {
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readonly');
    const idx = tx.objectStore('offline_articles').index('by_group');
    const rows = (await idbReq(idx.getAll(groupId))) as NativeOfflineRecord[];
    return rows.sort((a, b) => (b.date || b.downloadedAt).localeCompare(a.date || a.downloadedAt));
  },

  async getOfflineArticle(articleId: string, groupId?: string): Promise<NativeOfflineRecord | null> {
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readonly');
    const store = tx.objectStore('offline_articles');
    if (groupId) {
      const row = (await idbReq(store.get(`${groupId}::${articleId}`))) as NativeOfflineRecord | undefined;
      return row || null;
    }
    const rows = (await idbReq(store.index('by_article').getAll(articleId))) as NativeOfflineRecord[];
    if (rows.length === 0) return null;
    rows.sort((a, b) => b.downloadedAt.localeCompare(a.downloadedAt));
    return rows[0];
  },

  async deleteOfflineGroup(groupId: string): Promise<number> {
    const rows = await this.listOfflineArticlesFull(groupId);
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readwrite');
    const store = tx.objectStore('offline_articles');
    for (const r of rows) {
      store.delete(r.key);
    }
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    await this.gcOrphanMediaBlobs();
    return rows.length;
  },

  async clearAllOfflineCache(): Promise<number> {
    const all = await this.getAllOfflineRecords();
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readwrite');
    tx.objectStore('offline_articles').clear();
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    await this.gcOrphanMediaBlobs();
    return all.length;
  },

  async deleteOfflineArticle(groupId: string, articleId: string): Promise<boolean> {
    const db = await openDb();
    const tx = db.transaction('offline_articles', 'readwrite');
    await idbReq(tx.objectStore('offline_articles').delete(`${groupId}::${articleId}`));
    await this.gcOrphanMediaBlobs();
    return true;
  },

  // ---------- Saved Download Folders & Articles (Separate from Offline Cache) ----------
  async ensureDownloadFolders(): Promise<StoredFavFolder[]> {
    const list = await kvGet<StoredFavFolder[]>('download_folders', []);
    if (list.length === 0) {
      const now = new Date().toISOString();
      const def: StoredFavFolder = {
        id: 'default',
        name: '默认下载',
        color: '#059669',
        createdAt: now,
        updatedAt: now,
      };
      await kvSet('download_folders', [def]);
      return [def];
    }
    return list;
  },

  async getAllSavedDownloadRecords(): Promise<NativeSavedDownloadRecord[]> {
    const db = await openDb();
    const tx = db.transaction('saved_downloads', 'readonly');
    return (await idbReq(tx.objectStore('saved_downloads').getAll())) as NativeSavedDownloadRecord[];
  },

  async listDownloadFolders(): Promise<DownloadFolder[]> {
    const [folders, records] = await Promise.all([
      this.ensureDownloadFolders(),
      this.getAllSavedDownloadRecords(),
    ]);
    const stats = new Map<string, { count: number; totalBytes: number }>();
    for (const r of records) {
      const s = stats.get(r.folderId) || { count: 0, totalBytes: 0 };
      s.count++;
      s.totalBytes += r.totalBytes;
      stats.set(r.folderId, s);
    }
    return folders.map((f) => ({
      ...f,
      count: stats.get(f.id)?.count || 0,
      totalBytes: stats.get(f.id)?.totalBytes || 0,
    }));
  },

  async createDownloadFolder(name: string, color = '#059669'): Promise<DownloadFolder> {
    const folders = await this.ensureDownloadFolders();
    const trimmed = name.trim();
    const existing = folders.find((f) => f.name === trimmed);
    if (existing) {
      const all = await this.listDownloadFolders();
      return all.find((f) => f.id === existing.id)!;
    }
    const now = new Date().toISOString();
    const created: StoredFavFolder = {
      id: `dl:${makeUuidShort()}`,
      name: trimmed,
      color,
      createdAt: now,
      updatedAt: now,
    };
    await kvSet('download_folders', [...folders, created]);
    return { ...created, count: 0, totalBytes: 0 };
  },

  async updateDownloadFolder(id: string, name: string, color?: string): Promise<DownloadFolder | null> {
    const folders = await this.ensureDownloadFolders();
    const idx = folders.findIndex((f) => f.id === id);
    if (idx < 0) return null;
    folders[idx] = {
      ...folders[idx],
      name: name.trim(),
      color: color || folders[idx].color,
      updatedAt: new Date().toISOString(),
    };
    await kvSet('download_folders', folders);
    const all = await this.listDownloadFolders();
    return all.find((f) => f.id === id) || null;
  },

  async deleteDownloadFolder(id: string): Promise<boolean> {
    if (id === 'default') throw new Error('默认下载分组不可删除');
    const folders = await this.ensureDownloadFolders();
    const next = folders.filter((f) => f.id !== id);
    await kvSet('download_folders', next);

    const all = await this.getAllSavedDownloadRecords();
    const toDelete = all.filter((r) => r.folderId === id);
    if (toDelete.length > 0) {
      const db = await openDb();
      const tx = db.transaction('saved_downloads', 'readwrite');
      const store = tx.objectStore('saved_downloads');
      for (const r of toDelete) store.delete(r.key);
      await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    }
    await this.gcOrphanMediaBlobs();
    return next.length !== folders.length;
  },

  async getSavedDownloadMembershipMap(): Promise<Record<string, string[]>> {
    const records = await this.getAllSavedDownloadRecords();
    const map: Record<string, string[]> = {};
    for (const r of records) {
      if (!map[r.articleId]) map[r.articleId] = [];
      if (!map[r.articleId].includes(r.folderId)) map[r.articleId].push(r.folderId);
    }
    return map;
  },

  async saveDownloadedArticle(entry: {
    folderId?: string;
    folderName?: string;
    articleId: string;
    title: string;
    sourceId: string;
    source: string;
    img: string;
    localCover: string | null;
    date: string;
    url: string;
    rawHtml: string;
    offlineHtml: string;
    assets: NativeOfflineAsset[];
    totalBytes: number;
  }): Promise<SavedDownloadArticleSummary> {
    let targetFolderId = entry.folderId;
    if (!targetFolderId && entry.folderName) {
      targetFolderId = (await this.createDownloadFolder(entry.folderName)).id;
    }
    if (!targetFolderId) targetFolderId = 'default';
    const folders = await this.ensureDownloadFolders();
    const folder = folders.find((f) => f.id === targetFolderId);
    if (!folder) throw new Error('目标下载分组不存在');

    const now = new Date().toISOString();
    const record: NativeSavedDownloadRecord = {
      key: `${targetFolderId}::${entry.articleId}`,
      id: Date.now(),
      folderId: targetFolderId,
      articleId: String(entry.articleId),
      title: entry.title,
      sourceId: entry.sourceId,
      source: entry.source,
      img: entry.img,
      localCover: entry.localCover,
      date: entry.date,
      url: entry.url,
      rawHtml: entry.rawHtml,
      offlineHtml: entry.offlineHtml,
      assets: entry.assets,
      totalBytes: entry.totalBytes,
      downloadedAt: now,
    };

    const db = await openDb();
    const tx = db.transaction('saved_downloads', 'readwrite');
    await idbReq(tx.objectStore('saved_downloads').put(record));

    return {
      id: record.id,
      folderId: record.folderId,
      folderName: folder.name,
      articleId: record.articleId,
      title: record.title,
      sourceId: record.sourceId,
      source: record.source,
      img: record.img,
      localCover: record.localCover,
      date: record.date,
      url: record.url,
      totalBytes: record.totalBytes,
      assetCount: record.assets.length,
      downloadedAt: record.downloadedAt,
    };
  },

  async listSavedDownloads(folderId?: string, query?: string): Promise<SavedDownloadArticleSummary[]> {
    const [folders, all] = await Promise.all([
      this.ensureDownloadFolders(),
      this.getAllSavedDownloadRecords(),
    ]);
    const folderMap = new Map(folders.map((f) => [f.id, f.name]));
    let list = all;
    if (folderId && folderId !== 'all') {
      list = list.filter((r) => r.folderId === folderId);
    }
    if (query && query.trim()) {
      const q = query.trim().toLowerCase();
      list = list.filter((r) => r.title.toLowerCase().includes(q) || r.source.toLowerCase().includes(q));
    }
    return list
      .sort((a, b) => b.downloadedAt.localeCompare(a.downloadedAt))
      .map((r) => ({
        id: r.id,
        folderId: r.folderId,
        folderName: folderMap.get(r.folderId) || '默认下载',
        articleId: r.articleId,
        title: r.title,
        sourceId: r.sourceId,
        source: r.source,
        img: r.img,
        localCover: r.localCover,
        date: r.date,
        url: r.url,
        totalBytes: r.totalBytes,
        assetCount: r.assets.length,
        downloadedAt: r.downloadedAt,
      }));
  },

  async listSavedDownloadsFull(folderId: string): Promise<NativeSavedDownloadRecord[]> {
    const all = await this.getAllSavedDownloadRecords();
    return all
      .filter((r) => r.folderId === folderId)
      .sort((a, b) => b.downloadedAt.localeCompare(a.downloadedAt));
  },

  async getSavedDownloadArticle(articleId: string, folderId?: string): Promise<NativeSavedDownloadRecord | null> {
    const db = await openDb();
    const tx = db.transaction('saved_downloads', 'readonly');
    const store = tx.objectStore('saved_downloads');
    if (folderId) {
      const row = (await idbReq(store.get(`${folderId}::${articleId}`))) as NativeSavedDownloadRecord | undefined;
      return row || null;
    }
    const rows = (await idbReq(store.index('by_article').getAll(articleId))) as NativeSavedDownloadRecord[];
    if (rows.length === 0) return null;
    rows.sort((a, b) => b.downloadedAt.localeCompare(a.downloadedAt));
    return rows[0];
  },

  async moveSavedDownloadArticle(articleId: string, fromFolderId: string, toFolderId: string): Promise<boolean> {
    if (fromFolderId === toFolderId) return true;
    const existing = await this.getSavedDownloadArticle(articleId, fromFolderId);
    if (!existing) return false;
    const alreadyInTarget = await this.getSavedDownloadArticle(articleId, toFolderId);
    const db = await openDb();
    const tx = db.transaction('saved_downloads', 'readwrite');
    const store = tx.objectStore('saved_downloads');
    store.delete(existing.key);
    if (!alreadyInTarget) {
      store.put({
        ...existing,
        key: `${toFolderId}::${articleId}`,
        folderId: toFolderId,
      });
    }
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    return true;
  },

  async removeSavedDownloadArticle(articleId: string, folderId?: string): Promise<boolean> {
    const db = await openDb();
    const tx = db.transaction('saved_downloads', 'readwrite');
    const store = tx.objectStore('saved_downloads');
    if (folderId) {
      store.delete(`${folderId}::${articleId}`);
    } else {
      const rows = (await idbReq(store.index('by_article').getAll(articleId))) as NativeSavedDownloadRecord[];
      for (const r of rows) store.delete(r.key);
    }
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    await this.gcOrphanMediaBlobs();
    return true;
  },

  async getMediaBlob(filename: string): Promise<NativeMediaBlob | null> {
    const db = await openDb();
    const tx = db.transaction('media_blobs', 'readonly');
    const row = (await idbReq(tx.objectStore('media_blobs').get(filename))) as NativeMediaBlob | undefined;
    return row || null;
  },

  async saveMediaBlob(blob: NativeMediaBlob): Promise<void> {
    const db = await openDb();
    const tx = db.transaction('media_blobs', 'readwrite');
    await idbReq(tx.objectStore('media_blobs').put(blob));
  },

  async gcOrphanMediaBlobs(): Promise<void> {
    const [allOffline, allSaved, allFavs] = await Promise.all([
      this.getAllOfflineRecords(),
      this.getAllSavedDownloadRecords(),
      kvGet<StoredFavArticle[]>('favorite_articles', []),
    ]);
    const keep = new Set<string>();
    for (const a of [...allOffline, ...allSaved]) {
      if (a.localCover) keep.add(a.localCover.split('/').pop() || '');
      for (const asset of a.assets) {
        if (asset.filename) keep.add(asset.filename);
      }
    }
    for (const f of allFavs) {
      if (f.localCover) keep.add(f.localCover.split('/').pop() || '');
      if (Array.isArray(f.assets)) {
        for (const asset of f.assets) {
          if (asset.filename) keep.add(asset.filename);
        }
      }
    }
    const db = await openDb();
    const tx = db.transaction('media_blobs', 'readwrite');
    const store = tx.objectStore('media_blobs');
    const allKeys = (await idbReq(store.getAllKeys())) as string[];
    for (const k of allKeys) {
      if (!keep.has(k)) store.delete(k);
    }
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  },

  // ---------- Tiered Read History (Hot metadata + Warm Scheme B text + Cold uncompressed files) ----------
  async writeColdHtml(articleId: string, html: string): Promise<void> {
    try {
      await Filesystem.writeFile({
        path: coldHtmlRelPath(articleId),
        data: html,
        directory: Directory.Data,
        encoding: Encoding.UTF8,
        recursive: true,
      });
    } catch {
      // ignore on web fallback
    }
  },

  async readColdHtml(articleId: string): Promise<string | null> {
    try {
      const res = await Filesystem.readFile({
        path: coldHtmlRelPath(articleId),
        directory: Directory.Data,
        encoding: Encoding.UTF8,
      });
      return typeof res.data === 'string' ? res.data : null;
    } catch {
      return null;
    }
  },

  async deleteColdHtml(articleId: string): Promise<void> {
    try {
      await Filesystem.deleteFile({ path: coldHtmlRelPath(articleId), directory: Directory.Data });
    } catch {
      // ignore
    }
  },

  async writeColdImageBase64(sha1: string, ext: string, base64Data: string): Promise<void> {
    try {
      await Filesystem.writeFile({
        path: coldImageRelPath(sha1, ext),
        data: base64Data,
        directory: Directory.Data,
        recursive: true,
      });
    } catch {
      // ignore
    }
  },

  async readColdImageBase64(sha1: string, ext: string): Promise<string | null> {
    try {
      const res = await Filesystem.readFile({
        path: coldImageRelPath(sha1, ext),
        directory: Directory.Data,
      });
      return typeof res.data === 'string' ? res.data : null;
    } catch {
      return null;
    }
  },

  async hasColdImage(sha1: string, ext: string): Promise<boolean> {
    try {
      await Filesystem.stat({ path: coldImageRelPath(sha1, ext), directory: Directory.Data });
      return true;
    } catch {
      return false;
    }
  },

  async listAllRawReadHistory(): Promise<StoredReadHistoryRow[]> {
    await ensureHistoryMigrated();
    const db = await openDb();
    const tx = db.transaction('read_history', 'readonly');
    const all = (await idbReq(tx.objectStore('read_history').getAll())) as StoredReadHistoryRow[];
    all.sort((a, b) => (b.lastReadAt || '').localeCompare(a.lastReadAt || ''));
    return all;
  },

  async listReadIds(): Promise<string[]> {
    const all = await this.listAllRawReadHistory();
    return all.map((r) => r.articleId);
  },

  async listReadHistory(opts?: {
    q?: string;
    fulltext?: boolean;
    sourceId?: string;
    weekKey?: string;
    monthKey?: string;
  }): Promise<ReadHistoryItem[]> {
    let rows = await this.listAllRawReadHistory();
    if (opts?.sourceId) {
      rows = rows.filter((r) => r.sourceId === opts.sourceId);
    }
    if (opts?.weekKey) {
      rows = rows.filter((r) => (r.weekKey || getIsoWeekKey(r.lastReadAt)) === opts.weekKey);
    }
    if (opts?.monthKey) {
      rows = rows.filter((r) => getLocalMonthKey(r.lastReadAt) === opts.monthKey);
    }
    const q = (opts?.q || '').trim().toLowerCase();
    if (q) {
      const terms = q.split(/[\s,，]+/).filter(Boolean);
      const matchMeta = (r: StoredReadHistoryRow) => {
        const hay = `${r.title} ${r.source}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      };
      if (!opts?.fulltext) {
        rows = rows.filter(matchMeta);
      } else {
        const db = await openDb();
        const tx = db.transaction('read_history_content', 'readonly');
        const allContents = (await idbReq(tx.objectStore('read_history_content').getAll())) as ReadHistoryContent[];
        const contentMap = new Map(allContents.map((c) => [c.articleId, c.contentText || '']));
        rows = rows.filter((r) => {
          if (matchMeta(r)) return true;
          const body = (contentMap.get(r.articleId) || '').toLowerCase();
          return Boolean(body) && terms.every((t) => body.includes(t));
        });
      }
    }
    return rows.map(storedToReadHistoryItem);
  },

  async markRead(
    articleId: string,
    title: string,
    source: string,
    extra?: { sourceId?: string; url?: string; publishedAt?: string; device?: string }
  ): Promise<void> {
    await ensureHistoryMigrated();
    const id = String(articleId);
    const now = new Date().toISOString();
    const device = extra?.device || Capacitor.getPlatform();
    const db = await openDb();
    const tx = db.transaction('read_history', 'readwrite');
    const store = tx.objectStore('read_history');
    const existing = (await idbReq(store.get(id))) as StoredReadHistoryRow | undefined;
    const devices = dedupe([...(existing?.devices || []), device]);
    const next: StoredReadHistoryRow = {
      articleId: id,
      title: title || existing?.title || '',
      sourceId: extra?.sourceId || existing?.sourceId || '',
      source: source || existing?.source || '',
      url: extra?.url || existing?.url || '',
      publishedAt: extra?.publishedAt || existing?.publishedAt || '',
      firstReadAt: existing?.firstReadAt || now,
      lastReadAt: now,
      readCount: (existing?.readCount || 0) + 1,
      charCount: existing?.charCount || 0,
      hasContent: Boolean(existing?.hasContent),
      hasColdHtml: Boolean(existing?.hasColdHtml),
      coldImages: existing?.coldImages || [],
      coldImageBytes: existing?.coldImageBytes || 0,
      coldPendingImages: Boolean(existing?.coldPendingImages),
      devices,
      weekKey: getIsoWeekKey(now),
    };
    store.put(next);
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  },

  async saveHistorySnapshot(input: {
    articleId: string;
    title: string;
    sourceId?: string;
    source: string;
    url?: string;
    publishedAt?: string;
    contentText: string;
    imageUrls: string[];
    charCount: number;
    coldHtml?: string | null;
    coldImages?: ColdImageMeta[];
    coldPendingImages?: boolean;
    device?: string;
  }): Promise<void> {
    await ensureHistoryMigrated();
    const id = String(input.articleId);
    const now = new Date().toISOString();
    const device = input.device || Capacitor.getPlatform();
    if (input.coldHtml) {
      await this.writeColdHtml(id, input.coldHtml);
    }
    const db = await openDb();
    const tx = db.transaction(['read_history', 'read_history_content'], 'readwrite');
    const hStore = tx.objectStore('read_history');
    const cStore = tx.objectStore('read_history_content');
    const existing = (await idbReq(hStore.get(id))) as StoredReadHistoryRow | undefined;
    const existingContent = (await idbReq(cStore.get(id))) as ReadHistoryContent | undefined;

    const mergedText =
      input.contentText.length >= (existingContent?.contentText?.length || 0)
        ? input.contentText
        : existingContent?.contentText || input.contentText;
    const mergedUrls = dedupe([...(existingContent?.imageUrls || []), ...(input.imageUrls || [])]);
    if (mergedText || mergedUrls.length > 0) {
      cStore.put({
        articleId: id,
        contentText: mergedText,
        imageUrls: mergedUrls,
        savedAt: now,
      } satisfies ReadHistoryContent);
    }

    const coldImgs =
      input.coldImages && input.coldImages.length > 0
        ? input.coldImages
        : existing?.coldImages || [];
    const coldImgBytes = coldImgs.reduce((sum, img) => sum + (img.bytes || 0), 0);
    const lastReadAt = existing?.lastReadAt || now;
    const next: StoredReadHistoryRow = {
      articleId: id,
      title: input.title || existing?.title || '',
      sourceId: input.sourceId || existing?.sourceId || '',
      source: input.source || existing?.source || '',
      url: input.url || existing?.url || '',
      publishedAt: input.publishedAt || existing?.publishedAt || '',
      firstReadAt: existing?.firstReadAt || lastReadAt,
      lastReadAt,
      readCount: existing?.readCount || 1,
      charCount: Math.max(input.charCount, existing?.charCount || 0),
      hasContent: Boolean(mergedText),
      hasColdHtml: Boolean(input.coldHtml) || Boolean(existing?.hasColdHtml),
      coldImages: coldImgs,
      coldImageBytes: coldImgBytes,
      coldPendingImages:
        input.coldPendingImages !== undefined
          ? input.coldPendingImages
          : Boolean(existing?.coldPendingImages),
      devices: dedupe([...(existing?.devices || []), device]),
      weekKey: existing?.weekKey || getIsoWeekKey(lastReadAt),
    };
    hStore.put(next);
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  },

  async getHistoryContent(articleId: string): Promise<{
    item: ReadHistoryItem | null;
    content: ReadHistoryContent | null;
    coldHtml: string | null;
  }> {
    await ensureHistoryMigrated();
    const db = await openDb();
    const tx = db.transaction(['read_history', 'read_history_content'], 'readonly');
    const [row, content] = await Promise.all([
      idbReq(tx.objectStore('read_history').get(articleId)) as Promise<StoredReadHistoryRow | undefined>,
      idbReq(tx.objectStore('read_history_content').get(articleId)) as Promise<ReadHistoryContent | undefined>,
    ]);
    const coldHtml = row?.hasColdHtml ? await this.readColdHtml(articleId) : null;
    return {
      item: row ? storedToReadHistoryItem(row) : null,
      content: content || null,
      coldHtml,
    };
  },

  async deleteReadHistoryItem(articleId: string): Promise<void> {
    await ensureHistoryMigrated();
    await this.deleteColdHtml(articleId);
    const db = await openDb();
    const tx = db.transaction(['read_history', 'read_history_content'], 'readwrite');
    tx.objectStore('read_history').delete(articleId);
    tx.objectStore('read_history_content').delete(articleId);
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  },

  async clearReadHistory(): Promise<void> {
    await ensureHistoryMigrated();
    const db = await openDb();
    const tx = db.transaction(['read_history', 'read_history_content', 'kv'], 'readwrite');
    tx.objectStore('read_history').clear();
    tx.objectStore('read_history_content').clear();
    tx.objectStore('kv').put({ key: 'read_history', value: [] });
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    try {
      await Filesystem.rmdir({ path: 'history-cold', directory: Directory.Data, recursive: true });
    } catch {
      // ignore
    }
  },

  async getColdStagingStats(): Promise<ColdStagingStats> {
    const all = await this.listAllRawReadHistory();
    let htmlCount = 0;
    let contentCount = 0;
    const uniqueImgs = new Map<string, number>();
    for (const r of all) {
      if (r.hasContent) contentCount++;
      if (r.hasColdHtml) htmlCount++;
      for (const img of r.coldImages || []) {
        if (img.sha1 && !uniqueImgs.has(img.sha1)) {
          uniqueImgs.set(img.sha1, img.bytes || 0);
        }
      }
    }
    let totalBytes = 0;
    for (const b of uniqueImgs.values()) totalBytes += b;
    return {
      htmlCount,
      imageCount: uniqueImgs.size,
      totalBytes,
      articleCount: all.length,
      contentCount,
    };
  },

  async clearColdStaging(articleIds?: string[]): Promise<{ freedBytes: number; clearedArticles: number }> {
    const all = await this.listAllRawReadHistory();
    const targetSet = articleIds ? new Set(articleIds) : null;
    const keptImageHashes = new Set<string>();
    const candidateDeleteImgs = new Map<string, { ext: string; bytes: number }>();
    let clearedArticles = 0;

    const db = await openDb();
    const tx = db.transaction('read_history', 'readwrite');
    const store = tx.objectStore('read_history');
    for (const r of all) {
      const shouldClear = !targetSet || targetSet.has(r.articleId);
      if (shouldClear && (r.hasColdHtml || (r.coldImages && r.coldImages.length > 0))) {
        clearedArticles++;
        for (const img of r.coldImages || []) {
          if (img.sha1) candidateDeleteImgs.set(img.sha1, { ext: img.ext, bytes: img.bytes || 0 });
        }
        store.put({
          ...r,
          hasColdHtml: false,
          coldImages: [],
          coldImageBytes: 0,
        } satisfies StoredReadHistoryRow);
        void this.deleteColdHtml(r.articleId);
      } else {
        for (const img of r.coldImages || []) {
          if (img.sha1) keptImageHashes.add(img.sha1);
        }
      }
    }
    await new Promise<void>((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });

    let freedBytes = 0;
    for (const [sha1, meta] of candidateDeleteImgs.entries()) {
      if (!keptImageHashes.has(sha1)) {
        freedBytes += meta.bytes;
        try {
          await Filesystem.deleteFile({ path: coldImageRelPath(sha1, meta.ext), directory: Directory.Data });
        } catch {
          // ignore
        }
      }
    }
    return { freedBytes, clearedArticles };
  },

  async exportHistorySyncRecords(opts?: {
    weekKey?: string;
    monthKey?: string;
    year?: string;
    includeContent?: boolean;
    includeColdHtml?: boolean;
  }): Promise<HistorySyncRecord[]> {
    let rows = await this.listAllRawReadHistory();
    if (opts?.weekKey) {
      rows = rows.filter((r) => (r.weekKey || getIsoWeekKey(r.lastReadAt)) === opts.weekKey);
    }
    if (opts?.monthKey) {
      rows = rows.filter((r) => getLocalMonthKey(r.lastReadAt) === opts.monthKey);
    }
    if (opts?.year) {
      rows = rows.filter((r) => (r.lastReadAt || '').startsWith(opts.year!));
    }

    const includeContent = opts?.includeContent !== false;
    const contentMap = new Map<string, ReadHistoryContent>();
    if (includeContent) {
      const db = await openDb();
      const tx = db.transaction('read_history_content', 'readonly');
      const allContents = (await idbReq(tx.objectStore('read_history_content').getAll())) as ReadHistoryContent[];
      for (const c of allContents) contentMap.set(c.articleId, c);
    }

    const out: HistorySyncRecord[] = [];
    for (const r of rows) {
      const c = contentMap.get(r.articleId);
      const coldHtml = opts?.includeColdHtml && r.hasColdHtml ? await this.readColdHtml(r.articleId) : null;
      out.push({
        articleId: r.articleId,
        title: r.title,
        sourceId: r.sourceId,
        source: r.source,
        url: r.url,
        publishedAt: r.publishedAt,
        firstReadAt: r.firstReadAt || r.lastReadAt,
        lastReadAt: r.lastReadAt,
        readCount: r.readCount || 1,
        charCount: r.charCount || 0,
        devices: r.devices || [],
        contentText: c?.contentText || '',
        imageUrls: c?.imageUrls || [],
        coldPendingImages: r.coldPendingImages,
        coldHtml,
        coldImages: r.coldImages || [],
      });
    }
    return out;
  },

  async mergeHistorySyncRecords(
    records: HistorySyncRecord[],
    mode: 'merge' | 'replace' = 'merge'
  ): Promise<{ mergedCount: number; contentCount: number }> {
    await ensureHistoryMigrated();
    if (mode === 'replace') {
      await this.clearReadHistory();
    }
    const db = await openDb();
    let mergedCount = 0;
    let contentCount = 0;
    const now = new Date().toISOString();

    for (const rec of records) {
      if (!rec?.articleId) continue;
      if (rec.coldHtml) {
        await this.writeColdHtml(String(rec.articleId), rec.coldHtml);
      }
      const tx = db.transaction(['read_history', 'read_history_content'], 'readwrite');
      const hStore = tx.objectStore('read_history');
      const cStore = tx.objectStore('read_history_content');
      const id = String(rec.articleId);
      const existing = (await idbReq(hStore.get(id))) as StoredReadHistoryRow | undefined;
      const existingC = (await idbReq(cStore.get(id))) as ReadHistoryContent | undefined;

      const lastReadAt =
        !existing?.lastReadAt || (rec.lastReadAt && rec.lastReadAt > existing.lastReadAt)
          ? rec.lastReadAt || existing?.lastReadAt || now
          : existing.lastReadAt;
      const firstReadAt =
        !existing?.firstReadAt || (rec.firstReadAt && rec.firstReadAt < existing.firstReadAt)
          ? rec.firstReadAt || rec.lastReadAt || existing?.firstReadAt || now
          : existing.firstReadAt;

      const mergedText =
        (rec.contentText || '').length >= (existingC?.contentText?.length || 0)
          ? rec.contentText || ''
          : existingC?.contentText || '';
      const mergedUrls = dedupe([...(existingC?.imageUrls || []), ...(rec.imageUrls || [])]);
      if (mergedText || mergedUrls.length > 0) {
        cStore.put({
          articleId: id,
          contentText: mergedText,
          imageUrls: mergedUrls,
          savedAt: now,
        } satisfies ReadHistoryContent);
        if (mergedText) contentCount++;
      }

      const imgMap = new Map<string, ColdImageMeta>();
      for (const img of existing?.coldImages || []) if (img.sha1) imgMap.set(img.sha1, img);
      for (const img of rec.coldImages || []) if (img.sha1) imgMap.set(img.sha1, img);
      const mergedImgs = Array.from(imgMap.values());
      const coldImageBytes = mergedImgs.reduce((s, x) => s + (x.bytes || 0), 0);

      hStore.put({
        articleId: id,
        title: rec.title || existing?.title || '',
        sourceId: rec.sourceId || existing?.sourceId || '',
        source: rec.source || existing?.source || '',
        url: rec.url || existing?.url || '',
        publishedAt: rec.publishedAt || existing?.publishedAt || '',
        firstReadAt,
        lastReadAt,
        readCount: Math.max(rec.readCount || 1, existing?.readCount || 1),
        charCount: Math.max(rec.charCount || 0, existing?.charCount || 0, mergedText.replace(/\s+/g, '').length),
        hasContent: Boolean(mergedText),
        hasColdHtml: Boolean(rec.coldHtml) || Boolean(existing?.hasColdHtml),
        coldImages: mergedImgs,
        coldImageBytes,
        coldPendingImages:
          mergedImgs.length > 0
            ? false
            : Boolean(rec.coldPendingImages ?? existing?.coldPendingImages),
        devices: dedupe([...(existing?.devices || []), ...(rec.devices || [])]),
        weekKey: getIsoWeekKey(lastReadAt),
      } satisfies StoredReadHistoryRow);

      await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      mergedCount++;
    }
    return { mergedCount, contentCount };
  },

  async listColdWeeks(): Promise<ColdWeekSummary[]> {
    const rows = await this.listAllRawReadHistory();
    const db = await openDb();
    const tx = db.transaction('cold_archives', 'readonly');
    const archives = (await idbReq(tx.objectStore('cold_archives').getAll())) as StoredColdArchiveRow[];
    const archiveMap = new Map(archives.map((a) => [a.weekKey, a]));

    const weekMap = new Map<
      string,
      {
        articleCount: number;
        coldHtmlCount: number;
        pendingImageArticles: number;
        imgMap: Map<string, number>;
        devices: Record<string, number>;
      }
    >();

    for (const r of rows) {
      const wk = r.weekKey || getIsoWeekKey(r.lastReadAt);
      let entry = weekMap.get(wk);
      if (!entry) {
        entry = { articleCount: 0, coldHtmlCount: 0, pendingImageArticles: 0, imgMap: new Map(), devices: {} };
        weekMap.set(wk, entry);
      }
      entry.articleCount++;
      if (r.hasColdHtml) entry.coldHtmlCount++;
      if (r.coldPendingImages) entry.pendingImageArticles++;
      for (const img of r.coldImages || []) {
        if (img.sha1 && !entry.imgMap.has(img.sha1)) entry.imgMap.set(img.sha1, img.bytes || 0);
      }
      for (const dev of r.devices || []) {
        entry.devices[dev] = (entry.devices[dev] || 0) + 1;
      }
    }

    return Array.from(weekMap.entries())
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([weekKey, e]) => {
        let stagingBytes = 0;
        for (const b of e.imgMap.values()) stagingBytes += b;
        const arch = archiveMap.get(weekKey);
        return {
          weekKey,
          dateRange: getWeekDateRangeLabel(weekKey),
          articleCount: e.articleCount,
          coldHtmlCount: e.coldHtmlCount,
          pendingImageArticles: e.pendingImageArticles,
          imageCount: e.imgMap.size,
          stagingBytes,
          devices: e.devices,
          archivedAt: arch?.archivedAt || null,
          archiveFilename: arch?.filename || null,
          archivePath: arch?.archivePath || null,
        };
      });
  },

  // ---------- JSON Backup ----------
  async exportBackup(): Promise<NativeBackupData> {
    const [customGroups, pinnedGroups, officialGroupOverrides, favoriteFolders, favoriteArticles, rawHistory] =
      await Promise.all([
        this.listCustomGroups(),
        this.listPinnedGroups(),
        this.listOfficialGroupOverrides(),
        this.ensureFolders(),
        kvGet<StoredFavArticle[]>('favorite_articles', []),
        this.listAllRawReadHistory(),
      ]);

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      customGroups,
      pinnedGroups,
      officialGroupOverrides,
      customRssSources: await this.listCustomRssSources(),
      favoriteFolders,
      favoriteArticles: favoriteArticles.map(({ id: _id, ...rest }) => rest),
      readHistory: rawHistory.map((r) => ({
        articleId: r.articleId,
        title: r.title,
        source: r.source,
        sourceId: r.sourceId,
        url: r.url,
        publishedAt: r.publishedAt,
        firstReadAt: r.firstReadAt,
        lastReadAt: r.lastReadAt,
        readCount: r.readCount,
        devices: r.devices,
        readAt: r.lastReadAt,
      })),
    };
  },

  async importBackup(
    payload: Partial<NativeBackupData>,
    mode: 'merge' | 'replace'
  ): Promise<{
    customGroups: number;
    pinnedGroups: number;
    favoriteFolders: number;
    favoriteArticles: number;
    readHistory: number;
  }> {
    const now = new Date().toISOString();
    if (mode === 'replace') {
      await kvSet('custom_groups', []);
      await kvSet('pinned_groups', []);
      await kvSet('official_group_overrides', []);
      await kvSet('custom_rss_sources', []);
      await kvSet('custom_rss_items', []);
      await kvSet('favorite_folders', [
        { id: 'default', name: '默认收藏', color: '#2563eb', createdAt: now, updatedAt: now },
      ]);
      await kvSet('favorite_articles', []);
      await this.clearReadHistory();
    }

    if (Array.isArray(payload.officialGroupOverrides)) {
      for (const o of payload.officialGroupOverrides) {
        if (o?.groupId && o?.name) {
          await this.saveOfficialGroupOverride(
            String(o.groupId),
            String(o.name),
            o.mediaIds || [],
            o.keywords || []
          );
        }
      }
    }

    if (Array.isArray(payload.customRssSources)) {
      for (const s of payload.customRssSources) {
        if (s?.url && s?.name) {
          await this.upsertCustomRssSource({
            id: s.id ? String(s.id) : undefined,
            name: String(s.name),
            url: String(s.url),
            siteUrl: String(s.siteUrl || ''),
            logo: String(s.logo || ''),
          });
        }
      }
    }

    let customGroups = 0;
    if (Array.isArray(payload.customGroups)) {
      const existing = await this.listCustomGroups();
      const map = new Map(existing.map((g) => [g.id, g]));
      for (const g of payload.customGroups) {
        if (!g?.id || !g?.name) continue;
        map.set(g.id, {
          id: String(g.id),
          name: String(g.name),
          mediaIds: dedupe(g.mediaIds || []),
          keywords: dedupe(g.keywords || []),
          createdAt: g.createdAt || now,
          updatedAt: g.updatedAt || now,
        });
        customGroups++;
      }
      await kvSet('custom_groups', Array.from(map.values()));
    }

    let pinnedGroups = 0;
    if (Array.isArray(payload.pinnedGroups)) {
      for (const p of payload.pinnedGroups) {
        if (p?.groupId) {
          await this.setGroupPinned(String(p.groupId), true);
          pinnedGroups++;
        }
      }
    }

    let favoriteFolders = 0;
    const folderIdMap = new Map<string, string>();
    if (Array.isArray(payload.favoriteFolders)) {
      const existing = await this.ensureFolders();
      for (const f of payload.favoriteFolders) {
        if (!f?.id || !f?.name) continue;
        const byId = existing.find((x) => x.id === f.id);
        const byName = existing.find((x) => x.name === f.name);
        if (byId) folderIdMap.set(f.id, byId.id);
        else if (byName) folderIdMap.set(f.id, byName.id);
        else {
          const created = await this.createFavoriteFolder(f.name, f.color || '#2563eb');
          folderIdMap.set(f.id, created.id);
          favoriteFolders++;
        }
      }
    }

    let favoriteArticles = 0;
    if (Array.isArray(payload.favoriteArticles)) {
      for (const a of payload.favoriteArticles) {
        if (!a?.articleId || !a?.title) continue;
        await this.saveFavoriteArticle({
          folderId: folderIdMap.get(a.folderId) || 'default',
          articleId: String(a.articleId),
          title: String(a.title),
          sourceId: a.sourceId,
          source: a.source,
          img: a.img,
          date: a.date,
          url: a.url,
          contentHtml: a.contentHtml,
          note: a.note,
        });
        favoriteArticles++;
      }
    }

    let readHistory = 0;
    if (Array.isArray(payload.readHistory)) {
      const recs: HistorySyncRecord[] = payload.readHistory
        .filter((r) => Boolean(r?.articleId))
        .map((r) => ({
          articleId: String(r.articleId),
          title: String(r.title || ''),
          sourceId: String(r.sourceId || ''),
          source: String(r.source || ''),
          url: String(r.url || ''),
          publishedAt: String(r.publishedAt || ''),
          firstReadAt: String(r.firstReadAt || r.readAt || now),
          lastReadAt: String(r.lastReadAt || r.readAt || now),
          readCount: Number(r.readCount || 1),
          charCount: 0,
          devices: Array.isArray(r.devices) ? r.devices : [],
          contentText: '',
          imageUrls: [],
        }));
      const res = await this.mergeHistorySyncRecords(recs, 'merge');
      readHistory = res.mergedCount;
    }

    return { customGroups, pinnedGroups, favoriteFolders, favoriteArticles, readHistory };
  },
};
