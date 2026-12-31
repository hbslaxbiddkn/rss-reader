use crate::db::AppDatabase;
use crate::downloader::{is_safe_public_http_url, DownloadManager, SaveFavoriteRequest};
use crate::exporter::GroupExporter;
use crate::history_cold::{decode_base64, HistoryColdService};
use crate::models::*;
use crate::yinrss::{build_http_client, YinRssClient};
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use futures_util::TryStreamExt;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::Client;
use rust_embed::RustEmbed;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

#[derive(RustEmbed)]
#[folder = "../dist/"]
struct DistAssets;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<AppDatabase>,
    pub client: Arc<YinRssClient>,
    pub downloads: Arc<DownloadManager>,
    pub exporter: Arc<GroupExporter>,
    pub history_cold: Arc<HistoryColdService>,
    pub media_http: Client,
    pub port: u16,
}

fn json_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "ok": false, "error": msg.into() }))).into_response()
}

pub fn build_router(state: AppState) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/system/network", get(system_network))
        .route("/sources", get(get_sources))
        .route("/sources/custom", post(add_custom_source))
        .route("/sources/custom/{id}", delete(delete_custom_source))
        .route("/groups", get(get_groups))
        .route("/groups/custom", post(create_custom_group))
        .route("/groups/custom/{id}", put(update_custom_group).delete(delete_custom_group))
        .route("/groups/official/{id}", put(update_official_group))
        .route("/groups/official/{id}/override", delete(reset_official_group))
        .route("/groups/{id}/pin", post(pin_group))
        .route("/feed", get(get_feed))
        .route("/articles/{id}", get(get_article))
        .route("/image-proxy", get(image_proxy))
        .route("/media-proxy", get(media_proxy))
        .route("/read-history", get(get_read_history).post(mark_read).delete(clear_read_history))
        .route("/read-history/snapshot", post(save_history_snapshot))
        .route("/read-history/export/jsonl", get(export_history_jsonl))
        .route("/read-history/import/jsonl", post(import_history_jsonl))
        .route("/read-history/export/cold-bundle", get(export_cold_bundle))
        .route("/read-history/import/cold-bundle", post(import_cold_bundle))
        .route("/read-history/cold/stats", get(get_cold_staging_stats))
        .route("/read-history/cold/weeks", get(list_cold_weeks))
        .route("/read-history/cold/weeks/{week_key}/backfill", post(backfill_cold_week))
        .route("/read-history/cold/weeks/{week_key}/archive", post(archive_cold_week))
        .route("/read-history/cold/weeks/{week_key}/download", get(download_cold_week))
        .route("/read-history/cold/weeks/{week_key}/staging", delete(clean_cold_week_staging))
        .route("/read-history/cold/open-dir", post(open_cold_archive_dir))
        .route("/read-history/lan-sync/status", get(get_lan_sync_status))
        .route("/read-history/lan-sync/start", post(start_lan_sync))
        .route("/read-history/lan-sync/stop", post(stop_lan_sync))
        .route("/read-history/{article_id}/content", get(get_history_content))
        .route("/read-history/{article_id}", delete(delete_read_history_item))
        .route("/favorites/folders", get(list_fav_folders).post(create_fav_folder))
        .route("/favorites/folders/{id}", put(update_fav_folder).delete(delete_fav_folder))
        .route("/favorites/folders/{id}/export", get(export_fav_folder))
        .route("/favorites/membership", get(fav_membership))
        .route("/favorites/articles", get(list_fav_articles).post(save_fav_article))
        .route("/favorites/articles/move", post(move_fav_article))
        .route("/favorites/articles/{article_id}", delete(remove_fav_article))
        .route("/downloads/groups", get(list_offline_groups).delete(clear_all_offline))
        .route("/downloads/groups/{group_id}", delete(delete_offline_group))
        .route("/downloads/groups/{group_id}/articles", get(list_offline_articles))
        .route("/downloads/groups/{group_id}/articles/{article_id}", delete(delete_offline_article))
        .route("/downloads/groups/{group_id}/export", get(export_offline_group))
        .route("/downloads/start", post(start_group_download))
        .route("/downloads/article", post(download_single_article))
        .route("/downloads/jobs", get(list_download_jobs))
        .route("/downloads/jobs/{job_id}", get(get_download_job))
        .route("/downloads/jobs/{job_id}/cancel", post(cancel_download_job))
        .route("/backup/export", get(export_backup))
        .route("/backup/import", post(import_backup))
        .layer(DefaultBodyLimit::max(512 * 1024 * 1024));

    Router::new()
        .nest("/api", api)
        .route("/offline-media/{filename}", get(serve_offline_media))
        .route("/", get(serve_index))
        .route("/{*path}", get(serve_static))
        .with_state(state)
}

