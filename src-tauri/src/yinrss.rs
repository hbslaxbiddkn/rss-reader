use crate::db::AppDatabase;
use crate::models::*;
use crate::rss::{fetch_and_parse_rss, to_custom_rss_item_rows};
use reqwest::Client;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const DEFAULT_BASE_URL: &str = "https://api.yinrss.com";
const DEFAULT_UA: &str = "YinRss/1.2.7";

fn is_blocked_source(id: &str, name: &str) -> bool {
    id.trim() == "114" || name.trim() == "香港01"
}

fn custom_source_to_media(s: CustomRssSourceRow) -> MediaSource {
    MediaSource {
        id: s.id,
        name: s.name,
        url: s.url,
        source_type: "rss".into(),
        logo: s.logo,
        full: 1,
        status: 1,
        custom: Some(true),
    }
}

struct CacheEntry<T> {
    data: T,
    expires_at: Instant,
}

/// Builds a reqwest Client that automatically honors Windows WinINET system proxy
/// (e.g., Clash/Mihomo 127.0.0.1:7897) when launched from Explorer without HTTP_PROXY env vars.
pub fn build_http_client(timeout_secs: u64) -> Client {
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::limited(8));

    #[cfg(windows)]
    {
        if let Some(proxy_url) = detect_windows_system_proxy() {
            if let Ok(proxy) = reqwest::Proxy::all(&proxy_url) {
                builder = builder.proxy(proxy.no_proxy(reqwest::NoProxy::from_string(
                    "localhost,127.0.0.1,::1",
                )));
            }
        }
    }

    builder.build().unwrap_or_else(|_| Client::new())
}

#[cfg(windows)]
fn detect_windows_system_proxy() -> Option<String> {
    // Respect explicit env var first (reqwest already reads HTTP_PROXY/HTTPS_PROXY if set)
    if std::env::var("HTTP_PROXY").is_ok()
        || std::env::var("HTTPS_PROXY").is_ok()
        || std::env::var("http_proxy").is_ok()
        || std::env::var("https_proxy").is_ok()
    {
        return None;
    }
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        .ok()?;
    let enabled: u32 = key.get_value("ProxyEnable").unwrap_or(0);
    if enabled == 0 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").ok()?;
    let trimmed = server.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Handle both "127.0.0.1:7897" and "http=127.0.0.1:7897;https=127.0.0.1:7897"
    let raw_addr = if trimmed.contains('=') {
        trimmed
            .split(';')
            .find_map(|part| {
                let p = part.trim();
                p.strip_prefix("https=")
                    .or_else(|| p.strip_prefix("http="))
                    .map(str::to_string)
            })?
    } else {
        trimmed.to_string()
    };
    if raw_addr.starts_with("http://") || raw_addr.starts_with("https://") || raw_addr.starts_with("socks") {
        Some(raw_addr)
    } else {
        Some(format!("http://{}", raw_addr))
    }
}

pub struct YinRssClient {
    pub base_url: String,
    pub http: Client,
    db: Arc<AppDatabase>,
    sources_cache: Mutex<Option<CacheEntry<Vec<MediaSource>>>>,
    collections_cache: Mutex<Option<CacheEntry<Vec<OfficialCollection>>>>,
    detail_cache: Mutex<HashMap<String, CacheEntry<ArticleDetail>>>,
    custom_rss_fetched_at: Mutex<HashMap<String, Instant>>,
}

fn val_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn val_i64(v: Option<&Value>, default: i64) -> i64 {
    match v {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(default),
        Some(Value::String(s)) => s.parse::<i64>().unwrap_or(default),
        _ => default,
    }
}

