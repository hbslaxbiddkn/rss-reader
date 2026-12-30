use crate::db::{AppDatabase, SaveFavoriteInput, SaveOfflineInput};
use crate::models::*;
use crate::yinrss::{build_http_client, YinRssClient};
use chrono::Utc;
use rand::RngCore;
use regex::Regex;
use reqwest::Client;
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Semaphore;

const IMAGE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;

pub fn is_safe_public_http_url(raw: &str) -> bool {
    let Ok(u) = url::Url::parse(raw) else {
        return false;
    };
    if u.scheme() != "http" && u.scheme() != "https" {
        return false;
    }
    let Some(host_raw) = u.host_str() else {
        return false;
    };
    let host = host_raw.to_ascii_lowercase();
    if host == "localhost"
        || host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]"
        || host == "0.0.0.0"
        || host.starts_with("127.")
        || host.starts_with("10.")
        || host.starts_with("192.168.")
        || host.ends_with(".local")
    {
        return false;
    }
    if let Some(rest) = host.strip_prefix("172.") {
        if let Some(second) = rest.split('.').next().and_then(|s| s.parse::<u8>().ok()) {
            if (16..=31).contains(&second) {
                return false;
            }
        }
    }
    true
}

pub fn normalize_http_url(raw: &str, base: Option<&str>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("data:") || trimmed.starts_with("javascript:") {
        return None;
    }
    if trimmed.starts_with("//") {
        let u = url::Url::parse(&format!("https:{}", trimmed)).ok()?;
        return Some(u.to_string());
    }
    let parsed = if let Some(b) = base {
        if let Ok(base_url) = url::Url::parse(b) {
            base_url.join(trimmed).ok()
        } else {
            url::Url::parse(trimmed).ok()
        }
    } else {
        url::Url::parse(trimmed).ok()
    }?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    Some(parsed.to_string())
}

fn guess_image_ext(content_type: &str, img_url: &str) -> &'static str {
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("png") {
        return ".png";
    }
    if ct.contains("webp") {
        return ".webp";
    }
    if ct.contains("gif") {
        return ".gif";
    }
    if ct.contains("svg") {
        return ".svg";
    }
    if ct.contains("avif") {
        return ".avif";
    }
    if ct.contains("jpeg") || ct.contains("jpg") {
        return ".jpg";
    }
    if let Ok(u) = url::Url::parse(img_url) {
        let path_low = u.path().to_ascii_lowercase();
        for ext in [".png", ".webp", ".gif", ".svg", ".avif", ".jpg", ".jpeg"] {
            if path_low.ends_with(ext) {
                return if ext == ".jpeg" { ".jpg" } else { ext };
            }
        }
    }
    ".jpg"
}

fn find_existing_hashed_file(media_dir: &Path, hash: &str) -> Option<String> {
    for ext in [".jpg", ".png", ".webp", ".gif", ".svg", ".avif"] {
        let candidate = format!("{}{}", hash, ext);
        if media_dir.join(&candidate).exists() {
            return Some(candidate);
        }
    }
    None
}

