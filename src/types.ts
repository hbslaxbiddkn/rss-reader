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
  localCover?: string | null;
  date: string;
  url: string;
  contentHtml: string | null;
  assetCount: number;
  totalBytes: number;
  note: string;
  createdAt: string;
}

export interface OfflineGroupSummary {
  groupId: string;
  groupName: string;
  articleCount: number;
  totalBytes: number;
  lastDownloadedAt: string;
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

export type ActiveTab = 'feed' | 'favorites' | 'settings' | 'custom-groups';
export type ThemeMode = 'light' | 'paper' | 'dark';
export type FontScale = 'sm' | 'md' | 'lg' | 'xl';
