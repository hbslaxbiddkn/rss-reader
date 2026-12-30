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
    readAt: string;
  }>;
}
