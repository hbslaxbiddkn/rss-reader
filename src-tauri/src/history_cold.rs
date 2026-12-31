use crate::db::{sha1_hex, AppDatabase, SaveHistorySnapshotInput};
use crate::downloader::{is_safe_public_http_url, normalize_http_url};
use crate::models::*;
use crate::yinrss::{build_http_client, YinRssClient};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use rand::Rng;
use regex::Regex;
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Cursor, Read, Write};
use std::net::UdpSocket;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Semaphore};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const IMAGE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_IMAGES_PER_ARTICLE: usize = 30;

fn guess_ext(ct: &str, url: &str) -> &'static str {
    let lower = ct.to_ascii_lowercase();
    if lower.contains("png") {
        return "png";
    }
    if lower.contains("webp") {
        return "webp";
    }
    if lower.contains("gif") {
        return "gif";
    }
    if lower.contains("svg") {
        return "svg";
    }
    let u = url.to_ascii_lowercase();
    if u.contains(".png") {
        "png"
    } else if u.contains(".webp") {
        "webp"
    } else if u.contains(".gif") {
        "gif"
    } else if u.contains(".svg") {
        "svg"
    } else {
        "jpg"
    }
}

fn sanitize_filename(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control() {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join("_")
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let cleaned = input.rsplit(',').next().unwrap_or(input);
    let mut out = Vec::with_capacity(cleaned.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u8;
    for b in cleaned.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

pub fn extract_plain_text_and_images_rust(raw_html: &str, base_url: Option<&str>) -> (String, Vec<String>, i64) {
    if raw_html.trim().is_empty() {
        return (String::new(), vec![], 0);
    }
    let img_re = Regex::new(r#"(?i)<img\b[^>]*?\b(?:src|data-src|data-original|data-actualsrc)\s*=\s*["']([^"']+)["']"#).unwrap();
    let mut urls = Vec::new();
    let mut seen = HashSet::new();
    for cap in img_re.captures_iter(raw_html) {
        if let Some(m) = cap.get(1) {
            if let Some(norm) = normalize_http_url(m.as_str(), base_url) {
                if seen.insert(norm.clone()) {
                    urls.push(norm);
                }
            }
        }
    }

    let mut no_script = raw_html.to_string();
    for pat in [
        r"(?is)<script\b[^>]*>.*?</script>",
        r"(?is)<style\b[^>]*>.*?</style>",
        r"(?is)<noscript\b[^>]*>.*?</noscript>",
        r"(?is)<iframe\b[^>]*>.*?</iframe>",
        r"(?is)<svg\b[^>]*>.*?</svg>",
    ] {
        let re = Regex::new(pat).unwrap();
        no_script = re.replace_all(&no_script, " ").into_owned();
    }
    let block_re = Regex::new(r"(?i)</?(p|div|br|h[1-6]|li|blockquote|pre|tr|section|article)\b[^>]*>").unwrap();
    let with_breaks = block_re.replace_all(&no_script, "\n");
    let tag_re = Regex::new(r"(?s)<[^>]+>").unwrap();
    let stripped = tag_re.replace_all(&with_breaks, "");
    let decoded = stripped
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    let paragraphs: Vec<String> = decoded
        .lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .collect();
    let content_text = paragraphs.join("\n\n");
    let char_count = content_text.chars().filter(|c| !c.is_whitespace()).count() as i64;
    (content_text, urls, char_count)
}

fn detect_lan_ipv4s() -> Vec<String> {
    let probes = ["192.168.1.1:80", "192.168.0.1:80", "10.0.0.1:80", "172.16.0.1:80", "8.8.8.8:80"];
    let mut ips = Vec::new();
    for target in probes {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(local) = sock.local_addr() {
                    let ip = local.ip();
                    if ip.is_ipv4() && !ip.is_loopback() {
                        let s = ip.to_string();
                        if !ips.contains(&s) {
                            ips.push(s);
                        }
                    }
                }
            }
        }
    }
    ips
}

struct LanInner {
    status: LanSyncStatus,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

#[derive(Clone)]
struct LanReceiverState {
    db: Arc<AppDatabase>,
    pin: String,
    inner: Arc<Mutex<LanInner>>,
}

pub struct HistoryColdService {
    db: Arc<AppDatabase>,
    client: Arc<YinRssClient>,
    http: Client,
    lan: Arc<Mutex<LanInner>>,
}

impl HistoryColdService {
    pub fn new(db: Arc<AppDatabase>, client: Arc<YinRssClient>) -> Self {
        Self {
            db,
            client,
            http: build_http_client(12),
            lan: Arc::new(Mutex::new(LanInner {
                status: LanSyncStatus {
                    running: false,
                    port: 0,
                    pin: String::new(),
                    addresses: vec![],
                    received_articles: 0,
                    received_images: 0,
                    last_client_platform: None,
                    last_sync_at: None,
                },
                shutdown_tx: None,
            })),
        }
    }

    #[allow(dead_code)]
    pub async fn download_cold_image(&self, img_url: &str) -> Option<ColdImageMeta> {
        if !is_safe_public_http_url(img_url) {
            return None;
        }
        let resp = self
            .http
            .get(img_url)
            .header("User-Agent", IMAGE_UA)
            .header("Accept", "image/*,*/*;q=0.8")
            .timeout(std::time::Duration::from_secs(8))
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
            .to_string();
        let bytes = resp.bytes().await.ok()?;
        if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
            return None;
        }
        let ext = guess_ext(&ct, img_url).to_string();
        let sha1 = sha1_hex(&bytes);
        self.db.save_cold_image_bytes(&sha1, &ext, &bytes);
        Some(ColdImageMeta {
            sha1,
            ext,
            original_url: img_url.to_string(),
            bytes: bytes.len() as i64,
        })
    }

    pub async fn download_article_cold_images(
        &self,
        urls: &[String],
        base_url: Option<&str>,
        existing: &[ColdImageMeta],
    ) -> Vec<ColdImageMeta> {
        let mut by_url: HashMap<String, ColdImageMeta> = HashMap::new();
        for img in existing {
            if !img.original_url.is_empty() && self.db.cold_image_path(&img.sha1, &img.ext).exists() {
                by_url.insert(img.original_url.clone(), img.clone());
            }
        }
        let mut unique_urls = Vec::new();
        let mut seen = HashSet::new();
        for raw in urls {
            if let Some(norm) = normalize_http_url(raw, base_url) {
                if is_safe_public_http_url(&norm) && seen.insert(norm.clone()) {
                    unique_urls.push(norm);
                    if unique_urls.len() >= MAX_IMAGES_PER_ARTICLE {
                        break;
                    }
                }
            }
        }

        let pending: Vec<String> = unique_urls
            .into_iter()
            .filter(|u| !by_url.contains_key(u))
            .collect();

        if !pending.is_empty() {
            let sem = Arc::new(Semaphore::new(4));
            let mut handles = Vec::new();
            for url in pending {
                let permit = sem.clone().acquire_owned().await.ok();
                let db = self.db.clone();
                let http = self.http.clone();
                handles.push(tokio::spawn(async move {
                    let _p = permit;
                    let resp = http
                        .get(&url)
                        .header("User-Agent", IMAGE_UA)
                        .header("Accept", "image/*,*/*;q=0.8")
                        .timeout(std::time::Duration::from_secs(8))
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
                        .to_string();
                    let bytes = resp.bytes().await.ok()?;
                    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
                        return None;
                    }
                    let ext = guess_ext(&ct, &url).to_string();
                    let sha1 = sha1_hex(&bytes);
                    db.save_cold_image_bytes(&sha1, &ext, &bytes);
                    Some(ColdImageMeta {
                        sha1,
                        ext,
                        original_url: url,
                        bytes: bytes.len() as i64,
                    })
                }));
            }
            for h in handles {
                if let Ok(Some(meta)) = h.await {
                    by_url.insert(meta.original_url.clone(), meta);
                }
            }
        }

        let mut dedup: HashMap<String, ColdImageMeta> = HashMap::new();
        for img in existing {
            if !img.sha1.is_empty() && self.db.cold_image_path(&img.sha1, &img.ext).exists() {
                dedup.insert(format!("{}:{}", img.sha1, img.original_url), img.clone());
            }
        }
        for img in by_url.into_values() {
            dedup.insert(format!("{}:{}", img.sha1, img.original_url), img);
        }
        dedup.into_values().collect()
    }

    pub fn save_snapshot_with_cold(
        self: &Arc<Self>,
        article_id: String,
        title: String,
        source_id: String,
        source: String,
        url: String,
        published_at: String,
        content_text_in: String,
        image_urls_in: Vec<String>,
        char_count_in: i64,
        raw_html: Option<String>,
        save_cold_images: bool,
        device: String,
    ) {
        let extracted = raw_html.as_deref().and_then(|h| {
            if content_text_in.is_empty() || image_urls_in.is_empty() {
                Some(extract_plain_text_and_images_rust(h, if url.is_empty() { None } else { Some(&url) }))
            } else {
                None
            }
        });
        let content_text = if !content_text_in.is_empty() {
            content_text_in
        } else {
            extracted.as_ref().map(|e| e.0.clone()).unwrap_or_default()
        };
        let image_urls = if !image_urls_in.is_empty() {
            image_urls_in
        } else {
            extracted.as_ref().map(|e| e.1.clone()).unwrap_or_default()
        };
        let char_count = if char_count_in > 0 {
            char_count_in
        } else {
            extracted
                .as_ref()
                .map(|e| e.2)
                .unwrap_or_else(|| content_text.chars().filter(|c| !c.is_whitespace()).count() as i64)
        };
        let want_images = save_cold_images && !image_urls.is_empty();
        let dev = if device.is_empty() { "desktop".to_string() } else { device };

        self.db.save_history_snapshot(SaveHistorySnapshotInput {
            article_id: article_id.clone(),
            title: title.clone(),
            source_id: source_id.clone(),
            source: source.clone(),
            url: url.clone(),
            published_at: published_at.clone(),
            content_text: content_text.clone(),
            image_urls: image_urls.clone(),
            char_count,
            cold_html: raw_html,
            cold_images: vec![],
            cold_pending_images: if !image_urls.is_empty() && !want_images { Some(true) } else { None },
            device: dev.clone(),
        });

        if want_images {
            let svc = self.clone();
            tokio::spawn(async move {
                let cur = svc.db.get_history_content(&article_id);
                let imgs = svc
                    .download_article_cold_images(
                        &image_urls,
                        if url.is_empty() { None } else { Some(&url) },
                        &cur.cold_images,
                    )
                    .await;
                svc.db.save_history_snapshot(SaveHistorySnapshotInput {
                    article_id,
                    title,
                    source_id,
                    source,
                    url,
                    published_at,
                    content_text,
                    image_urls: image_urls.clone(),
                    char_count,
                    cold_html: None,
                    cold_images: imgs.clone(),
                    cold_pending_images: Some(imgs.is_empty() && !image_urls.is_empty()),
                    device: dev,
                });
            });
        }
    }

    pub async fn backfill_week_images(&self, week_key: &str) -> (usize, usize, usize) {
        let records = self
            .db
            .export_history_sync_records(Some(week_key), None, None, true, true);
        let mut processed_articles = 0usize;
        let mut downloaded_images = 0usize;
        let mut failed_images = 0usize;

        for rec in records {
            let mut html = rec.cold_html.clone().unwrap_or_default();
            let mut image_urls = rec.image_urls.clone();
            let base_opt = if rec.url.is_empty() { None } else { Some(rec.url.as_str()) };

            if html.is_empty() {
                if let Ok(detail) = self.client.get_detail(&rec.article_id).await {
                    html = detail.content.clone();
                    let (ext_text, ext_urls, ext_chars) = extract_plain_text_and_images_rust(
                        &html,
                        if detail.url.is_empty() { base_opt } else { Some(&detail.url) },
                    );
                    for u in ext_urls {
                        if !image_urls.contains(&u) {
                            image_urls.push(u);
                        }
                    }
                    if !html.is_empty() {
                        self.db.save_history_snapshot(SaveHistorySnapshotInput {
                            article_id: rec.article_id.clone(),
                            title: if rec.title.is_empty() { detail.title } else { rec.title.clone() },
                            source_id: if rec.source_id.is_empty() { detail.source_id } else { rec.source_id.clone() },
                            source: if rec.source.is_empty() { detail.source } else { rec.source.clone() },
                            url: if rec.url.is_empty() { detail.url } else { rec.url.clone() },
                            published_at: if rec.published_at.is_empty() { detail.date } else { rec.published_at.clone() },
                            content_text: if rec.content_text.is_empty() { ext_text } else { rec.content_text.clone() },
                            image_urls: image_urls.clone(),
                            char_count: rec.char_count.max(ext_chars),
                            cold_html: Some(html.clone()),
                            cold_images: vec![],
                            cold_pending_images: None,
                            device: "desktop".into(),
                        });
                    }
                }
            }

            if !html.is_empty() && image_urls.is_empty() {
                let (_, ext_urls, _) = extract_plain_text_and_images_rust(&html, base_opt);
                image_urls = ext_urls;
            }

            let existing: Vec<ColdImageMeta> = rec
                .cold_images
                .clone()
                .unwrap_or_default()
                .into_iter()
                .filter(|img| self.db.cold_image_path(&img.sha1, &img.ext).exists())
                .collect();
            let existing_urls: HashSet<&str> = existing.iter().map(|i| i.original_url.as_str()).collect();
            let missing_cnt = image_urls
                .iter()
                .filter(|u| !existing_urls.contains(u.as_str()) && is_safe_public_http_url(u))
                .count();
            if !rec.cold_pending_images.unwrap_or(false) && missing_cnt == 0 {
                continue;
            }

            processed_articles += 1;
            let merged = self
                .download_article_cold_images(&image_urls, base_opt, &existing)
                .await;
            let newly_added = merged.len().saturating_sub(existing.len());
            downloaded_images += newly_added;
            if missing_cnt > newly_added {
                failed_images += missing_cnt - newly_added;
            }
            self.db.save_history_snapshot(SaveHistorySnapshotInput {
                article_id: rec.article_id.clone(),
                title: rec.title.clone(),
                source_id: rec.source_id.clone(),
                source: rec.source.clone(),
                url: rec.url.clone(),
                published_at: rec.published_at.clone(),
                content_text: rec.content_text.clone(),
                image_urls,
                char_count: rec.char_count,
                cold_html: None,
                cold_images: merged,
                cold_pending_images: Some(false),
                device: "desktop".into(),
            });
        }
        (processed_articles, downloaded_images, failed_images)
    }

    pub fn archive_cold_week(
        &self,
        week_key: &str,
        exclude_ids: &[String],
        clean_staging_after: bool,
    ) -> Result<Value, String> {
        let exclude_set: HashSet<&str> = exclude_ids.iter().map(|s| s.as_str()).collect();
        let records: Vec<HistorySyncRecord> = self
            .db
            .export_history_sync_records(Some(week_key), None, None, true, true)
            .into_iter()
            .filter(|r| !exclude_set.contains(r.article_id.as_str()))
            .collect();

        if records.is_empty() {
            return Err(format!("周次 {} 暂无可归档的浏览记录", week_key));
        }

        let filename = format!("rss-cold-{}.zip", week_key);
        let archive_path = self.db.cold_archives_dir.join(&filename);
        let file = File::create(&archive_path).map_err(|e| format!("create archive: {e}"))?;
        let mut zip = ZipWriter::new(BufWriter::new(file));

        let opts_deflate = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let opts_stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        let mut added_images: HashSet<String> = HashSet::new();
        let mut manifest_lines: Vec<String> = Vec::with_capacity(records.len());
        let mut index_items: Vec<Value> = Vec::with_capacity(records.len());
        let mut source_counts: HashMap<String, usize> = HashMap::new();
        let mut total_chars: i64 = 0;

        let script_re = Regex::new(r"(?is)<script\b[^>]*>.*?</script>").unwrap();
        let img_tag_re = Regex::new(r#"(?i)<img\b[^>]*>"#).unwrap();
        let src_attr_re = Regex::new(r#"(?i)\b(?:src|data-src|data-original)\s*=\s*["']([^"']+)["']"#).unwrap();

        for (i, rec) in records.iter().enumerate() {
            let seq = format!("{:03}", i + 1);
            let mut slug = sanitize_filename(&rec.title);
            if slug.chars().count() > 50 {
                slug = slug.chars().take(50).collect();
            }
            if slug.is_empty() {
                slug = rec.article_id.clone();
            }
            let rel_file = format!("articles/{}_{}.html", seq, slug);

            let mut url_to_rel: HashMap<String, String> = HashMap::new();
            let mut local_images: Vec<String> = Vec::new();
            if let Some(ref imgs) = rec.cold_images {
                for img in imgs {
                    let disk_path = self.db.cold_image_path(&img.sha1, &img.ext);
                    if !disk_path.exists() {
                        continue;
                    }
                    let zip_img = format!("images/{}.{}", img.sha1, img.ext);
                    if added_images.insert(zip_img.clone()) {
                        if let Ok(mut img_file) = File::open(&disk_path) {
                            if zip.start_file(&zip_img, opts_stored).is_ok() {
                                let _ = std::io::copy(&mut img_file, &mut zip);
                            }
                        }
                    }
                    if !img.original_url.is_empty() {
                        url_to_rel.insert(img.original_url.clone(), format!("../{}", zip_img));
                    }
                    local_images.push(zip_img);
                }
            }

            let base_opt = if rec.url.is_empty() { None } else { Some(rec.url.as_str()) };
            let body_html = if let Some(ref raw_html) = rec.cold_html {
                if !raw_html.is_empty() {
                    let no_script = script_re.replace_all(raw_html, "");
                    img_tag_re
                        .replace_all(&no_script, |caps: &regex::Captures| {
                            let tag = caps.get(0).map(|m| m.as_str()).unwrap_or("");
                            if let Some(sc) = src_attr_re.captures(tag) {
                                let raw_src = sc.get(1).map(|m| m.as_str()).unwrap_or("");
                                let norm = normalize_http_url(raw_src, base_opt);
                                let mapped = norm
                                    .as_deref()
                                    .and_then(|n| url_to_rel.get(n))
                                    .or_else(|| url_to_rel.get(raw_src));
                                if let Some(rel) = mapped {
                                    return format!(
                                        "<img src=\"{}\" referrerpolicy=\"no-referrer\" />",
                                        escape_html(rel)
                                    );
                                }
                            }
                            tag.to_string()
                        })
                        .to_string()
                } else {
                    plain_text_to_html(&rec.content_text, &rec.url)
                }
            } else {
                plain_text_to_html(&rec.content_text, &rec.url)
            };

            let read_display = rec.last_read_at.get(0..16).unwrap_or(&rec.last_read_at).replace('T', " ");
            let url_link = if rec.url.is_empty() {
                String::new()
            } else {
                format!(
                    " · <a href=\"{}\" target=\"_blank\" rel=\"noreferrer\">查看原文</a>",
                    escape_html(&rec.url)
                )
            };
            let article_page = format!(
                r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>{title} - {week}</title>
  <style>
    body{{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;max-width:760px;margin:0 auto;padding:28px 20px 64px;line-height:1.85;color:#18181b;background:#fff}}
    .back{{display:inline-block;margin-bottom:18px;color:#2563eb;text-decoration:none;font-size:14px}}
    h1{{font-size:24px;line-height:1.35;margin:0 0 12px}}
    .meta{{font-size:13px;color:#71717a;padding-bottom:16px;border-bottom:1px solid #e4e4e7;margin-bottom:22px}}
    .meta a{{color:#2563eb;text-decoration:none}}
    article img{{max-width:100%;height:auto;border-radius:8px;display:block;margin:16px auto}}
    article pre{{background:#f4f4f5;padding:12px;border-radius:8px;overflow:auto}}
    article blockquote{{border-left:3px solid #d4d4d8;margin:14px 0;padding:4px 14px;color:#52525b}}
  </style>
</head>
<body>
  <a class="back" href="../index.html">← 返回 {week} 归档目录</a>
  <h1>{title}</h1>
  <div class="meta">{source} · 阅读于 {read_display}{url_link}</div>
  <article>{body_html}</article>
</body>
</html>"#,
                title = escape_html(&rec.title),
                week = escape_html(week_key),
                source = escape_html(if rec.source.is_empty() { "未知来源" } else { &rec.source }),
                read_display = escape_html(&read_display),
                url_link = url_link,
                body_html = body_html
            );

            zip.start_file(&rel_file, opts_deflate)
                .map_err(|e| format!("zip article: {e}"))?;
            zip.write_all(article_page.as_bytes())
                .map_err(|e| format!("write article: {e}"))?;

            manifest_lines.push(
                json!({
                    "articleId": rec.article_id,
                    "title": rec.title,
                    "sourceId": rec.source_id,
                    "source": rec.source,
                    "url": rec.url,
                    "publishedAt": rec.published_at,
                    "firstReadAt": rec.first_read_at,
                    "lastReadAt": rec.last_read_at,
                    "readCount": rec.read_count,
                    "charCount": rec.char_count,
                    "devices": rec.devices,
                    "localHtml": rel_file,
                    "localImages": local_images,
                    "contentText": rec.content_text
                })
                .to_string(),
            );

            let src_name = if rec.source.is_empty() { "未知来源" } else { &rec.source };
            *source_counts.entry(src_name.to_string()).or_insert(0) += 1;
            total_chars += rec.char_count;
            index_items.push(json!({
                "articleId": rec.article_id,
                "title": rec.title,
                "source": src_name,
                "date": read_display,
                "url": rec.url,
                "charCount": rec.char_count,
                "devices": rec.devices,
                "file": rel_file,
                "imageCount": local_images.len()
            }));
        }

        let mut top_sources: Vec<(String, usize)> = source_counts.into_iter().collect();
        top_sources.sort_by(|a, b| b.1.cmp(&a.1));

        let mut summary_lines = vec![
            format!("# RSS 浏览历史周度冷归档 — {}", week_key),
            String::new(),
            format!("- 归档时间：{}", Utc::now().to_rfc3339()),
            format!("- 文章总数：{} 篇", index_items.len()),
            format!("- 总字数：{} 字", total_chars),
            format!("- 离线图片：{} 张", added_images.len()),
            String::new(),
            "## 来源分布".to_string(),
            String::new(),
        ];
        for (name, cnt) in top_sources.iter().take(20) {
            summary_lines.push(format!("- **{}**：{} 篇", name, cnt));
        }
        summary_lines.push(String::new());
        summary_lines.push("## 文章清单".to_string());
        summary_lines.push(String::new());
        for (idx, it) in index_items.iter().enumerate() {
            let t = it["title"].as_str().unwrap_or("");
            let f = it["file"].as_str().unwrap_or("");
            let s = it["source"].as_str().unwrap_or("");
            let d = it["date"].as_str().unwrap_or("");
            let u = it["url"].as_str().unwrap_or("");
            let orig = if u.is_empty() {
                String::new()
            } else {
                format!(" · [原文]({})", u)
            };
            summary_lines.push(format!("{}. [{}](./{}) — {} ({}){}", idx + 1, t, f, s, d, orig));
        }
        summary_lines.push(String::new());

        zip.start_file("SUMMARY.md", opts_deflate)
            .map_err(|e| format!("zip summary: {e}"))?;
        zip.write_all(summary_lines.join("\n").as_bytes())
            .map_err(|e| format!("write summary: {e}"))?;

        zip.start_file("manifest.jsonl", opts_deflate)
            .map_err(|e| format!("zip manifest: {e}"))?;
        let manifest_body = format!("{}\n", manifest_lines.join("\n"));
        zip.write_all(manifest_body.as_bytes())
            .map_err(|e| format!("write manifest: {e}"))?;

        let index_html = build_archive_index_html(week_key, &index_items, &top_sources, added_images.len(), total_chars);
        zip.start_file("index.html", opts_deflate)
            .map_err(|e| format!("zip index: {e}"))?;
        zip.write_all(index_html.as_bytes())
            .map_err(|e| format!("write index: {e}"))?;

        zip.finish().map_err(|e| format!("finish zip: {e}"))?;

        let archive_bytes = fs::metadata(&archive_path).map(|m| m.len() as i64).unwrap_or(0);
        let archive_path_str = archive_path.to_string_lossy().to_string();
        self.db.save_cold_archive_record(
            week_key,
            index_items.len() as i64,
            added_images.len() as i64,
            archive_bytes,
            &filename,
            &archive_path_str,
        );

        let cleaned = if clean_staging_after {
            let (freed_bytes, cleared_articles) = self.db.clean_week_cold_staging(week_key);
            Some(json!({ "freedBytes": freed_bytes, "clearedArticles": cleared_articles }))
        } else {
            None
        };

        Ok(json!({
            "ok": true,
            "filename": filename,
            "archivePath": archive_path_str,
            "articleCount": index_items.len(),
            "imageCount": added_images.len(),
            "archiveBytes": archive_bytes,
            "cleaned": cleaned
        }))
    }

    pub fn export_cold_bundle(&self, week_key: Option<&str>) -> Result<(String, Vec<u8>), String> {
        let records = self
            .db
            .export_history_sync_records(week_key, None, None, true, true);
        let mut cursor = Cursor::new(Vec::<u8>::new());
        {
            let mut zip = ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            let mut added_images = HashSet::new();
            let mut lines = Vec::with_capacity(records.len());

            for rec in &records {
                let mut meta_rec = rec.clone();
                meta_rec.cold_html = None;
                if let Ok(line) = serde_json::to_string(&meta_rec) {
                    lines.push(line);
                }
                if let Some(ref html) = rec.cold_html {
                    let entry = format!("articles/{}.html", sha1_hex(rec.article_id.as_bytes()));
                    if zip.start_file(&entry, opts).is_ok() {
                        let _ = zip.write_all(html.as_bytes());
                    }
                }
                if let Some(ref imgs) = rec.cold_images {
                    for img in imgs {
                        let disk = self.db.cold_image_path(&img.sha1, &img.ext);
                        let key = format!("images/{}.{}", img.sha1, img.ext);
                        if disk.exists() && added_images.insert(key.clone()) {
                            if let Ok(mut f) = File::open(&disk) {
                                if zip.start_file(&key, opts).is_ok() {
                                    let _ = std::io::copy(&mut f, &mut zip);
                                }
                            }
                        }
                    }
                }
            }
            zip.start_file("records.jsonl", opts)
                .map_err(|e| format!("bundle records: {e}"))?;
            let joined = if lines.is_empty() {
                String::new()
            } else {
                format!("{}\n", lines.join("\n"))
            };
            zip.write_all(joined.as_bytes())
                .map_err(|e| format!("write bundle records: {e}"))?;
            zip.finish().map_err(|e| format!("finish bundle: {e}"))?;
        }
        let stamp = week_key
            .map(str::to_string)
            .unwrap_or_else(|| Utc::now().format("%Y-%m-%d").to_string());
        Ok((format!("rss-cold-bundle-{}.rsbak", stamp), cursor.into_inner()))
    }

    pub fn import_cold_bundle(&self, bytes: &[u8], replace: bool) -> Result<(usize, usize, usize), String> {
        let mut archive = ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| format!("无效的冷归档包 (.rsbak): {e}"))?;
        let mut imported_images = 0usize;
        let mut html_by_hash: HashMap<String, String> = HashMap::new();
        let mut records_raw = String::new();

        for i in 0..archive.len() {
            let Ok(mut file) = archive.by_index(i) else {
                continue;
            };
            let name = file.name().to_string();
            if name == "records.jsonl" {
                let _ = file.read_to_string(&mut records_raw);
            } else if name.starts_with("articles/") && name.ends_with(".html") {
                if let Some(stem) = Path::new(&name).file_stem().and_then(|s| s.to_str()) {
                    let mut s = String::new();
                    if file.read_to_string(&mut s).is_ok() {
                        html_by_hash.insert(stem.to_string(), s);
                    }
                }
            } else if name.starts_with("images/") {
                if let (Some(stem), Some(ext)) = (
                    Path::new(&name).file_stem().and_then(|s| s.to_str()),
                    Path::new(&name).extension().and_then(|s| s.to_str()),
                ) {
                    let mut buf = Vec::new();
                    if file.read_to_end(&mut buf).is_ok() && !buf.is_empty() && buf.len() <= MAX_IMAGE_BYTES {
                        self.db.save_cold_image_bytes(stem, ext, &buf);
                        imported_images += 1;
                    }
                }
            }
        }

        let mut records: Vec<HistorySyncRecord> = Vec::new();
        for line in records_raw.lines() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            if let Ok(mut rec) = serde_json::from_str::<HistorySyncRecord>(t) {
                if !rec.article_id.is_empty() {
                    let hash = sha1_hex(rec.article_id.as_bytes());
                    if let Some(html) = html_by_hash.get(&hash) {
                        rec.cold_html = Some(html.clone());
                    }
                    records.push(rec);
                }
            }
        }
        let (merged_count, content_count) = self.db.merge_history_sync_records(&records, replace);
        Ok((merged_count, content_count, imported_images))
    }

    // ---------- Temporary LAN Sync Receiver ----------
    pub fn get_lan_sync_status(&self) -> LanSyncStatus {
        self.lan.lock().map(|g| g.status.clone()).unwrap_or(LanSyncStatus {
            running: false,
            port: 0,
            pin: String::new(),
            addresses: vec![],
            received_articles: 0,
            received_images: 0,
            last_client_platform: None,
            last_sync_at: None,
        })
    }

    pub async fn start_lan_sync(&self, preferred_port: u16) -> Result<LanSyncStatus, String> {
        {
            let guard = self.lan.lock().map_err(|e| e.to_string())?;
            if guard.status.running {
                return Ok(guard.status.clone());
            }
        }
        let listener = match TcpListener::bind(("0.0.0.0", preferred_port)).await {
            Ok(l) => l,
            Err(_) => TcpListener::bind(("0.0.0.0", 0))
                .await
                .map_err(|e| format!("无法监听局域网端口: {e}"))?,
        };
        let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(preferred_port);
        let pin = format!("{:06}", rand::thread_rng().gen_range(100000..1000000));
        let mut addresses: Vec<String> = detect_lan_ipv4s()
            .into_iter()
            .map(|ip| format!("http://{}:{}", ip, actual_port))
            .collect();
        if addresses.is_empty() {
            addresses.push(format!("http://127.0.0.1:{}", actual_port));
        }

        let (tx, rx) = oneshot::channel::<()>();
        let status = LanSyncStatus {
            running: true,
            port: actual_port,
            pin: pin.clone(),
            addresses,
            received_articles: 0,
            received_images: 0,
            last_client_platform: None,
            last_sync_at: None,
        };
        {
            let mut guard = self.lan.lock().map_err(|e| e.to_string())?;
            guard.status = status.clone();
            guard.shutdown_tx = Some(tx);
        }

        let rstate = LanReceiverState {
            db: self.db.clone(),
            pin,
            inner: self.lan.clone(),
        };
        let router = Router::new()
            .route("/sync/ping", get(lan_ping).options(lan_options))
            .route("/sync/diff", post(lan_diff).options(lan_options))
            .route("/sync/push-records", post(lan_push_records).options(lan_options))
            .route(
                "/sync/push-image/{sha1}",
                put(lan_push_image).post(lan_push_image).options(lan_options),
            )
            .route("/sync/complete", post(lan_complete).options(lan_options))
            .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
            .with_state(rstate);

        tokio::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async move {
                    let _ = rx.await;
                })
                .await;
        });

        Ok(status)
    }

    pub fn stop_lan_sync(&self) -> LanSyncStatus {
        let mut guard = match self.lan.lock() {
            Ok(g) => g,
            Err(_) => return self.get_lan_sync_status(),
        };
        if let Some(tx) = guard.shutdown_tx.take() {
            let _ = tx.send(());
        }
        guard.status.running = false;
        guard.status.port = 0;
        guard.status.pin.clear();
        guard.status.addresses.clear();
        guard.status.clone()
    }
}

fn cors_json(status: StatusCode, val: Value) -> Response {
    (
        status,
        [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST, PUT, OPTIONS"),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, "Content-Type, X-Sync-Pin"),
        ],
        Json(val),
    )
        .into_response()
}

fn check_pin(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get("x-sync-pin")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == expected)
        .unwrap_or(false)
}

async fn lan_options() -> Response {
    (
        StatusCode::NO_CONTENT,
        [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST, PUT, OPTIONS"),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, "Content-Type, X-Sync-Pin"),
        ],
        "",
    )
        .into_response()
}

async fn lan_ping(State(st): State<LanReceiverState>, headers: HeaderMap) -> Response {
    if !check_pin(&headers, &st.pin) {
        return cors_json(StatusCode::UNAUTHORIZED, json!({ "ok": false, "error": "配对码错误或同步已关闭" }));
    }
    cors_json(StatusCode::OK, json!({ "ok": true, "app": "rss-reader", "role": "pc-receiver" }))
}

async fn lan_diff(
    State(st): State<LanReceiverState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !check_pin(&headers, &st.pin) {
        return cors_json(StatusCode::UNAUTHORIZED, json!({ "ok": false, "error": "配对码错误或同步已关闭" }));
    }
    let (pc_map, pc_imgs) = st.db.get_existing_history_diff_index();
    let mut need_article_ids: Vec<String> = Vec::new();
    let mut client_map: HashMap<String, (String, bool)> = HashMap::new();

    if let Some(arr) = body.get("articles").and_then(|v| v.as_array()) {
        for item in arr {
            let id = item.get("articleId").and_then(|v| v.as_str()).unwrap_or("");
            if id.is_empty() {
                continue;
            }
            let last_read = item.get("lastReadAt").and_then(|v| v.as_str()).unwrap_or("");
            let has_content = item.get("hasContent").and_then(|v| v.as_bool()).unwrap_or(false);
            let has_cold_html = item.get("hasColdHtml").and_then(|v| v.as_bool()).unwrap_or(false);
            client_map.insert(id.to_string(), (last_read.to_string(), has_content));

            let need = match pc_map.get(id) {
                None => true,
                Some((pc_hc, pc_hch, pc_last)) => {
                    (has_cold_html && !*pc_hch)
                        || (has_content && !*pc_hc)
                        || (!last_read.is_empty() && last_read > pc_last.as_str())
                }
            };
            if need {
                need_article_ids.push(id.to_string());
            }
        }
    }

    let need_image_hashes: Vec<String> = body
        .get("imageHashes")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .filter(|h| !h.is_empty() && !pc_imgs.contains(*h))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let all_pc = st.db.export_history_sync_records(None, None, None, true, false);
    let pc_records: Vec<HistorySyncRecord> = all_pc
        .into_iter()
        .filter(|r| match client_map.get(&r.article_id) {
            None => true,
            Some((c_last, c_hc)) => {
                (!r.content_text.is_empty() && !*c_hc)
                    || (!r.last_read_at.is_empty() && r.last_read_at.as_str() > c_last.as_str())
            }
        })
        .collect();

    cors_json(
        StatusCode::OK,
        json!({
            "ok": true,
            "needArticleIds": need_article_ids,
            "needImageHashes": need_image_hashes,
            "pcRecords": pc_records
        }),
    )
}

async fn lan_push_records(
    State(st): State<LanReceiverState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !check_pin(&headers, &st.pin) {
        return cors_json(StatusCode::UNAUTHORIZED, json!({ "ok": false, "error": "配对码错误或同步已关闭" }));
    }
    let records: Vec<HistorySyncRecord> = body
        .get("records")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let (merged_count, content_count) = st.db.merge_history_sync_records(&records, false);
    if let Ok(mut g) = st.inner.lock() {
        g.status.received_articles += merged_count;
        if let Some(p) = body.get("platform").and_then(|v| v.as_str()) {
            g.status.last_client_platform = Some(p.to_string());
        }
        g.status.last_sync_at = Some(Utc::now().to_rfc3339());
    }
    cors_json(
        StatusCode::OK,
        json!({ "ok": true, "mergedCount": merged_count, "contentCount": content_count }),
    )
}

async fn lan_push_image(
    State(st): State<LanReceiverState>,
    headers: HeaderMap,
    AxumPath(sha1_raw): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
    _method: Method,
    body: Bytes,
) -> Response {
    if !check_pin(&headers, &st.pin) {
        return cors_json(StatusCode::UNAUTHORIZED, json!({ "ok": false, "error": "配对码错误或同步已关闭" }));
    }
    let sha1: String = sha1_raw.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if sha1.is_empty() {
        return cors_json(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "无效的 sha1" }));
    }
    let mut ext = q.get("ext").cloned().unwrap_or_else(|| "jpg".into());
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let raw_bytes: Vec<u8> = if ct.contains("application/json") {
        let Ok(v) = serde_json::from_slice::<Value>(&body) else {
            return cors_json(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "JSON 格式错误" }));
        };
        if let Some(e) = v.get("ext").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
            ext = e.to_string();
        }
        let Some(b64) = v.get("base64").and_then(|x| x.as_str()) else {
            return cors_json(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "缺少 base64" }));
        };
        match decode_base64(b64) {
            Some(b) => b,
            None => return cors_json(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "base64 解码失败" })),
        }
    } else {
        body.to_vec()
    };

    if raw_bytes.is_empty() || raw_bytes.len() > MAX_IMAGE_BYTES {
        return cors_json(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "图片数据为空或超限" }));
    }
    st.db.save_cold_image_bytes(&sha1, &ext, &raw_bytes);
    if let Ok(mut g) = st.inner.lock() {
        g.status.received_images += 1;
    }
    cors_json(StatusCode::OK, json!({ "ok": true, "bytes": raw_bytes.len() }))
}