pub fn create_state(db: Arc<AppDatabase>, port: u16) -> AppState {
    let client = Arc::new(YinRssClient::new(db.clone()));
    let downloads = Arc::new(DownloadManager::new(db.clone(), client.clone()));
    let exporter = Arc::new(GroupExporter::new(db.clone(), client.clone()));
    let history_cold = Arc::new(HistoryColdService::new(db.clone(), client.clone()));
    let media_http = build_http_client(300);
    AppState {
        db,
        client,
        downloads,
        exporter,
        history_cold,
        media_http,
        port,
    }
}

// ---------- Static SPA & Offline Media ----------
async fn serve_index() -> Response {
    serve_embedded("index.html")
}

async fn serve_static(AxumPath(path): AxumPath<String>) -> Response {
    let trimmed = path.trim_start_matches('/');
    if let Some(file) = DistAssets::get(trimmed) {
        let mime = mime_guess::from_path(trimmed).first_or_octet_stream();
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, mime.as_ref())],
            file.data.into_owned(),
        )
            .into_response();
    }
    serve_embedded("index.html")
}

fn serve_embedded(name: &str) -> Response {
    match DistAssets::get(name) {
        Some(file) => {
            let mime = mime_guess::from_path(name).first_or_octet_stream();
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, mime.as_ref())],
                file.data.into_owned(),
            )
                .into_response()
        }
        None => (StatusCode::NOT_FOUND, "Not Found").into_response(),
    }
}

async fn serve_offline_media(
    State(st): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    let safe_name = match Path::new(&filename).file_name().and_then(|s| s.to_str()) {
        Some(n) if n == filename && !n.contains("..") => n,
        _ => return (StatusCode::BAD_REQUEST, "Invalid filename").into_response(),
    };
    let full = st.db.media_dir.join(safe_name);
    match tokio::fs::read(&full).await {
        Ok(bytes) => {
            let mime = mime_guess::from_path(safe_name).first_or_octet_stream();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, mime.as_ref().to_string()),
                    (header::CACHE_CONTROL, "public, max-age=2592000, immutable".into()),
                ],
                bytes,
            )
                .into_response()
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

// ---------- Health & Network ----------
async fn health() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "service": "rss-reader-tauri",
        "time": Utc::now().to_rfc3339()
    }))
}

async fn system_network(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "port": st.port,
        "urls": [format!("http://127.0.0.1:{}", st.port)],
        "dataDir": st.db.data_dir.to_string_lossy()
    }))
}

