import type { AppDatabase } from './db.js';
import { fetchAndParseRssFeed, toCustomRssItemRows } from './rssParser.js';
import type { ArticleDetail, CustomRssSourceRow, FeedItem, MediaSource, NewsGroup, OfficialCollection } from './types.js';

const DEFAULT_BASE_URL = 'https://api.yinrss.com';
const DEFAULT_UA = 'YinRss/1.2.7';

const BLOCKED_SOURCE_IDS = new Set(['114']);
const BLOCKED_SOURCE_NAMES = new Set(['香港01']);

function isBlockedSource(id: string | undefined, name: string | undefined): boolean {
  const sid = String(id || '').trim();
  const sname = String(name || '').trim();
  return BLOCKED_SOURCE_IDS.has(sid) || BLOCKED_SOURCE_NAMES.has(sname);
}

function customSourceToMedia(s: CustomRssSourceRow): MediaSource {
  return {
    id: s.id,
    name: s.name,
    url: s.url,
    type: 'rss',
    logo: s.logo,
    full: 1,
    status: 1,
    custom: true,
  };
}

interface YinRssEnvelope<T> {
  errno?: number;
  code?: number;
  error?: string;
  message?: string;
  msg?: string;
  data?: T;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

export class YinRssClient {
  readonly baseUrl: string;
  private db: AppDatabase;
  private sourcesCache: CacheEntry<MediaSource[]> | null = null;
  private collectionsCache: CacheEntry<OfficialCollection[]> | null = null;
  private detailCache = new Map<string, CacheEntry<ArticleDetail>>();
  private customRssFetchedAt = new Map<string, number>();

  constructor(db: AppDatabase, baseUrl?: string) {
    this.db = db;
    this.baseUrl = (baseUrl || process.env.YINRSS_API_BASE || DEFAULT_BASE_URL).replace(/\/$/, '');
  }

