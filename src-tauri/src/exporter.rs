use crate::db::AppDatabase;
use crate::models::OfflineAsset;
use crate::yinrss::YinRssClient;
use chrono::Utc;
use regex::Regex;
use std::collections::HashSet;
use std::fs;
use std::io::{Cursor, Write};
use std::path::Path;
use std::sync::Arc;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

struct ExportableArticle {
    article_id: String,
    title: String,
    source: String,
    date: String,
    url: String,
    html: String,
    assets: Vec<OfflineAsset>,
    note: String,
}

pub struct GroupExporter {
    db: Arc<AppDatabase>,
    client: Arc<YinRssClient>,
}

impl GroupExporter {
    pub fn new(db: Arc<AppDatabase>, client: Arc<YinRssClient>) -> Self {
        Self { db, client }
    }

    pub fn export_offline_group_zip(&self, group_id: &str, format: &str) -> Result<(String, Vec<u8>), String> {
        let articles = self.db.list_offline_articles_full(group_id, None);
        if articles.is_empty() {
            return Err("该分组下暂无已缓存的离线文章".into());
        }
        let group_name = articles[0].summary.group_name.clone();
        let exportables: Vec<ExportableArticle> = articles
            .into_iter()
            .map(|a| ExportableArticle {
                article_id: a.summary.article_id,
                title: a.summary.title,
                source: a.summary.source,
                date: a.summary.date,
                url: a.summary.url,
                html: if a.offline_html.is_empty() { a.raw_html } else { a.offline_html },
                assets: a.assets,
                note: String::new(),
            })
            .collect();
        self.build_zip(&group_name, &exportables, format)
    }

    pub async fn export_favorite_folder_zip(&self, folder_id: &str, format: &str) -> Result<(String, Vec<u8>), String> {
        let folder = self
            .db
            .get_favorite_folder(folder_id)
            .ok_or_else(|| "收藏分组不存在".to_string())?;
        let favorites = self.db.list_favorite_articles_full(Some(folder_id), None);
        if favorites.is_empty() {
            return Err("该收藏分组下暂无文章".into());
        }

        let mut exportables = Vec::with_capacity(favorites.len());
        for fav in favorites {
            let offline = self.db.get_offline_article(&fav.summary.article_id, None);
            let mut html = fav
                .summary
                .content_html
                .clone()
                .filter(|s| !s.is_empty())
                .or_else(|| offline.as_ref().map(|o| o.offline_html.clone()).filter(|s| !s.is_empty()))
                .unwrap_or_default();
            let assets = if !fav.assets.is_empty() {
                fav.assets
            } else {
                offline.map(|o| o.assets).unwrap_or_default()
            };

            if html.is_empty() {
                html = match self.client.get_detail(&fav.summary.article_id).await {
                    Ok(d) => d.content,
                    Err(_) => format!(
                        "<p>未能拉取正文，请访问原文链接：<a href=\"{0}\">{0}</a></p>",
                        escape_html(&fav.summary.url)
                    ),
                };
            }

            exportables.push(ExportableArticle {
                article_id: fav.summary.article_id,
                title: fav.summary.title,
                source: fav.summary.source,
                date: fav.summary.date,
                url: fav.summary.url,
                html,
                assets,
                note: fav.summary.note,
            });
        }

        self.build_zip(&format!("收藏-{}", folder.name), &exportables, format)
    }