// ---------- Sources & Groups ----------
async fn get_sources(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let force = q.get("refresh").map(|v| v == "1").unwrap_or(false);
    match st.client.get_sources(force).await {
        Ok((items, stale)) => Json(json!({ "ok": true, "items": items, "stale": stale })).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
struct AddCustomSourceBody {
    url: Option<String>,
    name: Option<String>,
}

async fn add_custom_source(
    State(st): State<AppState>,
    Json(body): Json<AddCustomSourceBody>,
) -> Response {
    let url = body.url.unwrap_or_default();
    if url.trim().is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "请输入 RSS 订阅地址");
    }
    match st
        .client
        .add_custom_rss_source(url.trim(), body.name.as_deref())
        .await
    {
        Ok((item, fetched_count)) => (
            StatusCode::CREATED,
            Json(json!({ "ok": true, "item": item, "fetchedCount": fetched_count })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn delete_custom_source(
    State(st): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    Json(json!({ "ok": st.client.delete_custom_rss_source(&id) }))
}

async fn get_groups(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let force = q.get("refresh").map(|v| v == "1").unwrap_or(false);
    match st.client.get_unified_groups(force).await {
        Ok((items, stale)) => Json(json!({ "ok": true, "items": items, "stale": stale })).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupBody {
    name: Option<String>,
    #[serde(default)]
    media_ids: Vec<String>,
    #[serde(default)]
    keywords: Vec<String>,
}

async fn create_custom_group(State(st): State<AppState>, Json(body): Json<GroupBody>) -> Response {
    let name = body.name.unwrap_or_default();
    if name.trim().is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "分组名称不能为空");
    }
    if body.media_ids.is_empty() && body.keywords.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "请至少选择一个媒体源或输入一个关键词");
    }
    match st.db.create_custom_group(&name, &body.media_ids, &body.keywords) {
        Ok(g) => (
            StatusCode::CREATED,
            Json(json!({
                "ok": true,
                "item": NewsGroup {
                    id: g.id,
                    kind: "custom".into(),
                    name: g.name,
                    media_ids: g.media_ids,
                    keywords: g.keywords,
                    pinned: false,
                    pin_order: 999999,
                    is_overridden: None,
                    created_at: Some(g.created_at),
                    updated_at: Some(g.updated_at),
                }
            })),
        )
            .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn update_custom_group(
    State(st): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<GroupBody>,
) -> Response {
    let name = body.name.unwrap_or_default();
    if name.trim().is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "分组名称不能为空");
    }
    if body.media_ids.is_empty() && body.keywords.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "请至少选择一个媒体源或输入一个关键词");
    }
    match st.db.update_custom_group(&id, &name, &body.media_ids, &body.keywords) {
        Ok(Some(g)) => Json(json!({
            "ok": true,
            "item": NewsGroup {
                id: g.id,
                kind: "custom".into(),
                name: g.name,
                media_ids: g.media_ids,
                keywords: g.keywords,
                pinned: false,
                pin_order: 999999,
                is_overridden: None,
                created_at: Some(g.created_at),
                updated_at: Some(g.updated_at),
            }
        }))
        .into_response(),
        Ok(None) => json_err(StatusCode::NOT_FOUND, "自定义分组不存在"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn delete_custom_group(State(st): State<AppState>, AxumPath(id): AxumPath<String>) -> impl IntoResponse {
    Json(json!({ "ok": st.db.delete_custom_group(&id) }))
}

async fn update_official_group(
    State(st): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<GroupBody>,
) -> Response {
    let name = body.name.unwrap_or_default();
    if name.trim().is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "分组名称不能为空");
    }
    if body.media_ids.is_empty() && body.keywords.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "请至少选择一个媒体源或输入一个关键词");
    }
    match st.db.save_official_group_override(&id, &name, &body.media_ids, &body.keywords) {
        Ok(s) => Json(json!({
            "ok": true,
            "item": NewsGroup {
                id: s.group_id,
                kind: "official".into(),
                name: s.name,
                media_ids: s.media_ids,
                keywords: s.keywords,
                pinned: false,
                pin_order: 999999,
                is_overridden: Some(true),
                created_at: None,
                updated_at: Some(s.updated_at),
            }
        }))
        .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn reset_official_group(State(st): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    st.db.delete_official_group_override(&id);
    match st.client.resolve_group(&id).await {
        Ok(item) => Json(json!({ "ok": true, "item": item })).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn pin_group(
    State(st): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let pinned = body.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
    st.db.set_group_pinned(&id, pinned);
    Json(json!({ "ok": true, "groupId": id, "pinned": pinned }))
}

// ---------- Feed & Article Detail ----------
async fn get_feed(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let group_id = q.get("groupId").filter(|s| !s.is_empty()).cloned();
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(25);
    let cursor = q.get("cursor").filter(|s| !s.is_empty()).cloned();
    let mut media_ids: Option<Vec<String>> = q.get("media").filter(|s| !s.is_empty()).map(|s| {
        s.split(',').filter(|x| !x.is_empty()).map(str::to_string).collect()
    });
    let mut keywords: Option<Vec<String>> = q.get("keyword").filter(|s| !s.is_empty()).map(|s| {
        s.split(',').filter(|x| !x.is_empty()).map(str::to_string).collect()
    });
    let search = q
        .get("search")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut group_name = "全部".to_string();

    if let Some(ref gid) = group_id {
        match st.client.resolve_group(gid).await {
            Ok(Some(g)) => {
                group_name = g.name;
                media_ids = Some(g.media_ids);
                keywords = Some(g.keywords);
            }
            Ok(None) => return json_err(StatusCode::NOT_FOUND, "分组不存在"),
            Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
        }
    }

    if let Some(ref search_str) = search {
        if let Some(ref mids) = media_ids {
            if !mids.is_empty() {
                let target = limit.clamp(15, 25);
                return match st
                    .client
                    .search_feed_in_media(mids, search_str, cursor.as_deref(), target, 8)
                    .await
                {
                    Ok((items, next_cursor)) => Json(json!({
                        "ok": true,
                        "items": items,
                        "nextCursor": next_cursor,
                        "groupName": group_name,
                        "offlineFallback": false
                    }))
                    .into_response(),
                    Err(e) => json_err(StatusCode::BAD_GATEWAY, e),
                };
            }
        }
        keywords = Some(vec![search_str.clone()]);
    }

    match st
        .client
        .get_feed(limit, cursor.as_deref(), media_ids.as_deref(), keywords.as_deref())
        .await
    {
        Ok(items) => {
            let next_cursor = items.last().map(|x| x.id.clone());
            Json(json!({
                "ok": true,
                "items": items,
                "nextCursor": next_cursor,
                "groupName": group_name,
                "offlineFallback": false
            }))
            .into_response()
        }
        Err(e) => {
            if let (Some(ref gid), None) = (&group_id, &cursor) {
                let offline = st.db.list_offline_articles_full(gid, None);
                if !offline.is_empty() {
                    let items: Vec<FeedItem> = offline
                        .into_iter()
                        .map(|o| FeedItem {
                            id: o.summary.article_id,
                            title: o.summary.title,
                            source_id: o.summary.source_id,
                            source: o.summary.source,
                            img: o.summary.local_cover.unwrap_or(o.summary.img),
                            date: o.summary.date,
                            url: o.summary.url,
                        })
                        .collect();
                    return Json(json!({
                        "ok": true,
                        "items": items,
                        "nextCursor": Value::Null,
                        "groupName": group_name,
                        "offlineFallback": true
                    }))
                    .into_response();
                }
            }
            json_err(StatusCode::INTERNAL_SERVER_ERROR, e)
        }
    }
}

async fn get_article(
    State(st): State<AppState>,
    AxumPath(article_id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let prefer_offline = q.get("offline").map(|v| v == "1").unwrap_or(false);
    let group_id = q.get("groupId").map(|s| s.as_str());

    let fav_hit = st.db.get_favorite_article_full(&article_id, group_id);
    let off_hit = st.db.get_offline_article(&article_id, group_id);

    let local_detail: Option<ArticleDetail> = if let Some(f) = fav_hit {
        if let Some(html) = f.summary.content_html.filter(|s| !s.is_empty()) {
            Some(ArticleDetail {
                id: f.summary.article_id,
                title: f.summary.title,
                source_id: f.summary.source_id,
                source: f.summary.source,
                date: f.summary.date,
                url: f.summary.url,
                content: html,
                img: Some(f.summary.local_cover.unwrap_or(f.summary.img)),
                is_offline: Some(true),
                offline_group_id: None,
            })
        } else {
            None
        }
    } else {
        None
    }
    .or_else(|| {
        off_hit.map(|o| ArticleDetail {
            id: o.summary.article_id,
            title: o.summary.title,
            source_id: o.summary.source_id,
            source: o.summary.source,
            date: o.summary.date,
            url: o.summary.url,
            content: if o.offline_html.is_empty() { o.raw_html } else { o.offline_html },
            img: Some(o.summary.local_cover.unwrap_or(o.summary.img)),
            is_offline: Some(true),
            offline_group_id: Some(o.summary.group_id),
        })
    });

    if prefer_offline {
        if let Some(loc) = local_detail {
            return Json(json!({ "ok": true, "item": loc })).into_response();
        }
    }

    match st.client.get_detail(&article_id).await {
        Ok(mut detail) => {
            if let Some(loc) = local_detail {
                if !loc.content.is_empty() {
                    detail.content = loc.content;
                    if loc.img.is_some() {
                        detail.img = loc.img;
                    }
                    detail.is_offline = Some(true);
                    return Json(json!({ "ok": true, "item": detail })).into_response();
                }
            }
            detail.is_offline = Some(false);
            Json(json!({ "ok": true, "item": detail })).into_response()
        }
        Err(e) => {
            if let Some(loc) = local_detail {
                Json(json!({ "ok": true, "item": loc })).into_response()
            } else {
                json_err(StatusCode::INTERNAL_SERVER_ERROR, e)
            }
        }
    }
}

// ---------- Image Proxy & Streaming Range Media Proxy ----------
async fn image_proxy(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let target = q.get("url").map(|s| s.as_str()).unwrap_or("");
    if !is_safe_public_http_url(target) {
        return (StatusCode::BAD_REQUEST, "Invalid url").into_response();
    }
    let resp = match st
        .client
        .http
        .get(target)
        .header("User-Agent", BROWSER_UA)
        .header("Accept", "image/*,*/*;q=0.8")
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return StatusCode::BAD_GATEWAY.into_response(),
    };
    if !resp.status().is_success() {
        return StatusCode::from_u16(resp.status().as_u16())
            .unwrap_or(StatusCode::BAD_GATEWAY)
            .into_response();
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();
    match resp.bytes().await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, ct),
                (header::CACHE_CONTROL, "public, max-age=86400".into()),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::BAD_GATEWAY.into_response(),
    }
}

async fn media_proxy(
    State(st): State<AppState>,
    req_headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let target = q.get("url").map(|s| s.as_str()).unwrap_or("");
    if !is_safe_public_http_url(target) {
        return (StatusCode::BAD_REQUEST, "Invalid url").into_response();
    }

    let mut req = st
        .media_http
        .get(target)
        .header("User-Agent", BROWSER_UA)
        .header("Accept", "*/*");
    if let Some(range) = req_headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        req = req.header("Range", range);
    }

    let upstream = match req.send().await {
        Ok(r) => r,
        Err(_) => return StatusCode::BAD_GATEWAY.into_response(),
    };

    let code = upstream.status().as_u16();
    if !upstream.status().is_success() && code != 206 {
        return StatusCode::from_u16(code)
            .unwrap_or(StatusCode::BAD_GATEWAY)
            .into_response();
    }

    let mut out_headers = HeaderMap::new();
    let ct = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");
    if let Ok(v) = HeaderValue::from_str(ct) {
        out_headers.insert(header::CONTENT_TYPE, v);
    }
    let ar = upstream
        .headers()
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("bytes");
    if let Ok(v) = HeaderValue::from_str(ar) {
        out_headers.insert(header::ACCEPT_RANGES, v);
    }
    out_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=3600"),
    );
    if let Some(cl) = upstream.headers().get(reqwest::header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()) {
        if let Ok(v) = HeaderValue::from_str(cl) {
            out_headers.insert(header::CONTENT_LENGTH, v);
        }
    }
    if let Some(cr) = upstream.headers().get(reqwest::header::CONTENT_RANGE).and_then(|v| v.to_str().ok()) {
        if let Ok(v) = HeaderValue::from_str(cr) {
            out_headers.insert(header::CONTENT_RANGE, v);
        }
    }

    let stream = upstream
        .bytes_stream()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e));
    let body = Body::from_stream(stream);
    let status = StatusCode::from_u16(code).unwrap_or(StatusCode::OK);
    (status, out_headers, body).into_response()
}