fn sha1_hex(input: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

pub struct LocalizedArticle {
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

pub struct SaveFavoriteRequest {
    pub folder_id: Option<String>,
    pub folder_name: Option<String>,
    pub article_id: String,
    pub title: String,
    pub source_id: String,
    pub source: String,
    pub img: String,
    pub date: String,
    pub url: String,
    pub content_html: Option<String>,
    pub note: String,
    pub include_images: bool,
    pub background_images: bool,
}

pub struct DownloadManager {
    db: Arc<AppDatabase>,
    client: Arc<YinRssClient>,
    http: Client,
    jobs: Arc<Mutex<HashMap<String, DownloadJob>>>,
    cancel_flags: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl DownloadManager {
    pub fn new(db: Arc<AppDatabase>, client: Arc<YinRssClient>) -> Self {
        Self {
            db,
            client,
            http: build_http_client(14),
            jobs: Arc::new(Mutex::new(HashMap::new())),
            cancel_flags: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn list_jobs(&self) -> Vec<DownloadJob> {
        let Ok(guard) = self.jobs.lock() else { return vec![] };
        let mut items: Vec<DownloadJob> = guard.values().cloned().collect();
        items.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        items
    }

    pub fn get_job(&self, job_id: &str) -> Option<DownloadJob> {
        self.jobs.lock().ok()?.get(job_id).cloned()
    }

    pub fn cancel_job(&self, job_id: &str) -> bool {
        let flag = self.cancel_flags.lock().ok().and_then(|g| g.get(job_id).cloned());
        if let Some(f) = flag {
            f.store(true, Ordering::SeqCst);
            if let Ok(mut jobs) = self.jobs.lock() {
                if let Some(j) = jobs.get_mut(job_id) {
                    if j.status == "running" {
                        j.status = "cancelled".into();
                        j.finished_at = Some(now_iso());
                    }
                }
            }
            return true;
        }
        false
    }

    pub async fn download_image_to_disk(&self, img_url: &str) -> Option<OfflineAsset> {
        if !is_safe_public_http_url(img_url) {
            return None;
        }
        let hash = sha1_hex(img_url);
        if let Some(existing) = find_existing_hashed_file(&self.db.media_dir, &hash) {
            if let Ok(meta) = fs::metadata(self.db.media_dir.join(&existing)) {
                return Some(OfflineAsset {
                    original_url: img_url.to_string(),
                    filename: existing,
                    bytes: meta.len() as i64,
                });
            }
        }

        let resp = self
            .http
            .get(img_url)
            .header("User-Agent", IMAGE_UA)
            .header("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8")
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        if let Some(cl) = resp.content_length() {
            if cl as usize > MAX_IMAGE_BYTES {
                return None;
            }
        }
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !ct.is_empty() && !ct.starts_with("image/") && !ct.contains("octet-stream") {
            return None;
        }
        let bytes = resp.bytes().await.ok()?;
        if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
            return None;
        }
        let ext = guess_image_ext(&ct, img_url);
        let filename = format!("{}{}", hash, ext);
        let full_path = self.db.media_dir.join(&filename);
        fs::write(&full_path, &bytes).ok()?;
        Some(OfflineAsset {
            original_url: img_url.to_string(),
            filename,
            bytes: bytes.len() as i64,
        })
    }

    pub async fn fetch_and_localize_article(
        &self,
        item: &FeedItem,
        include_images: bool,
        fallback_html: Option<&str>,
    ) -> Result<LocalizedArticle, String> {
        // Reuse already-loaded HTML from the reader instead of re-fetching detail over network
        let has_loaded_html = fallback_html.map(|s| !s.trim().is_empty()).unwrap_or(false);
        let detail = if has_loaded_html {
            None
        } else {
            match self.client.get_detail(&item.id).await {
                Ok(d) => Some(d),
                Err(e) => return Err(e),
            }
        };

        let title = detail
            .as_ref()
            .map(|d| d.title.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.title)
            .to_string();
        let source_id = detail
            .as_ref()
            .map(|d| d.source_id.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.source_id)
            .to_string();
        let source = detail
            .as_ref()
            .map(|d| d.source.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.source)
            .to_string();
        let date = detail
            .as_ref()
            .map(|d| d.date.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.date)
            .to_string();
        let url = detail
            .as_ref()
            .map(|d| d.url.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.url)
            .to_string();
        let raw_html = detail
            .as_ref()
            .map(|d| d.content.as_str())
            .filter(|s| !s.is_empty())
            .or(fallback_html)
            .unwrap_or("")
            .to_string();

        let mut assets: Vec<OfflineAsset> = Vec::new();
        let mut url_to_file: HashMap<String, OfflineAsset> = HashMap::new();
        let mut local_cover: Option<String> = None;

        if include_images && !item.img.is_empty() {
            if item.img.starts_with("/offline-media/") {
                local_cover = Some(item.img.clone());
            } else if let Some(norm) = normalize_http_url(&item.img, Some(&url)) {
                if let Some(saved) = self.download_image_to_disk(&norm).await {
                    local_cover = Some(format!("/offline-media/{}", saved.filename));
                    url_to_file.insert(norm, saved.clone());
                    assets.push(saved);
                }
            }
        }

        // Extract <img ...> URLs from HTML and localize up to 40 unique images
        let img_tag_re = Regex::new(r#"(?is)<img\b[^>]*>"#).unwrap();
        let attr_re = Regex::new(r#"(?is)\b(src|data-src|data-original|data-actualsrc)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).unwrap();

        let mut unique_urls: Vec<String> = Vec::new();
        let mut seen_urls: HashSet<String> = HashSet::new();

        for m in img_tag_re.find_iter(&raw_html) {
            let tag = m.as_str();
            let mut found_raw: Option<String> = None;
            for cap in attr_re.captures_iter(tag) {
                let val = cap
                    .get(2)
                    .or_else(|| cap.get(3))
                    .or_else(|| cap.get(4))
                    .map(|g| g.as_str().trim())
                    .unwrap_or("");
                if !val.is_empty() {
                    found_raw = Some(val.to_string());
                    if cap.get(1).map(|g| g.as_str().eq_ignore_ascii_case("src")).unwrap_or(false) {
                        break;
                    }
                }
            }
            if let Some(raw_src) = found_raw {
                if raw_src.starts_with("/offline-media/") {
                    if let Some(fname) = Path::new(&raw_src).file_name().and_then(|s| s.to_str()).map(str::to_string) {
                        if let Ok(meta) = fs::metadata(self.db.media_dir.join(&fname)) {
                            assets.push(OfflineAsset {
                                original_url: raw_src,
                                filename: fname,
                                bytes: meta.len() as i64,
                            });
                        }
                    }
                } else if include_images {
                    if let Some(norm) = normalize_http_url(&raw_src, Some(&url)) {
                        if !url_to_file.contains_key(&norm) && seen_urls.insert(norm.clone()) && unique_urls.len() < 40 {
                            unique_urls.push(norm);
                        }
                    }
                }
            }
        }

        if include_images && !unique_urls.is_empty() {
            let sem = Arc::new(Semaphore::new(4));
            let mut handles = Vec::new();
            for u in unique_urls {
                let sem_c = sem.clone();
                let http_c = self.http.clone();
                let media_dir = self.db.media_dir.clone();
                handles.push(tokio::spawn(async move {
                    let _permit = sem_c.acquire().await.ok()?;
                    download_one_image(&http_c, &media_dir, &u).await.map(|a| (u, a))
                }));
            }
            for h in handles {
                if let Ok(Some((u, saved))) = h.await {
                    url_to_file.insert(u, saved.clone());
                    assets.push(saved);
                }
            }
        }

        let src_attr_re = Regex::new(r#"(?is)\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#).unwrap();
        let offline_html = img_tag_re
            .replace_all(&raw_html, |caps: &regex::Captures| {
                let tag = caps.get(0).unwrap().as_str();
                let mut raw_src: Option<String> = None;
                for cap in attr_re.captures_iter(tag) {
                    let val = cap
                        .get(2)
                        .or_else(|| cap.get(3))
                        .or_else(|| cap.get(4))
                        .map(|g| g.as_str().trim())
                        .unwrap_or("");
                    if !val.is_empty() {
                        raw_src = Some(val.to_string());
                        if cap.get(1).map(|g| g.as_str().eq_ignore_ascii_case("src")).unwrap_or(false) {
                            break;
                        }
                    }
                }
                let Some(rs) = raw_src else {
                    return tag.to_string();
                };
                if rs.starts_with("/offline-media/") {
                    return tag.to_string();
                }
                let replacement_url = normalize_http_url(&rs, Some(&url))
                    .and_then(|norm| url_to_file.get(&norm).map(|a| format!("/offline-media/{}", a.filename)))
                    .or_else(|| normalize_http_url(&rs, Some(&url)))
                    .unwrap_or(rs);

                if src_attr_re.is_match(tag) {
                    src_attr_re
                        .replace(tag, format!("src=\"{}\"", replacement_url).as_str())
                        .to_string()
                } else {
                    tag.replacen("<img", &format!("<img src=\"{}\"", replacement_url), 1)
                }
            })
            .to_string();

        let total_bytes = offline_html.len() as i64 + assets.iter().map(|a| a.bytes).sum::<i64>();
        Ok(LocalizedArticle {
            article_id: item.id.clone(),
            title,
            source_id,
            source,
            img: item.img.clone(),
            local_cover,
            date,
            url,
            raw_html,
            offline_html,
            assets,
            total_bytes,
        })
    }

    pub async fn save_favorite_with_auto_download(
        self: &Arc<Self>,
        req: SaveFavoriteRequest,
    ) -> Result<FavoriteArticle, String> {
        // Reuse existing offline cache or favorite full content if already localized
        if let Some(existing) = self.db.get_favorite_article_full(&req.article_id, None) {
            if let Some(ref html) = existing.summary.content_html {
                if !html.is_empty() && (!req.include_images || !existing.assets.is_empty() || !html.contains("<img")) {
                    return self.db.save_favorite_article(SaveFavoriteInput {
                        folder_id: req.folder_id,
                        folder_name: req.folder_name,
                        article_id: req.article_id,
                        title: if req.title.is_empty() { existing.summary.title } else { req.title },
                        source_id: if req.source_id.is_empty() { existing.summary.source_id } else { req.source_id },
                        source: if req.source.is_empty() { existing.summary.source } else { req.source },
                        img: if req.img.is_empty() { existing.summary.img } else { req.img },
                        local_cover: existing.summary.local_cover,
                        date: if req.date.is_empty() { existing.summary.date } else { req.date },
                        url: if req.url.is_empty() { existing.summary.url } else { req.url },
                        content_html: Some(html.clone()),
                        assets: existing.assets,
                        total_bytes: existing.summary.total_bytes,
                        note: req.note,
                    });
                }
            }
        }
        if let Some(off) = self.db.get_offline_article(&req.article_id, None) {
            if !off.offline_html.is_empty() {
                return self.db.save_favorite_article(SaveFavoriteInput {
                    folder_id: req.folder_id,
                    folder_name: req.folder_name,
                    article_id: req.article_id,
                    title: if req.title.is_empty() { off.summary.title } else { req.title },
                    source_id: if req.source_id.is_empty() { off.summary.source_id } else { req.source_id },
                    source: if req.source.is_empty() { off.summary.source } else { req.source },
                    img: if req.img.is_empty() { off.summary.img } else { req.img },
                    local_cover: off.summary.local_cover,
                    date: if req.date.is_empty() { off.summary.date } else { req.date },
                    url: if req.url.is_empty() { off.summary.url } else { req.url },
                    content_html: Some(off.offline_html),
                    assets: off.assets,
                    total_bytes: off.summary.total_bytes,
                    note: req.note,
                });
            }
        }

        let feed_item = FeedItem {
            id: req.article_id.clone(),
            title: req.title.clone(),
            source_id: req.source_id.clone(),
            source: req.source.clone(),
            img: req.img.clone(),
            date: req.date.clone(),
            url: req.url.clone(),
        };

        // Instant-save path: persist already-loaded HTML immediately and hydrate images in background
        if req.background_images {
            if let Some(ref loaded_html) = req.content_html {
                if !loaded_html.trim().is_empty() {
                    let html_bytes = loaded_html.len() as i64;
                    let saved = self.db.save_favorite_article(SaveFavoriteInput {
                        folder_id: req.folder_id,
                        folder_name: req.folder_name,
                        article_id: req.article_id.clone(),
                        title: req.title,
                        source_id: req.source_id,
                        source: req.source,
                        img: req.img.clone(),
                        local_cover: None,
                        date: req.date,
                        url: req.url,
                        content_html: Some(loaded_html.clone()),
                        assets: vec![],
                        total_bytes: html_bytes,
                        note: req.note,
                    })?;

                    let needs_img_work = req.include_images
                        && (!req.img.is_empty() || loaded_html.to_ascii_lowercase().contains("<img"));
                    if needs_img_work {
                        let dm = self.clone();
                        let bg_item = feed_item;
                        let bg_html = loaded_html.clone();
                        let bg_article_id = req.article_id;
                        tokio::spawn(async move {
                            if let Ok(loc) = dm
                                .fetch_and_localize_article(&bg_item, true, Some(bg_html.as_str()))
                                .await
                            {
                                dm.db.update_favorite_article_media(
                                    &bg_article_id,
                                    loc.local_cover.as_deref(),
                                    &loc.offline_html,
                                    &loc.assets,
                                    loc.total_bytes,
                                );
                            }
                        });
                    }
                    return Ok(saved);
                }
            }
        }

        match self
            .fetch_and_localize_article(&feed_item, req.include_images, req.content_html.as_deref())
            .await
        {
            Ok(loc) => self.db.save_favorite_article(SaveFavoriteInput {
                folder_id: req.folder_id,
                folder_name: req.folder_name,
                article_id: loc.article_id,
                title: loc.title,
                source_id: loc.source_id,
                source: loc.source,
                img: loc.img,
                local_cover: loc.local_cover,
                date: loc.date,
                url: loc.url,
                content_html: Some(loc.offline_html),
                assets: loc.assets,
                total_bytes: loc.total_bytes,
                note: req.note,
            }),
            Err(_) => self.db.save_favorite_article(SaveFavoriteInput {
                folder_id: req.folder_id,
                folder_name: req.folder_name,
                article_id: req.article_id,
                title: req.title,
                source_id: req.source_id,
                source: req.source,
                img: req.img,
                local_cover: None,
                date: req.date,
                url: req.url,
                content_html: req.content_html,
                assets: vec![],
                total_bytes: 0,
                note: req.note,
            }),
        }
    }

    pub async fn download_single_article(
        &self,
        group_id: &str,
        group_name: &str,
        item: &FeedItem,
        include_images: bool,
    ) -> Result<(usize, i64), String> {
        let loc = self.fetch_and_localize_article(item, include_images, None).await?;
        let asset_count = loc.assets.len();
        let total_bytes = loc.total_bytes;
        self.db.save_offline_article(SaveOfflineInput {
            group_id: group_id.to_string(),
            group_name: group_name.to_string(),
            article_id: loc.article_id,
            title: loc.title,
            source_id: loc.source_id,
            source: loc.source,
            img: loc.img,
            local_cover: loc.local_cover,
            date: loc.date,
            url: loc.url,
            raw_html: loc.raw_html,
            offline_html: loc.offline_html,
            assets: loc.assets,
            total_bytes: loc.total_bytes,
        });
        Ok((asset_count, total_bytes))
    }

    pub fn start_group_download(
        self: &Arc<Self>,
        group: NewsGroup,
        count: usize,
        include_images: bool,
        force_refresh: bool,
    ) -> DownloadJob {
        if let Ok(jobs) = self.jobs.lock() {
            for existing in jobs.values() {
                if existing.group_id == group.id && existing.status == "running" {
                    return existing.clone();
                }
            }
        }

        let requested_count = count.clamp(1, 200);
        let job_id = format!("job_{}", rand_hex(6));
        let job = DownloadJob {
            job_id: job_id.clone(),
            group_id: group.id.clone(),
            group_name: group.name.clone(),
            status: "running".into(),
            requested_count,
            total_articles: 0,
            processed_articles: 0,
            downloaded_articles: 0,
            skipped_articles: 0,
            failed_articles: 0,
            downloaded_images: 0,
            total_bytes: 0,
            current_title: "正在获取分组文章列表…".into(),
            error: None,
            started_at: now_iso(),
            finished_at: None,
        };

        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.insert(job_id.clone(), job.clone());
        }
        if let Ok(mut flags) = self.cancel_flags.lock() {
            flags.insert(job_id.clone(), cancel_flag.clone());
        }

        let mgr = Arc::clone(self);
        let jid = job_id.clone();
        tokio::spawn(async move {
            mgr.run_group_job(jid, group, requested_count, include_images, force_refresh, cancel_flag)
                .await;
        });

        job
    }

    async fn run_group_job(
        &self,
        job_id: String,
        group: NewsGroup,
        target_count: usize,
        include_images: bool,
        force_refresh: bool,
        cancel: Arc<AtomicBool>,
    ) {
        let mut seen = HashSet::new();
        let mut feed_items: Vec<FeedItem> = Vec::new();
        let mut cursor_id: Option<String> = None;

        for _ in 0..12 {
            if cancel.load(Ordering::SeqCst) || feed_items.len() >= target_count {
                break;
            }
            let page_limit = (target_count - feed_items.len() + 5).min(50);
            match self
                .client
                .get_feed(
                    page_limit,
                    cursor_id.as_deref(),
                    if group.media_ids.is_empty() { None } else { Some(&group.media_ids) },
                    if group.keywords.is_empty() { None } else { Some(&group.keywords) },
                )
                .await
            {
                Ok(batch) => {
                    if batch.is_empty() {
                        break;
                    }
                    let last_id = batch.last().map(|x| x.id.clone());
                    let mut added = 0;
                    for it in batch {
                        if !it.id.is_empty() && seen.insert(it.id.clone()) {
                            feed_items.push(it);
                            added += 1;
                            if feed_items.len() >= target_count {
                                break;
                            }
                        }
                    }
                    if added == 0 || last_id == cursor_id {
                        break;
                    }
                    cursor_id = last_id;
                }
                Err(e) => {
                    if let Ok(mut jobs) = self.jobs.lock() {
                        if let Some(j) = jobs.get_mut(&job_id) {
                            j.status = "failed".into();
                            j.error = Some(e);
                            j.finished_at = Some(now_iso());
                        }
                    }
                    if let Ok(mut flags) = self.cancel_flags.lock() {
                        flags.remove(&job_id);
                    }
                    return;
                }
            }
        }

        if let Ok(mut jobs) = self.jobs.lock() {
            if let Some(j) = jobs.get_mut(&job_id) {
                j.total_articles = feed_items.len();
                if feed_items.is_empty() {
                    j.status = "completed".into();
                    j.current_title = "该分组暂无可下载文章".into();
                    j.finished_at = Some(now_iso());
                    return;
                }
            }
        }

        let sem = Arc::new(Semaphore::new(4));
        let mut handles = Vec::new();
        for item in feed_items {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            let sem_c = sem.clone();
            let cancel_c = cancel.clone();
            let db = self.db.clone();
            let client = self.client.clone();
            let http = self.http.clone();
            let jobs_map = self.jobs.clone();
            let jid = job_id.clone();
            let gid = group.id.clone();
            let gname = group.name.clone();

            handles.push(tokio::spawn(async move {
                let Ok(_permit) = sem_c.acquire().await else { return };
                if cancel_c.load(Ordering::SeqCst) {
                    return;
                }
                if let Ok(mut jobs) = jobs_map.lock() {
                    if let Some(j) = jobs.get_mut(&jid) {
                        j.current_title = item.title.clone();
                    }
                }
                if !force_refresh && db.has_offline_article(&gid, &item.id) {
                    if let Ok(mut jobs) = jobs_map.lock() {
                        if let Some(j) = jobs.get_mut(&jid) {
                            j.skipped_articles += 1;
                            j.processed_articles += 1;
                        }
                    }
                    return;
                }
                let helper = DownloadManager {
                    db: db.clone(),
                    client,
                    http,
                    jobs: jobs_map.clone(),
                    cancel_flags: Arc::new(Mutex::new(HashMap::new())),
                };
                match helper.download_single_article(&gid, &gname, &item, include_images).await {
                    Ok((ac, tb)) => {
                        if let Ok(mut jobs) = jobs_map.lock() {
                            if let Some(j) = jobs.get_mut(&jid) {
                                j.downloaded_articles += 1;
                                j.downloaded_images += ac;
                                j.total_bytes += tb;
                                j.processed_articles += 1;
                            }
                        }
                    }
                    Err(_) => {
                        if let Ok(mut jobs) = jobs_map.lock() {
                            if let Some(j) = jobs.get_mut(&jid) {
                                j.failed_articles += 1;
                                j.processed_articles += 1;
                            }
                        }
                    }
                }
            }));
        }

        for h in handles {
            let _ = h.await;
        }

        if let Ok(mut jobs) = self.jobs.lock() {
            if let Some(j) = jobs.get_mut(&job_id) {
                if cancel.load(Ordering::SeqCst) {
                    j.status = "cancelled".into();
                } else {
                    j.status = "completed".into();
                    j.current_title = format!("完成：新增 {} 篇，跳过 {} 篇", j.downloaded_articles, j.skipped_articles);
                }
                j.finished_at = Some(now_iso());
            }
        }
        if let Ok(mut flags) = self.cancel_flags.lock() {
            flags.remove(&job_id);
        }
    }
}

async fn download_one_image(http: &Client, media_dir: &Path, img_url: &str) -> Option<OfflineAsset> {
    if !is_safe_public_http_url(img_url) {
        return None;
    }
    let hash = sha1_hex(img_url);
    if let Some(existing) = find_existing_hashed_file(media_dir, &hash) {
        if let Ok(meta) = fs::metadata(media_dir.join(&existing)) {
            return Some(OfflineAsset {
                original_url: img_url.to_string(),
                filename: existing,
                bytes: meta.len() as i64,
            });
        }
    }
    let resp = http
        .get(img_url)
        .header("User-Agent", IMAGE_UA)
        .header("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !ct.is_empty() && !ct.starts_with("image/") && !ct.contains("octet-stream") {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let ext = guess_image_ext(&ct, img_url);
    let filename = format!("{}{}", hash, ext);
    fs::write(media_dir.join(&filename), &bytes).ok()?;
    Some(OfflineAsset {
        original_url: img_url.to_string(),
        filename,
        bytes: bytes.len() as i64,
    })
}