  private async requestJson<T>(endpoint: string, params?: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(`${this.baseUrl}${endpoint}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': DEFAULT_UA,
          },
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (!res.ok) {
          throw new Error(`上游接口返回 HTTP ${res.status}`);
        }
        const json = (await res.json()) as YinRssEnvelope<T>;
        const errno = json.errno ?? json.code ?? 0;
        if (errno !== 0) {
          throw new Error(json.error || json.message || json.msg || `上游返回错误码 ${errno}`);
        }
        return json.data as T;
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async getSources(forceRefresh = false): Promise<{ items: MediaSource[]; stale: boolean }> {
    const customItems = this.db.listCustomRssSources().map(customSourceToMedia);
    const now = Date.now();
    if (!forceRefresh && this.sourcesCache && this.sourcesCache.expiresAt > now) {
      return { items: [...customItems, ...this.sourcesCache.data], stale: false };
    }

    try {
      const raw = await this.requestJson<Array<Record<string, unknown>>>('/source');
      const items: MediaSource[] = (Array.isArray(raw) ? raw : [])
        .map((s) => ({
          id: String(s.id ?? ''),
          name: String(s.name ?? ''),
          url: String(s.url ?? ''),
          type: String(s.type ?? 'rss'),
          logo: String(s.logo ?? ''),
          full: Number(s.full ?? 0),
          status: Number(s.status ?? 1),
        }))
        .filter((s) => s.id && s.name && s.status !== 0 && !isBlockedSource(s.id, s.name));

      this.sourcesCache = { data: items, expiresAt: now + 15 * 60 * 1000 };
      this.db.setUpstreamCache('sources', items);
      return { items: [...customItems, ...items], stale: false };
    } catch (err) {
      const cached = this.db.getUpstreamCache<MediaSource[]>('sources');
      if (cached) {
        const filtered = cached.payload.filter((s) => !isBlockedSource(s.id, s.name));
        return { items: [...customItems, ...filtered], stale: true };
      }
      if (customItems.length > 0) {
        return { items: customItems, stale: true };
      }
      throw err;
    }
  }

  async addCustomRssSource(input: { url: string; name?: string }): Promise<{
    item: MediaSource;
    fetchedCount: number;
  }> {
    const feedUrl = String(input.url || '').trim();
    const parsed = await fetchAndParseRssFeed(feedUrl);
    const finalName = (input.name || '').trim() || parsed.feedTitle || feedUrl;
    const saved = this.db.upsertCustomRssSource({
      name: finalName,
      url: feedUrl,
      siteUrl: parsed.siteUrl,
      logo: parsed.logo,
    });
    const rows = toCustomRssItemRows(saved.id, saved.name, parsed);
    if (rows.length > 0) {
      this.db.saveCustomRssItems(saved.id, rows);
    }
    this.customRssFetchedAt.set(saved.id, Date.now());
    return { item: customSourceToMedia(saved), fetchedCount: rows.length };
  }

  deleteCustomRssSource(id: string): boolean {
    this.customRssFetchedAt.delete(id);
    return this.db.deleteCustomRssSource(id);
  }

  private async refreshCustomRssSource(source: CustomRssSourceRow, force = false): Promise<void> {
    const last = this.customRssFetchedAt.get(source.id) || 0;
    if (!force && Date.now() - last < 5 * 60 * 1000) {
      return;
    }
    try {
      const parsed = await fetchAndParseRssFeed(source.url);
      const rows = toCustomRssItemRows(source.id, source.name, parsed);
      if (rows.length > 0) {
        this.db.saveCustomRssItems(source.id, rows);
      }
      this.customRssFetchedAt.set(source.id, Date.now());
    } catch {
      // Fall back silently to already-cached items in custom_rss_items
    }
  }

  async getCollections(forceRefresh = false): Promise<{ items: OfficialCollection[]; stale: boolean }> {
    const now = Date.now();
    if (!forceRefresh && this.collectionsCache && this.collectionsCache.expiresAt > now) {
      return { items: this.collectionsCache.data, stale: false };
    }

    try {
      const raw = await this.requestJson<Array<Record<string, unknown>>>('/collection');
      const items: OfficialCollection[] = (Array.isArray(raw) ? raw : [])
        .map((c) => ({
          id: String(c.id ?? ''),
          name: String(c.name ?? ''),
          media: c.media ? String(c.media) : null,
          keyword: c.keyword ? String(c.keyword) : null,
          status: Number(c.status ?? 1),
        }))
        .filter((c) => c.id && c.name && c.status !== 0);

      this.collectionsCache = { data: items, expiresAt: now + 15 * 60 * 1000 };
      this.db.setUpstreamCache('collections', items);
      return { items, stale: false };
    } catch (err) {
      const cached = this.db.getUpstreamCache<OfficialCollection[]>('collections');
      if (cached) {
        return { items: cached.payload, stale: true };
      }
      throw err;
    }
  }

  async getUnifiedGroups(forceRefresh = false): Promise<{ groups: NewsGroup[]; stale: boolean }> {
    const { items: collections, stale } = await this.getCollections(forceRefresh);
    const customGroups = this.db.listCustomGroups();
    const pinnedList = this.db.listPinnedGroups();
    const overrides = this.db.listOfficialGroupOverrides();
    const pinMap = new Map(pinnedList.map((p) => [p.groupId, p.pinOrder]));
    const overrideMap = new Map(overrides.map((o) => [o.groupId, o]));

    const officialGroups: NewsGroup[] = collections.map((c) => {
      const id = `official:${c.id}`;
      const ov = overrideMap.get(id);
      if (ov) {
        return {
          id,
          kind: 'official',
          name: ov.name,
          mediaIds: ov.mediaIds.filter((mid) => !BLOCKED_SOURCE_IDS.has(mid)),
          keywords: ov.keywords,
          pinned: pinMap.has(id),
          pinOrder: pinMap.get(id) ?? 999999,
          isOverridden: true,
          updatedAt: ov.updatedAt,
        };
      }
      return {
        id,
        kind: 'official',
        name: c.name,
        mediaIds: splitCsv(c.media).filter((mid) => !BLOCKED_SOURCE_IDS.has(mid)),
        keywords: splitCsv(c.keyword),
        pinned: pinMap.has(id),
        pinOrder: pinMap.get(id) ?? 999999,
        isOverridden: false,
      };
    });

    const userGroups: NewsGroup[] = customGroups.map((g) => ({
      id: g.id,
      kind: 'custom',
      name: g.name,
      mediaIds: g.mediaIds.filter((mid) => !BLOCKED_SOURCE_IDS.has(mid)),
      keywords: g.keywords,
      pinned: pinMap.has(g.id),
      pinOrder: pinMap.get(g.id) ?? 999999,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    }));

    return { groups: [...officialGroups, ...userGroups], stale };
  }

  async resolveGroup(groupId: string): Promise<NewsGroup | null> {
    const { groups } = await this.getUnifiedGroups(false);
    return groups.find((g) => g.id === groupId) ?? null;
  }

  async getFeed(options: {
    limit?: number;
    cursorId?: string;
    mediaIds?: string[];
    keywords?: string[];
  }): Promise<FeedItem[]> {
    const limit = Math.max(1, Math.min(100, Number(options.limit || 25)));
    const cleanedMedia = (options.mediaIds || []).filter((id) => !BLOCKED_SOURCE_IDS.has(id));
    const customMediaIds = cleanedMedia.filter((id) => id.startsWith('rss:'));
    const upstreamMediaIds = cleanedMedia.filter((id) => !id.startsWith('rss:'));
    const hasExplicitMedia = options.mediaIds !== undefined && options.mediaIds.length > 0;
    const kwList = (options.keywords || []).map((k) => k.trim().toLowerCase()).filter(Boolean);

    // Fetch custom RSS feeds if requested
    let customFeedItems: FeedItem[] = [];
    if (customMediaIds.length > 0 && (!options.cursorId || upstreamMediaIds.length === 0)) {
      const customSources = customMediaIds
        .map((id) => this.db.getCustomRssSource(id))
        .filter((s): s is CustomRssSourceRow => Boolean(s));
      await Promise.all(
        customSources.map((s) => this.refreshCustomRssSource(s, !options.cursorId && upstreamMediaIds.length === 0))
      );
      let rows = this.db.listCustomRssItems(customMediaIds, 150);
      if (kwList.length > 0) {
        rows = rows.filter((r) => {
          const hay = `${r.title} ${r.sourceName}`.toLowerCase();
          return kwList.some((k) => hay.includes(k));
        });
      }
      customFeedItems = rows.map((r) => ({
        id: r.id,
        title: r.title,
        sourceId: r.sourceId,
        source: r.sourceName,
        img: r.img,
        date: r.publishedAt,
        url: r.link,
      }));
    }

    // Pure custom RSS feed mode (e.g., clicking a manually added RSS source or a custom-only group)
    if (hasExplicitMedia && upstreamMediaIds.length === 0 && customMediaIds.length > 0) {
      let startIdx = 0;
      if (options.cursorId) {
        const idx = customFeedItems.findIndex((x) => x.id === options.cursorId);
        startIdx = idx >= 0 ? idx + 1 : customFeedItems.length;
      }
      return customFeedItems.slice(startIdx, startIdx + limit);
    }

    const params: Record<string, string | number | undefined> = {
      limit,
      id: options.cursorId && !options.cursorId.startsWith('rss:') ? options.cursorId : undefined,
      media: upstreamMediaIds.length > 0 ? upstreamMediaIds.join(',') : undefined,
      keyword: options.keywords && options.keywords.length > 0 ? options.keywords.join(',') : undefined,
    };

    const raw = await this.requestJson<Array<Record<string, unknown>>>('/feed', params);
    const upstreamItems: FeedItem[] = (Array.isArray(raw) ? raw : [])
      .map((it) => ({
        id: String(it.id ?? ''),
        title: String(it.title ?? ''),
        sourceId: String(it.sourceId ?? ''),
        source: String(it.source ?? ''),
        img: String(it.img ?? ''),
        date: String(it.date ?? ''),
        url: String(it.url ?? ''),
      }))
      .filter((it) => !isBlockedSource(it.sourceId, it.source));

    if (customFeedItems.length === 0 || options.cursorId) {
      return upstreamItems;
    }

    // Merge first page of mixed group sorted by publish date descending
    return [...customFeedItems.slice(0, limit), ...upstreamItems].sort(
      (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime()
    );
  }

  /**
   * Fast scoped keyword search strictly within the given mediaIds.
   * Scans the media-only stream in 50-item pages (~0.5s/page) and filters locally,
   * avoiding upstream /feed media+keyword SQL OR semantics and 15s full-table scans.
   */
  async searchFeedInMedia(options: {
    mediaIds: string[];
    search: string;
    cursorId?: string;
    targetMatches?: number;
    maxScanPages?: number;
  }): Promise<{ items: FeedItem[]; nextCursor: string | null }> {
    const terms = options.search
      .trim()
      .toLowerCase()
      .split(/[\s,，]+/)
      .filter(Boolean);
    const matches = (title: string, source: string) => {
      if (terms.length === 0) return true;
      const hay = `${title} ${source}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    };

    const targetMatches = Math.max(1, Math.min(50, Number(options.targetMatches || 20)));
    const maxScanPages = Math.max(1, Math.min(12, Number(options.maxScanPages || 8)));
    const cleanedMedia = options.mediaIds.filter((id) => !BLOCKED_SOURCE_IDS.has(id));
    const customMediaIds = cleanedMedia.filter((id) => id.startsWith('rss:'));
    const upstreamMediaIds = cleanedMedia.filter((id) => !id.startsWith('rss:'));

    let customMatches: FeedItem[] = [];
    if (customMediaIds.length > 0 && (!options.cursorId || upstreamMediaIds.length === 0)) {
      const customSources = customMediaIds
        .map((id) => this.db.getCustomRssSource(id))
        .filter((s): s is CustomRssSourceRow => Boolean(s));
      await Promise.all(
        customSources.map((s) => this.refreshCustomRssSource(s, !options.cursorId && upstreamMediaIds.length === 0))
      );
      const rows = this.db
        .listCustomRssItems(customMediaIds, 150)
        .filter((r) => matches(r.title, r.sourceName));
      customMatches = rows.map((r) => ({
        id: r.id,
        title: r.title,
        sourceId: r.sourceId,
        source: r.sourceName,
        img: r.img,
        date: r.publishedAt,
        url: r.link,
      }));
    }

    if (upstreamMediaIds.length === 0) {
      let startIdx = 0;
      if (options.cursorId) {
        const idx = customMatches.findIndex((x) => x.id === options.cursorId);
        startIdx = idx >= 0 ? idx + 1 : customMatches.length;
      }
      const page = customMatches.slice(startIdx, startIdx + targetMatches);
      return {
        items: page,
        nextCursor: startIdx + targetMatches < customMatches.length && page.length > 0 ? page[page.length - 1].id : null,
      };
    }

    const mediaParam = upstreamMediaIds.join(',');
    let scanCursor = options.cursorId && !options.cursorId.startsWith('rss:') ? options.cursorId : undefined;
    let exhausted = false;
    const matched: FeedItem[] = [];
    const seen = new Set<string>();

    for (let page = 0; page < maxScanPages; page++) {
      const raw = await this.requestJson<Array<Record<string, unknown>>>('/feed', {
        limit: 50,
        id: scanCursor,
        media: mediaParam,
      });
      const list = Array.isArray(raw) ? raw : [];
      if (list.length === 0) {
        exhausted = true;
        break;
      }
      const lastRawId = String(list[list.length - 1]?.id ?? '');
      if (!lastRawId || lastRawId === scanCursor) {
        exhausted = true;
        break;
      }
      scanCursor = lastRawId;

      for (const it of list) {
        const item: FeedItem = {
          id: String(it.id ?? ''),
          title: String(it.title ?? ''),
          sourceId: String(it.sourceId ?? ''),
          source: String(it.source ?? ''),
          img: String(it.img ?? ''),
          date: String(it.date ?? ''),
          url: String(it.url ?? ''),
        };
        if (!item.id || seen.has(item.id) || isBlockedSource(item.sourceId, item.source)) continue;
        if (matches(item.title, item.source)) {
          seen.add(item.id);
          matched.push(item);
        }
      }

      if (matched.length >= targetMatches) {
        break;
      }
    }

    const merged =
      customMatches.length > 0 && !options.cursorId
        ? [...customMatches.filter((c) => !seen.has(c.id)), ...matched].sort(
            (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime()
          )
        : matched;

    return {
      items: merged,
      nextCursor: exhausted ? null : scanCursor || null,
    };
  }

  async getDetail(articleId: string): Promise<ArticleDetail> {
    const key = String(articleId);
    if (key.startsWith('rss:')) {
      const hit = this.db.getCustomRssItem(key);
      if (hit) {
        return {
          id: hit.id,
          title: hit.title,
          sourceId: hit.sourceId,
          source: hit.sourceName,
          date: hit.publishedAt,
          url: hit.link,
          img: hit.img,
          content: hit.contentHtml,
        };
      }
      throw new Error('未找到该自定义 RSS 文章缓存');
    }

    const now = Date.now();
    const cached = this.detailCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const raw = await this.requestJson<Record<string, unknown>>('/detail', { id: key });
    const detail: ArticleDetail = {
      id: String(raw?.id ?? key),
      title: String(raw?.title ?? ''),
      sourceId: String(raw?.sourceId ?? ''),
      source: String(raw?.source ?? ''),
      date: String(raw?.date ?? ''),
      url: String(raw?.url ?? ''),
      content: String(raw?.content ?? ''),
    };

    if (this.detailCache.size > 300) {
      const oldestKey = this.detailCache.keys().next().value;
      if (oldestKey) this.detailCache.delete(oldestKey);
    }
    this.detailCache.set(key, { data: detail, expiresAt: now + 10 * 60 * 1000 });
    return detail;
  }
}

function splitCsv(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