// ---------- Tiered Read History, LAN Sync & Weekly Cold Archive ----------
async fn get_read_history(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let query = q.get("q").map(|s| s.as_str());
    let fulltext = q.get("fulltext").map(|s| s == "1" || s == "true").unwrap_or(false);
    let source_id = q.get("sourceId").map(|s| s.as_str());
    let week_key = q.get("weekKey").map(|s| s.as_str());
    let month_key = q.get("monthKey").map(|s| s.as_str());
    let want_full = q.get("full").map(|s| s == "1").unwrap_or(false)
        || query.is_some()
        || source_id.is_some()
        || week_key.is_some()
        || month_key.is_some();
    let ids = st.db.list_read_ids();
    if want_full {
        let items = st
            .db
            .list_read_history(query, fulltext, source_id, week_key, month_key);
        return Json(json!({ "ok": true, "ids": ids, "items": items }));
    }
    Json(json!({ "ok": true, "ids": ids }))
}

async fn mark_read(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let article_id = body.get("articleId").and_then(|v| v.as_str()).unwrap_or("");
    if article_id.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "缺少 articleId");
    }
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("");
    let source_id = body.get("sourceId").and_then(|v| v.as_str()).unwrap_or("");
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let published_at = body.get("publishedAt").and_then(|v| v.as_str()).unwrap_or("");
    let device = body.get("device").and_then(|v| v.as_str()).unwrap_or("desktop");
    st.db
        .mark_read_full(article_id, title, source, source_id, url, published_at, device);
    Json(json!({ "ok": true })).into_response()
}

