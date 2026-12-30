use crate::models::*;
use chrono::Utc;
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct AppDatabase {
    pub data_dir: PathBuf,
    pub media_dir: PathBuf,
    conn: Mutex<Connection>,
}

pub struct SaveFavoriteInput {
    pub folder_id: Option<String>,
    pub folder_name: Option<String>,
    pub article_id: String,
    pub title: String,
    pub source_id: String,
    pub source: String,
    pub img: String,
    pub local_cover: Option<String>,
    pub date: String,
    pub url: String,
    pub content_html: Option<String>,
    pub assets: Vec<OfflineAsset>,
    pub total_bytes: i64,
    pub note: String,
}

pub struct SaveOfflineInput {
    pub group_id: String,
    pub group_name: String,
    pub article_id: String,
    pub title: String,
    pub source_id: String,
    pub source: String,
    pub img: String,
    pub local_cover: Option<String>,
    pub date: String,
    pub url: String,
    pub raw_html: String,
    pub offline_html: String,
    pub assets: Vec<OfflineAsset>,
    pub total_bytes: i64,
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn dedupe_strings(items: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for s in items {
        let t = s.trim();
        if !t.is_empty() && seen.insert(t.to_string()) {
            out.push(t.to_string());
        }
    }
    out
}

fn parse_string_vec(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn parse_assets(raw: &str) -> Vec<OfflineAsset> {
    serde_json::from_str::<Vec<OfflineAsset>>(raw).unwrap_or_default()
}

impl AppDatabase {
    pub fn open(data_dir: PathBuf) -> Result<Self, String> {
        let media_dir = data_dir.join("media");
        fs::create_dir_all(&data_dir).map_err(|e| format!("create dataDir: {e}"))?;
        fs::create_dir_all(&media_dir).map_err(|e| format!("create mediaDir: {e}"))?;

        let db_path = data_dir.join("rss-reader.db");
        let conn = Connection::open(&db_path).map_err(|e| format!("open sqlite: {e}"))?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| format!("busy_timeout: {e}"))?;

        let db = Self {
            data_dir,
            media_dir,
            conn: Mutex::new(conn),
        };
        db.init_schema()?;
        Ok(db)
    }

    pub fn checkpoint_close(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }

    fn init_schema(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute_batch(
            r#"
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
            "#,
        )
        .map_err(|e| format!("init schema: {e}"))?;

        let cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM favorite_folders", [], |r| r.get(0))
            .unwrap_or(0);
        if cnt == 0 {
            let now = now_iso();
            let _ = conn.execute(
                "INSERT INTO favorite_folders(id, name, color, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params!["default", "默认收藏", "#2563eb", &now, &now],
            );
        }

        // Ensure migration columns exist on older DBs
        let mut stmt = conn
            .prepare("PRAGMA table_info(favorite_articles)")
            .map_err(|e| e.to_string())?;
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);
        if !cols.iter().any(|c| c == "local_cover") {
            let _ = conn.execute("ALTER TABLE favorite_articles ADD COLUMN local_cover TEXT", []);
        }
        if !cols.iter().any(|c| c == "assets_json") {
            let _ = conn.execute(
                "ALTER TABLE favorite_articles ADD COLUMN assets_json TEXT NOT NULL DEFAULT '[]'",
                [],
            );
        }
        if !cols.iter().any(|c| c == "total_bytes") {
            let _ = conn.execute(
                "ALTER TABLE favorite_articles ADD COLUMN total_bytes INTEGER NOT NULL DEFAULT 0",
                [],
            );
        }
        Ok(())
    }

    // ---------- Upstream Cache ----------
    pub fn get_upstream_cache<T: serde::de::DeserializeOwned>(&self, key: &str) -> Option<T> {
        let conn = self.conn.lock().ok()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT payload_json FROM upstream_cache WHERE cache_key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        raw.and_then(|s| serde_json::from_str(&s).ok())
    }

    pub fn set_upstream_cache<T: serde::Serialize>(&self, key: &str, value: &T) {
        if let Ok(json) = serde_json::to_string(value) {
            if let Ok(conn) = self.conn.lock() {
                let now = now_iso();
                let _ = conn.execute(
                    "INSERT INTO upstream_cache(cache_key, payload_json, updated_at) VALUES (?1, ?2, ?3)
                     ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at",
                    params![key, json, now],
                );
            }
        }
    }

