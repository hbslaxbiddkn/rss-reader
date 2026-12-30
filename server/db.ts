import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  BackupPayload,
  CustomRssItemRow,
  CustomRssSourceRow,
  DownloadFolder,
  FavoriteArticle,
  FavoriteArticleFull,
  FavoriteFolder,
  OfflineArticleFull,
  OfflineArticleSummary,
  OfflineAsset,
  OfflineGroupSummary,
  SavedDownloadArticleFull,
  SavedDownloadArticleSummary,
} from './types.js';

export interface CustomGroupRow {
  id: string;
  name: string;
  mediaIds: string[];
  keywords: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PinnedGroupRow {
  groupId: string;
  pinOrder: number;
  pinnedAt: string;
}

export interface OfficialGroupOverrideRow {
  groupId: string;
  name: string;
  mediaIds: string[];
  keywords: string[];
  updatedAt: string;
}

export class AppDatabase {
  readonly dataDir: string;
  readonly mediaDir: string;
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dataDir?: string) {
    this.dataDir = path.resolve(dataDir || process.env.RSSREADER_DATA_DIR || path.join(process.cwd(), 'data'));
    this.mediaDir = path.join(this.dataDir, 'media');
    this.dbPath = path.join(this.dataDir, 'rss-reader.db');

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.mediaDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS custom_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        media_ids_json TEXT NOT NULL DEFAULT '[]',
        keywords_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pinned_groups (
        group_id TEXT PRIMARY KEY,
        pin_order INTEGER NOT NULL DEFAULT 0,
        pinned_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS official_group_overrides (
        group_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        media_ids_json TEXT NOT NULL DEFAULT '[]',
        keywords_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS favorite_folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#2563eb',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS favorite_articles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id TEXT NOT NULL REFERENCES favorite_folders(id) ON DELETE CASCADE,
        article_id TEXT NOT NULL,
        title TEXT NOT NULL,
        source_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        img TEXT NOT NULL DEFAULT '',
        local_cover TEXT,
        date TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        content_html TEXT,
        assets_json TEXT NOT NULL DEFAULT '[]',
        total_bytes INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        UNIQUE(folder_id, article_id)
      );

      CREATE INDEX IF NOT EXISTS idx_fav_articles_folder ON favorite_articles(folder_id);
      CREATE INDEX IF NOT EXISTS idx_fav_articles_article ON favorite_articles(article_id);

      CREATE TABLE IF NOT EXISTS offline_articles (
        group_id TEXT NOT NULL,
        article_id TEXT NOT NULL,
        group_name TEXT NOT NULL,
        title TEXT NOT NULL,
        source_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        img TEXT NOT NULL DEFAULT '',
        local_cover TEXT,
        date TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        raw_html TEXT NOT NULL DEFAULT '',
        offline_html TEXT NOT NULL DEFAULT '',
        assets_json TEXT NOT NULL DEFAULT '[]',
        total_bytes INTEGER NOT NULL DEFAULT 0,
        downloaded_at TEXT NOT NULL,
        PRIMARY KEY(group_id, article_id)
      );

      CREATE INDEX IF NOT EXISTS idx_offline_group ON offline_articles(group_id);
      CREATE INDEX IF NOT EXISTS idx_offline_article ON offline_articles(article_id);

      CREATE TABLE IF NOT EXISTS download_folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#059669',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS saved_downloads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id TEXT NOT NULL REFERENCES download_folders(id) ON DELETE CASCADE,
        article_id TEXT NOT NULL,
        title TEXT NOT NULL,
        source_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        img TEXT NOT NULL DEFAULT '',
        local_cover TEXT,
        date TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        raw_html TEXT NOT NULL DEFAULT '',
        offline_html TEXT NOT NULL DEFAULT '',
        assets_json TEXT NOT NULL DEFAULT '[]',
        total_bytes INTEGER NOT NULL DEFAULT 0,
        downloaded_at TEXT NOT NULL,
        UNIQUE(folder_id, article_id)
      );

      CREATE INDEX IF NOT EXISTS idx_saved_dl_folder ON saved_downloads(folder_id);
      CREATE INDEX IF NOT EXISTS idx_saved_dl_article ON saved_downloads(article_id);

      CREATE TABLE IF NOT EXISTS read_history (
        article_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        read_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upstream_cache (
        cache_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS custom_rss_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL UNIQUE,
        site_url TEXT NOT NULL DEFAULT '',
        logo TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS custom_rss_items (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES custom_rss_sources(id) ON DELETE CASCADE,
        source_name TEXT NOT NULL,
        title TEXT NOT NULL,
        link TEXT NOT NULL DEFAULT '',
        img TEXT NOT NULL DEFAULT '',
        published_at TEXT NOT NULL DEFAULT '',
        content_html TEXT NOT NULL DEFAULT '',
        fetched_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_custom_rss_items_source ON custom_rss_items(source_id, published_at DESC);
    `);

    const countRow = this.db.prepare('SELECT COUNT(*) as cnt FROM favorite_folders').get() as { cnt: number };
    if (countRow.cnt === 0) {
      const now = new Date().toISOString();
      this.db
        .prepare('INSERT INTO favorite_folders(id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('default', '默认收藏', '#2563eb', now, now);
    }

    const dlCountRow = this.db.prepare('SELECT COUNT(*) as cnt FROM download_folders').get() as { cnt: number };
    if (dlCountRow.cnt === 0) {
      const now = new Date().toISOString();
      this.db
        .prepare('INSERT INTO download_folders(id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('default', '默认下载', '#059669', now, now);
    }

    // Schema migration: ensure favorite_articles has offline asset columns
    const favCols = (
      this.db.prepare('PRAGMA table_info(favorite_articles)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!favCols.includes('local_cover')) {
      this.db.exec('ALTER TABLE favorite_articles ADD COLUMN local_cover TEXT');
    }
    if (!favCols.includes('assets_json')) {
      this.db.exec("ALTER TABLE favorite_articles ADD COLUMN assets_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!favCols.includes('total_bytes')) {
      this.db.exec('ALTER TABLE favorite_articles ADD COLUMN total_bytes INTEGER NOT NULL DEFAULT 0');
    }

    // Auto-migrate legacy saved_downloads into favorite_articles once so zero user data is lost
    this.migrateLegacySavedDownloadsToFavorites();
  }

  private migrateLegacySavedDownloadsToFavorites(): void {
    const legacyRows = this.db
      .prepare(
        `SELECT d.folder_id, f.name as folder_name, d.article_id, d.title, d.source_id, d.source,
                d.img, d.local_cover, d.date, d.url, d.raw_html, d.offline_html, d.assets_json,
                d.total_bytes, d.downloaded_at
         FROM saved_downloads d
         JOIN download_folders f ON f.id = d.folder_id`
      )
      .all() as Array<{
      folder_id: string;
      folder_name: string;
      article_id: string;
      title: string;
      source_id: string;
      source: string;
      img: string;
      local_cover: string | null;
      date: string;
      url: string;
      raw_html: string;
      offline_html: string;
      assets_json: string;
      total_bytes: number;
      downloaded_at: string;
    }>;

    if (legacyRows.length === 0) return;
    for (const r of legacyRows) {
      let targetFolderId = 'default';
      if (r.folder_id !== 'default' && r.folder_name) {
        targetFolderId = this.createFavoriteFolder(r.folder_name, '#18181b').id;
      }
      const html = r.offline_html || r.raw_html || null;
      this.db
        .prepare(
          `INSERT INTO favorite_articles(
            folder_id, article_id, title, source_id, source, img, local_cover,
            date, url, content_html, assets_json, total_bytes, note, created_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)
           ON CONFLICT(folder_id, article_id) DO UPDATE SET
            local_cover = COALESCE(excluded.local_cover, favorite_articles.local_cover),
            content_html = COALESCE(excluded.content_html, favorite_articles.content_html),
            assets_json = CASE WHEN excluded.assets_json != '[]' THEN excluded.assets_json ELSE favorite_articles.assets_json END,
            total_bytes = MAX(excluded.total_bytes, favorite_articles.total_bytes)`
        )
        .run(
          targetFolderId,
          r.article_id,
          r.title,
          r.source_id,
          r.source,
          r.img,
          r.local_cover,
          r.date,
          r.url,
          html,
          r.assets_json || '[]',
          Number(r.total_bytes || 0),
          r.downloaded_at || new Date().toISOString()
        );
    }
    this.db.exec('DELETE FROM saved_downloads');
  }

  // ---------- Upstream Cache ----------
  getUpstreamCache<T>(key: string): { payload: T; updatedAt: string } | null {
    const row = this.db
      .prepare('SELECT payload_json, updated_at FROM upstream_cache WHERE cache_key = ?')
      .get(key) as { payload_json: string; updated_at: string } | undefined;
    if (!row) return null;
    try {
      return { payload: JSON.parse(row.payload_json) as T, updatedAt: row.updated_at };
    } catch {
      return null;
    }
  }

  setUpstreamCache(key: string, payload: unknown): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO upstream_cache(cache_key, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(payload), now);
  }

  // ---------- Custom Groups ----------
  listCustomGroups(): CustomGroupRow[] {
    const rows = this.db
      .prepare('SELECT id, name, media_ids_json, keywords_json, created_at, updated_at FROM custom_groups ORDER BY created_at DESC')
      .all() as Array<{
      id: string;
      name: string;
      media_ids_json: string;
      keywords_json: string;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      mediaIds: safeJsonArray(r.media_ids_json),
      keywords: safeJsonArray(r.keywords_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  createCustomGroup(name: string, mediaIds: string[], keywords: string[]): CustomGroupRow {
    const now = new Date().toISOString();
    const id = `custom:${crypto.randomUUID().slice(0, 8)}`;
    const cleanMedia = dedupeStrings(mediaIds).slice(0, 100);
    const cleanKeywords = dedupeStrings(keywords).slice(0, 100);
    this.db
      .prepare(
        'INSERT INTO custom_groups(id, name, media_ids_json, keywords_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(id, name.trim(), JSON.stringify(cleanMedia), JSON.stringify(cleanKeywords), now, now);
    return { id, name: name.trim(), mediaIds: cleanMedia, keywords: cleanKeywords, createdAt: now, updatedAt: now };
  }

  updateCustomGroup(id: string, name: string, mediaIds: string[], keywords: string[]): CustomGroupRow | null {
    const existing = this.db
      .prepare('SELECT created_at FROM custom_groups WHERE id = ?')
      .get(id) as { created_at: string } | undefined;
    if (!existing) return null;
    const now = new Date().toISOString();
    const cleanMedia = dedupeStrings(mediaIds).slice(0, 100);
    const cleanKeywords = dedupeStrings(keywords).slice(0, 100);
    this.db
      .prepare('UPDATE custom_groups SET name = ?, media_ids_json = ?, keywords_json = ?, updated_at = ? WHERE id = ?')
      .run(name.trim(), JSON.stringify(cleanMedia), JSON.stringify(cleanKeywords), now, id);
    return {
      id,
      name: name.trim(),
      mediaIds: cleanMedia,
      keywords: cleanKeywords,
      createdAt: existing.created_at,
      updatedAt: now,
    };
  }

  deleteCustomGroup(id: string): boolean {
    const res = this.db.prepare('DELETE FROM custom_groups WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM pinned_groups WHERE group_id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---------- Official Group Local Overrides ----------
  listOfficialGroupOverrides(): OfficialGroupOverrideRow[] {
    const rows = this.db
      .prepare('SELECT group_id, name, media_ids_json, keywords_json, updated_at FROM official_group_overrides')
      .all() as Array<{
      group_id: string;
      name: string;
      media_ids_json: string;
      keywords_json: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      groupId: r.group_id,
      name: r.name,
      mediaIds: safeJsonArray(r.media_ids_json),
      keywords: safeJsonArray(r.keywords_json),
      updatedAt: r.updated_at,
    }));
  }

  saveOfficialGroupOverride(
    groupId: string,
    name: string,
    mediaIds: string[],
    keywords: string[]
  ): OfficialGroupOverrideRow {
    const now = new Date().toISOString();
    const cleanMedia = dedupeStrings(mediaIds).slice(0, 100);
    const cleanKeywords = dedupeStrings(keywords).slice(0, 100);
    const trimmed = name.trim();
    this.db
      .prepare(
        `INSERT INTO official_group_overrides(group_id, name, media_ids_json, keywords_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(group_id) DO UPDATE SET
           name = excluded.name,
           media_ids_json = excluded.media_ids_json,
           keywords_json = excluded.keywords_json,
           updated_at = excluded.updated_at`
      )
      .run(groupId, trimmed, JSON.stringify(cleanMedia), JSON.stringify(cleanKeywords), now);
    return { groupId, name: trimmed, mediaIds: cleanMedia, keywords: cleanKeywords, updatedAt: now };
  }

  deleteOfficialGroupOverride(groupId: string): boolean {
    const res = this.db.prepare('DELETE FROM official_group_overrides WHERE group_id = ?').run(groupId);
    return Number(res.changes) > 0;
  }

  // ---------- Pinned News Groups ----------
  listPinnedGroups(): PinnedGroupRow[] {
    const rows = this.db
      .prepare('SELECT group_id, pin_order, pinned_at FROM pinned_groups ORDER BY pin_order ASC, pinned_at ASC')
      .all() as Array<{ group_id: string; pin_order: number; pinned_at: string }>;
    return rows.map((r) => ({
      groupId: r.group_id,
      pinOrder: r.pin_order,
      pinnedAt: r.pinned_at,
    }));
  }

  setGroupPinned(groupId: string, pinned: boolean): void {
    if (pinned) {
      const maxRow = this.db.prepare('SELECT COALESCE(MAX(pin_order), 0) as m FROM pinned_groups').get() as { m: number };
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO pinned_groups(group_id, pin_order, pinned_at)
           VALUES (?, ?, ?)
           ON CONFLICT(group_id) DO NOTHING`
        )
        .run(groupId, maxRow.m + 1, now);
    } else {
      this.db.prepare('DELETE FROM pinned_groups WHERE group_id = ?').run(groupId);
    }
  }

  // ---------- Favorite Folders ----------
  listFavoriteFolders(): FavoriteFolder[] {
    const rows = this.db
      .prepare(
        `SELECT f.id, f.name, f.color, f.created_at, f.updated_at,
                COUNT(a.id) as cnt, COALESCE(SUM(a.total_bytes), 0) as total_bytes
         FROM favorite_folders f
         LEFT JOIN favorite_articles a ON a.folder_id = f.id
         GROUP BY f.id
         ORDER BY CASE WHEN f.id = 'default' THEN 0 ELSE 1 END, f.created_at ASC`
      )
      .all() as Array<{
      id: string;
      name: string;
      color: string;
      created_at: string;
      updated_at: string;
      cnt: number;
      total_bytes: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      color: r.color,
      count: Number(r.cnt),
      totalBytes: Number(r.total_bytes),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getFavoriteFolderByName(name: string): FavoriteFolder | null {
    const row = this.db
      .prepare('SELECT id, name, color, created_at, updated_at FROM favorite_folders WHERE name = ?')
      .get(name.trim()) as
      | { id: string; name: string; color: string; created_at: string; updated_at: string }
      | undefined;
    if (!row) return null;
    const stats = this.db
      .prepare('SELECT COUNT(*) as cnt, COALESCE(SUM(total_bytes), 0) as total_bytes FROM favorite_articles WHERE folder_id = ?')
      .get(row.id) as { cnt: number; total_bytes: number };
    return {
      id: row.id,
      name: row.name,
      color: row.color,
      count: Number(stats.cnt),
      totalBytes: Number(stats.total_bytes),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getFavoriteFolder(id: string): FavoriteFolder | null {
    const row = this.db
      .prepare('SELECT id, name, color, created_at, updated_at FROM favorite_folders WHERE id = ?')
      .get(id) as
      | { id: string; name: string; color: string; created_at: string; updated_at: string }
      | undefined;
    if (!row) return null;
    const stats = this.db
      .prepare('SELECT COUNT(*) as cnt, COALESCE(SUM(total_bytes), 0) as total_bytes FROM favorite_articles WHERE folder_id = ?')
      .get(row.id) as { cnt: number; total_bytes: number };
    return {
      id: row.id,
      name: row.name,
      color: row.color,
      count: Number(stats.cnt),
      totalBytes: Number(stats.total_bytes),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createFavoriteFolder(name: string, color = '#18181b'): FavoriteFolder {
    const trimmed = name.trim();
    const existing = this.getFavoriteFolderByName(trimmed);
    if (existing) return existing;
    const now = new Date().toISOString();
    const id = `fav:${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare('INSERT INTO favorite_folders(id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, trimmed, color, now, now);
    return { id, name: trimmed, color, count: 0, totalBytes: 0, createdAt: now, updatedAt: now };
  }

  updateFavoriteFolder(id: string, name: string, color?: string): FavoriteFolder | null {
    const existing = this.getFavoriteFolder(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextColor = color || existing.color;
    this.db
      .prepare('UPDATE favorite_folders SET name = ?, color = ?, updated_at = ? WHERE id = ?')
      .run(name.trim(), nextColor, now, id);
    return { ...existing, name: name.trim(), color: nextColor, updatedAt: now };
  }

  deleteFavoriteFolder(id: string): boolean {
    if (id === 'default') {
      throw new Error('默认收藏夹不可删除');
    }
    const res = this.db.prepare('DELETE FROM favorite_folders WHERE id = ?').run(id);
    if (Number(res.changes) > 0) {
      this.gcOrphanMediaFiles();
      return true;
    }
    return false;
  }

  // ---------- Favorite Articles (Auto-Downloaded Offline) ----------
  listFavoriteArticles(folderId?: string, query?: string): FavoriteArticle[] {
    const conditions: string[] = [];
    const params: string[] = [];

    if (folderId && folderId !== 'all') {
      conditions.push('a.folder_id = ?');
      params.push(folderId);
    }
    if (query && query.trim()) {
      conditions.push('(a.title LIKE ? OR a.source LIKE ? OR a.note LIKE ?)');
      const like = `%${query.trim()}%`;
      params.push(like, like, like);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT a.id, a.folder_id, f.name as folder_name, a.article_id, a.title, a.source_id, a.source,
                a.img, a.local_cover, a.date, a.url, a.content_html, a.assets_json, a.total_bytes, a.note, a.created_at
         FROM favorite_articles a
         JOIN favorite_folders f ON f.id = a.folder_id
         ${where}
         ORDER BY a.created_at DESC, a.id DESC`
      )
      .all(...params) as Array<{
      id: number;
      folder_id: string;
      folder_name: string;
      article_id: string;
      title: string;
      source_id: string;
      source: string;
      img: string;
      local_cover: string | null;
      date: string;
      url: string;
      content_html: string | null;
      assets_json: string;
      total_bytes: number;
      note: string;
      created_at: string;
    }>;

    return rows.map((r) => {
      const assets = safeJsonAssets(r.assets_json);
      return {
        id: Number(r.id),
        folderId: r.folder_id,
        folderName: r.folder_name,
        articleId: r.article_id,
        title: r.title,
        sourceId: r.source_id,
        source: r.source,
        img: r.img,
        localCover: r.local_cover,
        date: r.date,
        url: r.url,
        contentHtml: r.content_html,
        assetCount: assets.length,
        totalBytes: Number(r.total_bytes || 0),
        note: r.note,
        createdAt: r.created_at,
      };
    });
  }

  listFavoriteArticlesFull(folderId: string): FavoriteArticleFull[] {
    const rows = this.db
      .prepare(
        `SELECT a.id, a.folder_id, f.name as folder_name, a.article_id, a.title, a.source_id, a.source,
                a.img, a.local_cover, a.date, a.url, a.content_html, a.assets_json, a.total_bytes, a.note, a.created_at
         FROM favorite_articles a
         JOIN favorite_folders f ON f.id = a.folder_id
         WHERE a.folder_id = ?
         ORDER BY a.created_at DESC, a.id DESC`
      )
      .all(folderId) as Array<{
      id: number;
      folder_id: string;
      folder_name: string;
      article_id: string;
      title: string;
      source_id: string;
      source: string;
      img: string;
      local_cover: string | null;
      date: string;
      url: string;
      content_html: string | null;
      assets_json: string;
      total_bytes: number;
      note: string;
      created_at: string;
    }>;

    return rows.map((r) => {
      const assets = safeJsonAssets(r.assets_json);
      return {
        id: Number(r.id),
        folderId: r.folder_id,
        folderName: r.folder_name,
        articleId: r.article_id,
        title: r.title,
        sourceId: r.source_id,
        source: r.source,
        img: r.img,
        localCover: r.local_cover,
        date: r.date,
        url: r.url,
        contentHtml: r.content_html,
        assets,
        assetCount: assets.length,
        totalBytes: Number(r.total_bytes || 0),
        note: r.note,
        createdAt: r.created_at,
      };
    });
  }

  getFavoriteArticleFull(articleId: string, folderId?: string): FavoriteArticleFull | null {
    const row = (
      folderId
        ? this.db
            .prepare(
              `SELECT a.id, a.folder_id, f.name as folder_name, a.article_id, a.title, a.source_id, a.source,
                      a.img, a.local_cover, a.date, a.url, a.content_html, a.assets_json, a.total_bytes, a.note, a.created_at
               FROM favorite_articles a
               JOIN favorite_folders f ON f.id = a.folder_id
               WHERE a.folder_id = ? AND a.article_id = ?`
            )
            .get(folderId, articleId)
        : this.db
            .prepare(
              `SELECT a.id, a.folder_id, f.name as folder_name, a.article_id, a.title, a.source_id, a.source,
                      a.img, a.local_cover, a.date, a.url, a.content_html, a.assets_json, a.total_bytes, a.note, a.created_at
               FROM favorite_articles a
               JOIN favorite_folders f ON f.id = a.folder_id
               WHERE a.article_id = ?
               ORDER BY a.total_bytes DESC, a.created_at DESC
               LIMIT 1`
            )
            .get(articleId)
    ) as
      | {
          id: number;
          folder_id: string;
          folder_name: string;
          article_id: string;
          title: string;
          source_id: string;
          source: string;
          img: string;
          local_cover: string | null;
          date: string;
          url: string;
          content_html: string | null;
          assets_json: string;
          total_bytes: number;
          note: string;
          created_at: string;
        }
      | undefined;

    if (!row) return null;
    const assets = safeJsonAssets(row.assets_json);
    return {
      id: Number(row.id),
      folderId: row.folder_id,
      folderName: row.folder_name,
      articleId: row.article_id,
      title: row.title,
      sourceId: row.source_id,
      source: row.source,
      img: row.img,
      localCover: row.local_cover,
      date: row.date,
      url: row.url,
      contentHtml: row.content_html,
      assets,
      assetCount: assets.length,
      totalBytes: Number(row.total_bytes || 0),
      note: row.note,
      createdAt: row.created_at,
    };
  }

  getFavoriteMembershipMap(): Record<string, string[]> {
    const rows = this.db
      .prepare('SELECT article_id, folder_id FROM favorite_articles')
      .all() as Array<{ article_id: string; folder_id: string }>;
    const map: Record<string, string[]> = {};
    for (const r of rows) {
      if (!map[r.article_id]) map[r.article_id] = [];
      map[r.article_id].push(r.folder_id);
    }
    return map;
  }

  saveFavoriteArticle(input: {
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
    assets?: OfflineAsset[];
    totalBytes?: number;
    note?: string;
  }): FavoriteArticle {
    let targetFolderId = input.folderId;
    if (!targetFolderId && input.folderName) {
      const folder = this.createFavoriteFolder(input.folderName);
      targetFolderId = folder.id;
    }
    if (!targetFolderId) {
      targetFolderId = 'default';
    }
    const folder = this.getFavoriteFolder(targetFolderId);
    if (!folder) {
      throw new Error('目标收藏分组不存在');
    }

    const assets = Array.isArray(input.assets) ? input.assets : [];
    const htmlStr = input.contentHtml ?? null;
    const computedBytes =
      typeof input.totalBytes === 'number' && input.totalBytes > 0
        ? input.totalBytes
        : (htmlStr ? Buffer.byteLength(htmlStr, 'utf8') : 0) +
          assets.reduce((sum, a) => sum + Number(a.bytes || 0), 0);

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO favorite_articles(
          folder_id, article_id, title, source_id, source, img, local_cover,
          date, url, content_html, assets_json, total_bytes, note, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(folder_id, article_id) DO UPDATE SET
           title = excluded.title,
           source_id = excluded.source_id,
           source = excluded.source,
           img = excluded.img,
           local_cover = COALESCE(excluded.local_cover, favorite_articles.local_cover),
           date = excluded.date,
           url = excluded.url,
           content_html = COALESCE(excluded.content_html, favorite_articles.content_html),
           assets_json = CASE WHEN excluded.assets_json != '[]' THEN excluded.assets_json ELSE favorite_articles.assets_json END,
           total_bytes = CASE WHEN excluded.total_bytes > 0 THEN excluded.total_bytes ELSE favorite_articles.total_bytes END,
           note = CASE WHEN excluded.note != '' THEN excluded.note ELSE favorite_articles.note END`
      )
      .run(
        targetFolderId,
        String(input.articleId),
        input.title,
        String(input.sourceId ?? ''),
        input.source ?? '',
        input.img ?? '',
        input.localCover ?? null,
        input.date ?? '',
        input.url ?? '',
        htmlStr,
        JSON.stringify(assets),
        computedBytes,
        input.note ?? '',
        now
      );

    const saved = this.getFavoriteArticleFull(String(input.articleId), targetFolderId);
    if (!saved) {
      throw new Error('保存收藏记录失败');
    }
    const { assets: _assets, ...summary } = saved;
    return summary;
  }

  moveFavoriteArticle(articleId: string, fromFolderId: string, toFolderId: string): boolean {
    if (fromFolderId === toFolderId) return true;
    const targetFolder = this.getFavoriteFolder(toFolderId);
    if (!targetFolder) throw new Error('目标收藏分组不存在');

    const alreadyInTarget = this.db
      .prepare('SELECT id FROM favorite_articles WHERE folder_id = ? AND article_id = ?')
      .get(toFolderId, articleId);

    if (alreadyInTarget) {
      const del = this.db
        .prepare('DELETE FROM favorite_articles WHERE folder_id = ? AND article_id = ?')
        .run(fromFolderId, articleId);
      return Number(del.changes) > 0;
    }

    const res = this.db
      .prepare('UPDATE favorite_articles SET folder_id = ? WHERE folder_id = ? AND article_id = ?')
      .run(toFolderId, fromFolderId, articleId);
    return Number(res.changes) > 0;
  }

  removeFavoriteArticle(articleId: string, folderId?: string): boolean {
    const res = folderId
      ? this.db
          .prepare('DELETE FROM favorite_articles WHERE article_id = ? AND folder_id = ?')
          .run(articleId, folderId)
      : this.db.prepare('DELETE FROM favorite_articles WHERE article_id = ?').run(articleId);
    if (Number(res.changes) > 0) {
      this.gcOrphanMediaFiles();
      return true;
    }
    return false;
  }

  updateFavoriteArticleMedia(
    articleId: string,
    media: {
      localCover: string | null;
      contentHtml: string;
      assets: OfflineAsset[];
      totalBytes: number;
    }
  ): boolean {
    const assetsJson = JSON.stringify(media.assets || []);
    const res = this.db
      .prepare(
        `UPDATE favorite_articles
         SET local_cover = COALESCE(?, local_cover),
             content_html = CASE WHEN ? != '' THEN ? ELSE content_html END,
             assets_json = CASE WHEN ? != '[]' THEN ? ELSE assets_json END,
             total_bytes = CASE WHEN ? > 0 THEN ? ELSE total_bytes END
         WHERE article_id = ?`
      )
      .run(
        media.localCover,
        media.contentHtml,
        media.contentHtml,
        assetsJson,
        assetsJson,
        media.totalBytes,
        media.totalBytes,
        articleId
      );
    if (Number(res.changes) === 0) {
      this.gcOrphanMediaFiles();
      return false;
    }
    return true;
  }

  // ---------- Offline Articles ----------
  hasOfflineArticle(groupId: string, articleId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 as ok FROM offline_articles WHERE group_id = ? AND article_id = ?')
      .get(groupId, articleId);
    return Boolean(row);
  }

  saveOfflineArticle(entry: {
    groupId: string;
    groupName: string;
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
    assets: OfflineAsset[];
    totalBytes: number;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO offline_articles(
          group_id, article_id, group_name, title, source_id, source, img, local_cover,
          date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(group_id, article_id) DO UPDATE SET
          group_name = excluded.group_name,
          title = excluded.title,
          source_id = excluded.source_id,
          source = excluded.source,
          img = excluded.img,
          local_cover = excluded.local_cover,
          date = excluded.date,
          url = excluded.url,
          raw_html = excluded.raw_html,
          offline_html = excluded.offline_html,
          assets_json = excluded.assets_json,
          total_bytes = excluded.total_bytes,
          downloaded_at = excluded.downloaded_at`
      )
      .run(
        entry.groupId,
        String(entry.articleId),
        entry.groupName,
        entry.title,
        String(entry.sourceId),
        entry.source,
        entry.img,
        entry.localCover,
        entry.date,
        entry.url,
        entry.rawHtml,
        entry.offlineHtml,
        JSON.stringify(entry.assets),
        entry.totalBytes,
        now
      );
  }

  listOfflineGroups(): OfflineGroupSummary[] {
    const rows = this.db
      .prepare(
        `SELECT group_id, MAX(group_name) as group_name, COUNT(*) as article_count,
                COALESCE(SUM(total_bytes), 0) as total_bytes, MAX(downloaded_at) as last_downloaded_at
         FROM offline_articles
         GROUP BY group_id
         ORDER BY last_downloaded_at DESC`
      )
      .all() as Array<{
      group_id: string;
      group_name: string;
      article_count: number;
      total_bytes: number;
      last_downloaded_at: string;
    }>;

    return rows.map((r) => ({
      groupId: r.group_id,
      groupName: r.group_name,
      articleCount: Number(r.article_count),
      totalBytes: Number(r.total_bytes),
      lastDownloadedAt: r.last_downloaded_at,
    }));
  }

  listOfflineArticles(groupId: string, query?: string): OfflineArticleSummary[] {
    const conditions = ['group_id = ?'];
    const params: string[] = [groupId];
    if (query && query.trim()) {
      conditions.push('(title LIKE ? OR source LIKE ?)');
      const like = `%${query.trim()}%`;
      params.push(like, like);
    }
    const rows = this.db
      .prepare(
        `SELECT group_id, group_name, article_id, title, source_id, source, img, local_cover,
                date, url, assets_json, total_bytes, downloaded_at
         FROM offline_articles
         WHERE ${conditions.join(' AND ')}
         ORDER BY date DESC, downloaded_at DESC`
      )
      .all(...params) as Array<{
      group_id: string;
      group_name: string;
      article_id: string;
      title: string;
      source_id: string;
      source: string;
      img: string;
      local_cover: string | null;
      date: string;
      url: string;
      assets_json: string;
      total_bytes: number;
      downloaded_at: string;
    }>;

    return rows.map((r) => {
      const assets = safeJsonAssets(r.assets_json);
      return {
        groupId: r.group_id,
        groupName: r.group_name,
        articleId: r.article_id,
        title: r.title,
        sourceId: r.source_id,
        source: r.source,
        img: r.img,
        localCover: r.local_cover,
        date: r.date,
        url: r.url,
        totalBytes: Number(r.total_bytes),
        assetCount: assets.length,
        downloadedAt: r.downloaded_at,
      };
    });
  }

  listOfflineArticlesFull(groupId: string): OfflineArticleFull[] {
    const rows = this.db
      .prepare(
        `SELECT group_id, group_name, article_id, title, source_id, source, img, local_cover,
                date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
         FROM offline_articles
         WHERE group_id = ?
         ORDER BY date DESC, downloaded_at DESC`
      )
      .all(groupId) as Array<{
      group_id: string;
      group_name: string;
      article_id: string;
      title: string;
      source_id: string;
      source: string;
      img: string;
      local_cover: string | null;
      date: string;
      url: string;
      raw_html: string;
      offline_html: string;
      assets_json: string;
      total_bytes: number;
      downloaded_at: string;
    }>;

    return rows.map((r) => {
      const assets = safeJsonAssets(r.assets_json);
      return {
        groupId: r.group_id,
        groupName: r.group_name,
        articleId: r.article_id,
        title: r.title,
        sourceId: r.source_id,
        source: r.source,
        img: r.img,
        localCover: r.local_cover,
        date: r.date,
        url: r.url,
        rawHtml: r.raw_html,
        offlineHtml: r.offline_html,
        assets,
        assetCount: assets.length,
        totalBytes: Number(r.total_bytes),
        downloadedAt: r.downloaded_at,
      };
    });
  }

  getOfflineArticle(articleId: string, groupId?: string): OfflineArticleFull | null {
    const row = (
      groupId
        ? this.db
            .prepare(
              `SELECT group_id, group_name, article_id, title, source_id, source, img, local_cover,
                      date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
               FROM offline_articles WHERE group_id = ? AND article_id = ?`
            )
            .get(groupId, articleId)
        : this.db
            .prepare(
              `SELECT group_id, group_name, article_id, title, source_id, source, img, local_cover,
                      date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
               FROM offline_articles WHERE article_id = ? ORDER BY downloaded_at DESC LIMIT 1`
            )
            .get(articleId)
    ) as
      | {
          group_id: string;
          group_name: string;
          article_id: string;
          title: string;
          source_id: string;
          source: string;
          img: string;
          local_cover: string | null;
          date: string;
          url: string;
          raw_html: string;
          offline_html: string;
          assets_json: string;
          total_bytes: number;
          downloaded_at: string;
        }
      | undefined;

    if (!row) return null;
    const assets = safeJsonAssets(row.assets_json);
    return {
      groupId: row.group_id,
      groupName: row.group_name,
      articleId: row.article_id,
      title: row.title,
      sourceId: row.source_id,
      source: row.source,
      img: row.img,
      localCover: row.local_cover,
      date: row.date,
      url: row.url,
      rawHtml: row.raw_html,
      offlineHtml: row.offline_html,
      assets,
      assetCount: assets.length,
      totalBytes: Number(row.total_bytes),
      downloadedAt: row.downloaded_at,
    };
  }

  getOfflineArticleIds(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT article_id FROM offline_articles')
      .all() as Array<{ article_id: string }>;
    return rows.map((r) => r.article_id);
  }

  deleteOfflineGroup(groupId: string): number {
    const res = this.db.prepare('DELETE FROM offline_articles WHERE group_id = ?').run(groupId);
    this.gcOrphanMediaFiles();
    return Number(res.changes);
  }

  clearAllOfflineCache(): number {
    const res = this.db.prepare('DELETE FROM offline_articles').run();
    this.gcOrphanMediaFiles();
    return Number(res.changes);
  }

  deleteOfflineArticle(groupId: string, articleId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM offline_articles WHERE group_id = ? AND article_id = ?')
      .run(groupId, articleId);
    if (Number(res.changes) > 0) {
      this.gcOrphanMediaFiles();
      return true;
    }
    return false;
  }

  // ---------- Saved Download Folders & Articles (Separate from Offline Cache) ----------
  listDownloadFolders(): DownloadFolder[] {
    const rows = this.db
      .prepare(
        `SELECT f.id, f.name, f.color, f.created_at, f.updated_at,
                COUNT(d.id) as cnt, COALESCE(SUM(d.total_bytes), 0) as total_bytes
         FROM download_folders f
         LEFT JOIN saved_downloads d ON d.folder_id = f.id
         GROUP BY f.id
         ORDER BY CASE WHEN f.id = 'default' THEN 0 ELSE 1 END, f.created_at ASC`
      )
      .all() as Array<{
      id: string;
      name: string;
      color: string;
      created_at: string;
      updated_at: string;
      cnt: number;
      total_bytes: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      color: r.color,
      count: Number(r.cnt),
      totalBytes: Number(r.total_bytes),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getDownloadFolder(id: string): DownloadFolder | null {
    const list = this.listDownloadFolders();
    return list.find((f) => f.id === id) ?? null;
  }

  getDownloadFolderByName(name: string): DownloadFolder | null {
    const trimmed = name.trim();
    const list = this.listDownloadFolders();
    return list.find((f) => f.name === trimmed) ?? null;
  }

  createDownloadFolder(name: string, color = '#059669'): DownloadFolder {
    const trimmed = name.trim();
    const existing = this.getDownloadFolderByName(trimmed);
    if (existing) return existing;
    const now = new Date().toISOString();
    const id = `dl:${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare('INSERT INTO download_folders(id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, trimmed, color, now, now);
    return { id, name: trimmed, color, count: 0, totalBytes: 0, createdAt: now, updatedAt: now };
  }

  updateDownloadFolder(id: string, name: string, color?: string): DownloadFolder | null {
    const existing = this.getDownloadFolder(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextColor = color || existing.color;
    this.db
      .prepare('UPDATE download_folders SET name = ?, color = ?, updated_at = ? WHERE id = ?')
      .run(name.trim(), nextColor, now, id);
    return { ...existing, name: name.trim(), color: nextColor, updatedAt: now };
  }

  deleteDownloadFolder(id: string): boolean {
    if (id === 'default') throw new Error('默认下载分组不可删除');
    const res = this.db.prepare('DELETE FROM download_folders WHERE id = ?').run(id);
    this.gcOrphanMediaFiles();
    return Number(res.changes) > 0;
  }

  getSavedDownloadMembershipMap(): Record<string, string[]> {
    const rows = this.db
      .prepare('SELECT article_id, folder_id FROM saved_downloads')
      .all() as Array<{ article_id: string; folder_id: string }>;
    const map: Record<string, string[]> = {};
    for (const r of rows) {
      if (!map[r.article_id]) map[r.article_id] = [];
      map[r.article_id].push(r.folder_id);
    }
    return map;
  }

  saveDownloadedArticle(entry: {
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
    assets: OfflineAsset[];
    totalBytes: number;
  }): SavedDownloadArticleSummary {
    let targetFolderId = entry.folderId;
    if (!targetFolderId && entry.folderName) {
      targetFolderId = this.createDownloadFolder(entry.folderName).id;
    }
    if (!targetFolderId) targetFolderId = 'default';
    const folder = this.getDownloadFolder(targetFolderId);
    if (!folder) throw new Error('目标下载分组不存在');

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO saved_downloads(
          folder_id, article_id, title, source_id, source, img, local_cover,
          date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(folder_id, article_id) DO UPDATE SET
          title = excluded.title,
          source_id = excluded.source_id,
          source = excluded.source,
          img = excluded.img,
          local_cover = excluded.local_cover,
          date = excluded.date,
          url = excluded.url,
          raw_html = excluded.raw_html,
          offline_html = excluded.offline_html,
          assets_json = excluded.assets_json,
          total_bytes = excluded.total_bytes,
          downloaded_at = excluded.downloaded_at`
      )
      .run(
        targetFolderId,
        String(entry.articleId),
        entry.title,
        String(entry.sourceId),
        entry.source,
        entry.img,
        entry.localCover,
        entry.date,
        entry.url,
        entry.rawHtml,
        entry.offlineHtml,
        JSON.stringify(entry.assets),
        entry.totalBytes,
        now
      );

    const saved = this.listSavedDownloads(targetFolderId).find((x) => x.articleId === String(entry.articleId));
    if (!saved) throw new Error('保存下载记录失败');
    return saved;
  }

  listSavedDownloads(folderId?: string, query?: string): SavedDownloadArticleSummary[] {
    const conditions: string[] = [];
    const params: string[] = [];
    if (folderId && folderId !== 'all') {
      conditions.push('d.folder_id = ?');
      params.push(folderId);
    }
    if (query && query.trim()) {
      conditions.push('(d.title LIKE ? OR d.source LIKE ?)');
      const like = `%${query.trim()}%`;
      params.push(like, like);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT d.id, d.folder_id, f.name as folder_name, d.article_id, d.title, d.source_id, d.source,
                d.img, d.local_cover, d.date, d.url, d.assets_json, d.total_bytes, d.downloaded_at
         FROM saved_downloads d
         JOIN download_folders f ON f.id = d.folder_id
         ${where}
         ORDER BY d.downloaded_at DESC, d.id DESC`
      )
      .all(...params) as Array<{
      id: number;
      folder_id: string;
      folder_name: string;
      article_id: string;
      title: string;
      source_id: string;
      source: string;
      img: string;
      local_cover: string | null;
      date: string;
      url: string;
      assets_json: string;
      total_bytes: number;
      downloaded_at: string;
    }>;

    return rows.map((r) => ({
      id: Number(r.id),
      folderId: r.folder_id,
      folderName: r.folder_name,
      articleId: r.article_id,
      title: r.title,
      sourceId: r.source_id,
      source: r.source,
      img: r.img,
      localCover: r.local_cover,
      date: r.date,
      url: r.url,
      totalBytes: Number(r.total_bytes),
      assetCount: safeJsonAssets(r.assets_json).length,
      downloadedAt: r.downloaded_at,
    }));
  }

  listSavedDownloadsFull(folderId: string): SavedDownloadArticleFull[] {
    const rows = this.db
      .prepare(
        `SELECT d.id, d.folder_id, f.name as folder_name, d.article_id, d.title, d.source_id, d.source,
                d.img, d.local_cover, d.date, d.url, d.raw_html, d.offline_html, d.assets_json, d.total_bytes, d.downloaded_at
         FROM saved_downloads d
         JOIN download_folders f ON f.id = d.folder_id
         WHERE d.folder_id = ?
         ORDER BY d.downloaded_at DESC, d.id DESC`
      )
      .all(folderId) as Array<{
      id: number;
      folder_id: string;
      folder_name: string;
      article_id: string;
      title: string;
      source_id: string;
      source: string;
      img: string;
      local_cover: string | null;
      date: string;
      url: string;
      raw_html: string;
      offline_html: string;
      assets_json: string;
      total_bytes: number;
      downloaded_at: string;
    }>;

    return rows.map((r) => {
      const assets = safeJsonAssets(r.assets_json);
      return {
        id: Number(r.id),
        folderId: r.folder_id,
        folderName: r.folder_name,
        articleId: r.article_id,
        title: r.title,
        sourceId: r.source_id,
        source: r.source,
        img: r.img,
        localCover: r.local_cover,
        date: r.date,
        url: r.url,
        rawHtml: r.raw_html,
        offlineHtml: r.offline_html,
        assets,
        assetCount: assets.length,
        totalBytes: Number(r.total_bytes),
        downloadedAt: r.downloaded_at,
      };
    });
  }

  getSavedDownloadArticle(articleId: string, folderId?: string): SavedDownloadArticleFull | null {
    const row = (
      folderId
        ? this.db
            .prepare(
              `SELECT d.id, d.folder_id, f.name as folder_name, d.article_id, d.title, d.source_id, d.source,
                      d.img, d.local_cover, d.date, d.url, d.raw_html, d.offline_html, d.assets_json, d.total_bytes, d.downloaded_at
               FROM saved_downloads d
               JOIN download_folders f ON f.id = d.folder_id
               WHERE d.folder_id = ? AND d.article_id = ?`
            )
            .get(folderId, articleId)
        : this.db
            .prepare(
              `SELECT d.id, d.folder_id, f.name as folder_name, d.article_id, d.title, d.source_id, d.source,
                      d.img, d.local_cover, d.date, d.url, d.raw_html, d.offline_html, d.assets_json, d.total_bytes, d.downloaded_at
               FROM saved_downloads d
               JOIN download_folders f ON f.id = d.folder_id
               WHERE d.article_id = ? ORDER BY d.downloaded_at DESC LIMIT 1`
            )
            .get(articleId)
    ) as
      | {
          id: number;
          folder_id: string;
          folder_name: string;
          article_id: string;
          title: string;
          source_id: string;
          source: string;
          img: string;
          local_cover: string | null;
          date: string;
          url: string;
          raw_html: string;
          offline_html: string;
          assets_json: string;
          total_bytes: number;
          downloaded_at: string;
        }
      | undefined;

    if (!row) return null;
    const assets = safeJsonAssets(row.assets_json);
    return {
      id: Number(row.id),
      folderId: row.folder_id,
      folderName: row.folder_name,
      articleId: row.article_id,
      title: row.title,
      sourceId: row.source_id,
      source: row.source,
      img: row.img,
      localCover: row.local_cover,
      date: row.date,
      url: row.url,
      rawHtml: row.raw_html,
      offlineHtml: row.offline_html,
      assets,
      assetCount: assets.length,
      totalBytes: Number(row.total_bytes),
      downloadedAt: row.downloaded_at,
    };
  }

  moveSavedDownloadArticle(articleId: string, fromFolderId: string, toFolderId: string): boolean {
    if (fromFolderId === toFolderId) return true;
    const target = this.getDownloadFolder(toFolderId);
    if (!target) throw new Error('目标下载分组不存在');
    const exists = this.db
      .prepare('SELECT id FROM saved_downloads WHERE folder_id = ? AND article_id = ?')
      .get(toFolderId, articleId);
    if (exists) {
      const del = this.db
        .prepare('DELETE FROM saved_downloads WHERE folder_id = ? AND article_id = ?')
        .run(fromFolderId, articleId);
      return Number(del.changes) > 0;
    }
    const res = this.db
      .prepare('UPDATE saved_downloads SET folder_id = ? WHERE folder_id = ? AND article_id = ?')
      .run(toFolderId, fromFolderId, articleId);
    return Number(res.changes) > 0;
  }

  removeSavedDownloadArticle(articleId: string, folderId?: string): boolean {
    const res = folderId
      ? this.db.prepare('DELETE FROM saved_downloads WHERE article_id = ? AND folder_id = ?').run(articleId, folderId)
      : this.db.prepare('DELETE FROM saved_downloads WHERE article_id = ?').run(articleId);
    if (Number(res.changes) > 0) {
      this.gcOrphanMediaFiles();
      return true;
    }
    return false;
  }

  gcOrphanMediaFiles(): number {
    const offlineRows = this.db
      .prepare('SELECT local_cover, assets_json FROM offline_articles')
      .all() as Array<{ local_cover: string | null; assets_json: string }>;
    const savedRows = this.db
      .prepare('SELECT local_cover, assets_json FROM saved_downloads')
      .all() as Array<{ local_cover: string | null; assets_json: string }>;
    const favRows = this.db
      .prepare('SELECT local_cover, assets_json FROM favorite_articles')
      .all() as Array<{ local_cover: string | null; assets_json: string }>;

    const referenced = new Set<string>();
    for (const r of [...offlineRows, ...savedRows, ...favRows]) {
      if (r.local_cover) referenced.add(path.basename(r.local_cover));
      for (const a of safeJsonAssets(r.assets_json)) {
        if (a.filename) referenced.add(path.basename(a.filename));
      }
    }

    let removed = 0;
    if (!fs.existsSync(this.mediaDir)) return 0;
    for (const entry of fs.readdirSync(this.mediaDir)) {
      if (!referenced.has(entry)) {
        try {
          fs.unlinkSync(path.join(this.mediaDir, entry));
          removed++;
        } catch {
          // ignore locked file
        }
      }
    }
    return removed;
  }

  // ---------- Read History ----------
  markRead(articleId: string, title: string, source: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO read_history(article_id, title, source, read_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(article_id) DO UPDATE SET read_at = excluded.read_at, title = excluded.title`
      )
      .run(String(articleId), title, source, now);
  }

  listReadIds(): string[] {
    const rows = this.db
      .prepare('SELECT article_id FROM read_history ORDER BY read_at DESC LIMIT 2000')
      .all() as Array<{ article_id: string }>;
    return rows.map((r) => r.article_id);
  }

  clearReadHistory(): void {
    this.db.exec('DELETE FROM read_history');
  }

  // ---------- Custom RSS Sources & Cached Items ----------
  listCustomRssSources(): CustomRssSourceRow[] {
    const rows = this.db
      .prepare('SELECT id, name, url, site_url, logo, created_at, updated_at FROM custom_rss_sources ORDER BY created_at DESC')
      .all() as Array<{
      id: string;
      name: string;
      url: string;
      site_url: string;
      logo: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      siteUrl: r.site_url,
      logo: r.logo,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getCustomRssSource(id: string): CustomRssSourceRow | null {
    const r = this.db
      .prepare('SELECT id, name, url, site_url, logo, created_at, updated_at FROM custom_rss_sources WHERE id = ?')
      .get(id) as
      | {
          id: string;
          name: string;
          url: string;
          site_url: string;
          logo: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      siteUrl: r.site_url,
      logo: r.logo,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  getCustomRssSourceByUrl(url: string): CustomRssSourceRow | null {
    const r = this.db
      .prepare('SELECT id, name, url, site_url, logo, created_at, updated_at FROM custom_rss_sources WHERE url = ?')
      .get(url) as
      | {
          id: string;
          name: string;
          url: string;
          site_url: string;
          logo: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      siteUrl: r.site_url,
      logo: r.logo,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  upsertCustomRssSource(input: {
    id?: string;
    name: string;
    url: string;
    siteUrl?: string;
    logo?: string;
  }): CustomRssSourceRow {
    const existing = this.getCustomRssSourceByUrl(input.url);
    const now = new Date().toISOString();
    if (existing) {
      this.db
        .prepare(
          'UPDATE custom_rss_sources SET name = ?, site_url = ?, logo = ?, updated_at = ? WHERE id = ?'
        )
        .run(
          input.name.trim(),
          input.siteUrl ?? existing.siteUrl,
          input.logo ?? existing.logo,
          now,
          existing.id
        );
      return this.getCustomRssSource(existing.id)!;
    }
    const id = input.id || `rss:${crypto.randomBytes(4).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO custom_rss_sources(id, name, url, site_url, logo, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.name.trim(), input.url, input.siteUrl || '', input.logo || '', now, now);
    return {
      id,
      name: input.name.trim(),
      url: input.url,
      siteUrl: input.siteUrl || '',
      logo: input.logo || '',
      createdAt: now,
      updatedAt: now,
    };
  }

  deleteCustomRssSource(id: string): boolean {
    const res = this.db.prepare('DELETE FROM custom_rss_sources WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  saveCustomRssItems(sourceId: string, items: CustomRssItemRow[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO custom_rss_items(id, source_id, source_name, title, link, img, published_at, content_html, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         source_name = excluded.source_name,
         title = excluded.title,
         link = excluded.link,
         img = excluded.img,
         published_at = excluded.published_at,
         content_html = excluded.content_html,
         fetched_at = excluded.fetched_at`
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const it of items) {
        stmt.run(
          it.id,
          sourceId,
          it.sourceName,
          it.title,
          it.link,
          it.img,
          it.publishedAt,
          it.contentHtml,
          it.fetchedAt
        );
      }
      // Keep most recent 150 items per custom source
      this.db
        .prepare(
          `DELETE FROM custom_rss_items
           WHERE source_id = ? AND id NOT IN (
             SELECT id FROM custom_rss_items WHERE source_id = ? ORDER BY published_at DESC, fetched_at DESC LIMIT 150
           )`
        )
        .run(sourceId, sourceId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listCustomRssItems(sourceIds: string[], limit = 100): CustomRssItemRow[] {
    if (sourceIds.length === 0) return [];
    const placeholders = sourceIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT id, source_id, source_name, title, link, img, published_at, content_html, fetched_at
         FROM custom_rss_items
         WHERE source_id IN (${placeholders})
         ORDER BY published_at DESC, fetched_at DESC
         LIMIT ?`
      )
      .all(...sourceIds, limit) as Array<{
      id: string;
      source_id: string;
      source_name: string;
      title: string;
      link: string;
      img: string;
      published_at: string;
      content_html: string;
      fetched_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      sourceId: r.source_id,
      sourceName: r.source_name,
      title: r.title,
      link: r.link,
      img: r.img,
      publishedAt: r.published_at,
      contentHtml: r.content_html,
      fetchedAt: r.fetched_at,
    }));
  }

  getCustomRssItem(id: string): CustomRssItemRow | null {
    const r = this.db
      .prepare(
        `SELECT id, source_id, source_name, title, link, img, published_at, content_html, fetched_at
         FROM custom_rss_items WHERE id = ?`
      )
      .get(id) as
      | {
          id: string;
          source_id: string;
          source_name: string;
          title: string;
          link: string;
          img: string;
          published_at: string;
          content_html: string;
          fetched_at: string;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      sourceId: r.source_id,
      sourceName: r.source_name,
      title: r.title,
      link: r.link,
      img: r.img,
      publishedAt: r.published_at,
      contentHtml: r.content_html,
      fetchedAt: r.fetched_at,
    };
  }

  // ---------- JSON Backup Export / Import ----------
  exportBackup(): BackupPayload {
    const customGroups = this.listCustomGroups();
    const pinnedGroups = this.listPinnedGroups();
    const officialGroupOverrides = this.listOfficialGroupOverrides();
    const customRssSources = this.listCustomRssSources();
    const favoriteFolders = this.listFavoriteFolders().map(({ id, name, color, createdAt, updatedAt }) => ({
      id,
      name,
      color,
      createdAt,
      updatedAt,
    }));
    const favoriteArticles = this.listFavoriteArticles().map((a) => ({
      folderId: a.folderId,
      articleId: a.articleId,
      title: a.title,
      sourceId: a.sourceId,
      source: a.source,
      img: a.img,
      date: a.date,
      url: a.url,
      contentHtml: a.contentHtml,
      note: a.note,
      createdAt: a.createdAt,
    }));
    const readRows = this.db
      .prepare('SELECT article_id, title, source, read_at FROM read_history ORDER BY read_at DESC LIMIT 2000')
      .all() as Array<{ article_id: string; title: string; source: string; read_at: string }>;

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      customGroups,
      pinnedGroups,
      officialGroupOverrides,
      customRssSources,
      favoriteFolders,
      favoriteArticles,
      readHistory: readRows.map((r) => ({
        articleId: r.article_id,
        title: r.title,
        source: r.source,
        readAt: r.read_at,
      })),
    };
  }

  importBackup(payload: Partial<BackupPayload>, mode: 'merge' | 'replace' = 'merge'): {
    customGroups: number;
    pinnedGroups: number;
    favoriteFolders: number;
    favoriteArticles: number;
    readHistory: number;
  } {
    const now = new Date().toISOString();
    let customGroups = 0;
    let pinnedGroups = 0;
    let favoriteFolders = 0;
    let favoriteArticles = 0;
    let readHistory = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (mode === 'replace') {
        this.db.exec('DELETE FROM favorite_articles');
        this.db.exec("DELETE FROM favorite_folders WHERE id != 'default'");
        this.db.exec('DELETE FROM custom_groups');
        this.db.exec('DELETE FROM pinned_groups');
        this.db.exec('DELETE FROM official_group_overrides');
        this.db.exec('DELETE FROM custom_rss_sources');
        this.db.exec('DELETE FROM read_history');
      }

      if (Array.isArray(payload.customRssSources)) {
        const stmt = this.db.prepare(
          `INSERT INTO custom_rss_sources(id, name, url, site_url, logo, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(url) DO UPDATE SET
             name = excluded.name,
             site_url = excluded.site_url,
             logo = excluded.logo,
             updated_at = excluded.updated_at`
        );
        for (const s of payload.customRssSources) {
          if (!s?.id || !s?.url || !s?.name) continue;
          stmt.run(
            String(s.id),
            String(s.name),
            String(s.url),
            String(s.siteUrl || ''),
            String(s.logo || ''),
            s.createdAt || now,
            s.updatedAt || now
          );
        }
      }

      if (Array.isArray(payload.officialGroupOverrides)) {
        const stmt = this.db.prepare(
          `INSERT INTO official_group_overrides(group_id, name, media_ids_json, keywords_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(group_id) DO UPDATE SET
             name = excluded.name,
             media_ids_json = excluded.media_ids_json,
             keywords_json = excluded.keywords_json,
             updated_at = excluded.updated_at`
        );
        for (const o of payload.officialGroupOverrides) {
          if (!o?.groupId || !o?.name) continue;
          stmt.run(
            String(o.groupId),
            String(o.name),
            JSON.stringify(dedupeStrings(o.mediaIds || [])),
            JSON.stringify(dedupeStrings(o.keywords || [])),
            o.updatedAt || now
          );
        }
      }

      if (Array.isArray(payload.customGroups)) {
        const stmt = this.db.prepare(
          `INSERT INTO custom_groups(id, name, media_ids_json, keywords_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             media_ids_json = excluded.media_ids_json,
             keywords_json = excluded.keywords_json,
             updated_at = excluded.updated_at`
        );
        for (const g of payload.customGroups) {
          if (!g?.id || !g?.name) continue;
          stmt.run(
            String(g.id),
            String(g.name),
            JSON.stringify(dedupeStrings(g.mediaIds || [])),
            JSON.stringify(dedupeStrings(g.keywords || [])),
            g.createdAt || now,
            g.updatedAt || now
          );
          customGroups++;
        }
      }

      if (Array.isArray(payload.pinnedGroups)) {
        const stmt = this.db.prepare(
          `INSERT INTO pinned_groups(group_id, pin_order, pinned_at)
           VALUES (?, ?, ?)
           ON CONFLICT(group_id) DO UPDATE SET pin_order = excluded.pin_order`
        );
        for (const p of payload.pinnedGroups) {
          if (!p?.groupId) continue;
          stmt.run(String(p.groupId), Number(p.pinOrder ?? 0), p.pinnedAt || now);
          pinnedGroups++;
        }
      }

      const folderIdMap = new Map<string, string>();
      if (Array.isArray(payload.favoriteFolders)) {
        for (const f of payload.favoriteFolders) {
          if (!f?.id || !f?.name) continue;
          const byId = this.getFavoriteFolder(f.id);
          const byName = this.getFavoriteFolderByName(f.name);
          if (byId) {
            folderIdMap.set(f.id, byId.id);
          } else if (byName) {
            folderIdMap.set(f.id, byName.id);
          } else {
            this.db
              .prepare('INSERT INTO favorite_folders(id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
              .run(String(f.id), String(f.name), f.color || '#2563eb', f.createdAt || now, f.updatedAt || now);
            folderIdMap.set(f.id, String(f.id));
            favoriteFolders++;
          }
        }
      }

      if (Array.isArray(payload.favoriteArticles)) {
        const stmt = this.db.prepare(
          `INSERT INTO favorite_articles(folder_id, article_id, title, source_id, source, img, date, url, content_html, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(folder_id, article_id) DO UPDATE SET
             title = excluded.title,
             content_html = COALESCE(excluded.content_html, favorite_articles.content_html),
             note = CASE WHEN excluded.note != '' THEN excluded.note ELSE favorite_articles.note END`
        );
        for (const a of payload.favoriteArticles) {
          if (!a?.articleId || !a?.title) continue;
          const mappedFolder = folderIdMap.get(a.folderId) || (this.getFavoriteFolder(a.folderId) ? a.folderId : 'default');
          stmt.run(
            mappedFolder,
            String(a.articleId),
            String(a.title),
            String(a.sourceId ?? ''),
            String(a.source ?? ''),
            String(a.img ?? ''),
            String(a.date ?? ''),
            String(a.url ?? ''),
            a.contentHtml ?? null,
            String(a.note ?? ''),
            a.createdAt || now
          );
          favoriteArticles++;
        }
      }

      if (Array.isArray(payload.readHistory)) {
        const stmt = this.db.prepare(
          `INSERT INTO read_history(article_id, title, source, read_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET read_at = excluded.read_at`
        );
        for (const r of payload.readHistory) {
          if (!r?.articleId) continue;
          stmt.run(String(r.articleId), String(r.title ?? ''), String(r.source ?? ''), r.readAt || now);
          readHistory++;
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { customGroups, pinnedGroups, favoriteFolders, favoriteArticles, readHistory };
  }
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = String(item ?? '').trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function safeJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function safeJsonAssets(raw: string): OfflineAsset[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OfflineAsset[]) : [];
  } catch {
    return [];
  }
}