async fn save_history_snapshot(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let article_id = body.get("articleId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if article_id.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "缺少 articleId");
    }
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let source_id = body.get("sourceId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let published_at = body.get("publishedAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let content_text = body.get("contentText").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let image_urls: Vec<String> = body
        .get("imageUrls")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let char_count = body.get("charCount").and_then(|v| v.as_i64()).unwrap_or(0);
    let raw_html = body.get("rawHtml").and_then(|v| v.as_str()).map(str::to_string);
    let save_cold_images = body.get("saveColdImages").and_then(|v| v.as_bool()).unwrap_or(true);
    let device = body.get("device").and_then(|v| v.as_str()).unwrap_or("desktop").to_string();

    st.history_cold.save_snapshot_with_cold(
        article_id,
        title,
        source_id,
        source,
        url,
        published_at,
        content_text,
        image_urls,
        char_count,
        raw_html,
        save_cold_images,
        device,
    );
    Json(json!({ "ok": true })).into_response()
}

async fn get_history_content(
    State(st): State<AppState>,
    AxumPath(article_id): AxumPath<String>,
) -> impl IntoResponse {
    let data = st.db.get_history_content(&article_id);
    Json(json!({
        "ok": true,
        "item": data.item,
        "content": data.content,
        "coldHtml": data.cold_html,
        "coldImages": data.cold_images
    }))
}

async fn delete_read_history_item(
    State(st): State<AppState>,
    AxumPath(article_id): AxumPath<String>,
) -> impl IntoResponse {
    Json(json!({ "ok": st.db.delete_read_history_item(&article_id) }))
}

async fn clear_read_history(State(st): State<AppState>) -> impl IntoResponse {
    st.db.clear_read_history();
    Json(json!({ "ok": true }))
}

async fn export_history_jsonl(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let week_key = q.get("weekKey").map(|s| s.as_str());
    let month_key = q.get("monthKey").map(|s| s.as_str());
    let year = q.get("year").map(|s| s.as_str());
    let records = st
        .db
        .export_history_sync_records(week_key, month_key, year, true, false);
    let mut out = String::new();
    for r in &records {
        if let Ok(line) = serde_json::to_string(r) {
            out.push_str(&line);
            out.push('\n');
        }
    }
    let stamp = week_key
        .or(month_key)
        .or(year)
        .map(str::to_string)
        .unwrap_or_else(|| Utc::now().format("%Y-%m-%d").to_string());
    let filename = format!("rss-history-{}.jsonl", stamp);
    let encoded = utf8_percent_encode(&filename, NON_ALPHANUMERIC).to_string();
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8".to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename*=UTF-8''{}", encoded)),
        ],
        out,
    )
        .into_response()
}