fn split_csv(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

impl YinRssClient {
    pub fn new(db: Arc<AppDatabase>) -> Self {
        let base_url = std::env::var("YINRSS_API_BASE")
            .unwrap_or_else(|_| DEFAULT_BASE_URL.to_string())
            .trim_end_matches('/')
            .to_string();
        Self {
            base_url,
            http: build_http_client(30),
            db,
            sources_cache: Mutex::new(None),
            collections_cache: Mutex::new(None),
            detail_cache: Mutex::new(HashMap::new()),
            custom_rss_fetched_at: Mutex::new(HashMap::new()),
        }
    }

    async fn request_json(&self, endpoint: &str, params: &[(&str, String)]) -> Result<Value, String> {
        let mut url = url::Url::parse(&format!("{}{}", self.base_url, endpoint))
            .map_err(|e| format!("invalid url: {e}"))?;
        {
            let mut pairs = url.query_pairs_mut();
            for (k, v) in params {
                if !v.is_empty() {
                    pairs.append_pair(k, v);
                }
            }
        }

        let mut last_err = String::new();
        for attempt in 0..2 {
            match self
                .http
                .get(url.clone())
                .header("Accept", "application/json")
                .header("User-Agent", DEFAULT_UA)
                .send()
                .await
            {
                Ok(resp) => {
                    if !resp.status().is_success() {
                        last_err = format!("上游接口返回 HTTP {}", resp.status().as_u16());
                    } else {
                        match resp.json::<Value>().await {
                            Ok(json) => {
                                let errno = json
                                    .get("errno")
                                    .or_else(|| json.get("code"))
                                    .and_then(|v| v.as_i64())
                                    .unwrap_or(0);
                                if errno != 0 {
                                    let msg = json
                                        .get("error")
                                        .or_else(|| json.get("message"))
                                        .or_else(|| json.get("msg"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("上游接口错误");
                                    return Err(format!("{} ({})", msg, errno));
                                }
                                return Ok(json.get("data").cloned().unwrap_or(Value::Null));
                            }
                            Err(e) => last_err = format!("解析 JSON 失败: {e}"),
                        }
                    }
                }
                Err(e) => last_err = format!("网络请求失败: {e}"),
            }
            if attempt == 0 {
                tokio::time::sleep(Duration::from_millis(350)).await;
            }
        }
        Err(last_err)
    }

    pub async fn get_sources(&self, force_refresh: bool) -> Result<(Vec<MediaSource>, bool), String> {
        let custom_items: Vec<MediaSource> = self
            .db
            .list_custom_rss_sources()
            .into_iter()
            .map(custom_source_to_media)
            .collect();
        let now = Instant::now();
        if !force_refresh {
            if let Ok(guard) = self.sources_cache.lock() {
                if let Some(ref c) = *guard {
                    if c.expires_at > now {
                        let mut merged = custom_items;
                        merged.extend(c.data.iter().cloned());
                        return Ok((merged, false));
                    }
                }
            }
        }

        match self.request_json("/source", &[]).await {
            Ok(val) => {
                let items: Vec<MediaSource> = val
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|s| {
                                let id = val_str(s.get("id"));
                                let name = val_str(s.get("name"));
                                let status = val_i64(s.get("status"), 1);
                                if id.is_empty() || name.is_empty() || status == 0 || is_blocked_source(&id, &name) {
                                    return None;
                                }
                                Some(MediaSource {
                                    id,
                                    name,
                                    url: val_str(s.get("url")),
                                    source_type: {
                                        let t = val_str(s.get("type"));
                                        if t.is_empty() { "rss".into() } else { t }
                                    },
                                    logo: val_str(s.get("logo")),
                                    full: val_i64(s.get("full"), 0),
                                    status,
                                    custom: None,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                if let Ok(mut guard) = self.sources_cache.lock() {
                    *guard = Some(CacheEntry {
                        data: items.clone(),
                        expires_at: Instant::now() + Duration::from_secs(15 * 60),
                    });
                }
                self.db.set_upstream_cache("sources", &items);
                let mut merged = custom_items;
                merged.extend(items);
                Ok((merged, false))
            }
            Err(err) => {
                if let Some(cached) = self.db.get_upstream_cache::<Vec<MediaSource>>("sources") {
                    let mut merged = custom_items;
                    merged.extend(
                        cached
                            .into_iter()
                            .filter(|s| !is_blocked_source(&s.id, &s.name)),
                    );
                    return Ok((merged, true));
                }
                if !custom_items.is_empty() {
                    return Ok((custom_items, true));
                }
                Err(err)
            }
        }
    }

    pub async fn add_custom_rss_source(
        &self,
        feed_url: &str,
        custom_name: Option<&str>,
    ) -> Result<(MediaSource, usize), String> {
        let clean_url = feed_url.trim();
        let parsed = fetch_and_parse_rss(&self.http, clean_url).await?;
        let final_name = custom_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if parsed.feed_title.is_empty() {
                    clean_url
                } else {
                    &parsed.feed_title
                }
            });
        let saved = self
            .db
            .upsert_custom_rss_source(None, final_name, clean_url, &parsed.site_url, &parsed.logo)?;
        let rows = to_custom_rss_item_rows(&saved.id, &saved.name, &parsed);
        let fetched_count = rows.len();
        if !rows.is_empty() {
            self.db.save_custom_rss_items(&saved.id, &rows);
        }
        if let Ok(mut guard) = self.custom_rss_fetched_at.lock() {
            guard.insert(saved.id.clone(), Instant::now());
        }
        Ok((custom_source_to_media(saved), fetched_count))
    }

    pub fn delete_custom_rss_source(&self, id: &str) -> bool {
        if let Ok(mut guard) = self.custom_rss_fetched_at.lock() {
            guard.remove(id);
        }
        self.db.delete_custom_rss_source(id)
    }

    async fn refresh_custom_rss_source(&self, source: &CustomRssSourceRow, force: bool) {
        if !force {
            if let Ok(guard) = self.custom_rss_fetched_at.lock() {
                if let Some(last) = guard.get(&source.id) {
                    if last.elapsed() < Duration::from_secs(5 * 60) {
                        return;
                    }
                }
            }
        }
        if let Ok(parsed) = fetch_and_parse_rss(&self.http, &source.url).await {
            let rows = to_custom_rss_item_rows(&source.id, &source.name, &parsed);
            if !rows.is_empty() {
                self.db.save_custom_rss_items(&source.id, &rows);
            }
            if let Ok(mut guard) = self.custom_rss_fetched_at.lock() {
                guard.insert(source.id.clone(), Instant::now());
            }
        }
    }

    pub async fn get_collections(
        &self,
        force_refresh: bool,
    ) -> Result<(Vec<OfficialCollection>, bool), String> {
        let now = Instant::now();
        if !force_refresh {
            if let Ok(guard) = self.collections_cache.lock() {
                if let Some(ref c) = *guard {
                    if c.expires_at > now {
                        return Ok((c.data.clone(), false));
                    }
                }
            }
        }

        match self.request_json("/collection", &[]).await {
            Ok(val) => {
                let items: Vec<OfficialCollection> = val
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|c| {
                                let id = val_str(c.get("id"));
                                let name = val_str(c.get("name"));
                                let status = val_i64(c.get("status"), 1);
                                if id.is_empty() || name.is_empty() || status == 0 {
                                    return None;
                                }
                                let media = val_str(c.get("media"));
                                let keyword = val_str(c.get("keyword"));
                                Some(OfficialCollection {
                                    id,
                                    name,
                                    media: if media.is_empty() { None } else { Some(media) },
                                    keyword: if keyword.is_empty() { None } else { Some(keyword) },
                                    status,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                if let Ok(mut guard) = self.collections_cache.lock() {
                    *guard = Some(CacheEntry {
                        data: items.clone(),
                        expires_at: Instant::now() + Duration::from_secs(15 * 60),
                    });
                }
                self.db.set_upstream_cache("collections", &items);
                Ok((items, false))
            }
            Err(err) => {
                if let Some(cached) = self.db.get_upstream_cache::<Vec<OfficialCollection>>("collections") {
                    return Ok((cached, true));
                }
                Err(err)
            }
        }
    }

    pub async fn get_unified_groups(&self, force_refresh: bool) -> Result<(Vec<NewsGroup>, bool), String> {
        let (collections, stale) = self.get_collections(force_refresh).await?;
        let custom_groups = self.db.list_custom_groups();
        let pinned_list = self.db.list_pinned_groups();
        let overrides = self.db.list_official_group_overrides();

        let pin_map: HashMap<String, i64> = pinned_list
            .into_iter()
            .map(|p| (p.group_id, p.pin_order))
            .collect();
        let ov_map: HashMap<String, OfficialGroupOverrideRow> = overrides
            .into_iter()
            .map(|o| (o.group_id.clone(), o))
            .collect();

        let mut groups = Vec::with_capacity(collections.len() + custom_groups.len());
        for c in collections {
            let id = format!("official:{}", c.id);
            let pinned = pin_map.contains_key(&id);
            let pin_order = *pin_map.get(&id).unwrap_or(&999999);
            if let Some(ov) = ov_map.get(&id) {
                groups.push(NewsGroup {
                    id,
                    kind: "official".into(),
                    name: ov.name.clone(),
                    media_ids: ov.media_ids.iter().filter(|m| !is_blocked_source(m, "")).cloned().collect(),
                    keywords: ov.keywords.clone(),
                    pinned,
                    pin_order,
                    is_overridden: Some(true),
                    created_at: None,
                    updated_at: Some(ov.updated_at.clone()),
                });
            } else {
                groups.push(NewsGroup {
                    id,
                    kind: "official".into(),
                    name: c.name,
                    media_ids: split_csv(c.media.as_deref())
                        .into_iter()
                        .filter(|m| !is_blocked_source(m, ""))
                        .collect(),
                    keywords: split_csv(c.keyword.as_deref()),
                    pinned,
                    pin_order,
                    is_overridden: Some(false),
                    created_at: None,
                    updated_at: None,
                });
            }
        }

        for g in custom_groups {
            let pinned = pin_map.contains_key(&g.id);
            let pin_order = *pin_map.get(&g.id).unwrap_or(&999999);
            groups.push(NewsGroup {
                id: g.id,
                kind: "custom".into(),
                name: g.name,
                media_ids: g.media_ids.into_iter().filter(|m| !is_blocked_source(m, "")).collect(),
                keywords: g.keywords,
                pinned,
                pin_order,
                is_overridden: None,
                created_at: Some(g.created_at),
                updated_at: Some(g.updated_at),
            });
        }

        Ok((groups, stale))
    }

    pub async fn resolve_group(&self, group_id: &str) -> Result<Option<NewsGroup>, String> {
        let (groups, _) = self.get_unified_groups(false).await?;
        Ok(groups.into_iter().find(|g| g.id == group_id))
    }

    pub async fn get_feed(
        &self,
        limit: usize,
        cursor_id: Option<&str>,
        media_ids: Option<&[String]>,
        keywords: Option<&[String]>,
    ) -> Result<Vec<FeedItem>, String> {
        let clamped = limit.clamp(1, 100);
        let cleaned_media: Vec<String> = media_ids
            .unwrap_or(&[])
            .iter()
            .filter(|m| !is_blocked_source(m, ""))
            .cloned()
            .collect();
        let custom_ids: Vec<String> = cleaned_media
            .iter()
            .filter(|m| m.starts_with("rss:"))
            .cloned()
            .collect();
        let upstream_ids: Vec<String> = cleaned_media
            .iter()
            .filter(|m| !m.starts_with("rss:"))
            .cloned()
            .collect();
        let has_explicit_media = media_ids.map(|m| !m.is_empty()).unwrap_or(false);
        let kw_lower: Vec<String> = keywords
            .unwrap_or(&[])
            .iter()
            .map(|k| k.trim().to_lowercase())
            .filter(|k| !k.is_empty())
            .collect();

        let mut custom_feed_items: Vec<FeedItem> = Vec::new();
        if !custom_ids.is_empty() && (cursor_id.is_none() || upstream_ids.is_empty()) {
            let force = cursor_id.is_none() && upstream_ids.is_empty();
            for cid in &custom_ids {
                if let Some(src) = self.db.get_custom_rss_source(cid) {
                    self.refresh_custom_rss_source(&src, force).await;
                }
            }
            let mut rows = self.db.list_custom_rss_items(&custom_ids, 150);
            if !kw_lower.is_empty() {
                rows.retain(|r| {
                    let hay = format!("{} {}", r.title, r.source_name).to_lowercase();
                    kw_lower.iter().any(|k| hay.contains(k))
                });
            }
            custom_feed_items = rows
                .into_iter()
                .map(|r| FeedItem {
                    id: r.id,
                    title: r.title,
                    source_id: r.source_id,
                    source: r.source_name,
                    img: r.img,
                    date: r.published_at,
                    url: r.link,
                })
                .collect();
        }

        if has_explicit_media && upstream_ids.is_empty() && !custom_ids.is_empty() {
            let start = if let Some(cid) = cursor_id {
                custom_feed_items
                    .iter()
                    .position(|x| x.id == cid)
                    .map(|p| p + 1)
                    .unwrap_or(custom_feed_items.len())
            } else {
                0
            };
            return Ok(custom_feed_items.into_iter().skip(start).take(clamped).collect());
        }

        let mut params: Vec<(&str, String)> = vec![("limit", clamped.to_string())];
        if let Some(c) = cursor_id {
            if !c.is_empty() && !c.starts_with("rss:") {
                params.push(("id", c.to_string()));
            }
        }
        if !upstream_ids.is_empty() {
            params.push(("media", upstream_ids.join(",")));
        }
        if let Some(k) = keywords {
            if !k.is_empty() {
                params.push(("keyword", k.join(",")));
            }
        }

        let val = self.request_json("/feed", &params).await?;
        let mut upstream_items: Vec<FeedItem> = val
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|it| FeedItem {
                        id: val_str(it.get("id")),
                        title: val_str(it.get("title")),
                        source_id: val_str(it.get("sourceId")),
                        source: val_str(it.get("source")),
                        img: val_str(it.get("img")),
                        date: val_str(it.get("date")),
                        url: val_str(it.get("url")),
                    })
                    .filter(|it| !is_blocked_source(&it.source_id, &it.source))
                    .collect()
            })
            .unwrap_or_default();

        if custom_feed_items.is_empty() || cursor_id.is_some() {
            return Ok(upstream_items);
        }

        upstream_items.extend(custom_feed_items.into_iter().take(clamped));
        upstream_items.sort_by(|a, b| b.date.cmp(&a.date));
        Ok(upstream_items)
    }

    /// Fast scoped keyword search strictly within the given media_ids.
    /// Scans the media-only stream in 50-item pages and filters locally, avoiding upstream
    /// media+keyword SQL OR semantics and slow full-table scans.
    pub async fn search_feed_in_media(
        &self,
        media_ids: &[String],
        search: &str,
        cursor_id: Option<&str>,
        target_matches: usize,
        max_scan_pages: usize,
    ) -> Result<(Vec<FeedItem>, Option<String>), String> {
        let terms: Vec<String> = search
            .trim()
            .to_lowercase()
            .split(|c: char| c.is_whitespace() || c == ',' || c == '，')
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        let matches_terms = |title: &str, source: &str| -> bool {
            if terms.is_empty() {
                return true;
            }
            let hay = format!("{} {}", title, source).to_lowercase();
            terms.iter().all(|t| hay.contains(t))
        };

        let target = target_matches.clamp(1, 50);
        let max_pages = max_scan_pages.clamp(1, 12);
        let cleaned_media: Vec<String> = media_ids
            .iter()
            .filter(|m| !is_blocked_source(m, ""))
            .cloned()
            .collect();
        let custom_ids: Vec<String> = cleaned_media
            .iter()
            .filter(|m| m.starts_with("rss:"))
            .cloned()
            .collect();
        let upstream_ids: Vec<String> = cleaned_media
            .iter()
            .filter(|m| !m.starts_with("rss:"))
            .cloned()
            .collect();

        let mut custom_matches: Vec<FeedItem> = Vec::new();
        if !custom_ids.is_empty() && (cursor_id.is_none() || upstream_ids.is_empty()) {
            let force = cursor_id.is_none() && upstream_ids.is_empty();
            for cid in &custom_ids {
                if let Some(src) = self.db.get_custom_rss_source(cid) {
                    self.refresh_custom_rss_source(&src, force).await;
                }
            }
            let rows = self.db.list_custom_rss_items(&custom_ids, 150);
            custom_matches = rows
                .into_iter()
                .filter(|r| matches_terms(&r.title, &r.source_name))
                .map(|r| FeedItem {
                    id: r.id,
                    title: r.title,
                    source_id: r.source_id,
                    source: r.source_name,
                    img: r.img,
                    date: r.published_at,
                    url: r.link,
                })
                .collect();
        }

        if upstream_ids.is_empty() {
            let start = if let Some(cid) = cursor_id {
                custom_matches
                    .iter()
                    .position(|x| x.id == cid)
                    .map(|p| p + 1)
                    .unwrap_or(custom_matches.len())
            } else {
                0
            };
            let page: Vec<FeedItem> = custom_matches.iter().skip(start).take(target).cloned().collect();
            let next_cur = if start + target < custom_matches.len() {
                page.last().map(|x| x.id.clone())
            } else {
                None
            };
            return Ok((page, next_cur));
        }

        let media_param = upstream_ids.join(",");
        let mut scan_cursor: Option<String> = cursor_id
            .filter(|c| !c.is_empty() && !c.starts_with("rss:"))
            .map(str::to_string);
        let mut exhausted = false;
        let mut matched: Vec<FeedItem> = Vec::new();
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

        for _ in 0..max_pages {
            let mut params: Vec<(&str, String)> = vec![
                ("limit", "50".to_string()),
                ("media", media_param.clone()),
            ];
            if let Some(ref c) = scan_cursor {
                params.push(("id", c.clone()));
            }
            let val = self.request_json("/feed", &params).await?;
            let list = val.as_array().cloned().unwrap_or_default();
            if list.is_empty() {
                exhausted = true;
                break;
            }
            let last_raw_id = list
                .last()
                .map(|it| val_str(it.get("id")))
                .unwrap_or_default();
            if last_raw_id.is_empty() || scan_cursor.as_deref() == Some(last_raw_id.as_str()) {
                exhausted = true;
                break;
            }
            scan_cursor = Some(last_raw_id);

            for it in list {
                let item = FeedItem {
                    id: val_str(it.get("id")),
                    title: val_str(it.get("title")),
                    source_id: val_str(it.get("sourceId")),
                    source: val_str(it.get("source")),
                    img: val_str(it.get("img")),
                    date: val_str(it.get("date")),
                    url: val_str(it.get("url")),
                };
                if item.id.is_empty() || seen.contains(&item.id) || is_blocked_source(&item.source_id, &item.source) {
                    continue;
                }
                if matches_terms(&item.title, &item.source) {
                    seen.insert(item.id.clone());
                    matched.push(item);
                }
            }

            if matched.len() >= target {
                break;
            }
        }

        if !custom_matches.is_empty() && cursor_id.is_none() {
            for c in custom_matches {
                if !seen.contains(&c.id) {
                    matched.push(c);
                }
            }
            matched.sort_by(|a, b| b.date.cmp(&a.date));
        }

        Ok((matched, if exhausted { None } else { scan_cursor }))
    }

    pub async fn get_detail(&self, article_id: &str) -> Result<ArticleDetail, String> {
        if article_id.starts_with("rss:") {
            if let Some(hit) = self.db.get_custom_rss_item(article_id) {
                return Ok(ArticleDetail {
                    id: hit.id,
                    title: hit.title,
                    source_id: hit.source_id,
                    source: hit.source_name,
                    date: hit.published_at,
                    url: hit.link,
                    content: hit.content_html,
                    img: if hit.img.is_empty() { None } else { Some(hit.img) },
                    is_offline: None,
                    offline_group_id: None,
                });
            }
            return Err("未找到该自定义 RSS 文章缓存".into());
        }

        let now = Instant::now();
        if let Ok(guard) = self.detail_cache.lock() {
            if let Some(entry) = guard.get(article_id) {
                if entry.expires_at > now {
                    return Ok(entry.data.clone());
                }
            }
        }

        let val = self
            .request_json("/detail", &[("id", article_id.to_string())])
            .await?;
        let id = {
            let s = val_str(val.get("id"));
            if s.is_empty() { article_id.to_string() } else { s }
        };
        let detail = ArticleDetail {
            id,
            title: val_str(val.get("title")),
            source_id: val_str(val.get("sourceId")),
            source: val_str(val.get("source")),
            date: val_str(val.get("date")),
            url: val_str(val.get("url")),
            content: val_str(val.get("content")),
            img: None,
            is_offline: None,
            offline_group_id: None,
        };

        if let Ok(mut guard) = self.detail_cache.lock() {
            if guard.len() > 300 {
                guard.clear();
            }
            guard.insert(
                article_id.to_string(),
                CacheEntry {
                    data: detail.clone(),
                    expires_at: Instant::now() + Duration::from_secs(10 * 60),
                },
            );
        }
        Ok(detail)
    }
}
