export interface MediaSource {
  id: string;
  name: string;
  url: string;
  type: string;
  logo: string;
  full: number;
  status: number;
  custom?: boolean;
}

export interface CustomRssSourceRow {
  id: string;
  name: string;
  url: string;
  siteUrl: string;
  logo: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomRssItemRow {
  id: string;
  sourceId: string;
  sourceName: string;
  title: string;
  link: string;
  img: string;
  publishedAt: string;
  contentHtml: string;
  fetchedAt: string;
}

export interface OfficialCollection {
  id: string;
  name: string;
  media: string | null;
  keyword: string | null;
  status: number;
}

export interface NewsGroup {
  id: string;
  kind: 'official' | 'custom';
  name: string;
  mediaIds: string[];
  keywords: string[];
  pinned: boolean;
  pinOrder: number;
  isOverridden?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface FeedItem {
  id: string;
  title: string;
  sourceId: string;
  source: string;
  img: string;
  date: string;
  url: string;
}

export interface ArticleDetail {
  id: string;
  title: string;
  sourceId: string;
  source: string;
  date: string;
  url: string;
  content: string;
  img?: string;
  isOffline?: boolean;
  offlineGroupId?: string;
}

export interface FavoriteFolder {
  id: string;
  name: string;
  color: string;
  count: number;
  totalBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface FavoriteArticle {
  id: number;
  folderId: string;
  folderName: string;
  articleId: string;
  title: string;
  sourceId: string;
  source: string;
  img: string;
  localCover: string | null;
  date: string;
  url: string;
  contentHtml: string | null;
  assetCount: number;
  totalBytes: number;
  note: string;
  createdAt: string;
}

export interface FavoriteArticleFull extends FavoriteArticle {
  assets: OfflineAsset[];
}

export interface OfflineAsset {
  originalUrl: string;
  filename: string;
  bytes: number;
}

export interface OfflineArticleSummary {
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
  totalBytes: number;
  assetCount: number;
  downloadedAt: string;
}

export interface OfflineArticleFull extends OfflineArticleSummary {
  rawHtml: string;
  offlineHtml: string;
  assets: OfflineAsset[];
}

export interface OfflineGroupSummary {
  groupId: string;
  groupName: string;
  articleCount: number;
  totalBytes: number;
  lastDownloadedAt: string;
}

export interface DownloadFolder {
  id: string;
  name: string;
  color: string;
  count: number;
  totalBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface SavedDownloadArticleSummary {
  id: number;
  folderId: string;
  folderName: string;
  articleId: string;
  title: string;
  sourceId: string;
  source: string;
  img: string;
  localCover: string | null;
  date: string;
  url: string;
  totalBytes: number;
  assetCount: number;
  downloadedAt: string;
}

export interface SavedDownloadArticleFull extends SavedDownloadArticleSummary {
  rawHtml: string;
  offlineHtml: string;
  assets: OfflineAsset[];
}

export interface DownloadJob {
  jobId: string;
  groupId: string;
  groupName: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  requestedCount: number;
  totalArticles: number;
  processedArticles: number;
  downloadedArticles: number;
  skippedArticles: number;
  failedArticles: number;
  downloadedImages: number;
  totalBytes: number;
  currentTitle: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface BackupPayload {
  schemaVersion: number;
  exportedAt: string;
  customGroups: Array<{
    id: string;
    name: string;
    mediaIds: string[];
    keywords: string[];
    createdAt: string;
    updatedAt: string;
  }>;
  pinnedGroups: Array<{
    groupId: string;
    pinOrder: number;
    pinnedAt: string;
  }>;
  officialGroupOverrides?: Array<{
    groupId: string;
    name: string;
    mediaIds: string[];
    keywords: string[];
    updatedAt: string;
  }>;
  customRssSources?: CustomRssSourceRow[];
  favoriteFolders: Array<{
    id: string;
    name: string;
    color: string;
    createdAt: string;
    updatedAt: string;
  }>;
  downloadFolders?: Array<{
    id: string;
    name: string;
    color: string;
    createdAt: string;
    updatedAt: string;
  }>;
  favoriteArticles: Array<{
    folderId: string;
    articleId: string;
    title: string;
    sourceId: string;
    source: string;
    img: string;
    date: string;
    url: string;
    contentHtml: string | null;
    note: string;
    createdAt: string;
  }>;
  readHistory: Array<{
    articleId: string;
    title: string;
    source: string;
    sourceId?: string;
    url?: string;
    publishedAt?: string;
    firstReadAt?: string;
    lastReadAt?: string;
    readCount?: number;
    devices?: string[];
    readAt: string;
  }>;
}

export interface ColdImageMeta {
  sha1: string;
  ext: string;
  originalUrl: string;
  bytes: number;
}

export interface ReadHistoryItem {
  articleId: string;
  title: string;
  sourceId: string;
  source: string;
  url: string;
  publishedAt: string;
  firstReadAt: string;
  lastReadAt: string;
  readAt: string;
  readCount: number;
  charCount: number;
  hasContent: boolean;
  hasColdHtml: boolean;
  coldImageCount: number;
  coldImageBytes: number;
  coldPendingImages: boolean;
  devices: string[];
  weekKey: string;
}

export interface ReadHistoryContent {
  articleId: string;
  contentText: string;
  imageUrls: string[];
  savedAt: string;
}

export interface HistorySyncRecord {
  articleId: string;
  title: string;
  sourceId: string;
  source: string;
  url: string;
  publishedAt: string;
  firstReadAt: string;
  lastReadAt: string;
  readCount: number;
  charCount: number;
  devices: string[];
  contentText: string;
  imageUrls: string[];
  coldPendingImages?: boolean;
  coldHtml?: string | null;
  coldImages?: ColdImageMeta[];
}

export interface ColdWeekSummary {
  weekKey: string;
  dateRange: string;
  articleCount: number;
  coldHtmlCount: number;
  pendingImageArticles: number;
  imageCount: number;
  stagingBytes: number;
  devices: Record<string, number>;
  archivedAt: string | null;
  archiveFilename: string | null;
  archivePath: string | null;
}

export interface LanSyncStatus {
  running: boolean;
  port: number;
  pin: string;
  addresses: string[];
  receivedArticles: number;
  receivedImages: number;
  lastClientPlatform: string | null;
  lastSyncAt: string | null;
}

export interface ColdStagingStats {
  htmlCount: number;
  imageCount: number;
  totalBytes: number;
  articleCount: number;
  contentCount: number;
}