async fn import_history_jsonl(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let mode_str = body.get("mode").and_then(|v| v.as_str()).unwrap_or("merge");
    let replace = mode_str == "replace";
    let trimmed = text.trim();
    let mut records: Vec<HistorySyncRecord> = Vec::new();
    if trimmed.starts_with('[') {
        match serde_json::from_str::<Vec<HistorySyncRecord>>(trimmed) {
            Ok(arr) => records = arr,
            Err(_) => return json_err(StatusCode::BAD_REQUEST, "JSON 格式解析失败"),
        }
    } else {
        for line in trimmed.lines() {
            let l = line.trim();
            if l.is_empty() {
                continue;
            }
            if let Ok(rec) = serde_json::from_str::<HistorySyncRecord>(l) {
                if !rec.article_id.is_empty() {
                    records.push(rec);
                }
            }
        }
    }
    let (merged_count, content_count) = st.db.merge_history_sync_records(&records, replace);
    Json(json!({ "ok": true, "mergedCount": merged_count, "contentCount": content_count, "mode": mode_str }))
        .into_response()
}

async fn export_cold_bundle(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let week_key = q.get("weekKey").map(|s| s.as_str());
    match st.history_cold.export_cold_bundle(week_key) {
        Ok((filename, bytes)) => {
            let encoded = utf8_percent_encode(&filename, NON_ALPHANUMERIC).to_string();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "application/octet-stream".to_string()),
                    (header::CONTENT_DISPOSITION, format!("attachment; filename*=UTF-8''{}", encoded)),
                ],
                bytes,
            )
                .into_response()
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn import_cold_bundle(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let mut mode_str = q.get("mode").cloned().unwrap_or_else(|| "merge".into());
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let raw_bytes: Vec<u8> = if ct.contains("application/json") {
        let Ok(v) = serde_json::from_slice::<Value>(&body) else {
            return json_err(StatusCode::BAD_REQUEST, "JSON 格式无效");
        };
        if let Some(m) = v.get("mode").and_then(|x| x.as_str()) {
            mode_str = m.to_string();
        }
        let Some(b64) = v.get("base64").and_then(|x| x.as_str()) else {
            return json_err(StatusCode::BAD_REQUEST, "缺少归档包内容");
        };
        match decode_base64(b64) {
            Some(b) => b,
            None => return json_err(StatusCode::BAD_REQUEST, "base64 解码失败"),
        }
    } else {
        body.to_vec()
    };
    if raw_bytes.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "归档包内容为空");
    }
    match st.history_cold.import_cold_bundle(&raw_bytes, mode_str == "replace") {
        Ok((merged_count, content_count, imported_images)) => Json(json!({
            "ok": true,
            "mergedCount": merged_count,
            "contentCount": content_count,
            "importedImages": imported_images,
            "mode": mode_str
        }))
        .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn get_cold_staging_stats(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({ "ok": true, "stats": st.db.get_cold_staging_stats() }))
}

async fn list_cold_weeks(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "items": st.db.list_cold_weeks(),
        "archiveDir": st.db.cold_archives_dir.to_string_lossy()
    }))
}

async fn backfill_cold_week(
    State(st): State<AppState>,
    AxumPath(week_key): AxumPath<String>,
) -> impl IntoResponse {
    let (processed_articles, downloaded_images, failed_images) =
        st.history_cold.backfill_week_images(&week_key).await;
    Json(json!({
        "ok": true,
        "weekKey": week_key,
        "processedArticles": processed_articles,
        "downloadedImages": downloaded_images,
        "failedImages": failed_images
    }))
}

