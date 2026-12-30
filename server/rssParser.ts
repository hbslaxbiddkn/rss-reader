import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { isSafePublicHttpUrl, normalizeHttpUrl } from './downloadManager.js';
import type { CustomRssItemRow } from './types.js';

export interface ParsedRssFeed {
  feedTitle: string;
  siteUrl: string;
  logo: string;
  items: Array<{
    guidKey: string;
    title: string;
    link: string;
    img: string;
    publishedAt: string;
    contentHtml: string;
  }>;
}

const RSS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 RSSReader/1.0';

export function buildRssItemId(sourceId: string, guidKey: string): string {
  const shortSource = sourceId.replace(/^rss:/, '');
  const hash = crypto.createHash('sha1').update(`${sourceId}::${guidKey}`).digest('hex').slice(0, 12);
  return `rss:${shortSource}:${hash}`;
}

export function normalizeRssDate(raw: string): string {
  const t = (raw || '').trim();
  if (!t) return new Date().toISOString();
  const parsed = new Date(t);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return new Date().toISOString();
}

function extractFirstImgFromHtml(html: string, baseUrl: string): string {
  if (!html) return '';
  const m = html.match(/<img\b[^>]*?\b(?:src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  const raw = (m?.[1] || m?.[2] || '').trim();
  if (!raw) return '';
  return normalizeHttpUrl(raw, baseUrl) || '';
}

function deriveFavicon(siteUrl: string, feedUrl: string): string {
  try {
    const u = new URL(siteUrl || feedUrl);
    return `${u.origin}/favicon.ico`;
  } catch {
    return '';
  }
}

export function parseRssOrAtomXml(xml: string, feedUrl: string): ParsedRssFeed {
  const trimmed = (xml || '').trim();
  if (!trimmed) {
    throw new Error('订阅源返回内容为空');
  }
  const $ = cheerio.load(trimmed, { xmlMode: true });

  // Detect Atom 1.0 (<feed><entry>) vs RSS 2.0 / RDF (<channel><item> or <item>)
  const atomEntries = $('feed > entry');
  const rssItems = $('rss > channel > item, channel > item, rdf\\:RDF > item, item');

  if (atomEntries.length === 0 && rssItems.length === 0) {
    // Check if it's a valid empty RSS/Atom root vs non-feed HTML page
    const hasRoot = $('rss, feed, channel, rdf\\:RDF').length > 0;
    if (!hasRoot) {
      throw new Error('该地址不是有效的 RSS 或 Atom 订阅源');
    }
  }

  const isAtom = atomEntries.length > 0 || ($('feed').length > 0 && rssItems.length === 0);

  if (isAtom) {
    const feed = $('feed').first();
    const feedTitle = feed.children('title').first().text().trim() || new URL(feedUrl).hostname;
    const altLink =
      feed.children('link[rel="alternate"]').first().attr('href') ||
      feed.children('link:not([rel="self"])').first().attr('href') ||
      feed.children('link').first().attr('href') ||
      '';
    const siteUrl = normalizeHttpUrl(altLink, feedUrl) || new URL(feedUrl).origin;
    const rawIcon = feed.children('icon').first().text().trim() || feed.children('logo').first().text().trim();
    const logo = normalizeHttpUrl(rawIcon, siteUrl) || deriveFavicon(siteUrl, feedUrl);

    const items: ParsedRssFeed['items'] = [];
    atomEntries.each((_, el) => {
      const node = $(el);
      const title = node.children('title').first().text().trim();
      const linkHref =
        node.children('link[rel="alternate"]').first().attr('href') ||
        node.children('link').first().attr('href') ||
        node.children('link').first().text().trim() ||
        '';
      const link = normalizeHttpUrl(linkHref, siteUrl) || '';
      const guid = node.children('id').first().text().trim() || link || title;
      const dateRaw =
        node.children('published').first().text().trim() ||
        node.children('updated').first().text().trim() ||
        '';
      const contentHtml =
        node.children('content').first().text().trim() ||
        node.children('summary').first().text().trim() ||
        '';
      const mediaThumb =
        node.find('media\\:thumbnail, media\\:content').first().attr('url') || '';
      const img =
        normalizeHttpUrl(mediaThumb, link || siteUrl) ||
        extractFirstImgFromHtml(contentHtml, link || siteUrl);

      if (title || link) {
        items.push({
          guidKey: guid,
          title: title || link,
          link,
          img,
          publishedAt: normalizeRssDate(dateRaw),
          contentHtml: contentHtml || (link ? `<p><a href="${link}" target="_blank" rel="noopener">查看原文</a></p>` : ''),
        });
      }
    });

    return { feedTitle, siteUrl, logo, items: items.slice(0, 80) };
  }

  // RSS 2.0 / RDF
  const channel = $('channel').first();
  const feedTitle = channel.children('title').first().text().trim() || new URL(feedUrl).hostname;
  const siteLink = channel.children('link').first().text().trim();
  const siteUrl = normalizeHttpUrl(siteLink, feedUrl) || new URL(feedUrl).origin;
  const rawImg = channel.children('image').children('url').first().text().trim();
  const logo = normalizeHttpUrl(rawImg, siteUrl) || deriveFavicon(siteUrl, feedUrl);

  const items: ParsedRssFeed['items'] = [];
  rssItems.each((_, el) => {
    const node = $(el);
    const title = node.children('title').first().text().trim();
    const rawLink = node.children('link').first().text().trim() || node.children('link').first().attr('href') || '';
    const link = normalizeHttpUrl(rawLink, siteUrl) || '';
    const guid = node.children('guid').first().text().trim() || link || title;
    const dateRaw =
      node.children('pubDate').first().text().trim() ||
      node.children('dc\\:date').first().text().trim() ||
      node.children('date').first().text().trim() ||
      '';
    const encoded = node.children('content\\:encoded').first().text().trim();
    const desc = node.children('description').first().text().trim();
    const contentHtml = encoded || desc || '';

    let img = '';
    const enc = node.children('enclosure').first();
    if (enc.length) {
      const encType = (enc.attr('type') || '').toLowerCase();
      const encUrl = enc.attr('url') || '';
      if (!encType || encType.startsWith('image/')) {
        img = normalizeHttpUrl(encUrl, link || siteUrl) || '';
      }
    }
    if (!img) {
      const mt = node.find('media\\:thumbnail, media\\:content').first().attr('url') || '';
      if (mt) img = normalizeHttpUrl(mt, link || siteUrl) || '';
    }
    if (!img) {
      img = extractFirstImgFromHtml(contentHtml, link || siteUrl);
    }

    if (title || link) {
      items.push({
        guidKey: guid,
        title: title || link,
        link,
        img,
        publishedAt: normalizeRssDate(dateRaw),
        contentHtml: contentHtml || (link ? `<p><a href="${link}" target="_blank" rel="noopener">查看原文</a></p>` : ''),
      });
    }
  });

  return { feedTitle, siteUrl, logo, items: items.slice(0, 80) };
}

export async function fetchAndParseRssFeed(feedUrl: string): Promise<ParsedRssFeed> {
  if (!isSafePublicHttpUrl(feedUrl)) {
    throw new Error('请输入有效的 http:// 或 https:// 公共网络 RSS 地址');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(feedUrl, {
      method: 'GET',
      headers: {
        'User-Agent': RSS_UA,
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.8',
      },
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      throw new Error(`订阅源请求失败 (HTTP ${res.status})`);
    }
    const xml = await res.text();
    return parseRssOrAtomXml(xml, feedUrl);
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('连接订阅源超时，请检查地址或网络代理');
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

export function toCustomRssItemRows(
  sourceId: string,
  sourceName: string,
  parsed: ParsedRssFeed
): CustomRssItemRow[] {
  const now = new Date().toISOString();
  return parsed.items.map((it) => ({
    id: buildRssItemId(sourceId, it.guidKey),
    sourceId,
    sourceName,
    title: it.title,
    link: it.link,
    img: it.img,
    publishedAt: it.publishedAt,
    contentHtml: it.contentHtml,
    fetchedAt: now,
  }));
}