async fn lan_complete(
    State(st): State<LanReceiverState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !check_pin(&headers, &st.pin) {
        return cors_json(StatusCode::UNAUTHORIZED, json!({ "ok": false, "error": "配对码错误或同步已关闭" }));
    }
    let status = if let Ok(mut g) = st.inner.lock() {
        if let Some(p) = body.get("platform").and_then(|v| v.as_str()) {
            g.status.last_client_platform = Some(p.to_string());
        }
        g.status.last_sync_at = Some(Utc::now().to_rfc3339());
        g.status.clone()
    } else {
        return cors_json(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": "锁异常" }));
    };
    cors_json(StatusCode::OK, json!({ "ok": true, "status": status }))
}

fn plain_text_to_html(text: &str, url: &str) -> String {
    if !text.trim().is_empty() {
        return text
            .split("\n\n")
            .filter(|p| !p.trim().is_empty())
            .map(|p| format!("<p>{}</p>", escape_html(p).replace('\n', "<br/>")))
            .collect::<Vec<_>>()
            .join("\n");
    }
    format!(
        "<p>（无本地全文快照）<a href=\"{}\" target=\"_blank\" rel=\"noreferrer\">查看原文</a></p>",
        escape_html(url)
    )
}

fn build_archive_index_html(
    week_key: &str,
    items: &[Value],
    top_sources: &[(String, usize)],
    image_count: usize,
    total_chars: i64,
) -> String {
    let safe_json = serde_json::to_string(items)
        .unwrap_or_else(|_| "[]".into())
        .replace('<', "\\u003c");
    let source_chips: String = top_sources
        .iter()
        .take(15)
        .map(|(src, cnt)| {
            format!(
                "<button class=\"chip\" data-src=\"{}\">{} ({})</button>",
                escape_html(src),
                escape_html(src),
                cnt
            )
        })
        .collect();

    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>RSS 浏览历史冷归档 · {week}</title>
  <style>
    *{{box-sizing:border-box}}
    body{{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;max-width:920px;margin:0 auto;padding:24px 18px 60px;color:#18181b;background:#fafafa}}
    h1{{font-size:22px;margin:0 0 6px}}
    .sub{{font-size:13px;color:#71717a;margin-bottom:18px}}
    .stats{{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:18px}}
    .stat{{background:#fff;border:1px solid #e4e4e7;border-radius:10px;padding:12px 14px}}
    .stat b{{display:block;font-size:20px;margin-top:2px}}
    .stat span{{font-size:12px;color:#71717a}}
    .search{{width:100%;padding:10px 14px;border:1px solid #d4d4d8;border-radius:10px;font-size:15px;margin-bottom:12px;background:#fff}}
    .chips{{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:16px}}
    .chip{{border:1px solid #e4e4e7;background:#fff;color:#3f3f46;border-radius:999px;padding:4px 10px;font-size:12px;cursor:pointer}}
    .chip.active{{background:#18181b;color:#fff;border-color:#18181b}}
    .list{{background:#fff;border:1px solid #e4e4e7;border-radius:12px;overflow:hidden}}
    .row{{display:block;padding:14px 16px;border-bottom:1px solid #f4f4f5;text-decoration:none;color:inherit}}
    .row:last-child{{border-bottom:none}}
    .row:hover{{background:#f4f4f5}}
    .title{{font-size:16px;color:#18181b;line-height:1.45;margin-bottom:4px}}
    .meta{{font-size:12px;color:#71717a}}
  </style>
</head>
<body>
  <h1>RSS 浏览历史冷归档 · {week}</h1>
  <div class="sub">完全离线可读 · 所有图文均保存在本归档包内</div>
  <div class="stats">
    <div class="stat"><span>归档文章</span><b>{count} 篇</b></div>
    <div class="stat"><span>累计阅读字数</span><b>{chars}</b></div>
    <div class="stat"><span>离线去重图片</span><b>{imgs} 张</b></div>
    <div class="stat"><span>涉及媒体</span><b>{src_cnt} 个</b></div>
  </div>
  <input id="q" class="search" type="search" placeholder="搜索本归档标题或媒体…" />
  <div class="chips" id="chips">
    <button class="chip active" data-src="">全部 ({count})</button>
    {source_chips}
  </div>
  <div class="list" id="list"></div>
  <script>
    const ITEMS = {safe_json};
    let activeSrc = '';
    const qEl = document.getElementById('q');
    const listEl = document.getElementById('list');
    function esc(s){{return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}}
    function render(){{
      const q = (qEl.value||'').trim().toLowerCase();
      const filtered = ITEMS.filter(it => {{
        if (activeSrc && it.source !== activeSrc) return false;
        if (!q) return true;
        return (it.title+' '+it.source).toLowerCase().includes(q);
      }});
      listEl.innerHTML = filtered.map(it =>
        '<a class="row" href="./'+encodeURI(it.file)+'">' +
        '<div class="title">'+esc(it.title)+'</div>' +
        '<div class="meta">'+esc(it.source)+' · '+esc(it.date)+' · '+(it.charCount||0)+' 字'+(it.imageCount?' · '+it.imageCount+' 图':'')+'</div>' +
        '</a>'
      ).join('') || '<div class="row"><div class="meta">无匹配文章</div></div>';
    }}
    qEl.addEventListener('input', render);
    document.getElementById('chips').addEventListener('click', e => {{
      const btn = e.target.closest('button[data-src]');
      if (!btn) return;
      activeSrc = btn.getAttribute('data-src') || '';
      document.querySelectorAll('.chip').forEach(c => c.classList.toggle('active', c === btn));
      render();
    }});
    render();
  </script>
</body>
</html>"#,
        week = escape_html(week_key),
        count = items.len(),
        chars = total_chars,
        imgs = image_count,
        src_cnt = top_sources.len(),
        source_chips = source_chips,
        safe_json = safe_json
    )
}