async fn archive_cold_week(
    State(st): State<AppState>,
    AxumPath(week_key): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let exclude: Vec<String> = body
        .get("excludeArticleIds")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let clean_after = body
        .get("cleanStagingAfter")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    match st.history_cold.archive_cold_week(&week_key, &exclude, clean_after) {
        Ok(val) => Json(val).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn download_cold_week(
    State(st): State<AppState>,
    AxumPath(week_key): AxumPath<String>,
) -> Response {
    let Some((filename, path_str, _)) = st.db.get_cold_archive_record(&week_key) else {
        return json_err(StatusCode::NOT_FOUND, "尚未生成该周的冷归档文件");
    };
    match tokio::fs::read(&path_str).await {
        Ok(bytes) => zip_response(&filename, bytes),
        Err(_) => json_err(StatusCode::NOT_FOUND, "冷归档文件不存在"),
    }
}

async fn clean_cold_week_staging(
    State(st): State<AppState>,
    AxumPath(week_key): AxumPath<String>,
) -> impl IntoResponse {
    let (freed_bytes, cleared_articles) = st.db.clean_week_cold_staging(&week_key);
    Json(json!({
        "ok": true,
        "weekKey": week_key,
        "freedBytes": freed_bytes,
        "clearedArticles": cleared_articles
    }))
}

async fn open_cold_archive_dir(State(st): State<AppState>) -> impl IntoResponse {
    let _ = open::that(&st.db.cold_archives_dir);
    Json(json!({ "ok": true, "path": st.db.cold_archives_dir.to_string_lossy() }))
}

async fn get_lan_sync_status(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({ "ok": true, "status": st.history_cold.get_lan_sync_status() }))
}

async fn start_lan_sync(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let port = body.get("port").and_then(|v| v.as_u64()).unwrap_or(13457) as u16;
    match st.history_cold.start_lan_sync(port).await {
        Ok(status) => Json(json!({ "ok": true, "status": status })).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn stop_lan_sync(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({ "ok": true, "status": st.history_cold.stop_lan_sync() }))
}

// ---------- Favorites ----------
async fn list_fav_folders(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({ "ok": true, "items": st.db.list_favorite_folders() }))
}

async fn create_fav_folder(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let color = body.get("color").and_then(|v| v.as_str()).unwrap_or("#2563eb");
    match st.db.create_favorite_folder(name, color) {
        Ok(folder) => (StatusCode::CREATED, Json(json!({ "ok": true, "item": folder }))).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn update_fav_folder(
    State(st): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("");
    if name.trim().is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "收藏分组名称不能为空");
    }
    let color = body.get("color").and_then(|v| v.as_str());
    match st.db.update_favorite_folder(&id, name, color) {
        Ok(Some(item)) => Json(json!({ "ok": true, "item": item })).into_response(),
        Ok(None) => json_err(StatusCode::NOT_FOUND, "收藏分组不存在"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn delete_fav_folder(State(st): State<AppState>, AxumPath(id): AxumPath<String>) -> impl IntoResponse {
    Json(json!({ "ok": st.db.delete_favorite_folder(&id) }))
}

async fn fav_membership(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({ "ok": true, "map": st.db.get_favorite_membership_map() }))
}

async fn list_fav_articles(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let folder_id = q.get("folderId").map(|s| s.as_str());
    let query = q.get("q").map(|s| s.as_str());
    let items: Vec<FavoriteArticle> = st
        .db
        .list_favorite_articles_full(folder_id, query)
        .into_iter()
        .map(|f| f.summary)
        .collect();
    Json(json!({ "ok": true, "items": items }))
}

async fn save_fav_article(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let article_id = body.get("articleId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if article_id.is_empty() || title.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "缺少文章信息");
    }
    let req = SaveFavoriteRequest {
        folder_id: body.get("folderId").and_then(|v| v.as_str()).map(str::to_string),
        folder_name: body.get("folderName").and_then(|v| v.as_str()).map(str::to_string),
        article_id,
        title,
        source_id: body.get("sourceId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        source: body.get("source").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        img: body.get("img").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        date: body.get("date").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        url: body.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        content_html: body.get("contentHtml").and_then(|v| v.as_str()).map(str::to_string),
        note: body.get("note").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        include_images: body.get("includeImages").and_then(|v| v.as_bool()).unwrap_or(true),
        background_images: body.get("backgroundImages").and_then(|v| v.as_bool()).unwrap_or(false),
    };
    match st.downloads.save_favorite_with_auto_download(req).await {
        Ok(item) => (StatusCode::CREATED, Json(json!({ "ok": true, "item": item }))).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn move_fav_article(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let article_id = body.get("articleId").and_then(|v| v.as_str()).unwrap_or("");
    let from_f = body.get("fromFolderId").and_then(|v| v.as_str()).unwrap_or("");
    let to_f = body.get("toFolderId").and_then(|v| v.as_str()).unwrap_or("");
    if article_id.is_empty() || from_f.is_empty() || to_f.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "参数不完整");
    }
    match st.db.move_favorite_article(article_id, from_f, to_f) {
        Ok(ok) => Json(json!({ "ok": ok })).into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn remove_fav_article(
    State(st): State<AppState>,
    AxumPath(article_id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let folder_id = q.get("folderId").map(|s| s.as_str());
    Json(json!({ "ok": st.db.remove_favorite_article(&article_id, folder_id) }))
}

async fn export_fav_folder(
    State(st): State<AppState>,
    AxumPath(folder_id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let fmt = if q.get("format").map(|s| s == "html").unwrap_or(false) {
        "html"
    } else {
        "markdown"
    };
    match st.exporter.export_favorite_folder_zip(&folder_id, fmt).await {
        Ok((filename, bytes)) => zip_response(&filename, bytes),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

// ---------- Offline Cache & Downloads ----------
async fn list_offline_groups(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "items": st.db.list_offline_groups(),
        "offlineArticleIds": st.db.get_offline_article_ids()
    }))
}

async fn list_offline_articles(
    State(st): State<AppState>,
    AxumPath(group_id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let items: Vec<OfflineArticleSummary> = st
        .db
        .list_offline_articles_full(&group_id, q.get("q").map(|s| s.as_str()))
        .into_iter()
        .map(|a| a.summary)
        .collect();
    Json(json!({ "ok": true, "items": items }))
}

async fn clear_all_offline(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({ "ok": true, "deleted": st.db.clear_all_offline_cache() }))
}

async fn delete_offline_group(
    State(st): State<AppState>,
    AxumPath(group_id): AxumPath<String>,
) -> impl IntoResponse {
    Json(json!({ "ok": true, "deleted": st.db.delete_offline_group(&group_id) }))
}

async fn delete_offline_article(
    State(st): State<AppState>,
    AxumPath((group_id, article_id)): AxumPath<(String, String)>,
) -> impl IntoResponse {
    Json(json!({ "ok": st.db.delete_offline_article(&group_id, &article_id) }))
}

async fn export_offline_group(
    State(st): State<AppState>,
    AxumPath(group_id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let fmt = if q.get("format").map(|s| s == "html").unwrap_or(false) {
        "html"
    } else {
        "markdown"
    };
    match st.exporter.export_offline_group_zip(&group_id, fmt) {
        Ok((filename, bytes)) => zip_response(&filename, bytes),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e),
    }
}

async fn start_group_download(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let group_id = body.get("groupId").and_then(|v| v.as_str()).unwrap_or("");
    if group_id.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "缺少 groupId");
    }
    let group = match st.client.resolve_group(group_id).await {
        Ok(Some(g)) => g,
        Ok(None) => return json_err(StatusCode::NOT_FOUND, "目标分组不存在"),
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    let count = body.get("count").and_then(|v| v.as_u64()).unwrap_or(30) as usize;
    let include_images = body.get("includeImages").and_then(|v| v.as_bool()).unwrap_or(true);
    let force_refresh = body.get("forceRefresh").and_then(|v| v.as_bool()).unwrap_or(false);
    let job = st
        .downloads
        .start_group_download(group, count, include_images, force_refresh);
    (StatusCode::ACCEPTED, Json(json!({ "ok": true, "job": job }))).into_response()
}

async fn download_single_article(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let article_id = body.get("articleId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if article_id.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "缺少 articleId");
    }
    let group_id = body.get("groupId").and_then(|v| v.as_str()).unwrap_or("official:1");
    let group_name = body.get("groupName").and_then(|v| v.as_str()).unwrap_or("单篇缓存");
    let include_images = body.get("includeImages").and_then(|v| v.as_bool()).unwrap_or(true);
    let item_obj = body.get("item");
    let item = FeedItem {
        id: article_id.clone(),
        title: item_obj.and_then(|x| x.get("title")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
        source_id: item_obj.and_then(|x| x.get("sourceId")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
        source: item_obj.and_then(|x| x.get("source")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
        img: item_obj.and_then(|x| x.get("img")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
        date: item_obj.and_then(|x| x.get("date")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
        url: item_obj.and_then(|x| x.get("url")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
    };
    match st.downloads.download_single_article(group_id, group_name, &item, include_images).await {
        Ok((asset_count, total_bytes)) => Json(json!({
            "ok": true,
            "result": { "articleId": article_id, "assetCount": asset_count, "totalBytes": total_bytes }
        }))
        .into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn list_download_jobs(State(st): State<AppState>) -> impl IntoResponse {
    Json(json!({ "ok": true, "items": st.downloads.list_jobs() }))
}

async fn get_download_job(State(st): State<AppState>, AxumPath(job_id): AxumPath<String>) -> Response {
    match st.downloads.get_job(&job_id) {
        Some(job) => Json(json!({ "ok": true, "job": job })).into_response(),
        None => json_err(StatusCode::NOT_FOUND, "下载任务不存在"),
    }
}

async fn cancel_download_job(
    State(st): State<AppState>,
    AxumPath(job_id): AxumPath<String>,
) -> impl IntoResponse {
    Json(json!({ "ok": st.downloads.cancel_job(&job_id) }))
}

// ---------- Backup Export / Import ----------
async fn export_backup(State(st): State<AppState>) -> Response {
    let payload = st.db.export_backup();
    let stamp = Utc::now().format("%Y-%m-%d").to_string();
    let body = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".into());
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"rss-backup-{}.json\"", stamp),
            ),
        ],
        body,
    )
        .into_response()
}

async fn import_backup(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let mode_str = body
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("merge")
        .to_string();
    let replace = mode_str == "replace";
    let data_val = body.get("data").cloned().unwrap_or(body);
    let payload: BackupPayload = match serde_json::from_value(data_val) {
        Ok(p) => p,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "备份文件格式无效"),
    };
    match st.db.import_backup(payload, replace) {
        Ok(summary) => Json(json!({ "ok": true, "summary": summary, "mode": mode_str })).into_response(),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

fn zip_response(filename: &str, bytes: Vec<u8>) -> Response {
    let encoded = utf8_percent_encode(filename, NON_ALPHANUMERIC).to_string();
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/zip".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename*=UTF-8''{}", encoded),
            ),
        ],
        bytes,
    )
        .into_response()
}
