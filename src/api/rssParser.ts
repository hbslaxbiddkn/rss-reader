/**
 * Client-side RSS 2.0 / Atom 1.0 / RDF XML parser for Capacitor Android standalone mode.
 * Uses native DOMParser (zero extra bundle dependencies).
 */

export interface ParsedNativeRssItem {
  guidKey: string;
  title: string;
  link: string;
  img: string;
  publishedAt: string;
  contentHtml: string;
}

export interface ParsedNativeRssFeed {
  feedTitle: string;
  siteUrl: string;
  logo: string;
  items: ParsedNativeRssItem[];
}

function normalizeUrl(raw: string, base?: string): string {
  const t = (raw || '').trim();
  if (!t || t.startsWith('data:') || t.startsWith('javascript:')) return '';
  try {
    if (t.startsWith('//')) return new URL(`https:${t}`).toString();
    const u = base ? new URL(t, base) : new URL(t);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString();
  } catch {
    return '';
  }
}

function normalizeDate(raw: string): string {
  const t = (raw || '').trim();
  if (!t) return new Date().toISOString();
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function extractFirstImg(html: string, baseUrl: string): string {
  if (!html) return '';
  const m = html.match(/<img\b[^>]*?\b(?:src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  const raw = (m?.[1] || m?.[2] || '').trim();
  return raw ? normalizeUrl(raw, baseUrl) : '';
}

function deriveFavicon(siteUrl: string, feedUrl: string): string {
  try {
    return `${new URL(siteUrl || feedUrl).origin}/favicon.ico`;
  } catch {
    return '';
  }
}

function directChildText(parent: Element, localNames: string[]): string {
  const lowered = new Set(localNames.map((n) => n.toLowerCase()));
  for (const child of Array.from(parent.children)) {
    const ln = (child.localName || child.tagName || '').toLowerCase();
    const full = (child.tagName || '').toLowerCase();
    if (lowered.has(ln) || lowered.has(full)) {
      const txt = (child.textContent || '').trim();
      if (txt) return txt;
    }
  }
  return '';
}

function findMediaImg(parent: Element, baseUrl: string): string {
  for (const el of Array.from(parent.getElementsByTagName('*'))) {
    const tag = (el.tagName || '').toLowerCase();
    const ln = (el.localName || '').toLowerCase();
    if (tag === 'enclosure') {
      const tp = (el.getAttribute('type') || '').toLowerCase();
      const u = el.getAttribute('url') || '';
      if (u && (!tp || tp.startsWith('image/'))) {
        const norm = normalizeUrl(u, baseUrl);
        if (norm) return norm;
      }
    } else if (tag === 'media:thumbnail' || tag === 'media:content' || ln === 'thumbnail') {
      const u = el.getAttribute('url') || '';
      if (u) {
        const norm = normalizeUrl(u, baseUrl);
        if (norm) return norm;
      }
    }
  }
  return '';
}

export function parseRssOrAtomXmlClient(xmlText: string, feedUrl: string): ParsedNativeRssFeed {
  const trimmed = (xmlText || '').trim();
  if (!trimmed) throw new Error('订阅源返回内容为空');

  const parser = new DOMParser();
  let doc = parser.parseFromString(trimmed, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    // Strip leading BOM / stray text before first '<' and retry once
    const firstTag = trimmed.indexOf('<');
    if (firstTag > 0) {
      doc = parser.parseFromString(trimmed.slice(firstTag), 'text/xml');
    }
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error('订阅源 XML 格式解析失败，请确认链接为有效 RSS / Atom 地址');
    }
  }

  const root = doc.documentElement;
  if (!root) throw new Error('该地址不是有效的 RSS 或 Atom 订阅源');
  const rootName = (root.localName || root.tagName || '').toLowerCase();

  let hostFallback = feedUrl;
  let originFallback = '';
  try {
    const u = new URL(feedUrl);
    hostFallback = u.hostname;
    originFallback = u.origin;
  } catch {
    // ignore
  }

  // Atom 1.0
  if (rootName === 'feed') {
    const feedTitle = directChildText(root, ['title']) || hostFallback;
    const links = Array.from(root.children).filter(
      (c) => (c.localName || c.tagName || '').toLowerCase() === 'link'
    );
    const altLink =
      links.find((l) => l.getAttribute('rel') === 'alternate')?.getAttribute('href') ||
      links.find((l) => l.getAttribute('rel') !== 'self')?.getAttribute('href') ||
      links[0]?.getAttribute('href') ||
      '';
    const siteUrl = normalizeUrl(altLink, feedUrl) || originFallback;
    const rawIcon = directChildText(root, ['icon', 'logo']);
    const logo = normalizeUrl(rawIcon, siteUrl) || deriveFavicon(siteUrl, feedUrl);

    const entries = Array.from(root.children).filter(
      (c) => (c.localName || c.tagName || '').toLowerCase() === 'entry'
    );
    const items: ParsedNativeRssItem[] = [];
    for (const entry of entries.slice(0, 80)) {
      const title = directChildText(entry, ['title']);
      const eLinks = Array.from(entry.children).filter(
        (c) => (c.localName || c.tagName || '').toLowerCase() === 'link'
      );
      const rawHref =
        eLinks.find((l) => l.getAttribute('rel') === 'alternate')?.getAttribute('href') ||
        eLinks[0]?.getAttribute('href') ||
        eLinks[0]?.textContent?.trim() ||
        '';
      const link = normalizeUrl(rawHref, siteUrl);
      const guid = directChildText(entry, ['id']) || link || title;
      const dateRaw = directChildText(entry, ['published', 'updated']);
      const contentHtml = directChildText(entry, ['content', 'summary']);
      const img = findMediaImg(entry, link || siteUrl) || extractFirstImg(contentHtml, link || siteUrl);

      if (title || link) {
        items.push({
          guidKey: guid,
          title: title || link,
          link,
          img,
          publishedAt: normalizeDate(dateRaw),
          contentHtml:
            contentHtml ||
            (link ? `<p><a href="${link}" target="_blank" rel="noopener">查看原文</a></p>` : ''),
        });
      }
    }
    return { feedTitle, siteUrl, logo, items };
  }

  // RSS 2.0 / RDF
  if (rootName !== 'rss' && rootName !== 'rdf' && rootName !== 'channel') {
    throw new Error('该地址不是有效的 RSS 或 Atom 订阅源');
  }

  const channel =
    rootName === 'channel'
      ? root
      : Array.from(root.children).find((c) => (c.localName || c.tagName || '').toLowerCase() === 'channel') || root;

  const feedTitle = directChildText(channel, ['title']) || hostFallback;
  const siteUrl = normalizeUrl(directChildText(channel, ['link']), feedUrl) || originFallback;
  const imageEl = Array.from(channel.children).find(
    (c) => (c.localName || c.tagName || '').toLowerCase() === 'image'
  );
  const rawImg = imageEl ? directChildText(imageEl, ['url']) : '';
  const logo = normalizeUrl(rawImg, siteUrl) || deriveFavicon(siteUrl, feedUrl);

  const itemEls = Array.from(doc.getElementsByTagName('item'));
  const items: ParsedNativeRssItem[] = [];
  for (const el of itemEls.slice(0, 80)) {
    const title = directChildText(el, ['title']);
    const rawLink = directChildText(el, ['link']);
    const link = normalizeUrl(rawLink, siteUrl);
    const guid = directChildText(el, ['guid']) || link || title;
    const dateRaw = directChildText(el, ['pubDate', 'dc:date', 'date']);
    const contentHtml = directChildText(el, ['content:encoded', 'encoded', 'description']);
    const img = findMediaImg(el, link || siteUrl) || extractFirstImg(contentHtml, link || siteUrl);

    if (title || link) {
      items.push({
        guidKey: guid,
        title: title || link,
        link,
        img,
        publishedAt: normalizeDate(dateRaw),
        contentHtml:
          contentHtml ||
          (link ? `<p><a href="${link}" target="_blank" rel="noopener">查看原文</a></p>` : ''),
      });
    }
  }

  return { feedTitle, siteUrl, logo, items };
}