    // ---------- Custom Groups ----------
    pub fn list_custom_groups(&self) -> Vec<CustomGroupRow> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, name, media_ids_json, keywords_json, created_at, updated_at FROM custom_groups ORDER BY created_at ASC",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| {
            let m: String = r.get(2)?;
            let k: String = r.get(3)?;
            Ok(CustomGroupRow {
                id: r.get(0)?,
                name: r.get(1)?,
                media_ids: parse_string_vec(&m),
                keywords: parse_string_vec(&k),
                created_at: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn create_custom_group(
        &self,
        name: &str,
        media_ids: &[String],
        keywords: &[String],
    ) -> Result<CustomGroupRow, String> {
        let id = format!("custom:{}", rand_hex(4));
        let now = now_iso();
        let clean_name = name.trim().to_string();
        let clean_media = dedupe_strings(media_ids);
        let clean_kw = dedupe_strings(keywords);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO custom_groups(id, name, media_ids_json, keywords_json, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                &id,
                &clean_name,
                serde_json::to_string(&clean_media).unwrap_or_else(|_| "[]".into()),
                serde_json::to_string(&clean_kw).unwrap_or_else(|_| "[]".into()),
                &now,
                &now
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(CustomGroupRow {
            id,
            name: clean_name,
            media_ids: clean_media,
            keywords: clean_kw,
            created_at: now.clone(),
            updated_at: now,
        })
    }

    pub fn update_custom_group(
        &self,
        id: &str,
        name: &str,
        media_ids: &[String],
        keywords: &[String],
    ) -> Result<Option<CustomGroupRow>, String> {
        let now = now_iso();
        let clean_name = name.trim().to_string();
        let clean_media = dedupe_strings(media_ids);
        let clean_kw = dedupe_strings(keywords);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE custom_groups SET name = ?1, media_ids_json = ?2, keywords_json = ?3, updated_at = ?4 WHERE id = ?5",
                params![
                    &clean_name,
                    serde_json::to_string(&clean_media).unwrap_or_else(|_| "[]".into()),
                    serde_json::to_string(&clean_kw).unwrap_or_else(|_| "[]".into()),
                    &now,
                    id
                ],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Ok(None);
        }
        let created_at: String = conn
            .query_row("SELECT created_at FROM custom_groups WHERE id = ?1", params![id], |r| r.get(0))
            .unwrap_or_else(|_| now.clone());
        Ok(Some(CustomGroupRow {
            id: id.to_string(),
            name: clean_name,
            media_ids: clean_media,
            keywords: clean_kw,
            created_at,
            updated_at: now,
        }))
    }

    pub fn delete_custom_group(&self, id: &str) -> bool {
        let Ok(conn) = self.conn.lock() else { return false };
        let _ = conn.execute("DELETE FROM pinned_groups WHERE group_id = ?1", params![id]);
        conn.execute("DELETE FROM custom_groups WHERE id = ?1", params![id])
            .map(|c| c > 0)
            .unwrap_or(false)
    }

    // ---------- Official Group Overrides & Pins ----------
    pub fn list_official_group_overrides(&self) -> Vec<OfficialGroupOverrideRow> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare(
            "SELECT group_id, name, media_ids_json, keywords_json, updated_at FROM official_group_overrides",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| {
            let m: String = r.get(2)?;
            let k: String = r.get(3)?;
            Ok(OfficialGroupOverrideRow {
                group_id: r.get(0)?,
                name: r.get(1)?,
                media_ids: parse_string_vec(&m),
                keywords: parse_string_vec(&k),
                updated_at: r.get(4)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn save_official_group_override(
        &self,
        group_id: &str,
        name: &str,
        media_ids: &[String],
        keywords: &[String],
    ) -> Result<OfficialGroupOverrideRow, String> {
        let now = now_iso();
        let clean_name = name.trim().to_string();
        let clean_media = dedupe_strings(media_ids);
        let clean_kw = dedupe_strings(keywords);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO official_group_overrides(group_id, name, media_ids_json, keywords_json, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(group_id) DO UPDATE SET
               name = excluded.name,
               media_ids_json = excluded.media_ids_json,
               keywords_json = excluded.keywords_json,
               updated_at = excluded.updated_at",
            params![
                group_id,
                &clean_name,
                serde_json::to_string(&clean_media).unwrap_or_else(|_| "[]".into()),
                serde_json::to_string(&clean_kw).unwrap_or_else(|_| "[]".into()),
                &now
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(OfficialGroupOverrideRow {
            group_id: group_id.to_string(),
            name: clean_name,
            media_ids: clean_media,
            keywords: clean_kw,
            updated_at: now,
        })
    }

    pub fn delete_official_group_override(&self, group_id: &str) -> bool {
        let Ok(conn) = self.conn.lock() else { return false };
        conn.execute("DELETE FROM official_group_overrides WHERE group_id = ?1", params![group_id])
            .map(|c| c > 0)
            .unwrap_or(false)
    }

    pub fn list_pinned_groups(&self) -> Vec<PinnedGroupRow> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare(
            "SELECT group_id, pin_order, pinned_at FROM pinned_groups ORDER BY pin_order ASC, pinned_at ASC",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| {
            Ok(PinnedGroupRow {
                group_id: r.get(0)?,
                pin_order: r.get(1)?,
                pinned_at: r.get(2)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn set_group_pinned(&self, group_id: &str, pinned: bool) {
        let Ok(conn) = self.conn.lock() else { return };
        if !pinned {
            let _ = conn.execute("DELETE FROM pinned_groups WHERE group_id = ?1", params![group_id]);
            return;
        }
        let max_order: i64 = conn
            .query_row("SELECT COALESCE(MAX(pin_order), -1) FROM pinned_groups", [], |r| r.get(0))
            .unwrap_or(-1);
        let now = now_iso();
        let _ = conn.execute(
            "INSERT INTO pinned_groups(group_id, pin_order, pinned_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(group_id) DO NOTHING",
            params![group_id, max_order + 1, now],
        );
    }

    // ---------- Read History ----------
    pub fn list_read_ids(&self) -> Vec<String> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare("SELECT article_id FROM read_history ORDER BY read_at DESC LIMIT 5000") else {
            return vec![];
        };
        stmt.query_map([], |r| r.get::<_, String>(0))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn mark_read(&self, article_id: &str, title: &str, source: &str) {
        let Ok(conn) = self.conn.lock() else { return };
        let now = now_iso();
        let _ = conn.execute(
            "INSERT INTO read_history(article_id, title, source, read_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(article_id) DO UPDATE SET read_at = excluded.read_at, title = excluded.title",
            params![article_id, title, source, now],
        );
    }

    pub fn clear_read_history(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute("DELETE FROM read_history", []);
        }
    }

    // ---------- Favorite Folders ----------
    pub fn list_favorite_folders(&self) -> Vec<FavoriteFolder> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare(
            "SELECT f.id, f.name, f.color, f.created_at, f.updated_at,
                    COUNT(a.id) as cnt, COALESCE(SUM(a.total_bytes), 0) as total_bytes
             FROM favorite_folders f
             LEFT JOIN favorite_articles a ON a.folder_id = f.id
             GROUP BY f.id
             ORDER BY CASE WHEN f.id = 'default' THEN 0 ELSE 1 END, f.created_at ASC",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| {
            Ok(FavoriteFolder {
                id: r.get(0)?,
                name: r.get(1)?,
                color: r.get(2)?,
                created_at: r.get(3)?,
                updated_at: r.get(4)?,
                count: r.get(5)?,
                total_bytes: r.get(6)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn get_favorite_folder(&self, id: &str) -> Option<FavoriteFolder> {
        self.list_favorite_folders().into_iter().find(|f| f.id == id)
    }

    pub fn create_favorite_folder(&self, name: &str, color: &str) -> Result<FavoriteFolder, String> {
        let clean = name.trim();
        if clean.is_empty() {
            return Err("收藏分组名称不能为空".into());
        }
        if let Some(existing) = self.list_favorite_folders().into_iter().find(|f| f.name == clean) {
            return Ok(existing);
        }
        let id = format!("fav:{}", rand_hex(4));
        let now = now_iso();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO favorite_folders(id, name, color, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![&id, clean, color, &now, &now],
        )
        .map_err(|e| e.to_string())?;
        Ok(FavoriteFolder {
            id,
            name: clean.to_string(),
            color: color.to_string(),
            count: 0,
            total_bytes: 0,
            created_at: now.clone(),
            updated_at: now,
        })
    }

    pub fn update_favorite_folder(
        &self,
        id: &str,
        name: &str,
        color: Option<&str>,
    ) -> Result<Option<FavoriteFolder>, String> {
        let clean = name.trim();
        let now = now_iso();
        {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            let changed = if let Some(c) = color {
                conn.execute(
                    "UPDATE favorite_folders SET name = ?1, color = ?2, updated_at = ?3 WHERE id = ?4",
                    params![clean, c, &now, id],
                )
            } else {
                conn.execute(
                    "UPDATE favorite_folders SET name = ?1, updated_at = ?2 WHERE id = ?3",
                    params![clean, &now, id],
                )
            }
            .map_err(|e| e.to_string())?;
            if changed == 0 {
                return Ok(None);
            }
        }
        Ok(self.get_favorite_folder(id))
    }

    pub fn delete_favorite_folder(&self, id: &str) -> bool {
        if id == "default" {
            return false;
        }
        let deleted = {
            let Ok(conn) = self.conn.lock() else { return false };
            conn.execute("DELETE FROM favorite_folders WHERE id = ?1", params![id])
                .map(|c| c > 0)
                .unwrap_or(false)
        };
        if deleted {
            self.gc_orphan_media_files();
        }
        deleted
    }

    // ---------- Favorite Articles ----------
    pub fn get_favorite_membership_map(&self) -> HashMap<String, Vec<String>> {
        let Ok(conn) = self.conn.lock() else { return HashMap::new() };
        let Ok(mut stmt) = conn.prepare("SELECT article_id, folder_id FROM favorite_articles") else {
            return HashMap::new();
        };
        let mut map: HashMap<String, Vec<String>> = HashMap::new();
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            for row in rows.flatten() {
                map.entry(row.0).or_default().push(row.1);
            }
        }
        map
    }

    pub fn list_favorite_articles_full(
        &self,
        folder_id: Option<&str>,
        q: Option<&str>,
    ) -> Vec<FavoriteArticleFull> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let mut sql = String::from(
            "SELECT a.id, a.folder_id, f.name, a.article_id, a.title, a.source_id, a.source,
                    a.img, a.local_cover, a.date, a.url, a.content_html, a.assets_json, a.total_bytes, a.note, a.created_at
             FROM favorite_articles a
             JOIN favorite_folders f ON f.id = a.folder_id
             WHERE 1=1",
        );
        let mut bind_vals: Vec<String> = Vec::new();
        if let Some(fid) = folder_id {
            if !fid.is_empty() && fid != "all" {
                sql.push_str(" AND a.folder_id = ?");
                bind_vals.push(fid.to_string());
            }
        }
        if let Some(query) = q {
            let t = query.trim();
            if !t.is_empty() {
                let pat = format!("%{}%", t);
                sql.push_str(" AND (a.title LIKE ? OR a.source LIKE ? OR a.note LIKE ?)");
                bind_vals.push(pat.clone());
                bind_vals.push(pat.clone());
                bind_vals.push(pat);
            }
        }
        sql.push_str(" ORDER BY a.created_at DESC, a.id DESC");

        let Ok(mut stmt) = conn.prepare(&sql) else { return vec![] };
        let params_refs: Vec<&dyn rusqlite::ToSql> = bind_vals.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
        stmt.query_map(params_refs.as_slice(), |r| {
            let assets_raw: String = r.get::<_, Option<String>>(12)?.unwrap_or_else(|| "[]".into());
            let assets = parse_assets(&assets_raw);
            let asset_count = assets.len();
            Ok(FavoriteArticleFull {
                summary: FavoriteArticle {
                    id: r.get(0)?,
                    folder_id: r.get(1)?,
                    folder_name: r.get(2)?,
                    article_id: r.get(3)?,
                    title: r.get(4)?,
                    source_id: r.get(5)?,
                    source: r.get(6)?,
                    img: r.get(7)?,
                    local_cover: r.get(8)?,
                    date: r.get(9)?,
                    url: r.get(10)?,
                    content_html: r.get(11)?,
                    asset_count,
                    total_bytes: r.get::<_, Option<i64>>(13)?.unwrap_or(0),
                    note: r.get(14)?,
                    created_at: r.get(15)?,
                },
                assets,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn get_favorite_article_full(
        &self,
        article_id: &str,
        folder_id: Option<&str>,
    ) -> Option<FavoriteArticleFull> {
        let all = self.list_favorite_articles_full(folder_id, None);
        if let Some(hit) = all.into_iter().find(|a| a.summary.article_id == article_id) {
            return Some(hit);
        }
        if folder_id.is_some() {
            return self
                .list_favorite_articles_full(None, None)
                .into_iter()
                .find(|a| a.summary.article_id == article_id);
        }
        None
    }

    pub fn save_favorite_article(&self, input: SaveFavoriteInput) -> Result<FavoriteArticle, String> {
        let target_folder_id = if let Some(ref fname) = input.folder_name {
            if !fname.trim().is_empty() {
                self.create_favorite_folder(fname.trim(), "#2563eb")?.id
            } else {
                input.folder_id.clone().unwrap_or_else(|| "default".into())
            }
        } else {
            input.folder_id.clone().unwrap_or_else(|| "default".into())
        };

        if self.get_favorite_folder(&target_folder_id).is_none() {
            return Err("目标收藏分组不存在".into());
        }

        let assets_json = serde_json::to_string(&input.assets).unwrap_or_else(|_| "[]".into());
        let computed_bytes = if input.total_bytes > 0 {
            input.total_bytes
        } else {
            let html_b = input.content_html.as_deref().map(|s| s.len() as i64).unwrap_or(0);
            let asset_b: i64 = input.assets.iter().map(|a| a.bytes).sum();
            html_b + asset_b
        };
        let now = now_iso();
        {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO favorite_articles(
                   folder_id, article_id, title, source_id, source, img, local_cover,
                   date, url, content_html, assets_json, total_bytes, note, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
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
                   note = CASE WHEN excluded.note != '' THEN excluded.note ELSE favorite_articles.note END",
                params![
                    &target_folder_id,
                    &input.article_id,
                    &input.title,
                    &input.source_id,
                    &input.source,
                    &input.img,
                    &input.local_cover,
                    &input.date,
                    &input.url,
                    &input.content_html,
                    &assets_json,
                    computed_bytes,
                    &input.note,
                    &now
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        self.get_favorite_article_full(&input.article_id, Some(&target_folder_id))
            .map(|f| f.summary)
            .ok_or_else(|| "保存收藏记录失败".into())
    }

    pub fn move_favorite_article(
        &self,
        article_id: &str,
        from_folder: &str,
        to_folder: &str,
    ) -> Result<bool, String> {
        if from_folder == to_folder {
            return Ok(true);
        }
        if self.get_favorite_folder(to_folder).is_none() {
            return Err("目标收藏分组不存在".into());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let exists: Option<i64> = conn
            .query_row(
                "SELECT id FROM favorite_articles WHERE folder_id = ?1 AND article_id = ?2",
                params![to_folder, article_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if exists.is_some() {
            let c = conn
                .execute(
                    "DELETE FROM favorite_articles WHERE folder_id = ?1 AND article_id = ?2",
                    params![from_folder, article_id],
                )
                .map_err(|e| e.to_string())?;
            return Ok(c > 0);
        }
        let c = conn
            .execute(
                "UPDATE favorite_articles SET folder_id = ?1 WHERE folder_id = ?2 AND article_id = ?3",
                params![to_folder, from_folder, article_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(c > 0)
    }

    pub fn remove_favorite_article(&self, article_id: &str, folder_id: Option<&str>) -> bool {
        let deleted = {
            let Ok(conn) = self.conn.lock() else { return false };
            let res = if let Some(fid) = folder_id {
                conn.execute(
                    "DELETE FROM favorite_articles WHERE article_id = ?1 AND folder_id = ?2",
                    params![article_id, fid],
                )
            } else {
                conn.execute(
                    "DELETE FROM favorite_articles WHERE article_id = ?1",
                    params![article_id],
                )
            };
            res.map(|c| c > 0).unwrap_or(false)
        };
        if deleted {
            self.gc_orphan_media_files();
        }
        deleted
    }

    pub fn update_favorite_article_media(
        &self,
        article_id: &str,
        local_cover: Option<&str>,
        content_html: &str,
        assets: &[OfflineAsset],
        total_bytes: i64,
    ) -> bool {
        let assets_json = serde_json::to_string(assets).unwrap_or_else(|_| "[]".into());
        let updated = {
            let Ok(conn) = self.conn.lock() else { return false };
            conn.execute(
                "UPDATE favorite_articles
                 SET local_cover = COALESCE(?1, local_cover),
                     content_html = CASE WHEN ?2 != '' THEN ?2 ELSE content_html END,
                     assets_json = CASE WHEN ?3 != '[]' THEN ?3 ELSE assets_json END,
                     total_bytes = CASE WHEN ?4 > 0 THEN ?4 ELSE total_bytes END
                 WHERE article_id = ?5",
                params![local_cover, content_html, assets_json, total_bytes, article_id],
            )
            .map(|c| c > 0)
            .unwrap_or(false)
        };
        if !updated {
            self.gc_orphan_media_files();
        }
        updated
    }

    // ---------- Offline Articles ----------
    pub fn has_offline_article(&self, group_id: &str, article_id: &str) -> bool {
        let Ok(conn) = self.conn.lock() else { return false };
        conn.query_row(
            "SELECT 1 FROM offline_articles WHERE group_id = ?1 AND article_id = ?2",
            params![group_id, article_id],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .ok()
        .flatten()
        .is_some()
    }

    pub fn save_offline_article(&self, entry: SaveOfflineInput) {
        let now = now_iso();
        let assets_json = serde_json::to_string(&entry.assets).unwrap_or_else(|_| "[]".into());
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute(
                "INSERT INTO offline_articles(
                   group_id, article_id, group_name, title, source_id, source, img, local_cover,
                   date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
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
                   downloaded_at = excluded.downloaded_at",
                params![
                    &entry.group_id,
                    &entry.article_id,
                    &entry.group_name,
                    &entry.title,
                    &entry.source_id,
                    &entry.source,
                    &entry.img,
                    &entry.local_cover,
                    &entry.date,
                    &entry.url,
                    &entry.raw_html,
                    &entry.offline_html,
                    &assets_json,
                    entry.total_bytes,
                    &now
                ],
            );
        }
    }

    pub fn list_offline_groups(&self) -> Vec<OfflineGroupSummary> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare(
            "SELECT group_id, MAX(group_name), COUNT(*), COALESCE(SUM(total_bytes), 0), MAX(downloaded_at)
             FROM offline_articles
             GROUP BY group_id
             ORDER BY MAX(downloaded_at) DESC",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| {
            Ok(OfflineGroupSummary {
                group_id: r.get(0)?,
                group_name: r.get(1)?,
                article_count: r.get(2)?,
                total_bytes: r.get(3)?,
                last_downloaded_at: r.get(4)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn get_offline_article_ids(&self) -> Vec<String> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare("SELECT DISTINCT article_id FROM offline_articles") else {
            return vec![];
        };
        stmt.query_map([], |r| r.get::<_, String>(0))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn list_offline_articles_full(&self, group_id: &str, q: Option<&str>) -> Vec<OfflineArticleFull> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let mut sql = String::from(
            "SELECT group_id, group_name, article_id, title, source_id, source, img, local_cover,
                    date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
             FROM offline_articles WHERE group_id = ?",
        );
        let mut binds = vec![group_id.to_string()];
        if let Some(query) = q {
            let t = query.trim();
            if !t.is_empty() {
                let pat = format!("%{}%", t);
                sql.push_str(" AND (title LIKE ? OR source LIKE ?)");
                binds.push(pat.clone());
                binds.push(pat);
            }
        }
        sql.push_str(" ORDER BY date DESC, downloaded_at DESC");
        let Ok(mut stmt) = conn.prepare(&sql) else { return vec![] };
        let prefs: Vec<&dyn rusqlite::ToSql> = binds.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
        stmt.query_map(prefs.as_slice(), |r| {
            let assets_raw: String = r.get(12)?;
            let assets = parse_assets(&assets_raw);
            let asset_count = assets.len();
            Ok(OfflineArticleFull {
                summary: OfflineArticleSummary {
                    group_id: r.get(0)?,
                    group_name: r.get(1)?,
                    article_id: r.get(2)?,
                    title: r.get(3)?,
                    source_id: r.get(4)?,
                    source: r.get(5)?,
                    img: r.get(6)?,
                    local_cover: r.get(7)?,
                    date: r.get(8)?,
                    url: r.get(9)?,
                    total_bytes: r.get(13)?,
                    asset_count,
                    downloaded_at: r.get(14)?,
                },
                raw_html: r.get(10)?,
                offline_html: r.get(11)?,
                assets,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn get_offline_article(&self, article_id: &str, group_id: Option<&str>) -> Option<OfflineArticleFull> {
        let Ok(conn) = self.conn.lock() else { return None };
        let map_row = |r: &rusqlite::Row| -> rusqlite::Result<OfflineArticleFull> {
            let assets_raw: String = r.get(12)?;
            let assets = parse_assets(&assets_raw);
            let asset_count = assets.len();
            Ok(OfflineArticleFull {
                summary: OfflineArticleSummary {
                    group_id: r.get(0)?,
                    group_name: r.get(1)?,
                    article_id: r.get(2)?,
                    title: r.get(3)?,
                    source_id: r.get(4)?,
                    source: r.get(5)?,
                    img: r.get(6)?,
                    local_cover: r.get(7)?,
                    date: r.get(8)?,
                    url: r.get(9)?,
                    total_bytes: r.get(13)?,
                    asset_count,
                    downloaded_at: r.get(14)?,
                },
                raw_html: r.get(10)?,
                offline_html: r.get(11)?,
                assets,
            })
        };

        if let Some(gid) = group_id {
            if let Ok(Some(hit)) = conn
                .query_row(
                    "SELECT group_id, group_name, article_id, title, source_id, source, img, local_cover,
                            date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
                     FROM offline_articles WHERE article_id = ?1 AND group_id = ?2 LIMIT 1",
                    params![article_id, gid],
                    map_row,
                )
                .optional()
            {
                return Some(hit);
            }
        }
        conn.query_row(
            "SELECT group_id, group_name, article_id, title, source_id, source, img, local_cover,
                    date, url, raw_html, offline_html, assets_json, total_bytes, downloaded_at
             FROM offline_articles WHERE article_id = ?1 ORDER BY downloaded_at DESC LIMIT 1",
            params![article_id],
            map_row,
        )
        .optional()
        .ok()
        .flatten()
    }

    pub fn clear_all_offline_cache(&self) -> usize {
        let deleted = {
            let Ok(conn) = self.conn.lock() else { return 0 };
            conn.execute("DELETE FROM offline_articles", []).unwrap_or(0)
        };
        if deleted > 0 {
            self.gc_orphan_media_files();
        }
        deleted
    }

    pub fn delete_offline_group(&self, group_id: &str) -> usize {
        let deleted = {
            let Ok(conn) = self.conn.lock() else { return 0 };
            conn.execute("DELETE FROM offline_articles WHERE group_id = ?1", params![group_id])
                .unwrap_or(0)
        };
        if deleted > 0 {
            self.gc_orphan_media_files();
        }
        deleted
    }

    pub fn delete_offline_article(&self, group_id: &str, article_id: &str) -> bool {
        let deleted = {
            let Ok(conn) = self.conn.lock() else { return false };
            conn.execute(
                "DELETE FROM offline_articles WHERE group_id = ?1 AND article_id = ?2",
                params![group_id, article_id],
            )
            .map(|c| c > 0)
            .unwrap_or(false)
        };
        if deleted {
            self.gc_orphan_media_files();
        }
        deleted
    }

    // ---------- Orphan Media GC ----------
    pub fn gc_orphan_media_files(&self) {
        let mut referenced: HashSet<String> = HashSet::new();
        {
            let Ok(conn) = self.conn.lock() else { return };
            for table in ["offline_articles", "favorite_articles", "saved_downloads"] {
                let sql = format!("SELECT local_cover, assets_json FROM {}", table);
                if let Ok(mut stmt) = conn.prepare(&sql) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, Option<String>>(0)?,
                            r.get::<_, Option<String>>(1)?,
                        ))
                    }) {
                        for (cover, assets_raw) in rows.flatten() {
                            if let Some(c) = cover {
                                if let Some(name) = Path::new(&c).file_name().and_then(|s| s.to_str()) {
                                    referenced.insert(name.to_string());
                                }
                            }
                            if let Some(raw) = assets_raw {
                                for a in parse_assets(&raw) {
                                    if !a.filename.is_empty() {
                                        referenced.insert(a.filename);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Ok(entries) = fs::read_dir(&self.media_dir) {
            for entry in entries.flatten() {
                if let Some(fname) = entry.file_name().to_str() {
                    if !referenced.contains(fname) {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
        }
    }

    // ---------- Custom RSS Sources & Cached Items ----------
    pub fn list_custom_rss_sources(&self) -> Vec<CustomRssSourceRow> {
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, name, url, site_url, logo, created_at, updated_at FROM custom_rss_sources ORDER BY created_at DESC",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| {
            Ok(CustomRssSourceRow {
                id: r.get(0)?,
                name: r.get(1)?,
                url: r.get(2)?,
                site_url: r.get(3)?,
                logo: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn get_custom_rss_source(&self, id: &str) -> Option<CustomRssSourceRow> {
        self.list_custom_rss_sources().into_iter().find(|s| s.id == id)
    }

    pub fn upsert_custom_rss_source(
        &self,
        id_opt: Option<&str>,
        name: &str,
        url: &str,
        site_url: &str,
        logo: &str,
    ) -> Result<CustomRssSourceRow, String> {
        let now = now_iso();
        let clean_name = name.trim().to_string();
        let existing_id: Option<String> = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.query_row(
                "SELECT id FROM custom_rss_sources WHERE url = ?1",
                params![url],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
        };
        if let Some(eid) = existing_id {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE custom_rss_sources SET name = ?1, site_url = ?2, logo = ?3, updated_at = ?4 WHERE id = ?5",
                params![&clean_name, site_url, logo, &now, &eid],
            )
            .map_err(|e| e.to_string())?;
            drop(conn);
            return self
                .get_custom_rss_source(&eid)
                .ok_or_else(|| "更新自定义 RSS 源失败".into());
        }
        let id = id_opt
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("rss:{}", rand_hex(4)));
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO custom_rss_sources(id, name, url, site_url, logo, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![&id, &clean_name, url, site_url, logo, &now, &now],
        )
        .map_err(|e| e.to_string())?;
        Ok(CustomRssSourceRow {
            id,
            name: clean_name,
            url: url.to_string(),
            site_url: site_url.to_string(),
            logo: logo.to_string(),
            created_at: now.clone(),
            updated_at: now,
        })
    }

    pub fn delete_custom_rss_source(&self, id: &str) -> bool {
        let Ok(conn) = self.conn.lock() else { return false };
        conn.execute("DELETE FROM custom_rss_sources WHERE id = ?1", params![id])
            .map(|c| c > 0)
            .unwrap_or(false)
    }

    pub fn save_custom_rss_items(&self, source_id: &str, items: &[CustomRssItemRow]) {
        let Ok(mut conn) = self.conn.lock() else { return };
        let Ok(tx) = conn.transaction() else { return };
        for it in items {
            let _ = tx.execute(
                "INSERT INTO custom_rss_items(id, source_id, source_name, title, link, img, published_at, content_html, fetched_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(id) DO UPDATE SET
                   source_name = excluded.source_name,
                   title = excluded.title,
                   link = excluded.link,
                   img = excluded.img,
                   published_at = excluded.published_at,
                   content_html = excluded.content_html,
                   fetched_at = excluded.fetched_at",
                params![
                    &it.id,
                    source_id,
                    &it.source_name,
                    &it.title,
                    &it.link,
                    &it.img,
                    &it.published_at,
                    &it.content_html,
                    &it.fetched_at
                ],
            );
        }
        let _ = tx.execute(
            "DELETE FROM custom_rss_items WHERE source_id = ?1 AND id NOT IN (
               SELECT id FROM custom_rss_items WHERE source_id = ?1 ORDER BY published_at DESC, fetched_at DESC LIMIT 150
             )",
            params![source_id],
        );
        let _ = tx.commit();
    }

    pub fn list_custom_rss_items(&self, source_ids: &[String], limit: usize) -> Vec<CustomRssItemRow> {
        if source_ids.is_empty() {
            return vec![];
        }
        let Ok(conn) = self.conn.lock() else { return vec![] };
        let placeholders = vec!["?"; source_ids.len()].join(",");
        let sql = format!(
            "SELECT id, source_id, source_name, title, link, img, published_at, content_html, fetched_at
             FROM custom_rss_items WHERE source_id IN ({})
             ORDER BY published_at DESC, fetched_at DESC LIMIT ?",
            placeholders
        );
        let Ok(mut stmt) = conn.prepare(&sql) else { return vec![] };
        let limit_i64 = limit as i64;
        let mut params_vec: Vec<&dyn rusqlite::ToSql> = source_ids
            .iter()
            .map(|s| s as &dyn rusqlite::ToSql)
            .collect();
        params_vec.push(&limit_i64);
        stmt.query_map(params_vec.as_slice(), |r| {
            Ok(CustomRssItemRow {
                id: r.get(0)?,
                source_id: r.get(1)?,
                source_name: r.get(2)?,
                title: r.get(3)?,
                link: r.get(4)?,
                img: r.get(5)?,
                published_at: r.get(6)?,
                content_html: r.get(7)?,
                fetched_at: r.get(8)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn get_custom_rss_item(&self, id: &str) -> Option<CustomRssItemRow> {
        let Ok(conn) = self.conn.lock() else { return None };
        conn.query_row(
            "SELECT id, source_id, source_name, title, link, img, published_at, content_html, fetched_at
             FROM custom_rss_items WHERE id = ?1",
            params![id],
            |r| {
                Ok(CustomRssItemRow {
                    id: r.get(0)?,
                    source_id: r.get(1)?,
                    source_name: r.get(2)?,
                    title: r.get(3)?,
                    link: r.get(4)?,
                    img: r.get(5)?,
                    published_at: r.get(6)?,
                    content_html: r.get(7)?,
                    fetched_at: r.get(8)?,
                })
            },
        )
        .optional()
        .ok()
        .flatten()
    }

    // ---------- Backup Export / Import ----------
    pub fn export_backup(&self) -> BackupPayload {
        let custom_groups = self.list_custom_groups();
        let pinned_groups = self.list_pinned_groups();
        let official_group_overrides = self.list_official_group_overrides();
        let custom_rss_sources = self.list_custom_rss_sources();
        let favorite_folders: Vec<BackupFolder> = self
            .list_favorite_folders()
            .into_iter()
            .map(|f| BackupFolder {
                id: f.id,
                name: f.name,
                color: f.color,
                created_at: f.created_at,
                updated_at: f.updated_at,
            })
            .collect();
        let favorite_articles: Vec<BackupFavoriteArticle> = self
            .list_favorite_articles_full(None, None)
            .into_iter()
            .map(|f| BackupFavoriteArticle {
                folder_id: f.summary.folder_id,
                article_id: f.summary.article_id,
                title: f.summary.title,
                source_id: f.summary.source_id,
                source: f.summary.source,
                img: f.summary.img,
                date: f.summary.date,
                url: f.summary.url,
                content_html: f.summary.content_html,
                note: f.summary.note,
                created_at: f.summary.created_at,
            })
            .collect();
        let read_history: Vec<BackupReadHistory> = {
            let Ok(conn) = self.conn.lock() else {
                return BackupPayload {
                    schema_version: 1,
                    exported_at: now_iso(),
                    custom_groups,
                    pinned_groups,
                    official_group_overrides,
                    custom_rss_sources,
                    favorite_folders,
                    favorite_articles,
                    read_history: vec![],
                };
            };
            conn.prepare("SELECT article_id, title, source, read_at FROM read_history ORDER BY read_at DESC")
                .ok()
                .and_then(|mut s| {
                    s.query_map([], |r| {
                        Ok(BackupReadHistory {
                            article_id: r.get(0)?,
                            title: r.get(1)?,
                            source: r.get(2)?,
                            read_at: r.get(3)?,
                        })
                    })
                    .ok()
                    .map(|rows| rows.filter_map(Result::ok).collect())
                })
                .unwrap_or_default()
        };

        BackupPayload {
            schema_version: 1,
            exported_at: now_iso(),
            custom_groups,
            pinned_groups,
            official_group_overrides,
            custom_rss_sources,
            favorite_folders,
            favorite_articles,
            read_history,
        }
    }

    pub fn import_backup(&self, payload: BackupPayload, replace: bool) -> Result<ImportSummary, String> {
        let now = now_iso();
        let mut custom_groups = 0usize;
        let mut pinned_groups = 0usize;
        let mut favorite_folders = 0usize;
        let mut favorite_articles = 0usize;
        let mut read_history = 0usize;

        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        if replace {
            tx.execute_batch(
                "DELETE FROM favorite_articles;
                 DELETE FROM favorite_folders WHERE id != 'default';
                 DELETE FROM custom_groups;
                 DELETE FROM pinned_groups;
                 DELETE FROM official_group_overrides;
                 DELETE FROM custom_rss_sources;
                 DELETE FROM read_history;",
            )
            .map_err(|e| e.to_string())?;
        }

        for s in payload.custom_rss_sources {
            if s.url.is_empty() || s.name.is_empty() {
                continue;
            }
            let sid = if s.id.is_empty() { format!("rss:{}", rand_hex(4)) } else { s.id };
            let _ = tx.execute(
                "INSERT INTO custom_rss_sources(id, name, url, site_url, logo, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(url) DO UPDATE SET
                   name = excluded.name,
                   site_url = excluded.site_url,
                   logo = excluded.logo,
                   updated_at = excluded.updated_at",
                params![
                    sid,
                    s.name,
                    s.url,
                    s.site_url,
                    s.logo,
                    if s.created_at.is_empty() { &now } else { &s.created_at },
                    if s.updated_at.is_empty() { &now } else { &s.updated_at }
                ],
            );
        }

        for o in payload.official_group_overrides {
            if o.group_id.is_empty() || o.name.is_empty() {
                continue;
            }
            let _ = tx.execute(
                "INSERT INTO official_group_overrides(group_id, name, media_ids_json, keywords_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(group_id) DO UPDATE SET
                   name = excluded.name,
                   media_ids_json = excluded.media_ids_json,
                   keywords_json = excluded.keywords_json,
                   updated_at = excluded.updated_at",
                params![
                    o.group_id,
                    o.name,
                    serde_json::to_string(&dedupe_strings(&o.media_ids)).unwrap_or_else(|_| "[]".into()),
                    serde_json::to_string(&dedupe_strings(&o.keywords)).unwrap_or_else(|_| "[]".into()),
                    if o.updated_at.is_empty() { &now } else { &o.updated_at }
                ],
            );
        }

        for g in payload.custom_groups {
            if g.id.is_empty() || g.name.is_empty() {
                continue;
            }
            tx.execute(
                "INSERT INTO custom_groups(id, name, media_ids_json, keywords_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   media_ids_json = excluded.media_ids_json,
                   keywords_json = excluded.keywords_json,
                   updated_at = excluded.updated_at",
                params![
                    g.id,
                    g.name,
                    serde_json::to_string(&dedupe_strings(&g.media_ids)).unwrap_or_else(|_| "[]".into()),
                    serde_json::to_string(&dedupe_strings(&g.keywords)).unwrap_or_else(|_| "[]".into()),
                    if g.created_at.is_empty() { &now } else { &g.created_at },
                    if g.updated_at.is_empty() { &now } else { &g.updated_at },
                ],
            )
            .map_err(|e| e.to_string())?;
            custom_groups += 1;
        }

        for p in payload.pinned_groups {
            if p.group_id.is_empty() {
                continue;
            }
            tx.execute(
                "INSERT INTO pinned_groups(group_id, pin_order, pinned_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(group_id) DO UPDATE SET pin_order = excluded.pin_order",
                params![
                    p.group_id,
                    p.pin_order,
                    if p.pinned_at.is_empty() { &now } else { &p.pinned_at }
                ],
            )
            .map_err(|e| e.to_string())?;
            pinned_groups += 1;
        }

        let mut folder_id_map: HashMap<String, String> = HashMap::new();
        for f in payload.favorite_folders {
            if f.id.is_empty() || f.name.is_empty() {
                continue;
            }
            let by_id: Option<String> = tx
                .query_row("SELECT id FROM favorite_folders WHERE id = ?1", params![&f.id], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some(existing) = by_id {
                folder_id_map.insert(f.id, existing);
                continue;
            }
            let by_name: Option<String> = tx
                .query_row("SELECT id FROM favorite_folders WHERE name = ?1", params![&f.name], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some(existing) = by_name {
                folder_id_map.insert(f.id, existing);
                continue;
            }
            tx.execute(
                "INSERT INTO favorite_folders(id, name, color, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    &f.id,
                    &f.name,
                    if f.color.is_empty() { "#2563eb" } else { &f.color },
                    if f.created_at.is_empty() { &now } else { &f.created_at },
                    if f.updated_at.is_empty() { &now } else { &f.updated_at }
                ],
            )
            .map_err(|e| e.to_string())?;
            folder_id_map.insert(f.id.clone(), f.id);
            favorite_folders += 1;
        }

        for a in payload.favorite_articles {
            if a.article_id.is_empty() || a.title.is_empty() {
                continue;
            }
            let mapped = folder_id_map
                .get(&a.folder_id)
                .cloned()
                .unwrap_or_else(|| {
                    let exists: Option<String> = tx
                        .query_row("SELECT id FROM favorite_folders WHERE id = ?1", params![&a.folder_id], |r| r.get(0))
                        .optional()
                        .ok()
                        .flatten();
                    exists.unwrap_or_else(|| "default".to_string())
                });
            let total_bytes = a.content_html.as_deref().map(|s| s.len() as i64).unwrap_or(0);
            tx.execute(
                "INSERT INTO favorite_articles(folder_id, article_id, title, source_id, source, img, date, url, content_html, total_bytes, note, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(folder_id, article_id) DO UPDATE SET
                   title = excluded.title,
                   content_html = COALESCE(excluded.content_html, favorite_articles.content_html),
                   total_bytes = CASE WHEN excluded.total_bytes > 0 THEN excluded.total_bytes ELSE favorite_articles.total_bytes END,
                   note = CASE WHEN excluded.note != '' THEN excluded.note ELSE favorite_articles.note END",
                params![
                    mapped,
                    a.article_id,
                    a.title,
                    a.source_id,
                    a.source,
                    a.img,
                    a.date,
                    a.url,
                    a.content_html,
                    total_bytes,
                    a.note,
                    if a.created_at.is_empty() { &now } else { &a.created_at }
                ],
            )
            .map_err(|e| e.to_string())?;
            favorite_articles += 1;
        }

        for r in payload.read_history {
            if r.article_id.is_empty() {
                continue;
            }
            tx.execute(
                "INSERT INTO read_history(article_id, title, source, read_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(article_id) DO UPDATE SET read_at = excluded.read_at",
                params![
                    r.article_id,
                    r.title,
                    r.source,
                    if r.read_at.is_empty() { &now } else { &r.read_at }
                ],
            )
            .map_err(|e| e.to_string())?;
            read_history += 1;
        }

        tx.commit().map_err(|e| e.to_string())?;
        Ok(ImportSummary {
            custom_groups,
            pinned_groups,
            favorite_folders,
            favorite_articles,
            read_history,
        })
    }
}
