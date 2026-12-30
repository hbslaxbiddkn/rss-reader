/**
 * IndexedDB persistence layer for standalone Capacitor (Android/iOS) runtime.
 * Mirrors the exact data model of server/db.ts without needing a local Node server.
 */
import type {
  DownloadFolder,
  FavoriteArticle,
  FavoriteFolder,
  OfflineArticleSummary,
  OfflineGroupSummary,
  SavedDownloadArticleSummary,
} from '../types';

const DB_NAME = 'rss_reader_v1';
const DB_VERSION = 2;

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
  readAt: string;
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
let legacyMigrated = false;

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
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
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

  // ---------- Read History ----------
  async listReadIds(): Promise<string[]> {
    const list = await kvGet<NativeReadEntry[]>('read_history', []);
    return list.map((r) => r.articleId);
  },

  async markRead(articleId: string, title: string, source: string): Promise<void> {
    const list = await kvGet<NativeReadEntry[]>('read_history', []);
    const filtered = list.filter((r) => r.articleId !== articleId);
    filtered.unshift({ articleId, title, source, readAt: new Date().toISOString() });
    await kvSet('read_history', filtered.slice(0, 2000));
  },

  async clearReadHistory(): Promise<void> {
    await kvSet('read_history', []);
  },

  // ---------- JSON Backup ----------
  async exportBackup(): Promise<NativeBackupData> {
    const [customGroups, pinnedGroups, officialGroupOverrides, favoriteFolders, favoriteArticles, readHistory] = await Promise.all([
      this.listCustomGroups(),
      this.listPinnedGroups(),
      this.listOfficialGroupOverrides(),
      this.ensureFolders(),
      kvGet<StoredFavArticle[]>('favorite_articles', []),
      kvGet<NativeReadEntry[]>('read_history', []),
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
      readHistory,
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
      await kvSet('read_history', []);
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
      for (const r of payload.readHistory) {
        if (r?.articleId) {
          await this.markRead(String(r.articleId), String(r.title || ''), String(r.source || ''));
          readHistory++;
        }
      }
    }

    return { customGroups, pinnedGroups, favoriteFolders, favoriteArticles, readHistory };
  },
};