    fn build_zip(
        &self,
        bundle_title: &str,
        articles: &[ExportableArticle],
        format: &str,
    ) -> Result<(String, Vec<u8>), String> {
        let mut cursor = Cursor::new(Vec::<u8>::new());
        let mut zip = ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

        let mut added_assets: HashSet<String> = HashSet::new();
        let exported_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let mut index_entries: Vec<(String, String, String, String)> = Vec::new();
        let offline_re = Regex::new(r#"/offline-media/([A-Za-z0-9._-]+)"#).unwrap();

        for (i, art) in articles.iter().enumerate() {
            let seq = format!("{:03}", i + 1);
            let mut slug = sanitize_filename(if art.title.is_empty() { &art.article_id } else { &art.title });
            if slug.chars().count() > 60 {
                slug = slug.chars().take(60).collect();
            }
            if slug.is_empty() {
                slug = art.article_id.clone();
            }

            // Collect & rewrite /offline-media/<file> -> ../assets/<file>
            for cap in offline_re.captures_iter(&art.html) {
                if let Some(m) = cap.get(1) {
                    add_asset(&self.db.media_dir, m.as_str(), &mut zip, opts, &mut added_assets);
                }
            }
            for a in &art.assets {
                if let Some(fname) = Path::new(&a.filename).file_name().and_then(|s| s.to_str()) {
                    add_asset(&self.db.media_dir, fname, &mut zip, opts, &mut added_assets);
                }
            }
            let rewritten_html = offline_re.replace_all(&art.html, "../assets/$1").to_string();

            if format == "markdown" {
                let rel_path = format!("articles/{}_{}.md", seq, slug);
                let md_body = html_to_markdown(&rewritten_html);
                let note_block = if art.note.is_empty() {
                    String::new()
                } else {
                    format!("\n> 备注：{}\n", art.note)
                };
                let content = format!(
                    "---\ntitle: {}\nsource: {}\ndate: {}\nurl: {}\ngroup: {}\n---\n\n# {}\n\n> 来源：{} | 发布时间：{} | [查看原文]({})\n{}\n{}\n",
                    serde_json::to_string(&art.title).unwrap_or_default(),
                    serde_json::to_string(&art.source).unwrap_or_default(),
                    serde_json::to_string(&art.date).unwrap_or_default(),
                    serde_json::to_string(&art.url).unwrap_or_default(),
                    serde_json::to_string(bundle_title).unwrap_or_default(),
                    art.title,
                    if art.source.is_empty() { "未知" } else { &art.source },
                    format_date(&art.date),
                    art.url,
                    note_block,
                    md_body
                );
                zip.start_file(&rel_path, opts).map_err(|e| e.to_string())?;
                zip.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
                index_entries.push((rel_path, art.title.clone(), art.source.clone(), art.date.clone()));
            } else {
                let rel_path = format!("articles/{}_{}.html", seq, slug);
                let page = build_article_html(bundle_title, art, &rewritten_html);
                zip.start_file(&rel_path, opts).map_err(|e| e.to_string())?;
                zip.write_all(page.as_bytes()).map_err(|e| e.to_string())?;
                index_entries.push((rel_path, art.title.clone(), art.source.clone(), art.date.clone()));
            }
        }

        if format == "markdown" {
            let mut readme = format!(
                "# {} — 离线新闻合集\n\n- 导出时间：{}\n- 文章总数：{} 篇\n- 离线图片数：{} 张\n\n## 目录\n\n| # | 标题 | 来源 | 发布时间 |\n|---|---|---|---|\n",
                bundle_title,
                format_date(&exported_at),
                articles.len(),
                added_assets.len()
            );
            for (idx, (file, title, source, date)) in index_entries.iter().enumerate() {
                readme.push_str(&format!(
                    "| {} | [{}](./{}) | {} | {} |\n",
                    idx + 1,
                    title.replace('|', "\\|").replace('\n', " "),
                    file.replace(' ', "%20"),
                    source.replace('|', "\\|"),
                    format_date(date)
                ));
            }
            zip.start_file("README.md", opts).map_err(|e| e.to_string())?;
            zip.write_all(readme.as_bytes()).map_err(|e| e.to_string())?;
        } else {
            let idx_html = build_index_html(bundle_title, &exported_at, &index_entries, added_assets.len());
            zip.start_file("index.html", opts).map_err(|e| e.to_string())?;
            zip.write_all(idx_html.as_bytes()).map_err(|e| e.to_string())?;
        }

        zip.finish().map_err(|e| e.to_string())?;
        let stamp = &exported_at[..10.min(exported_at.len())];
        let mut safe_bundle = sanitize_filename(bundle_title);
        if safe_bundle.chars().count() > 40 {
            safe_bundle = safe_bundle.chars().take(40).collect();
        }
        if safe_bundle.is_empty() {
            safe_bundle = "rss".into();
        }
        let suffix = if format == "markdown" { "md" } else { "html" };
        let filename = format!("{}_{}_{}.zip", safe_bundle, suffix, stamp);
        Ok((filename, cursor.into_inner()))
    }
}

fn add_asset(
    media_dir: &Path,
    filename: &str,
    zip: &mut ZipWriter<&mut Cursor<Vec<u8>>>,
    opts: SimpleFileOptions,
    added: &mut HashSet<String>,
) {
    if !added.insert(filename.to_string()) {
        return;
    }
    let full = media_dir.join(filename);
    if let Ok(bytes) = fs::read(full) {
        if zip.start_file(format!("assets/{}", filename), opts).is_ok() {
            let _ = zip.write_all(&bytes);
        }
    }
}

fn sanitize_filename(name: &str) -> String {
    let re = Regex::new(r#"[<>:"/\\|?*\x00-\x1f]+"#).unwrap();
    let cleaned = re.replace_all(name, " ");
    let ws = Regex::new(r"\s+").unwrap();
    ws.replace_all(cleaned.trim(), "_")
        .trim_matches('_')
        .to_string()
}

fn format_date(iso: &str) -> String {
    if iso.is_empty() {
        return "-".into();
    }
    let s = iso.replace('T', " ");
    s.chars().take(16).collect()
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn html_to_markdown(html: &str) -> String {
    let mut s = html.to_string();
    // Strip script / style / iframe blocks
    for tag in ["script", "style", "iframe"] {
        let re = Regex::new(&format!(r"(?is)<{0}\b[^>]*>.*?</{0}>", tag)).unwrap();
        s = re.replace_all(&s, "").to_string();
    }
    // Images -> ![alt](src)
    let img_re = Regex::new(r#"(?is)<img\b[^>]*>"#).unwrap();
    let src_re = Regex::new(r#"(?is)\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).unwrap();
    let alt_re = Regex::new(r#"(?is)\balt\s*=\s*(?:"([^"]*)"|'([^']*)')"#).unwrap();
    s = img_re
        .replace_all(&s, |caps: &regex::Captures| {
            let tag = caps.get(0).unwrap().as_str();
            let src = src_re
                .captures(tag)
                .and_then(|c| c.get(1).or_else(|| c.get(2)).or_else(|| c.get(3)))
                .map(|m| m.as_str())
                .unwrap_or("");
            let alt = alt_re
                .captures(tag)
                .and_then(|c| c.get(1).or_else(|| c.get(2)))
                .map(|m| m.as_str())
                .unwrap_or("");
            if src.is_empty() {
                String::new()
            } else {
                format!("\n\n![{}]({})\n\n", alt, src)
            }
        })
        .to_string();

    // Links -> [text](href)
    let a_re = Regex::new(r#"(?is)<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>(.*?)</a>"#).unwrap();
    s = a_re
        .replace_all(&s, |caps: &regex::Captures| {
            let href = caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str()).unwrap_or("");
            let text = caps.get(3).map(|m| m.as_str()).unwrap_or("");
            format!("[{}]({})", text, href)
        })
        .to_string();

    // Headings, bold, italic, code, lists, blockquotes, line breaks
    for (pat, rep) in [
        (r"(?is)<h1\b[^>]*>(.*?)</h1>", "\n\n# $1\n\n"),
        (r"(?is)<h2\b[^>]*>(.*?)</h2>", "\n\n## $1\n\n"),
        (r"(?is)<h3\b[^>]*>(.*?)</h3>", "\n\n### $1\n\n"),
        (r"(?is)<h4\b[^>]*>(.*?)</h4>", "\n\n#### $1\n\n"),
        (r"(?is)<(strong|b)\b[^>]*>(.*?)</(?:strong|b)>", "**$2**"),
        (r"(?is)<(em|i)\b[^>]*>(.*?)</(?:em|i)>", "*$2*"),
        (r"(?is)<pre\b[^>]*>(.*?)</pre>", "\n\n```\n$1\n```\n\n"),
        (r"(?is)<code\b[^>]*>(.*?)</code>", "`$1`"),
        (r"(?is)<blockquote\b[^>]*>(.*?)</blockquote>", "\n\n> $1\n\n"),
        (r"(?is)<li\b[^>]*>(.*?)</li>", "\n- $1"),
        (r"(?is)<br\s*/?>", "\n"),
        (r"(?is)</?(p|div|section|article|ul|ol|figure|figcaption|dl|dt|dd)\b[^>]*>", "\n\n"),
    ] {
        let re = Regex::new(pat).unwrap();
        s = re.replace_all(&s, rep).to_string();
    }

    // Strip remaining HTML tags and unescape basic entities
    let any_tag = Regex::new(r"(?is)<[^>]+>").unwrap();
    s = any_tag.replace_all(&s, "").to_string();
    s = s
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    let multi_nl = Regex::new(r"\n{3,}").unwrap();
    multi_nl.replace_all(s.trim(), "\n\n").to_string()
}

fn build_article_html(bundle_title: &str, art: &ExportableArticle, body_html: &str) -> String {
    let orig_link = if art.url.is_empty() {
        String::new()
    } else {
        format!(
            " · <a href=\"{}\" target=\"_blank\" rel=\"noopener\">查看原文</a>",
            escape_html(&art.url)
        )
    };
    let note_html = if art.note.is_empty() {
        String::new()
    } else {
        format!("<blockquote>备注：{}</blockquote>", escape_html(&art.note))
    };
    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{title} - {bundle}</title>
  <style>
    :root {{ color-scheme: light dark; }}
    body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 780px; margin: 0 auto; padding: 28px 20px 64px; line-height: 1.8; color: #18181b; background: #fafaf9; }}
    @media (prefers-color-scheme: dark) {{ body {{ color: #e4e4e7; background: #111113; }} a {{ color: #60a5fa; }} .meta, .back {{ color: #a1a1aa; }} blockquote {{ background: #1c1c20; border-color: #3f3f46; }} }}
    .back {{ display: inline-block; margin-bottom: 18px; text-decoration: none; color: #52525b; font-size: 14px; }}
    h1 {{ font-size: 26px; line-height: 1.35; margin: 0 0 12px; }}
    .meta {{ font-size: 13px; color: #71717a; margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1px solid rgba(128,128,128,.2); }}
    article img {{ max-width: 100%; height: auto; border-radius: 8px; display: block; margin: 16px auto; }}
    article p {{ margin: 0 0 16px; }}
    blockquote {{ margin: 16px 0; padding: 12px 16px; border-left: 3px solid #2563eb; background: #f4f4f5; border-radius: 0 6px 6px 0; }}
  </style>
</head>
<body>
  <a class="back" href="../index.html">← 返回「{bundle}」目录</a>
  <h1>{title}</h1>
  <div class="meta">来源：{source} · 时间：{date}{orig}</div>
  {note}
  <article>{body}</article>
</body>
</html>"#,
        title = escape_html(&art.title),
        bundle = escape_html(bundle_title),
        source = escape_html(if art.source.is_empty() { "未知" } else { &art.source }),
        date = escape_html(&format_date(&art.date)),
        orig = orig_link,
        note = note_html,
        body = body_html
    )
}

fn build_index_html(
    bundle_title: &str,
    exported_at: &str,
    entries: &[(String, String, String, String)],
    asset_count: usize,
) -> String {
    let mut list_html = String::new();
    for (idx, (file, title, source, date)) in entries.iter().enumerate() {
        list_html.push_str(&format!(
            r#"<li class="item"><a href="./{href}"><span class="num">{num:02}</span><span class="body"><span class="title">{title}</span><span class="sub">{src} · {dt}</span></span></a></li>"#,
            href = file.replace(' ', "%20"),
            num = idx + 1,
            title = escape_html(title),
            src = escape_html(if source.is_empty() { "未知来源" } else { source }),
            dt = escape_html(&format_date(date))
        ));
    }
    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{bundle} - 离线合集</title>
  <style>
    :root {{ color-scheme: light dark; }}
    body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 860px; margin: 0 auto; padding: 28px 20px 64px; background: #fafaf9; color: #18181b; }}
    @media (prefers-color-scheme: dark) {{ body {{ background: #111113; color: #e4e4e7; }} .item a {{ background: #18181b; border-color: #27272a; }} }}
    ul {{ list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }}
    .item a {{ display: flex; gap: 14px; padding: 14px 16px; border-radius: 12px; border: 1px solid #e4e4e7; background: #fff; text-decoration: none; color: inherit; }}
    .num {{ font-family: ui-monospace, monospace; font-size: 12px; color: #71717a; }}
    .body {{ display: flex; flex-direction: column; gap: 4px; }}
    .title {{ font-weight: 600; }}
    .sub {{ font-size: 12px; color: #71717a; }}
  </style>
</head>
<body>
  <h1>{bundle}</h1>
  <p>导出时间：{dt} · 共 {cnt} 篇文章 · {assets} 张离线图片</p>
  <ul>{list}</ul>
</body>
</html>"#,
        bundle = escape_html(bundle_title),
        dt = escape_html(&format_date(exported_at)),
        cnt = entries.len(),
        assets = asset_count,
        list = list_html
    )
}
