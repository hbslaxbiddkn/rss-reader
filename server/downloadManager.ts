import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type { AppDatabase } from './db.js';
import type { YinRssClient } from './yinrssClient.js';
import type { DownloadJob, FavoriteArticle, FeedItem, NewsGroup, OfflineAsset, SavedDownloadArticleSummary } from './types.js';

const IMAGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface StartDownloadOptions {
  group: NewsGroup;
  count: number;
  includeImages: boolean;
  forceRefresh?: boolean;
}

export class DownloadManager {
  private db: AppDatabase;
  private client: YinRssClient;
  private jobs = new Map<string, DownloadJob>();
  private controllers = new Map<string, AbortController>();

  constructor(db: AppDatabase, client: YinRssClient) {
    this.db = db;
    this.client = client;
  }

  listJobs(): DownloadJob[] {
    return Array.from(this.jobs.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getJob(jobId: string): DownloadJob | null {
    return this.jobs.get(jobId) ?? null;
  }

  cancelJob(jobId: string): boolean {
    const ctrl = this.controllers.get(jobId);
    const job = this.jobs.get(jobId);
    if (!ctrl || !job || job.status !== 'running') return false;
    ctrl.abort();
    job.status = 'cancelled';
    job.finishedAt = new Date().toISOString();
    return true;
  }

  startGroupDownload(options: StartDownloadOptions): DownloadJob {
    // If an active job for the same group already runs, return it
    for (const existing of this.jobs.values()) {
      if (existing.groupId === options.group.id && existing.status === 'running') {
        return existing;
      }
    }

    const requestedCount = Math.max(1, Math.min(200, Math.floor(options.count || 30)));
    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const job: DownloadJob = {
      jobId,
      groupId: options.group.id,
      groupName: options.group.name,
      status: 'running',
      requestedCount,
      totalArticles: 0,
      processedArticles: 0,
      downloadedArticles: 0,
      skippedArticles: 0,
      failedArticles: 0,
      downloadedImages: 0,
      totalBytes: 0,
      currentTitle: '正在获取分组文章列表…',
      startedAt: new Date().toISOString(),
    };

    const controller = new AbortController();
    this.jobs.set(jobId, job);
    this.controllers.set(jobId, controller);

    // Keep job history tidy
    if (this.jobs.size > 40) {
      const oldest = Array.from(this.jobs.values())
        .filter((j) => j.status !== 'running')
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0];
      if (oldest) this.jobs.delete(oldest.jobId);
    }

    void this.runGroupDownloadJob(job, options, controller.signal);
    return job;
  }

  private async runGroupDownloadJob(
    job: DownloadJob,
    options: StartDownloadOptions,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const feedItems = await this.fetchFeedBatch(options.group, job.requestedCount, signal);
      if (signal.aborted) {
        job.status = 'cancelled';
        job.finishedAt = new Date().toISOString();
        return;
      }

      job.totalArticles = feedItems.length;
      if (feedItems.length === 0) {
        job.status = 'completed';
        job.currentTitle = '该分组暂无可下载文章';
        job.finishedAt = new Date().toISOString();
        return;
      }

      const concurrency = 4;
      let cursor = 0;

      const worker = async () => {
        while (cursor < feedItems.length) {
          if (signal.aborted) return;
          const idx = cursor++;
          const item = feedItems[idx];
          job.currentTitle = item.title;

          try {
            if (!options.forceRefresh && this.db.hasOfflineArticle(options.group.id, item.id)) {
              job.skippedArticles++;
              job.processedArticles++;
              continue;
            }

            const result = await this.downloadAndStoreArticle(
              options.group.id,
              options.group.name,
              item,
              options.includeImages,
              signal
            );
            job.downloadedArticles++;
            job.downloadedImages += result.assetCount;
            job.totalBytes += result.totalBytes;
          } catch (err) {
            if (signal.aborted) return;
            job.failedArticles++;
          } finally {
            if (!signal.aborted) {
              job.processedArticles++;
            }
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, feedItems.length) }, () => worker()));

      if (signal.aborted) {
        job.status = 'cancelled';
      } else {
        job.status = 'completed';
        job.currentTitle = `完成：新增 ${job.downloadedArticles} 篇，跳过 ${job.skippedArticles} 篇`;
      }
      job.finishedAt = new Date().toISOString();
    } catch (err) {
      if (signal.aborted) {
        job.status = 'cancelled';
      } else {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
      }
      job.finishedAt = new Date().toISOString();
    } finally {
      this.controllers.delete(job.jobId);
    }
  }

  private async fetchFeedBatch(group: NewsGroup, targetCount: number, signal: AbortSignal): Promise<FeedItem[]> {
    const seen = new Set<string>();
    const results: FeedItem[] = [];
    let cursorId: string | undefined;
    let guard = 0;

    while (results.length < targetCount && guard < 12) {
      if (signal.aborted) break;
      guard++;
      const pageLimit = Math.min(50, targetCount - results.length + 5);
      const batch = await this.client.getFeed({
        limit: pageLimit,
        cursorId,
        mediaIds: group.mediaIds,
        keywords: group.keywords,
      });

      if (batch.length === 0) break;

      let added = 0;
      for (const item of batch) {
        if (!item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        results.push(item);
        added++;
        if (results.length >= targetCount) break;
      }

      const lastId = batch[batch.length - 1]?.id;
      if (!lastId || lastId === cursorId || added === 0) break;
      cursorId = lastId;
    }

    return results;
  }

  async downloadSingleArticle(input: {
    groupId: string;
    groupName: string;
    articleId: string;
    item?: Partial<FeedItem>;
    includeImages?: boolean;
  }): Promise<{ articleId: string; assetCount: number; totalBytes: number }> {
    const feedItem: FeedItem = {
      id: String(input.articleId),
      title: input.item?.title || '',
      sourceId: input.item?.sourceId || '',
      source: input.item?.source || '',
      img: input.item?.img || '',
      date: input.item?.date || '',
      url: input.item?.url || '',
    };
    const res = await this.downloadAndStoreArticle(
      input.groupId,
      input.groupName,
      feedItem,
      input.includeImages !== false
    );
    return { articleId: feedItem.id, ...res };
  }

  async saveArticleToDownloadFolder(input: {
    folderId?: string;
    folderName?: string;
    articleId: string;
    item?: Partial<FeedItem>;
    includeImages?: boolean;
  }): Promise<SavedDownloadArticleSummary> {
    const articleId = String(input.articleId);
    // Reuse existing offline cache or existing saved download if present to avoid re-fetching
    const existingSaved = this.db.getSavedDownloadArticle(articleId);
    const existingOffline = this.db.getOfflineArticle(articleId);
    const reuse = existingSaved || existingOffline;

    if (reuse && reuse.offlineHtml) {
      return this.db.saveDownloadedArticle({
        folderId: input.folderId,
        folderName: input.folderName,
        articleId,
        title: reuse.title || input.item?.title || `文章 ${articleId}`,
        sourceId: reuse.sourceId || input.item?.sourceId || '',
        source: reuse.source || input.item?.source || '',
        img: reuse.img || input.item?.img || '',
        localCover: reuse.localCover,
        date: reuse.date || input.item?.date || '',
        url: reuse.url || input.item?.url || '',
        rawHtml: reuse.rawHtml,
        offlineHtml: reuse.offlineHtml,
        assets: reuse.assets,
        totalBytes: reuse.totalBytes,
      });
    }

    const fetched = await this.fetchAndLocalizeArticle(
      {
        id: articleId,
        title: input.item?.title || '',
        sourceId: input.item?.sourceId || '',
        source: input.item?.source || '',
        img: input.item?.img || '',
        date: input.item?.date || '',
        url: input.item?.url || '',
      },
      input.includeImages !== false
    );

    return this.db.saveDownloadedArticle({
      folderId: input.folderId,
      folderName: input.folderName,
      ...fetched,
    });
  }

  async saveFavoriteWithAutoDownload(input: {
    folderId?: string;
    folderName?: string;
    articleId: string;
    title: string;
    sourceId?: string;
    source?: string;
    img?: string;
    date?: string;
    url?: string;
    contentHtml?: string | null;
    note?: string;
    includeImages?: boolean;
    backgroundImages?: boolean;
  }): Promise<FavoriteArticle> {
    const articleId = String(input.articleId);
    const includeImages = input.includeImages !== false;

    // 1. Reuse existing localized copy from favorite_articles or offline_articles when available
    const existingFav = this.db.getFavoriteArticleFull(articleId);
    const existingOffline = this.db.getOfflineArticle(articleId);

    if (existingFav && existingFav.contentHtml && (existingFav.assets.length > 0 || existingFav.totalBytes > 0)) {
      return this.db.saveFavoriteArticle({
        folderId: input.folderId,
        folderName: input.folderName,
        articleId,
        title: input.title || existingFav.title,
        sourceId: input.sourceId || existingFav.sourceId,
        source: input.source || existingFav.source,
        img: input.img || existingFav.img,
        localCover: existingFav.localCover,
        date: input.date || existingFav.date,
        url: input.url || existingFav.url,
        contentHtml: existingFav.contentHtml,
        assets: existingFav.assets,
        totalBytes: existingFav.totalBytes,
        note: input.note ?? '',
      });
    }

    if (existingOffline && existingOffline.offlineHtml) {
      return this.db.saveFavoriteArticle({
        folderId: input.folderId,
        folderName: input.folderName,
        articleId,
        title: input.title || existingOffline.title,
        sourceId: input.sourceId || existingOffline.sourceId,
        source: input.source || existingOffline.source,
        img: input.img || existingOffline.img,
        localCover: existingOffline.localCover,
        date: input.date || existingOffline.date,
        url: input.url || existingOffline.url,
        contentHtml: existingOffline.offlineHtml,
        assets: existingOffline.assets,
        totalBytes: existingOffline.totalBytes,
        note: input.note ?? '',
      });
    }

    // 2. Otherwise localize full text & images automatically (graceful offline fallback if detail fetch fails)
    let rawHtml = typeof input.contentHtml === 'string' ? input.contentHtml : '';
    let title = input.title || '';
    let sourceId = input.sourceId || '';
    let source = input.source || '';
    let date = input.date || '';
    let url = input.url || '';
    const img = input.img || '';

    if (!rawHtml) {
      try {
        const detail = await this.client.getDetail(articleId);
        rawHtml = detail.content || '';
        title = title || detail.title || `文章 ${articleId}`;
        sourceId = sourceId || detail.sourceId || '';
        source = source || detail.source || '';
        date = date || detail.date || '';
        url = url || detail.url || '';
      } catch {
        // Offline fallback: save metadata without crashing favorite action
      }
    }

    // Instant-save path: persist already-loaded HTML immediately and hydrate images in background
    if (input.backgroundImages && rawHtml) {
      const htmlBytes = Buffer.byteLength(rawHtml, 'utf8');
      const saved = this.db.saveFavoriteArticle({
        folderId: input.folderId,
        folderName: input.folderName,
        articleId,
        title: title || `文章 ${articleId}`,
        sourceId,
        source,
        img,
        localCover: null,
        date,
        url,
        contentHtml: rawHtml,
        assets: [],
        totalBytes: htmlBytes,
        note: input.note ?? '',
      });

      const needsImgWork = includeImages && (Boolean(img) || /<img\b/i.test(rawHtml));
      if (needsImgWork) {
        void (async () => {
          try {
            const localized = await this.localizeHtmlAssets(
              {
                id: articleId,
                title: title || `文章 ${articleId}`,
                sourceId,
                source,
                img,
                date,
                url,
              },
              rawHtml,
              true
            );
            this.db.updateFavoriteArticleMedia(articleId, {
              localCover: localized.localCover,
              contentHtml: localized.offlineHtml,
              assets: localized.assets,
              totalBytes: localized.totalBytes,
            });
          } catch {
            // Non-fatal: full text HTML is already persisted safely
          }
        })();
      }
      return saved;
    }

    const localized = await this.localizeHtmlAssets(
      {
        id: articleId,
        title: title || `文章 ${articleId}`,
        sourceId,
        source,
        img,
        date,
        url,
      },
      rawHtml,
      includeImages
    );

    return this.db.saveFavoriteArticle({
      folderId: input.folderId,
      folderName: input.folderName,
      articleId,
      title: localized.title,
      sourceId: localized.sourceId,
      source: localized.source,
      img: localized.img,
      localCover: localized.localCover,
      date: localized.date,
      url: localized.url,
      contentHtml: localized.offlineHtml,
      assets: localized.assets,
      totalBytes: localized.totalBytes,
      note: input.note ?? '',
    });
  }

  private async fetchAndLocalizeArticle(
    item: FeedItem,
    includeImages: boolean,
    signal?: AbortSignal
  ): Promise<{
    articleId: string;
    title: string;
    sourceId: string;
    source: string;
    img: string;
    localCover: string | null;
    date: string;
    url: string;
    rawHtml: string;
    offlineHtml: string;
    assets: OfflineAsset[];
    totalBytes: number;
  }> {
    const detail = await this.client.getDetail(item.id);
    return this.localizeHtmlAssets(
      {
        id: item.id,
        title: detail.title || item.title || `文章 ${item.id}`,
        sourceId: detail.sourceId || item.sourceId || '',
        source: detail.source || item.source || '',
        img: item.img || '',
        date: detail.date || item.date || '',
        url: detail.url || item.url || '',
      },
      detail.content || '',
      includeImages,
      signal
    );
  }

  private async localizeHtmlAssets(
    item: FeedItem,
    rawHtml: string,
    includeImages: boolean,
    signal?: AbortSignal
  ): Promise<{
    articleId: string;
    title: string;
    sourceId: string;
    source: string;
    img: string;
    localCover: string | null;
    date: string;
    url: string;
    rawHtml: string;
    offlineHtml: string;
    assets: OfflineAsset[];
    totalBytes: number;
  }> {
    const title = item.title || `文章 ${item.id}`;
    const sourceId = item.sourceId || '';
    const source = item.source || '';
    const date = item.date || '';
    const url = item.url || '';

    const assets: OfflineAsset[] = [];
    const urlToFile = new Map<string, OfflineAsset>();

    let localCover: string | null = null;
    if (includeImages && item.img) {
      const coverUrl = normalizeHttpUrl(item.img, url);
      if (coverUrl) {
        const saved = await this.downloadImageToDisk(coverUrl, signal);
        if (saved) {
          localCover = `/offline-media/${saved.filename}`;
          urlToFile.set(coverUrl, saved);
          assets.push(saved);
        }
      }
    }

    const $ = cheerio.load(rawHtml, null, false);
    const imgElements = $('img').toArray();
    const pendingUrls: Array<{ el: (typeof imgElements)[number]; normalized: string }> = [];

    for (const el of imgElements) {
      const node = $(el);
      const rawSrc =
        node.attr('src') ||
        node.attr('data-src') ||
        node.attr('data-original') ||
        node.attr('data-actualsrc') ||
        '';
      if (rawSrc.startsWith('/offline-media/')) {
        const existingName = path.basename(rawSrc);
        const fullPath = path.join(this.db.mediaDir, existingName);
        if (fs.existsSync(fullPath)) {
          const stat = fs.statSync(fullPath);
          assets.push({ originalUrl: rawSrc, filename: existingName, bytes: stat.size });
        }
        continue;
      }
      const normalized = normalizeHttpUrl(rawSrc, url);
      if (normalized) {
        pendingUrls.push({ el, normalized });
      }
    }

    if (includeImages && pendingUrls.length > 0) {
      const uniqueUrls = Array.from(new Set(pendingUrls.map((p) => p.normalized))).slice(0, 40);
      await runWithLimit(uniqueUrls, 4, async (imgUrl) => {
        if (signal?.aborted) return;
        if (urlToFile.has(imgUrl)) return;
        const saved = await this.downloadImageToDisk(imgUrl, signal);
        if (saved) {
          urlToFile.set(imgUrl, saved);
          assets.push(saved);
        }
      });
    }

    for (const { el, normalized } of pendingUrls) {
      const node = $(el);
      const saved = urlToFile.get(normalized);
      if (saved) {
        node.attr('src', `/offline-media/${saved.filename}`);
        node.removeAttr('srcset');
        node.removeAttr('data-src');
        node.removeAttr('data-original');
      } else {
        node.attr('src', normalized);
      }
      node.attr('referrerpolicy', 'no-referrer');
      node.attr('loading', 'lazy');
    }

    const offlineHtml = $.html();
    const htmlBytes = Buffer.byteLength(offlineHtml, 'utf8');
    const assetBytes = assets.reduce((sum, a) => sum + a.bytes, 0);
    const totalBytes = htmlBytes + assetBytes;

    return {
      articleId: item.id,
      title,
      sourceId,
      source,
      img: item.img || '',
      localCover,
      date,
      url,
      rawHtml,
      offlineHtml,
      assets,
      totalBytes,
    };
  }

  private async downloadAndStoreArticle(
    groupId: string,
    groupName: string,
    item: FeedItem,
    includeImages: boolean,
    signal?: AbortSignal
  ): Promise<{ assetCount: number; totalBytes: number }> {
    const localized = await this.fetchAndLocalizeArticle(item, includeImages, signal);

    this.db.saveOfflineArticle({
      groupId,
      groupName,
      ...localized,
    });

    return { assetCount: localized.assets.length, totalBytes: localized.totalBytes };
  }

  private async downloadImageToDisk(imgUrl: string, signal?: AbortSignal): Promise<OfflineAsset | null> {
    if (!isSafePublicHttpUrl(imgUrl)) return null;

    const hash = crypto.createHash('sha1').update(imgUrl).digest('hex');
    const existing = findExistingHashedFile(this.db.mediaDir, hash);
    if (existing) {
      const stat = fs.statSync(path.join(this.db.mediaDir, existing));
      return { originalUrl: imgUrl, filename: existing, bytes: stat.size };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const res = await fetch(imgUrl, {
        method: 'GET',
        headers: {
          'User-Agent': IMAGE_UA,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      if (!res.ok) return null;

      const contentLength = Number(res.headers.get('content-length') || 0);
      if (contentLength > MAX_IMAGE_BYTES) return null;

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.startsWith('image/') && !contentType.includes('octet-stream')) {
        return null;
      }

      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) return null;

      const ext = guessImageExt(contentType, imgUrl);
      const filename = `${hash}${ext}`;
      const fullPath = path.join(this.db.mediaDir, filename);
      fs.writeFileSync(fullPath, buf);

      return { originalUrl: imgUrl, filename, bytes: buf.length };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }
}

export function normalizeHttpUrl(raw: string, base?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) return null;
  try {
    if (trimmed.startsWith('//')) {
      return new URL(`https:${trimmed}`).toString();
    }
    const parsed = base ? new URL(trimmed, base) : new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isSafePublicHttpUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function guessImageExt(contentType: string, url: string): string {
  if (contentType.includes('png')) return '.png';
  if (contentType.includes('webp')) return '.webp';
  if (contentType.includes('gif')) return '.gif';
  if (contentType.includes('svg')) return '.svg';
  if (contentType.includes('avif')) return '.avif';
  if (contentType.includes('jpeg') || contentType.includes('jpg')) return '.jpg';

  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg', '.avif'].includes(ext)) {
      return ext === '.jpeg' ? '.jpg' : ext;
    }
  } catch {
    // fallback
  }
  return '.jpg';
}

function findExistingHashedFile(mediaDir: string, hash: string): string | null {
  for (const ext of ['.jpg', '.png', '.webp', '.gif', '.svg', '.avif']) {
    const candidate = `${hash}${ext}`;
    if (fs.existsSync(path.join(mediaDir, candidate))) {
      return candidate;
    }
  }
  return null;
}

async function runWithLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}
