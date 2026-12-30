use crate::downloader::{is_safe_public_http_url, normalize_http_url};
use crate::models::CustomRssItemRow;
use chrono::{DateTime, Utc};
use regex::Regex;
use reqwest::Client;
use sha1::{Digest, Sha1};

const RSS_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 RSSReader/1.0";

pub struct ParsedRssItem {
    pub guid_key: String,
    pub title: String,
    pub link: String,
    pub img: String,
    pub published_at: String,
    pub content_html: String,
}

pub struct ParsedRssFeed {
    pub feed_title: String,
    pub site_url: String,
    pub logo: String,
    pub items: Vec<ParsedRssItem>,
}

pub fn build_rss_item_id(source_id: &str, guid_key: &str) -> String {
    let short_src = source_id.strip_prefix("rss:").unwrap_or(source_id);
    let mut hasher = Sha1::new();
    hasher.update(format!("{}::{}", source_id, guid_key).as_bytes());
    let hex_str = hex::encode(hasher.finalize());
    format!("rss:{}:{}", short_src, &hex_str[..12])
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn normalize_rss_date(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return now_iso();
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(t) {
        return dt.with_timezone(&Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(t) {
        return dt.with_timezone(&Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    }
    // Common loose formats like "2026-12-30 09:30:00"
    if let Ok(ndt) = chrono::NaiveDateTime::parse_from_str(t, "%Y-%m-%d %H:%M:%S") {
        return DateTime::<Utc>::from_naive_utc_and_offset(ndt, Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    }
    now_iso()
}

fn unescape_xml(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    // Strip CDATA wrapper if present
    let cdata_re = Regex::new(r"(?s)<!\[CDATA\[(.*?)\]\]>").unwrap();
    if cdata_re.is_match(&s) {
        s = cdata_re.replace_all(&s, "$1").to_string();
    } else {
        s = s
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&#39;", "'")
            .replace("&#x27;", "'")
            .replace("&amp;", "&");
    }
    s.trim().to_string()
}

fn extract_tag_text(xml: &str, tag: &str) -> Option<String> {
    let pat = format!(r"(?is)<{0}(?:\s[^>]*)?>(.*?)</{0}>", regex::escape(tag));
    let re = Regex::new(&pat).ok()?;
    re.captures(xml)
        .and_then(|c| c.get(1))
        .map(|m| unescape_xml(m.as_str()))
        .filter(|s| !s.is_empty())
}

fn extract_first_img(html: &str, base: &str) -> String {
    if html.is_empty() {
        return String::new();
    }
    let re = Regex::new(r#"(?is)<img\b[^>]*?\b(?:src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap();
    if let Some(cap) = re.captures(html) {
        if let Some(raw) = cap.get(1).or_else(|| cap.get(2)).map(|m| m.as_str().trim()) {
            if let Some(norm) = normalize_http_url(raw, Some(base)) {
                return norm;
            }
        }
    }
    String::new()
}

fn extract_media_attr_url(xml: &str, base: &str) -> String {
    let enc_re = Regex::new(r#"(?is)<enclosure\b([^>]*)>"#).unwrap();
    let url_re = Regex::new(r#"(?is)\burl\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap();
    let type_re = Regex::new(r#"(?is)\btype\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap();
    for cap in enc_re.captures_iter(xml) {
        let attrs = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let tp = type_re
            .captures(attrs)
            .and_then(|c| c.get(1).or_else(|| c.get(2)))
            .map(|m| m.as_str().to_ascii_lowercase())
            .unwrap_or_default();
        if tp.is_empty() || tp.starts_with("image/") {
            if let Some(u) = url_re
                .captures(attrs)
                .and_then(|c| c.get(1).or_else(|| c.get(2)))
                .map(|m| m.as_str())
            {
                if let Some(norm) = normalize_http_url(u, Some(base)) {
                    return norm;
                }
            }
        }
    }
    let media_re = Regex::new(r#"(?is)<media:(?:thumbnail|content)\b[^>]*?\burl\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap();
    if let Some(cap) = media_re.captures(xml) {
        if let Some(u) = cap.get(1).or_else(|| cap.get(2)).map(|m| m.as_str()) {
            if let Some(norm) = normalize_http_url(u, Some(base)) {
                return norm;
            }
        }
    }
    String::new()
}

fn extract_atom_link(xml: &str, base: &str) -> String {
    let link_re = Regex::new(r#"(?is)<link\b([^>]*)/?>"#).unwrap();
    let href_re = Regex::new(r#"(?is)\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap();
    let rel_re = Regex::new(r#"(?is)\brel\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap();
    let mut fallback: Option<String> = None;
    for cap in link_re.captures_iter(xml) {
        let attrs = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let Some(href) = href_re
            .captures(attrs)
            .and_then(|c| c.get(1).or_else(|| c.get(2)))
            .map(|m| unescape_xml(m.as_str()))
        else {
            continue;
        };
        let rel = rel_re
            .captures(attrs)
            .and_then(|c| c.get(1).or_else(|| c.get(2)))
            .map(|m| m.as_str().to_ascii_lowercase())
            .unwrap_or_default();
        if rel == "alternate" {
            if let Some(norm) = normalize_http_url(&href, Some(base)) {
                return norm;
            }
        } else if rel != "self" && fallback.is_none() {
            fallback = normalize_http_url(&href, Some(base));
        }
    }
    fallback.unwrap_or_default()
}

fn derive_favicon(site_url: &str, feed_url: &str) -> String {
    url::Url::parse(if site_url.is_empty() { feed_url } else { site_url })
        .ok()
        .map(|u| format!("{}://{}/favicon.ico", u.scheme(), u.host_str().unwrap_or("")))
        .unwrap_or_default()
}

pub fn parse_rss_or_atom_xml(xml: &str, feed_url: &str) -> Result<ParsedRssFeed, String> {
    let trimmed = xml.trim();
    if trimmed.is_empty() {
        return Err("订阅源返回内容为空".into());
    }

    let entry_re = Regex::new(r"(?is)<entry\b[^>]*>(.*?)</entry>").unwrap();
    let item_re = Regex::new(r"(?is)<item\b[^>]*>(.*?)</item>").unwrap();
    let entry_blocks: Vec<&str> = entry_re
        .captures_iter(trimmed)
        .filter_map(|c| c.get(1).map(|m| m.as_str()))
        .collect();
    let item_blocks: Vec<&str> = item_re
        .captures_iter(trimmed)
        .filter_map(|c| c.get(1).map(|m| m.as_str()))
        .collect();

    let is_atom = !entry_blocks.is_empty()
        || (trimmed.contains("<feed") && item_blocks.is_empty());
    let is_rss = !item_blocks.is_empty()
        || trimmed.contains("<rss")
        || trimmed.contains("<channel")
        || trimmed.contains("<rdf:RDF");

    if !is_atom && !is_rss {
        return Err("该地址不是有效的 RSS 或 Atom 订阅源".into());
    }

    let parsed_feed_url = url::Url::parse(feed_url).ok();
    let host_fallback = parsed_feed_url
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or(feed_url)
        .to_string();
    let origin_fallback = parsed_feed_url
        .as_ref()
        .map(|u| format!("{}://{}", u.scheme(), u.host_str().unwrap_or("")))
        .unwrap_or_default();

    if is_atom {
        let header_slice = trimmed.split("<entry").next().unwrap_or(trimmed);
        let feed_title = extract_tag_text(header_slice, "title").unwrap_or(host_fallback);
        let site_url = {
            let l = extract_atom_link(header_slice, feed_url);
            if l.is_empty() { origin_fallback } else { l }
        };
        let logo = extract_tag_text(header_slice, "icon")
            .or_else(|| extract_tag_text(header_slice, "logo"))
            .and_then(|u| normalize_http_url(&u, Some(&site_url)))
            .unwrap_or_else(|| derive_favicon(&site_url, feed_url));

        let mut items = Vec::new();
        for block in entry_blocks.into_iter().take(80) {
            let title = extract_tag_text(block, "title").unwrap_or_default();
            let link = extract_atom_link(block, &site_url);
            let guid = extract_tag_text(block, "id")
                .filter(|s| !s.is_empty())
                .or_else(|| if !link.is_empty() { Some(link.clone()) } else { None })
                .unwrap_or_else(|| title.clone());
            let date_raw = extract_tag_text(block, "published")
                .or_else(|| extract_tag_text(block, "updated"))
                .unwrap_or_default();
            let content_html = extract_tag_text(block, "content")
                .or_else(|| extract_tag_text(block, "summary"))
                .unwrap_or_default();
            let base = if link.is_empty() { &site_url } else { &link };
            let mut img = extract_media_attr_url(block, base);
            if img.is_empty() {
                img = extract_first_img(&content_html, base);
            }
            if !title.is_empty() || !link.is_empty() {
                let fallback_html = if content_html.is_empty() && !link.is_empty() {
                    format!("<p><a href=\"{}\" target=\"_blank\" rel=\"noopener\">查看原文</a></p>", link)
                } else {
                    content_html
                };
                items.push(ParsedRssItem {
                    guid_key: guid,
                    title: if title.is_empty() { link.clone() } else { title },
                    link,
                    img,
                    published_at: normalize_rss_date(&date_raw),
                    content_html: fallback_html,
                });
            }
        }
        return Ok(ParsedRssFeed {
            feed_title,
            site_url,
            logo,
            items,
        });
    }

    // RSS 2.0 / RDF
    let header_slice = trimmed.split("<item").next().unwrap_or(trimmed);
    let feed_title = extract_tag_text(header_slice, "title").unwrap_or(host_fallback);
    let site_url = extract_tag_text(header_slice, "link")
        .and_then(|l| normalize_http_url(&l, Some(feed_url)))
        .unwrap_or(origin_fallback);
    let img_block = extract_tag_text(header_slice, "image").unwrap_or_default();
    let logo = extract_tag_text(&img_block, "url")
        .and_then(|u| normalize_http_url(&u, Some(&site_url)))
        .unwrap_or_else(|| derive_favicon(&site_url, feed_url));

    let mut items = Vec::new();
    for block in item_blocks.into_iter().take(80) {
        let title = extract_tag_text(block, "title").unwrap_or_default();
        let link = extract_tag_text(block, "link")
            .and_then(|l| normalize_http_url(&l, Some(&site_url)))
            .unwrap_or_default();
        let guid = extract_tag_text(block, "guid")
            .filter(|s| !s.is_empty())
            .or_else(|| if !link.is_empty() { Some(link.clone()) } else { None })
            .unwrap_or_else(|| title.clone());
        let date_raw = extract_tag_text(block, "pubDate")
            .or_else(|| extract_tag_text(block, "dc:date"))
            .or_else(|| extract_tag_text(block, "date"))
            .unwrap_or_default();
        let content_html = extract_tag_text(block, "content:encoded")
            .or_else(|| extract_tag_text(block, "description"))
            .unwrap_or_default();
        let base = if link.is_empty() { &site_url } else { &link };
        let mut img = extract_media_attr_url(block, base);
        if img.is_empty() {
            img = extract_first_img(&content_html, base);
        }
        if !title.is_empty() || !link.is_empty() {
            let fallback_html = if content_html.is_empty() && !link.is_empty() {
                format!("<p><a href=\"{}\" target=\"_blank\" rel=\"noopener\">查看原文</a></p>", link)
            } else {
                content_html
            };
            items.push(ParsedRssItem {
                guid_key: guid,
                title: if title.is_empty() { link.clone() } else { title },
                link,
                img,
                published_at: normalize_rss_date(&date_raw),
                content_html: fallback_html,
            });
        }
    }

    Ok(ParsedRssFeed {
        feed_title,
        site_url,
        logo,
        items,
    })
}

pub async fn fetch_and_parse_rss(http: &Client, feed_url: &str) -> Result<ParsedRssFeed, String> {
    if !is_safe_public_http_url(feed_url) {
        return Err("请输入有效的 http:// 或 https:// 公共网络 RSS 地址".into());
    }
    let resp = http
        .get(feed_url)
        .header("User-Agent", RSS_UA)
        .header("Accept", "application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.8")
        .send()
        .await
        .map_err(|e| format!("连接订阅源失败: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("订阅源请求失败 (HTTP {})", resp.status().as_u16()));
    }
    let xml = resp.text().await.map_err(|e| format!("读取订阅源内容失败: {}", e))?;
    parse_rss_or_atom_xml(&xml, feed_url)
}

pub fn to_custom_rss_item_rows(
    source_id: &str,
    source_name: &str,
    parsed: &ParsedRssFeed,
) -> Vec<CustomRssItemRow> {
    let fetched_at = now_iso();
    parsed
        .items
        .iter()
        .map(|it| CustomRssItemRow {
            id: build_rss_item_id(source_id, &it.guid_key),
            source_id: source_id.to_string(),
            source_name: source_name.to_string(),
            title: it.title.clone(),
            link: it.link.clone(),
            img: it.img.clone(),
            published_at: it.published_at.clone(),
            content_html: it.content_html.clone(),
            fetched_at: fetched_at.clone(),
        })
        .collect()
}
