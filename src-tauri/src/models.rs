use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSource {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(rename = "type")]
    pub source_type: String,
    pub logo: String,
    pub full: i64,
    pub status: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomRssSourceRow {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub site_url: String,
    #[serde(default)]
    pub logo: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomRssItemRow {
    pub id: String,
    pub source_id: String,
    pub source_name: String,
    pub title: String,
    pub link: String,
    pub img: String,
    pub published_at: String,
    pub content_html: String,
    pub fetched_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialCollection {
    pub id: String,
    pub name: String,
    pub media: Option<String>,
    pub keyword: Option<String>,
    pub status: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewsGroup {
    pub id: String,
    pub kind: String, // "official" | "custom"
    pub name: String,
    pub media_ids: Vec<String>,
    pub keywords: Vec<String>,
    pub pinned: bool,
    pub pin_order: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_overridden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomGroupRow {
    pub id: String,
    pub name: String,
    pub media_ids: Vec<String>,
    pub keywords: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedGroupRow {
    pub group_id: String,
    pub pin_order: i64,
    pub pinned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialGroupOverrideRow {
    pub group_id: String,
    pub name: String,
    pub media_ids: Vec<String>,
    pub keywords: Vec<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedItem {
    pub id: String,
    pub title: String,
    pub source_id: String,
    pub source: String,
    pub img: String,
    pub date: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleDetail {
    pub id: String,
    pub title: String,
    pub source_id: String,
    pub source: String,
    pub date: String,
    pub url: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub img: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_offline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offline_group_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteFolder {
    pub id: String,
    pub name: String,
    pub color: String,
    pub count: i64,
    pub total_bytes: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineAsset {
    pub original_url: String,
    pub filename: String,
    pub bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteArticle {
    pub id: i64,
    pub folder_id: String,
    pub folder_name: String,
    pub article_id: String,
    pub title: String,
    pub source_id: String,
    pub source: String,
    pub img: String,
    pub local_cover: Option<String>,
    pub date: String,
    pub url: String,
    pub content_html: Option<String>,
    pub asset_count: usize,
    pub total_bytes: i64,
    pub note: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteArticleFull {
    #[serde(flatten)]
    pub summary: FavoriteArticle,
    pub assets: Vec<OfflineAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineArticleSummary {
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
    pub total_bytes: i64,
    pub asset_count: usize,
    pub downloaded_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineArticleFull {
    #[serde(flatten)]
    pub summary: OfflineArticleSummary,
    pub raw_html: String,
    pub offline_html: String,
    pub assets: Vec<OfflineAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineGroupSummary {
    pub group_id: String,
    pub group_name: String,
    pub article_count: i64,
    pub total_bytes: i64,
    pub last_downloaded_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadJob {
    pub job_id: String,
    pub group_id: String,
    pub group_name: String,
    pub status: String, // "running" | "completed" | "cancelled" | "failed"
    pub requested_count: usize,
    pub total_articles: usize,
    pub processed_articles: usize,
    pub downloaded_articles: usize,
    pub skipped_articles: usize,
    pub failed_articles: usize,
    pub downloaded_images: usize,
    pub total_bytes: i64,
    pub current_title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFavoriteArticle {
    pub folder_id: String,
    pub article_id: String,
    pub title: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub img: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub url: String,
    pub content_html: Option<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupReadHistory {
    pub article_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub published_at: String,
    #[serde(default)]
    pub first_read_at: String,
    #[serde(default)]
    pub last_read_at: String,
    #[serde(default)]
    pub read_count: i64,
    #[serde(default)]
    pub devices: Vec<String>,
    #[serde(default)]
    pub read_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColdImageMeta {
    pub sha1: String,
    pub ext: String,
    #[serde(default)]
    pub original_url: String,
    #[serde(default)]
    pub bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadHistoryItem {
    pub article_id: String,
    pub title: String,
    pub source_id: String,
    pub source: String,
    pub url: String,
    pub published_at: String,
    pub first_read_at: String,
    pub last_read_at: String,
    pub read_at: String,
    pub read_count: i64,
    pub char_count: i64,
    pub has_content: bool,
    pub has_cold_html: bool,
    pub cold_image_count: i64,
    pub cold_image_bytes: i64,
    pub cold_pending_images: bool,
    pub devices: Vec<String>,
    pub week_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadHistoryContent {
    pub article_id: String,
    pub content_text: String,
    pub image_urls: Vec<String>,
    pub saved_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySyncRecord {
    pub article_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub published_at: String,
    #[serde(default)]
    pub first_read_at: String,
    #[serde(default)]
    pub last_read_at: String,
    #[serde(default)]
    pub read_count: i64,
    #[serde(default)]
    pub char_count: i64,
    #[serde(default)]
    pub devices: Vec<String>,
    #[serde(default)]
    pub content_text: String,
    #[serde(default)]
    pub image_urls: Vec<String>,
    #[serde(default)]
    pub cold_pending_images: Option<bool>,
    #[serde(default)]
    pub cold_html: Option<String>,
    #[serde(default)]
    pub cold_images: Option<Vec<ColdImageMeta>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColdWeekSummary {
    pub week_key: String,
    pub date_range: String,
    pub article_count: i64,
    pub cold_html_count: i64,
    pub pending_image_articles: i64,
    pub image_count: i64,
    pub staging_bytes: i64,
    pub devices: std::collections::HashMap<String, i64>,
    pub archived_at: Option<String>,
    pub archive_filename: Option<String>,
    pub archive_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncStatus {
    pub running: bool,
    pub port: u16,
    pub pin: String,
    pub addresses: Vec<String>,
    pub received_articles: usize,
    pub received_images: usize,
    pub last_client_platform: Option<String>,
    pub last_sync_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColdStagingStats {
    pub html_count: usize,
    pub image_count: usize,
    pub total_bytes: i64,
    pub article_count: usize,
    pub content_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFolder {
    pub id: String,
    pub name: String,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

fn default_color() -> String {
    "#2563eb".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPayload {
    #[serde(default = "default_schema_version")]
    pub schema_version: i64,
    #[serde(default)]
    pub exported_at: String,
    #[serde(default)]
    pub custom_groups: Vec<CustomGroupRow>,
    #[serde(default)]
    pub pinned_groups: Vec<PinnedGroupRow>,
    #[serde(default)]
    pub official_group_overrides: Vec<OfficialGroupOverrideRow>,
    #[serde(default)]
    pub custom_rss_sources: Vec<CustomRssSourceRow>,
    #[serde(default)]
    pub favorite_folders: Vec<BackupFolder>,
    #[serde(default)]
    pub favorite_articles: Vec<BackupFavoriteArticle>,
    #[serde(default)]
    pub read_history: Vec<BackupReadHistory>,
}

fn default_schema_version() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub custom_groups: usize,
    pub pinned_groups: usize,
    pub favorite_folders: usize,
    pub favorite_articles: usize,
    pub read_history: usize,
}
