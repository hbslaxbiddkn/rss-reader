import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  BackupPayload,
  ColdImageMeta,
  ColdStagingStats,
  ColdWeekSummary,
  CustomRssItemRow,
  CustomRssSourceRow,
  DownloadFolder,
  FavoriteArticle,
  FavoriteArticleFull,
  FavoriteFolder,
  HistorySyncRecord,
  OfflineArticleFull,
  OfflineArticleSummary,
  OfflineAsset,
  OfflineGroupSummary,
  ReadHistoryContent,
  ReadHistoryItem,
  SavedDownloadArticleFull,
  SavedDownloadArticleSummary,
} from './types.js';

function computeIsoWeekKey(iso: string): string {
  const raw = new Date(iso);
  const d = Number.isNaN(raw.getTime()) ? new Date() : new Date(raw.getFullYear(), raw.getMonth(), raw.getDate());
  const day = d.getDay() || 7;
  d.setDate(d.getDate() + 4 - day);
  const yearStart = new Date(d.getFullYear(), 0, 1);
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function formatWeekDateRange(weekKey: string): string {
  const m = /^(\d{4})-W(\d{2})$/.exec(weekKey);
  if (!m) return weekKey;
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(year, 0, 4);
  const jan4Day = jan4.getDay() || 7;
  const monday = new Date(year, 0, 4 - jan4Day + 1 + (week - 1) * 7);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const fmt = (dt: Date) => `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  return `${fmt(monday)} ~ ${fmt(sunday)}`;
}

function sha1Hex(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex');
}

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
  readonly coldArticlesDir: string;
  readonly coldImagesDir: string;
  readonly coldArchivesDir: string;
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dataDir?: string) {
    this.dataDir = path.resolve(dataDir || process.env.RSSREADER_DATA_DIR || path.join(process.cwd(), 'data'));
    this.mediaDir = path.join(this.dataDir, 'media');
    this.coldArticlesDir = path.join(this.dataDir, 'history-cold', 'articles');
    this.coldImagesDir = path.join(this.dataDir, 'history-cold', 'images');
    this.coldArchivesDir = path.join(this.dataDir, 'cold-archives');
    this.dbPath = path.join(this.dataDir, 'rss-reader.db');

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.mediaDir, { recursive: true });
    fs.mkdirSync(this.coldArticlesDir, { recursive: true });
    fs.mkdirSync(this.coldImagesDir, { recursive: true });
    fs.mkdirSync(this.coldArchivesDir, { recursive: true });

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

      CREATE TABLE IF NOT EXISTS read_history_content (
        article_id TEXT PRIMARY KEY,
        content_text TEXT NOT NULL DEFAULT '',
        image_urls_json TEXT NOT NULL DEFAULT '[]',
        saved_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cold_archives (
        week_key TEXT PRIMARY KEY,
        article_count INTEGER NOT NULL DEFAULT 0,
        image_count INTEGER NOT NULL DEFAULT 0,
        archive_bytes INTEGER NOT NULL DEFAULT 0,
        filename TEXT NOT NULL DEFAULT '',
        archive_path TEXT NOT NULL DEFAULT '',
        archived_at TEXT NOT NULL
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

    // Schema migration: upgrade read_history to hot/warm/cold tiered metadata
    const rhCols = (
      this.db.prepare('PRAGMA table_info(read_history)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    const ensureRhCol = (name: string, ddl: string) => {
      if (!rhCols.includes(name)) {
        this.db.exec(`ALTER TABLE read_history ADD COLUMN ${ddl}`);
      }
    };
    ensureRhCol('source_id', "source_id TEXT NOT NULL DEFAULT ''");
    ensureRhCol('url', "url TEXT NOT NULL DEFAULT ''");
    ensureRhCol('published_at', "published_at TEXT NOT NULL DEFAULT ''");
    ensureRhCol('first_read_at', "first_read_at TEXT NOT NULL DEFAULT ''");
    ensureRhCol('read_count', 'read_count INTEGER NOT NULL DEFAULT 1');
    ensureRhCol('char_count', 'char_count INTEGER NOT NULL DEFAULT 0');
    ensureRhCol('has_content', 'has_content INTEGER NOT NULL DEFAULT 0');
    ensureRhCol('has_cold_html', 'has_cold_html INTEGER NOT NULL DEFAULT 0');
    ensureRhCol('cold_images_json', "cold_images_json TEXT NOT NULL DEFAULT '[]'");
    ensureRhCol('cold_image_bytes', 'cold_image_bytes INTEGER NOT NULL DEFAULT 0');
    ensureRhCol('cold_pending_images', 'cold_pending_images INTEGER NOT NULL DEFAULT 0');
    ensureRhCol('devices_json', "devices_json TEXT NOT NULL DEFAULT '[]'");
    ensureRhCol('week_key', "week_key TEXT NOT NULL DEFAULT ''");

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_read_history_read_at ON read_history(read_at DESC);
      CREATE INDEX IF NOT EXISTS idx_read_history_week ON read_history(week_key);
      CREATE INDEX IF NOT EXISTS idx_read_history_source ON read_history(source_id);
    `);

    // Backfill legacy rows with first_read_at and week_key
    const needBackfill = this.db
      .prepare("SELECT article_id, read_at FROM read_history WHERE first_read_at = '' OR week_key = ''")
      .all() as Array<{ article_id: string; read_at: string }>;
    if (needBackfill.length > 0) {
      const stmt = this.db.prepare(
        "UPDATE read_history SET first_read_at = CASE WHEN first_read_at = '' THEN ? ELSE first_read_at END, week_key = CASE WHEN week_key = '' THEN ? ELSE week_key END WHERE article_id = ?"
      );
      for (const row of needBackfill) {
        stmt.run(row.read_at, computeIsoWeekKey(row.read_at), row.article_id);
      }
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

  // ---------- Tiered Read History (Hot + Warm Scheme B + Cold Staging) ----------
  coldHtmlPath(articleId: string): string {
    return path.join(this.coldArticlesDir, `${sha1Hex(String(articleId))}.html`);
  }

  coldImagePath(sha1: string, ext: string): string {
    const safeExt = (ext || 'jpg').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'jpg';
    return path.join(this.coldImagesDir, `${sha1}.${safeExt}`);
  }

  writeColdHtml(articleId: string, html: string): void {
    fs.writeFileSync(this.coldHtmlPath(articleId), html, 'utf8');
  }

  readColdHtml(articleId: string): string | null {
    const p = this.coldHtmlPath(articleId);
    if (!fs.existsSync(p)) return null;
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  }

  saveColdImageBuffer(sha1: string, ext: string, buf: Buffer): string {
    const p = this.coldImagePath(sha1, ext);
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, buf);
    }
    return p;
  }

  listColdImageHashes(): Set<string> {
    const out = new Set<string>();
    if (!fs.existsSync(this.coldImagesDir)) return out;
    for (const f of fs.readdirSync(this.coldImagesDir)) {
      const dot = f.lastIndexOf('.');
      if (dot > 0) out.add(f.slice(0, dot));
    }
    return out;
  }

  private mapHistoryRow(r: Record<string, unknown>): ReadHistoryItem {
    const readAt = String(r.read_at || '');
    const coldImgs = (() => {
      try {
        const p = JSON.parse(String(r.cold_images_json || '[]'));
        return Array.isArray(p) ? (p as ColdImageMeta[]) : [];
      } catch {
        return [];
      }
    })();
    const devices = (() => {
      try {
        const p = JSON.parse(String(r.devices_json || '[]'));
        return Array.isArray(p) ? (p as string[]) : [];
      } catch {
        return [];
      }
    })();
    return {
      articleId: String(r.article_id || ''),
      title: String(r.title || ''),
      sourceId: String(r.source_id || ''),
      source: String(r.source || ''),
      url: String(r.url || ''),
      publishedAt: String(r.published_at || ''),
      firstReadAt: String(r.first_read_at || readAt),
      lastReadAt: readAt,
      readAt,
      readCount: Number(r.read_count || 1),
      charCount: Number(r.char_count || 0),
      hasContent: Number(r.has_content || 0) > 0,
      hasColdHtml: Number(r.has_cold_html || 0) > 0,
      coldImageCount: coldImgs.length,
      coldImageBytes: Number(r.cold_image_bytes || 0),
      coldPendingImages: Number(r.cold_pending_images || 0) > 0,
      devices,
      weekKey: String(r.week_key || computeIsoWeekKey(readAt)),
    };
  }

  markRead(
    articleId: string,
    title: string,
    source: string,
    extra?: { sourceId?: string; url?: string; publishedAt?: string; device?: string }
  ): void {
    const id = String(articleId);
    const now = new Date().toISOString();
    const weekKey = computeIsoWeekKey(now);
    const device = extra?.device || 'desktop';
    const existing = this.db
      .prepare('SELECT source_id, url, published_at, first_read_at, read_count, devices_json FROM read_history WHERE article_id = ?')
      .get(id) as Record<string, unknown> | undefined;

    const prevDevices: string[] = (() => {
      try {
        return existing ? (JSON.parse(String(existing.devices_json || '[]')) as string[]) : [];
      } catch {
        return [];
      }
    })();
    const devices = Array.from(new Set([...prevDevices, device].filter(Boolean)));
    const sourceId = extra?.sourceId || String(existing?.source_id || '');
    const url = extra?.url || String(existing?.url || '');
    const publishedAt = extra?.publishedAt || String(existing?.published_at || '');
    const firstReadAt = String(existing?.first_read_at || now);
    const readCount = Number(existing?.read_count || 0) + 1;

    this.db
      .prepare(
        `INSERT INTO read_history(
           article_id, title, source, source_id, url, published_at,
           first_read_at, read_at, read_count, devices_json, week_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(article_id) DO UPDATE SET
           title = CASE WHEN excluded.title != '' THEN excluded.title ELSE read_history.title END,
           source = CASE WHEN excluded.source != '' THEN excluded.source ELSE read_history.source END,
           source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE read_history.source_id END,
           url = CASE WHEN excluded.url != '' THEN excluded.url ELSE read_history.url END,
           published_at = CASE WHEN excluded.published_at != '' THEN excluded.published_at ELSE read_history.published_at END,
           read_at = excluded.read_at,
           read_count = excluded.read_count,
           devices_json = excluded.devices_json,
           week_key = excluded.week_key`
      )
      .run(id, title, source, sourceId, url, publishedAt, firstReadAt, now, readCount, JSON.stringify(devices), weekKey);
  }

  saveHistorySnapshot(input: {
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
  }): void {
    const id = String(input.articleId);
    const now = new Date().toISOString();
    const device = input.device || 'desktop';
    if (input.coldHtml) {
      this.writeColdHtml(id, input.coldHtml);
    }

    const existing = this.db
      .prepare('SELECT * FROM read_history WHERE article_id = ?')
      .get(id) as Record<string, unknown> | undefined;
    const existingContent = this.db
      .prepare('SELECT content_text, image_urls_json FROM read_history_content WHERE article_id = ?')
      .get(id) as { content_text: string; image_urls_json: string } | undefined;

    const prevText = existingContent?.content_text || '';
    const mergedText = input.contentText.length >= prevText.length ? input.contentText : prevText;
    const prevUrls: string[] = (() => {
      try {
        return existingContent ? (JSON.parse(existingContent.image_urls_json || '[]') as string[]) : [];
      } catch {
        return [];
      }
    })();
    const mergedUrls = Array.from(new Set([...prevUrls, ...(input.imageUrls || [])].filter(Boolean)));

    if (mergedText || mergedUrls.length > 0) {
      this.db
        .prepare(
          `INSERT INTO read_history_content(article_id, content_text, image_urls_json, saved_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET
             content_text = excluded.content_text,
             image_urls_json = excluded.image_urls_json,
             saved_at = excluded.saved_at`
        )
        .run(id, mergedText, JSON.stringify(mergedUrls), now);
    }

    const prevImgs: ColdImageMeta[] = (() => {
      try {
        return existing ? (JSON.parse(String(existing.cold_images_json || '[]')) as ColdImageMeta[]) : [];
      } catch {
        return [];
      }
    })();
    const imgMap = new Map<string, ColdImageMeta>();
    for (const img of prevImgs) if (img.sha1) imgMap.set(img.sha1, img);
    for (const img of input.coldImages || []) if (img.sha1) imgMap.set(img.sha1, img);
    const mergedImgs = Array.from(imgMap.values());
    const coldImageBytes = mergedImgs.reduce((s, x) => s + (x.bytes || 0), 0);

    const prevDevices: string[] = (() => {
      try {
        return existing ? (JSON.parse(String(existing.devices_json || '[]')) as string[]) : [];
      } catch {
        return [];
      }
    })();
    const devices = Array.from(new Set([...prevDevices, device].filter(Boolean)));
    const readAt = String(existing?.read_at || now);
    const firstReadAt = String(existing?.first_read_at || readAt);
    const weekKey = String(existing?.week_key || computeIsoWeekKey(readAt));
    const hasColdHtml = input.coldHtml || Number(existing?.has_cold_html || 0) > 0 ? 1 : 0;
    const coldPending =
      mergedImgs.length > 0
        ? 0
        : input.coldPendingImages !== undefined
          ? input.coldPendingImages
            ? 1
            : 0
          : Number(existing?.cold_pending_images || 0);

    this.db
      .prepare(
        `INSERT INTO read_history(
           article_id, title, source, source_id, url, published_at,
           first_read_at, read_at, read_count, char_count, has_content,
           has_cold_html, cold_images_json, cold_image_bytes, cold_pending_images,
           devices_json, week_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(article_id) DO UPDATE SET
           title = CASE WHEN excluded.title != '' THEN excluded.title ELSE read_history.title END,
           source = CASE WHEN excluded.source != '' THEN excluded.source ELSE read_history.source END,
           source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE read_history.source_id END,
           url = CASE WHEN excluded.url != '' THEN excluded.url ELSE read_history.url END,
           published_at = CASE WHEN excluded.published_at != '' THEN excluded.published_at ELSE read_history.published_at END,
           char_count = MAX(read_history.char_count, excluded.char_count),
           has_content = MAX(read_history.has_content, excluded.has_content),
           has_cold_html = MAX(read_history.has_cold_html, excluded.has_cold_html),
           cold_images_json = excluded.cold_images_json,
           cold_image_bytes = excluded.cold_image_bytes,
           cold_pending_images = excluded.cold_pending_images,
           devices_json = excluded.devices_json`
      )
      .run(
        id,
        input.title || String(existing?.title || ''),
        input.source || String(existing?.source || ''),
        input.sourceId || String(existing?.source_id || ''),
        input.url || String(existing?.url || ''),
        input.publishedAt || String(existing?.published_at || ''),
        firstReadAt,
        readAt,
        Number(existing?.read_count || 1),
        Math.max(input.charCount || 0, Number(existing?.char_count || 0), mergedText.replace(/\s+/g, '').length),
        mergedText ? 1 : 0,
        hasColdHtml,
        JSON.stringify(mergedImgs),
        coldImageBytes,
        coldPending,
        JSON.stringify(devices),
        weekKey
      );
  }

  listReadIds(): string[] {
    const rows = this.db
      .prepare('SELECT article_id FROM read_history ORDER BY read_at DESC')
      .all() as Array<{ article_id: string }>;
    return rows.map((r) => r.article_id);
  }

  listReadHistory(opts?: {
    q?: string;
    fulltext?: boolean;
    sourceId?: string;
    weekKey?: string;
    monthKey?: string;
  }): ReadHistoryItem[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (opts?.sourceId) {
      where.push('h.source_id = ?');
      args.push(opts.sourceId);
    }
    if (opts?.weekKey) {
      where.push('h.week_key = ?');
      args.push(opts.weekKey);
    }
    if (opts?.monthKey) {
      where.push("substr(h.read_at, 1, 7) = ?");
      args.push(opts.monthKey);
    }
    const q = (opts?.q || '').trim();
    const joinContent = Boolean(q && opts?.fulltext);
    if (q) {
      const terms = q.split(/[\s,，]+/).filter(Boolean);
      for (const term of terms) {
        const like = `%${term}%`;
        if (joinContent) {
          where.push('(h.title LIKE ? OR h.source LIKE ? OR COALESCE(c.content_text, \'\') LIKE ?)');
          args.push(like, like, like);
        } else {
          where.push('(h.title LIKE ? OR h.source LIKE ?)');
          args.push(like, like);
        }
      }
    }
    const sql = `SELECT h.* FROM read_history h ${
      joinContent ? 'LEFT JOIN read_history_content c ON c.article_id = h.article_id' : ''
    } ${where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY h.read_at DESC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHistoryRow(r));
  }

  getHistoryContent(articleId: string): {
    item: ReadHistoryItem | null;
    content: ReadHistoryContent | null;
    coldHtml: string | null;
    coldImages: ColdImageMeta[];
  } {
    const row = this.db
      .prepare('SELECT * FROM read_history WHERE article_id = ?')
      .get(String(articleId)) as Record<string, unknown> | undefined;
    const cRow = this.db
      .prepare('SELECT article_id, content_text, image_urls_json, saved_at FROM read_history_content WHERE article_id = ?')
      .get(String(articleId)) as
      | { article_id: string; content_text: string; image_urls_json: string; saved_at: string }
      | undefined;
    const coldImages: ColdImageMeta[] = (() => {
      try {
        return row ? (JSON.parse(String(row.cold_images_json || '[]')) as ColdImageMeta[]) : [];
      } catch {
        return [];
      }
    })();
    return {
      item: row ? this.mapHistoryRow(row) : null,
      content: cRow
        ? {
            articleId: cRow.article_id,
            contentText: cRow.content_text,
            imageUrls: (() => {
              try {
                return JSON.parse(cRow.image_urls_json || '[]') as string[];
              } catch {
                return [];
              }
            })(),
            savedAt: cRow.saved_at,
          }
        : null,
      coldHtml: row && Number(row.has_cold_html || 0) > 0 ? this.readColdHtml(articleId) : null,
      coldImages,
    };
  }

  deleteReadHistoryItem(articleId: string): boolean {
    const id = String(articleId);
    const info = this.db.prepare('DELETE FROM read_history WHERE article_id = ?').run(id);
    this.db.prepare('DELETE FROM read_history_content WHERE article_id = ?').run(id);
    try {
      const p = this.coldHtmlPath(id);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore
    }
    return Number(info.changes) > 0;
  }

  clearReadHistory(): void {
    this.db.exec('DELETE FROM read_history; DELETE FROM read_history_content;');
    try {
      for (const dir of [this.coldArticlesDir, this.coldImagesDir]) {
        if (fs.existsSync(dir)) {
          for (const f of fs.readdirSync(dir)) {
            fs.rmSync(path.join(dir, f), { force: true });
          }
        }
      }
    } catch {
      // ignore
    }
  }

  exportHistorySyncRecords(opts?: {
    weekKey?: string;
    monthKey?: string;
    year?: string;
    includeContent?: boolean;
    includeColdHtml?: boolean;
  }): HistorySyncRecord[] {
    const where: string[] = [];
    const args: string[] = [];
    if (opts?.weekKey) {
      where.push('h.week_key = ?');
      args.push(opts.weekKey);
    }
    if (opts?.monthKey) {
      where.push('substr(h.read_at, 1, 7) = ?');
      args.push(opts.monthKey);
    }
    if (opts?.year) {
      where.push('substr(h.read_at, 1, 4) = ?');
      args.push(opts.year);
    }
    const includeContent = opts?.includeContent !== false;
    const sql = `SELECT h.*, c.content_text, c.image_urls_json FROM read_history h
      LEFT JOIN read_history_content c ON c.article_id = h.article_id
      ${where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY h.read_at DESC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const item = this.mapHistoryRow(r);
      const coldImgs: ColdImageMeta[] = (() => {
        try {
          return JSON.parse(String(r.cold_images_json || '[]')) as ColdImageMeta[];
        } catch {
          return [];
        }
      })();
      const imageUrls: string[] = (() => {
        try {
          return JSON.parse(String(r.image_urls_json || '[]')) as string[];
        } catch {
          return [];
        }
      })();
      return {
        articleId: item.articleId,
        title: item.title,
        sourceId: item.sourceId,
        source: item.source,
        url: item.url,
        publishedAt: item.publishedAt,
        firstReadAt: item.firstReadAt,
        lastReadAt: item.lastReadAt,
        readCount: item.readCount,
        charCount: item.charCount,
        devices: item.devices,
        contentText: includeContent ? String(r.content_text || '') : '',
        imageUrls,
        coldPendingImages: item.coldPendingImages,
        coldHtml: opts?.includeColdHtml && item.hasColdHtml ? this.readColdHtml(item.articleId) : null,
        coldImages: coldImgs,
      };
    });
  }

  mergeHistorySyncRecords(
    records: HistorySyncRecord[],
    mode: 'merge' | 'replace' = 'merge'
  ): { mergedCount: number; contentCount: number } {
    if (mode === 'replace') {
      this.clearReadHistory();
    }
    let mergedCount = 0;
    let contentCount = 0;
    const now = new Date().toISOString();

    for (const rec of records) {
      if (!rec?.articleId) continue;
      const id = String(rec.articleId);
      if (rec.coldHtml) {
        this.writeColdHtml(id, rec.coldHtml);
      }
      const existing = this.db
        .prepare('SELECT * FROM read_history WHERE article_id = ?')
        .get(id) as Record<string, unknown> | undefined;
      const existingC = this.db
        .prepare('SELECT content_text, image_urls_json FROM read_history_content WHERE article_id = ?')
        .get(id) as { content_text: string; image_urls_json: string } | undefined;

      const prevLast = String(existing?.read_at || '');
      const prevFirst = String(existing?.first_read_at || '');
      const lastReadAt = !prevLast || (rec.lastReadAt && rec.lastReadAt > prevLast) ? rec.lastReadAt || prevLast || now : prevLast;
      const firstReadAt =
        !prevFirst || (rec.firstReadAt && rec.firstReadAt < prevFirst)
          ? rec.firstReadAt || rec.lastReadAt || prevFirst || now
          : prevFirst;

      const prevText = existingC?.content_text || '';
      const mergedText = (rec.contentText || '').length >= prevText.length ? rec.contentText || '' : prevText;
      const prevUrls: string[] = (() => {
        try {
          return existingC ? (JSON.parse(existingC.image_urls_json || '[]') as string[]) : [];
        } catch {
          return [];
        }
      })();
      const mergedUrls = Array.from(new Set([...prevUrls, ...(rec.imageUrls || [])].filter(Boolean)));
      if (mergedText || mergedUrls.length > 0) {
        this.db
          .prepare(
            `INSERT INTO read_history_content(article_id, content_text, image_urls_json, saved_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(article_id) DO UPDATE SET
               content_text = excluded.content_text,
               image_urls_json = excluded.image_urls_json,
               saved_at = excluded.saved_at`
          )
          .run(id, mergedText, JSON.stringify(mergedUrls), now);
        if (mergedText) contentCount++;
      }

      const prevImgs: ColdImageMeta[] = (() => {
        try {
          return existing ? (JSON.parse(String(existing.cold_images_json || '[]')) as ColdImageMeta[]) : [];
        } catch {
          return [];
        }
      })();
      const imgMap = new Map<string, ColdImageMeta>();
      for (const img of prevImgs) if (img.sha1) imgMap.set(img.sha1, img);
      for (const img of rec.coldImages || []) if (img.sha1) imgMap.set(img.sha1, img);
      const mergedImgs = Array.from(imgMap.values());
      const coldImageBytes = mergedImgs.reduce((s, x) => s + (x.bytes || 0), 0);

      const prevDevices: string[] = (() => {
        try {
          return existing ? (JSON.parse(String(existing.devices_json || '[]')) as string[]) : [];
        } catch {
          return [];
        }
      })();
      const devices = Array.from(new Set([...prevDevices, ...(rec.devices || [])].filter(Boolean)));
      const hasColdHtml = rec.coldHtml || Number(existing?.has_cold_html || 0) > 0 ? 1 : 0;
      const coldPending =
        mergedImgs.length > 0
          ? 0
          : rec.coldPendingImages !== undefined
            ? rec.coldPendingImages
              ? 1
              : 0
            : Number(existing?.cold_pending_images || 0);

      this.db
        .prepare(
          `INSERT INTO read_history(
             article_id, title, source, source_id, url, published_at,
             first_read_at, read_at, read_count, char_count, has_content,
             has_cold_html, cold_images_json, cold_image_bytes, cold_pending_images,
             devices_json, week_key
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET
             title = CASE WHEN excluded.title != '' THEN excluded.title ELSE read_history.title END,
             source = CASE WHEN excluded.source != '' THEN excluded.source ELSE read_history.source END,
             source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE read_history.source_id END,
             url = CASE WHEN excluded.url != '' THEN excluded.url ELSE read_history.url END,
             published_at = CASE WHEN excluded.published_at != '' THEN excluded.published_at ELSE read_history.published_at END,
             first_read_at = excluded.first_read_at,
             read_at = excluded.read_at,
             read_count = excluded.read_count,
             char_count = excluded.char_count,
             has_content = excluded.has_content,
             has_cold_html = excluded.has_cold_html,
             cold_images_json = excluded.cold_images_json,
             cold_image_bytes = excluded.cold_image_bytes,
             cold_pending_images = excluded.cold_pending_images,
             devices_json = excluded.devices_json,
             week_key = excluded.week_key`
        )
        .run(
          id,
          rec.title || String(existing?.title || ''),
          rec.source || String(existing?.source || ''),
          rec.sourceId || String(existing?.source_id || ''),
          rec.url || String(existing?.url || ''),
          rec.publishedAt || String(existing?.published_at || ''),
          firstReadAt,
          lastReadAt,
          Math.max(rec.readCount || 1, Number(existing?.read_count || 1)),
          Math.max(rec.charCount || 0, Number(existing?.char_count || 0), mergedText.replace(/\s+/g, '').length),
          mergedText ? 1 : 0,
          hasColdHtml,
          JSON.stringify(mergedImgs),
          coldImageBytes,
          coldPending,
          JSON.stringify(devices),
          computeIsoWeekKey(lastReadAt)
        );
      mergedCount++;
    }
    return { mergedCount, contentCount };
  }

  listColdWeeks(): ColdWeekSummary[] {
    const rows = this.db
      .prepare('SELECT week_key, read_at, has_cold_html, cold_images_json, cold_pending_images, devices_json FROM read_history ORDER BY read_at DESC')
      .all() as Array<Record<string, unknown>>;
    const archives = this.db
      .prepare('SELECT * FROM cold_archives')
      .all() as Array<{ week_key: string; filename: string; archive_path: string; archived_at: string }>;
    const archiveMap = new Map(archives.map((a) => [a.week_key, a]));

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
      const wk = String(r.week_key || computeIsoWeekKey(String(r.read_at || '')));
      let e = weekMap.get(wk);
      if (!e) {
        e = { articleCount: 0, coldHtmlCount: 0, pendingImageArticles: 0, imgMap: new Map(), devices: {} };
        weekMap.set(wk, e);
      }
      e.articleCount++;
      if (Number(r.has_cold_html || 0) > 0) e.coldHtmlCount++;
      if (Number(r.cold_pending_images || 0) > 0) e.pendingImageArticles++;
      try {
        const imgs = JSON.parse(String(r.cold_images_json || '[]')) as ColdImageMeta[];
        for (const img of imgs) {
          if (img.sha1 && !e.imgMap.has(img.sha1)) e.imgMap.set(img.sha1, img.bytes || 0);
        }
      } catch {
        // ignore
      }
      try {
        const devs = JSON.parse(String(r.devices_json || '[]')) as string[];
        for (const d of devs) e.devices[d] = (e.devices[d] || 0) + 1;
      } catch {
        // ignore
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
          dateRange: formatWeekDateRange(weekKey),
          articleCount: e.articleCount,
          coldHtmlCount: e.coldHtmlCount,
          pendingImageArticles: e.pendingImageArticles,
          imageCount: e.imgMap.size,
          stagingBytes,
          devices: e.devices,
          archivedAt: arch?.archived_at || null,
          archiveFilename: arch?.filename || null,
          archivePath: arch?.archive_path || null,
        };
      });
  }

  saveColdArchiveRecord(input: {
    weekKey: string;
    articleCount: number;
    imageCount: number;
    archiveBytes: number;
    filename: string;
    archivePath: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO cold_archives(week_key, article_count, image_count, archive_bytes, filename, archive_path, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(week_key) DO UPDATE SET
           article_count = excluded.article_count,
           image_count = excluded.image_count,
           archive_bytes = excluded.archive_bytes,
           filename = excluded.filename,
           archive_path = excluded.archive_path,
           archived_at = excluded.archived_at`
      )
      .run(input.weekKey, input.articleCount, input.imageCount, input.archiveBytes, input.filename, input.archivePath, now);
  }

  getColdArchiveRecord(weekKey: string): { filename: string; archivePath: string; archivedAt: string } | null {
    const row = this.db
      .prepare('SELECT filename, archive_path, archived_at FROM cold_archives WHERE week_key = ?')
      .get(weekKey) as { filename: string; archive_path: string; archived_at: string } | undefined;
    return row ? { filename: row.filename, archivePath: row.archive_path, archivedAt: row.archived_at } : null;
  }

  cleanWeekColdStaging(weekKey: string): { freedBytes: number; clearedArticles: number } {
    const all = this.db
      .prepare('SELECT article_id, week_key, has_cold_html, cold_images_json FROM read_history')
      .all() as Array<{ article_id: string; week_key: string; has_cold_html: number; cold_images_json: string }>;
    const keepHashes = new Set<string>();
    const candidateDelete = new Map<string, { ext: string; bytes: number }>();
    let clearedArticles = 0;

    const updateStmt = this.db.prepare(
      "UPDATE read_history SET has_cold_html = 0, cold_images_json = '[]', cold_image_bytes = 0 WHERE article_id = ?"
    );
    for (const r of all) {
      const imgs: ColdImageMeta[] = (() => {
        try {
          return JSON.parse(r.cold_images_json || '[]') as ColdImageMeta[];
        } catch {
          return [];
        }
      })();
      if (r.week_key === weekKey) {
        if (r.has_cold_html > 0 || imgs.length > 0) {
          clearedArticles++;
          for (const img of imgs) if (img.sha1) candidateDelete.set(img.sha1, { ext: img.ext, bytes: img.bytes || 0 });
          updateStmt.run(r.article_id);
          try {
            const p = this.coldHtmlPath(r.article_id);
            if (fs.existsSync(p)) fs.unlinkSync(p);
          } catch {
            // ignore
          }
        }
      } else {
        for (const img of imgs) if (img.sha1) keepHashes.add(img.sha1);
      }
    }

    let freedBytes = 0;
    for (const [sha1, meta] of candidateDelete.entries()) {
      if (!keepHashes.has(sha1)) {
        freedBytes += meta.bytes;
        try {
          const p = this.coldImagePath(sha1, meta.ext);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
    return { freedBytes, clearedArticles };
  }

  getColdStagingStats(): ColdStagingStats {
    const counts = this.db
      .prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN has_content > 0 THEN 1 ELSE 0 END) AS content_cnt FROM read_history')
      .get() as { total: number; content_cnt: number | null };
    let htmlCount = 0;
    let imageCount = 0;
    let totalBytes = 0;
    try {
      if (fs.existsSync(this.coldArticlesDir)) {
        for (const f of fs.readdirSync(this.coldArticlesDir)) {
          const st = fs.statSync(path.join(this.coldArticlesDir, f));
          if (st.isFile()) {
            htmlCount++;
            totalBytes += st.size;
          }
        }
      }
      if (fs.existsSync(this.coldImagesDir)) {
        for (const f of fs.readdirSync(this.coldImagesDir)) {
          const st = fs.statSync(path.join(this.coldImagesDir, f));
          if (st.isFile()) {
            imageCount++;
            totalBytes += st.size;
          }
        }
      }
    } catch {
      // ignore
    }
    return {
      htmlCount,
      imageCount,
      totalBytes,
      articleCount: Number(counts?.total || 0),
      contentCount: Number(counts?.content_cnt || 0),
    };
  }

  getExistingHistoryDiffIndex(): {
    articles: Map<string, { hasContent: boolean; hasColdHtml: boolean; lastReadAt: string }>;
    images: Set<string>;
  } {
    const rows = this.db
      .prepare('SELECT article_id, has_content, has_cold_html, read_at FROM read_history')
      .all() as Array<{ article_id: string; has_content: number; has_cold_html: number; read_at: string }>;
    const articles = new Map<string, { hasContent: boolean; hasColdHtml: boolean; lastReadAt: string }>();
    for (const r of rows) {
      articles.set(r.article_id, {
        hasContent: Number(r.has_content || 0) > 0,
        hasColdHtml: Number(r.has_cold_html || 0) > 0,
        lastReadAt: String(r.read_at || ''),
      });
    }
    return { articles, images: this.listColdImageHashes() };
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
      .prepare(
        `SELECT article_id, title, source, source_id, url, published_at, first_read_at, read_at, read_count, devices_json
         FROM read_history ORDER BY read_at DESC`
      )
      .all() as Array<{
      article_id: string;
      title: string;
      source: string;
      source_id: string;
      url: string;
      published_at: string;
      first_read_at: string;
      read_at: string;
      read_count: number;
      devices_json: string;
    }>;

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
        sourceId: r.source_id || '',
        url: r.url || '',
        publishedAt: r.published_at || '',
        firstReadAt: r.first_read_at || r.read_at,
        lastReadAt: r.read_at,
        readCount: Number(r.read_count || 1),
        devices: safeJsonArray(r.devices_json || '[]'),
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
          `INSERT INTO read_history(
             article_id, title, source, source_id, url, published_at,
             first_read_at, read_at, read_count, devices_json, week_key
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(article_id) DO UPDATE SET
             title = CASE WHEN excluded.title != '' THEN excluded.title ELSE read_history.title END,
             source = CASE WHEN excluded.source != '' THEN excluded.source ELSE read_history.source END,
             source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE read_history.source_id END,
             url = CASE WHEN excluded.url != '' THEN excluded.url ELSE read_history.url END,
             published_at = CASE WHEN excluded.published_at != '' THEN excluded.published_at ELSE read_history.published_at END,
             read_at = CASE WHEN excluded.read_at > read_history.read_at THEN excluded.read_at ELSE read_history.read_at END,
             first_read_at = CASE WHEN read_history.first_read_at = '' OR excluded.first_read_at < read_history.first_read_at THEN excluded.first_read_at ELSE read_history.first_read_at END,
             read_count = MAX(read_history.read_count, excluded.read_count)`
        );
        for (const r of payload.readHistory) {
          if (!r?.articleId) continue;
          const readAt = r.lastReadAt || r.readAt || now;
          const firstReadAt = r.firstReadAt || readAt;
          const devices = Array.isArray(r.devices) && r.devices.length > 0 ? r.devices : [];
          stmt.run(
            String(r.articleId),
            String(r.title ?? ''),
            String(r.source ?? ''),
            String(r.sourceId ?? ''),
            String(r.url ?? ''),
            String(r.publishedAt ?? ''),
            firstReadAt,
            readAt,
            Number(r.readCount || 1),
            JSON.stringify(devices),
            computeIsoWeekKey(readAt)
          );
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
