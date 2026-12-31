/**
 * Standalone native Capacitor (Android/iOS) API driver.
 * Uses CapacitorHttp to talk directly to upstream RSS aggregation endpoints (no CORS),
 * IndexedDB for all groups/favorites/offline articles/images,
 * and fflate + Capacitor Filesystem/Share for ZIP & JSON export directly on device!
 */
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import type {
  ArticleDetail,
  ColdImageMeta,
  ColdStagingStats,
  ColdWeekSummary,
  DownloadJob,
  FavoriteArticle,
  FavoriteFolder,
  FeedItem,
  HistorySyncRecord,
  MediaSource,
  NewsGroup,
  OfflineArticleSummary,
  OfflineGroupSummary,
  ReadHistoryContent,
  ReadHistoryItem,
} from '../types';
import { extractPlainTextAndImages } from '../utils/historyText';
import {
  nativeStorage,
  type NativeCustomRssItem,
  type NativeCustomRssSource,
  type NativeOfflineAsset,
} from './nativeStorage';
import { parseRssOrAtomXmlClient } from './rssParser';

const BLOCKED_SOURCE_IDS = new Set(['114']);
const BLOCKED_SOURCE_NAMES = new Set(['香港01']);

function isBlockedSource(id?: string, name?: string): boolean {
  return BLOCKED_SOURCE_IDS.has(String(id || '').trim()) || BLOCKED_SOURCE_NAMES.has(String(name || '').trim());
}

function customSourceToMedia(s: NativeCustomRssSource): MediaSource {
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

const MOBILE_IMAGE_UA = () =>
  Capacitor.getPlatform() === 'ios'
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    : 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

function isShareCancelledError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /cancel/i.test(msg);
}

async function shareLocalFile(opts: {
  uri: string;
  title: string;
  text?: string;
  dialogTitle: string;
}): Promise<void> {
  try {
    if (Capacitor.getPlatform() === 'ios') {
      // On iOS, passing only `files` ensures UIActivityViewController offers "Save to Files" / AirDrop cleanly
      await Share.share({
        title: opts.title,
        files: [opts.uri],
      });
    } else {
      await Share.share({
        title: opts.title,
        text: opts.text,
        url: opts.uri,
        dialogTitle: opts.dialogTitle,
      });
    }
  } catch (err) {
    if (!isShareCancelledError(err)) throw err;
  }
}

const API_BASE = 'https://api.yinrss.com';
const APP_UA = 'YinRss/1.2.7';

interface OfficialCollection {
  id: string;
  name: string;
  media: string | null;
  keyword: string | null;
  status: number;
}

const memSources: { data: MediaSource[] | null; exp: number } = { data: null, exp: 0 };
const memCollections: { data: OfficialCollection[] | null; exp: number } = { data: null, exp: 0 };
const memDetails = new Map<string, { data: ArticleDetail; exp: number }>();
const blobUrlCache = new Map<string, string>();
const blobUrlToFilename = new Map<string, string>();
const customRssFetchedAt = new Map<string, number>();
const jobs = new Map<string, DownloadJob>();
const jobAbortFlags = new Map<string, { cancelled: boolean }>();

async function httpGetJson<T>(endpoint: string, params?: Record<string, string | number | undefined>): Promise<T> {
  const qs: Record<string, string> = {};
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs[k] = String(v);
    }
  }

  let lastErr: unknown;
  const retryDelays = [400, 1000];
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const res = await CapacitorHttp.get({
        url: `${API_BASE}${endpoint}`,
        params: qs,
        headers: {
          Accept: 'application/json',
          'User-Agent': APP_UA,
        },
        connectTimeout: 15000,
        readTimeout: 30000,
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`上游接口返回 HTTP ${res.status}`);
      }
      let parsed: unknown = res.data;
      if (typeof parsed === 'string') {
        const trimmed = parsed.trim();
        if (!trimmed) throw new Error('上游返回空响应');
        parsed = JSON.parse(trimmed);
      }
      if (Array.isArray(parsed)) {
        return parsed as T;
      }
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('上游返回数据格式异常');
      }
      const obj = parsed as Record<string, unknown>;
      const errno = Number(obj.errno ?? obj.code ?? 0);
      if (errno !== 0) {
        throw new Error(String(obj.error || obj.message || obj.msg || `上游返回错误码 ${errno}`));
      }
      if (obj.data === undefined) {
        throw new Error('上游响应缺少 data 字段');
      }
      return obj.data as T;
    } catch (err) {
      lastErr = err;
      if (attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function splitCsv(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function sha1BytesHex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const buf = await crypto.subtle.digest('SHA-1', copy.buffer);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fallback deterministic 40-hex digest when SubtleCrypto is unavailable
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 16777619);
    h2 ^= bytes[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 2246822519);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0') +
    bytes.length.toString(16).padStart(8, '0')
  ).padEnd(40, '0');
}

async function sha1Hex(text: string): Promise<string> {
  return sha1BytesHex(new TextEncoder().encode(text));
}

async function downloadColdImageNative(url: string): Promise<ColdImageMeta | null> {
  try {
    const res = await CapacitorHttp.get({
      url,
      responseType: 'blob',
      headers: {
        'User-Agent': MOBILE_IMAGE_UA(),
        Accept: 'image/*,*/*;q=0.8',
      },
      connectTimeout: 8000,
      readTimeout: 8000,
    });
    if (res.status < 200 || res.status >= 300 || typeof res.data !== 'string') return null;
    const rawB64 = (res.data.includes(',') ? res.data.split(',').pop() || '' : res.data).replace(/\s+/g, '');
    const bytes = base64ToUint8(rawB64);
    if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) return null;
    const rawMime =
      Object.entries(res.headers || {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || 'image/jpeg';
    const mime = String(rawMime).split(';')[0].trim() || 'image/jpeg';
    const ext = guessExt(mime, url).replace(/^\./, '') || 'jpg';
    const sha1 = await sha1BytesHex(bytes);
    if (!(await nativeStorage.hasColdImage(sha1, ext))) {
      await nativeStorage.writeColdImageBase64(sha1, ext, rawB64);
    }
    return { sha1, ext, originalUrl: url, bytes: bytes.byteLength };
  } catch {
    return null;
  }
}

function normalizeUrl(raw: string, base?: string): string | null {
  const t = (raw || '').trim();
  if (!t || t.startsWith('data:') || t.startsWith('javascript:')) return null;
  try {
    if (t.startsWith('//')) return new URL(`https:${t}`).toString();
    const u = base ? new URL(t, base) : new URL(t);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function base64ToUint8(b64: string): Uint8Array {
  const cleaned = (b64.includes(',') ? b64.split(',').pop() || '' : b64).replace(/\s+/g, '');
  const bin = atob(cleaned);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function guessExt(mime: string, url: string): string {
  const m = mime.toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  if (m.includes('svg')) return '.svg';
  const match = url.match(/\.(jpg|jpeg|png|webp|gif|svg)(?:[?#]|$)/i);
  if (match) return match[1].toLowerCase() === 'jpeg' ? '.jpg' : `.${match[1].toLowerCase()}`;
  return '.jpg';
}

async function resolveMediaBlobUrl(filename: string): Promise<string | null> {
  if (blobUrlCache.has(filename)) return blobUrlCache.get(filename)!;
  const rec = await nativeStorage.getMediaBlob(filename);
  if (!rec || !rec.bytes) return null;
  const srcBytes = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes as ArrayBuffer);
  if (srcBytes.byteLength === 0) return null;
  const safeBytes = new Uint8Array(srcBytes.byteLength);
  safeBytes.set(srcBytes);
  const url = URL.createObjectURL(new Blob([safeBytes.buffer], { type: rec.mimeType || 'image/jpeg' }));
  blobUrlCache.set(filename, url);
  blobUrlToFilename.set(url, filename);
  return url;
}

async function hydrateOfflineHtml(html: string, assets?: NativeOfflineAsset[]): Promise<string> {
  const matches = Array.from(html.matchAll(/\/offline-media\/([a-zA-Z0-9._-]+)/g));
  if (matches.length === 0) return html;
  const fallbackByFilename = new Map<string, string>();
  if (assets) {
    for (const a of assets) {
      if (a.filename && a.originalUrl && /^https?:\/\//i.test(a.originalUrl)) {
        fallbackByFilename.set(a.filename, a.originalUrl);
      }
    }
  }
  let result = html;
  const unique = Array.from(new Set(matches.map((m) => m[1])));
  for (const fname of unique) {
    const blobUrl = await resolveMediaBlobUrl(fname);
    if (blobUrl) {
      result = result.split(`/offline-media/${fname}`).join(blobUrl);
    } else if (fallbackByFilename.has(fname)) {
      result = result.split(`/offline-media/${fname}`).join(fallbackByFilename.get(fname)!);
    }
  }
  return result;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await worker(items[idx]);
      }
    })
  );
}

async function downloadImageNative(url: string): Promise<NativeOfflineAsset | null> {
  try {
    const hash = await sha1Hex(url);
    const exts = ['.jpg', '.png', '.webp', '.gif', '.svg'];
    const hits = await Promise.all(exts.map((ext) => nativeStorage.getMediaBlob(`${hash}${ext}`)));
    const existing = hits.find((h) => Boolean(h));
    if (existing) {
      return { originalUrl: url, filename: existing.filename, bytes: existing.bytes.byteLength };
    }

    const res = await CapacitorHttp.get({
      url,
      responseType: 'blob',
      headers: {
        'User-Agent': MOBILE_IMAGE_UA(),
        Accept: 'image/*,*/*;q=0.8',
      },
      connectTimeout: 8000,
      readTimeout: 8000,
    });

    if (res.status < 200 || res.status >= 300 || typeof res.data !== 'string') return null;
    const bytes = base64ToUint8(res.data);
    if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) return null;

    const rawMime =
      Object.entries(res.headers || {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ||
      'image/jpeg';
    const mime = String(rawMime).split(';')[0].trim() || 'image/jpeg';
    const ext = guessExt(mime, url);
    const filename = `${hash}${ext}`;
    await nativeStorage.saveMediaBlob({ filename, mimeType: mime, bytes });
    return { originalUrl: url, filename, bytes: bytes.byteLength };
  } catch {
    return null;
  }
}

async function localizeHtmlAssetsNative(
  item: FeedItem,
  rawHtml: string,
  includeImages: boolean,
  flag?: { cancelled: boolean }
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
  assets: NativeOfflineAsset[];
  totalBytes: number;
}> {
  const title = item.title || `文章 ${item.id}`;
  const sourceId = item.sourceId || '';
  const source = item.source || '';
  const date = item.date || '';
  const url = item.url || '';

  const assets: NativeOfflineAsset[] = [];
  const urlToAsset = new Map<string, NativeOfflineAsset>();

  let localCover: string | null = null;
  if (includeImages && item.img) {
    const coverInput = blobUrlToFilename.has(item.img)
      ? `/offline-media/${blobUrlToFilename.get(item.img)!}`
      : item.img;
    if (coverInput.startsWith('/offline-media/')) {
      const existingName = coverInput.split('/').pop() || '';
      const existingBlob = existingName ? await nativeStorage.getMediaBlob(existingName) : null;
      if (existingBlob) {
        localCover = coverInput;
        assets.push({ originalUrl: coverInput, filename: existingBlob.filename, bytes: existingBlob.bytes.byteLength });
      }
    } else {
      const coverNorm = normalizeUrl(coverInput, url);
      if (coverNorm) {
        const saved = await downloadImageNative(coverNorm);
        if (saved) {
          localCover = `/offline-media/${saved.filename}`;
          urlToAsset.set(coverNorm, saved);
          assets.push(saved);
        }
      }
    }
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');
  const imgNodes = Array.from(doc.querySelectorAll('img'));
  const pending: Array<{ el: HTMLImageElement; norm: string }> = [];
  for (const el of imgNodes) {
    const rawAttr =
      el.getAttribute('src') ||
      el.getAttribute('data-src') ||
      el.getAttribute('data-original') ||
      '';
    // Convert any hydrated in-memory blob: URL back into persistent /offline-media/<filename>
    const rawSrc = blobUrlToFilename.has(rawAttr)
      ? `/offline-media/${blobUrlToFilename.get(rawAttr)!}`
      : rawAttr;
    if (rawSrc !== rawAttr) {
      el.setAttribute('src', rawSrc);
    }
    if (rawSrc.startsWith('/offline-media/')) {
      const fname = rawSrc.split('/').pop() || '';
      const existing = fname ? await nativeStorage.getMediaBlob(fname) : null;
      if (existing) {
        assets.push({ originalUrl: rawSrc, filename: existing.filename, bytes: existing.bytes.byteLength });
      }
      continue;
    }
    const norm = normalizeUrl(rawSrc, url);
    if (norm) pending.push({ el, norm });
  }

  if (includeImages && pending.length > 0) {
    const uniqueUrls = Array.from(new Set(pending.map((p) => p.norm))).slice(0, 30);
    await runWithConcurrency(uniqueUrls, 4, async (imgUrl) => {
      if (flag?.cancelled) return;
      if (urlToAsset.has(imgUrl)) return;
      const saved = await downloadImageNative(imgUrl);
      if (saved) {
        urlToAsset.set(imgUrl, saved);
        assets.push(saved);
      }
    });
  }

  for (const { el, norm } of pending) {
    const saved = urlToAsset.get(norm);
    if (saved) {
      el.setAttribute('src', `/offline-media/${saved.filename}`);
      el.removeAttribute('srcset');
      el.removeAttribute('data-src');
    } else {
      el.setAttribute('src', norm);
    }
    el.setAttribute('referrerpolicy', 'no-referrer');
  }

  const offlineHtml = doc.body.innerHTML;
  const htmlBytes = new TextEncoder().encode(offlineHtml).byteLength;
  const assetBytes = assets.reduce((s, a) => s + a.bytes, 0);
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

async function localizeArticleNative(
  item: FeedItem,
  includeImages: boolean,
  flag?: { cancelled: boolean }
) {
  const detail = await nativeDriver.getArticleRaw(item.id);
  return localizeHtmlAssetsNative(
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
    flag
  );
}

async function storeOfflineArticle(
  groupId: string,
  groupName: string,
  item: FeedItem,
  includeImages: boolean,
  flag?: { cancelled: boolean }
): Promise<{ assetCount: number; totalBytes: number }> {
  const localized = await localizeArticleNative(item, includeImages, flag);
  await nativeStorage.saveOfflineArticle({
    groupId,
    groupName,
    ...localized,
    downloadedAt: new Date().toISOString(),
  });
  return { assetCount: localized.assets.length, totalBytes: localized.totalBytes };
}

function htmlToSimpleMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, style, iframe').forEach((el) => el.remove());

  function walk(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent || '').replace(/\s+/g, ' ');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    const inner = Array.from(el.childNodes).map(walk).join('');

    switch (tag) {
      case 'h1': return `\n# ${inner.trim()}\n\n`;
      case 'h2': return `\n## ${inner.trim()}\n\n`;
      case 'h3': return `\n### ${inner.trim()}\n\n`;
      case 'p': return `${inner.trim()}\n\n`;
      case 'br': return '\n';
      case 'strong':
      case 'b': return `**${inner.trim()}**`;
      case 'em':
      case 'i': return `*${inner.trim()}*`;
      case 'blockquote': return `\n> ${inner.trim().replace(/\n/g, '\n> ')}\n\n`;
      case 'li': return `- ${inner.trim()}\n`;
      case 'ul':
      case 'ol': return `\n${inner}\n`;
      case 'a': {
        const href = el.getAttribute('href') || '';
        return href ? `[${inner.trim() || href}](${href})` : inner;
      }
      case 'img': {
        const src = el.getAttribute('src') || '';
        const alt = el.getAttribute('alt') || '';
        return src ? `\n![${alt}](${src})\n\n` : '';
      }
      case 'pre': return `\n\`\`\`\n${el.textContent || ''}\n\`\`\`\n\n`;
      case 'code': return `\`${inner.trim()}\``;
      default: return inner;
    }
  }

  return walk(doc.body).replace(/\n{3,}/g, '\n\n').trim();
}

function sanitizeName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, '_').replace(/^_+|_+$/g, '');
}

function escapeHtml(s: string): string {
  return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function buildAndShareZip(
  bundleTitle: string,
  articles: Array<{ title: string; source: string; date: string; url: string; html: string; assets: NativeOfflineAsset[]; note?: string }>,
  format: 'markdown' | 'html'
): Promise<string> {
  const files: Zippable = {};
  const addedAssets = new Set<string>();
  const exportedAt = new Date().toISOString();
  const entries: Array<{ file: string; title: string; source: string; date: string }> = [];

  for (let i = 0; i < articles.length; i++) {
    const art = articles[i];
    const seq = String(i + 1).padStart(3, '0');
    const slug = sanitizeName(art.title).slice(0, 50) || seq;

    let html = art.html || '';
    const matches = Array.from(html.matchAll(/\/offline-media\/([a-zA-Z0-9._-]+)/g));
    for (const m of matches) {
      const fname = m[1];
      html = html.split(`/offline-media/${fname}`).join(`../assets/${fname}`);
      if (!addedAssets.has(fname)) {
        const blob = await nativeStorage.getMediaBlob(fname);
        if (blob) {
          files[`assets/${fname}`] = blob.bytes;
          addedAssets.add(fname);
        }
      }
    }

    if (format === 'markdown') {
      const rel = `articles/${seq}_${slug}.md`;
      const md = [
        '---',
        `title: ${JSON.stringify(art.title)}`,
        `source: ${JSON.stringify(art.source)}`,
        `date: ${JSON.stringify(art.date)}`,
        `url: ${JSON.stringify(art.url)}`,
        '---',
        '',
        `# ${art.title}`,
        '',
        `> 来源：${art.source || '未知'} | 时间：${art.date} | [原文](${art.url})`,
        art.note ? `\n> 备注：${art.note}\n` : '',
        '',
        htmlToSimpleMarkdown(html),
        '',
      ].join('\n');
      files[rel] = strToU8(md);
      entries.push({ file: rel, title: art.title, source: art.source, date: art.date });
    } else {
      const rel = `articles/${seq}_${slug}.html`;
      const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escapeHtml(art.title)}</title><style>body{font-family:-apple-system,sans-serif;max-width:760px;margin:0 auto;padding:20px;line-height:1.8}img{max-width:100%;height:auto;border-radius:8px}</style></head><body><p><a href="../index.html">← 返回目录</a></p><h1>${escapeHtml(art.title)}</h1><p style="color:#666;font-size:13px">${escapeHtml(art.source)} · ${escapeHtml(art.date)}</p><article>${html}</article></body></html>`;
      files[rel] = strToU8(page);
      entries.push({ file: rel, title: art.title, source: art.source, date: art.date });
    }
  }

  if (format === 'markdown') {
    const readme = [
      `# ${bundleTitle} — 离线新闻合集`,
      '',
      `- 导出时间：${exportedAt}`,
      `- 文章总数：${articles.length} 篇`,
      '',
      ...entries.map((e, i) => `${i + 1}. [${e.title}](./${encodeURI(e.file)}) — ${e.source}`),
      '',
    ].join('\n');
    files['README.md'] = strToU8(readme);
  } else {
    const indexHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escapeHtml(bundleTitle)}</title><style>body{font-family:-apple-system,sans-serif;max-width:820px;margin:0 auto;padding:20px}li{margin:10px 0}</style></head><body><h1>${escapeHtml(bundleTitle)}</h1><p>共 ${entries.length} 篇文章</p><ol>${entries.map((e) => `<li><a href="./${encodeURI(e.file)}">${escapeHtml(e.title)}</a> <small>(${escapeHtml(e.source)})</small></li>`).join('')}</ol></body></html>`;
    files['index.html'] = strToU8(indexHtml);
  }

  const zipped = zipSync(files, { level: 6 });
  const filename = `${sanitizeName(bundleTitle).slice(0, 32) || 'rss'}_${format === 'markdown' ? 'md' : 'html'}_${exportedAt.slice(0, 10)}.zip`;
  const written = await Filesystem.writeFile({
    path: filename,
    data: uint8ToBase64(zipped),
    directory: Directory.Cache,
  });

  await shareLocalFile({
    uri: written.uri,
    title: filename,
    text: `${bundleTitle} 离线合集 (${articles.length} 篇)`,
    dialogTitle: '保存或分享离线合集 ZIP',
  });
  return filename;
}

async function fetchAndParseNativeRss(feedUrl: string) {
  const cleanUrl = feedUrl.trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    throw new Error('请输入有效的 http:// 或 https:// RSS 订阅地址');
  }
  const res = await CapacitorHttp.get({
    url: cleanUrl,
    responseType: 'text',
    headers: {
      'User-Agent': `${MOBILE_IMAGE_UA()} RSSReader/1.0`,
      Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.8',
    },
    connectTimeout: 15000,
    readTimeout: 15000,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`订阅源请求失败 (HTTP ${res.status})`);
  }
  const xmlText = typeof res.data === 'string' ? res.data : String(res.data || '');
  return parseRssOrAtomXmlClient(xmlText, cleanUrl);
}

async function buildNativeRssRows(
  sourceId: string,
  sourceName: string,
  parsed: ReturnType<typeof parseRssOrAtomXmlClient>
): Promise<NativeCustomRssItem[]> {
  const now = new Date().toISOString();
  const shortSource = sourceId.replace(/^rss:/, '');
  const rows: NativeCustomRssItem[] = [];
  for (const it of parsed.items) {
    const hash = (await sha1Hex(`${sourceId}::${it.guidKey}`)).slice(0, 12);
    rows.push({
      id: `rss:${shortSource}:${hash}`,
      sourceId,
      sourceName,
      title: it.title,
      link: it.link,
      img: it.img,
      publishedAt: it.publishedAt,
      contentHtml: it.contentHtml,
      fetchedAt: now,
    });
  }
  return rows;
}

export const nativeDriver = {
  async getNetworkInfo() {
    const platformLabel = Capacitor.getPlatform() === 'ios' ? 'iOS' : 'Android';
    return {
      ok: true as const,
      port: 0,
      urls: ['独立运行模式（直连订阅源，无需电脑服务）'],
      dataDir: `${platformLabel} 本地 IndexedDB / 应用私有存储`,
    };
  },

  async getSources(refresh = false): Promise<{ ok: true; items: MediaSource[]; stale: boolean }> {
    const customItems = (await nativeStorage.listCustomRssSources()).map(customSourceToMedia);
    const now = Date.now();
    if (!refresh && memSources.data && memSources.data.length > 0 && memSources.exp > now) {
      return { ok: true, items: [...customItems, ...memSources.data], stale: false };
    }
    try {
      const raw = await httpGetJson<Array<Record<string, unknown>> | Record<string, unknown>>('/source');
      const rawList = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as Record<string, unknown>)?.list)
          ? ((raw as Record<string, unknown>).list as Array<Record<string, unknown>>)
          : Array.isArray((raw as Record<string, unknown>)?.items)
            ? ((raw as Record<string, unknown>).items as Array<Record<string, unknown>>)
            : [];
      const items: MediaSource[] = rawList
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
      if (items.length > 0) {
        memSources.data = items;
        memSources.exp = now + 15 * 60 * 1000;
        await nativeStorage.setUpstreamCache('sources', items);
      } else {
        const cached = await nativeStorage.getUpstreamCache<MediaSource[]>('sources');
        if (cached && cached.length > 0) {
          const filtered = cached.filter((s) => !isBlockedSource(s.id, s.name));
          return { ok: true, items: [...customItems, ...filtered], stale: true };
        }
      }
      return { ok: true, items: [...customItems, ...items], stale: false };
    } catch (err) {
      const cached = await nativeStorage.getUpstreamCache<MediaSource[]>('sources');
      if (cached && cached.length > 0) {
        const filtered = cached.filter((s) => !isBlockedSource(s.id, s.name));
        return { ok: true, items: [...customItems, ...filtered], stale: true };
      }
      if (customItems.length > 0) return { ok: true, items: customItems, stale: true };
      throw err;
    }
  },

  async addCustomRssSource(payload: { url: string; name?: string }) {
    const feedUrl = String(payload.url || '').trim();
    const parsed = await fetchAndParseNativeRss(feedUrl);
    const finalName = (payload.name || '').trim() || parsed.feedTitle || feedUrl;
    const saved = await nativeStorage.upsertCustomRssSource({
      name: finalName,
      url: feedUrl,
      siteUrl: parsed.siteUrl,
      logo: parsed.logo,
    });
    const rows = await buildNativeRssRows(saved.id, saved.name, parsed);
    if (rows.length > 0) {
      await nativeStorage.saveCustomRssItems(saved.id, rows);
    }
    customRssFetchedAt.set(saved.id, Date.now());
    return { ok: true as const, item: customSourceToMedia(saved), fetchedCount: rows.length };
  },

  async deleteCustomRssSource(id: string) {
    customRssFetchedAt.delete(id);
    return { ok: await nativeStorage.deleteCustomRssSource(id) };
  },

  async getCollections(refresh = false): Promise<{ items: OfficialCollection[]; stale: boolean }> {
    const now = Date.now();
    if (!refresh && memCollections.data && memCollections.data.length > 0 && memCollections.exp > now) {
      return { items: memCollections.data, stale: false };
    }
    try {
      const raw = await httpGetJson<Array<Record<string, unknown>>>('/collection');
      const items: OfficialCollection[] = (Array.isArray(raw) ? raw : [])
        .map((c) => ({
          id: String(c.id ?? ''),
          name: String(c.name ?? ''),
          media: c.media ? String(c.media) : null,
          keyword: c.keyword ? String(c.keyword) : null,
          status: Number(c.status ?? 1),
        }))
        .filter((c) => c.id && c.name && c.status !== 0);
      if (items.length > 0) {
        memCollections.data = items;
        memCollections.exp = now + 15 * 60 * 1000;
        await nativeStorage.setUpstreamCache('collections', items);
      }
      return { items, stale: false };
    } catch (err) {
      const cached = await nativeStorage.getUpstreamCache<OfficialCollection[]>('collections');
      if (cached && cached.length > 0) return { items: cached, stale: true };
      throw err;
    }
  },

  async getGroups(refresh = false): Promise<{ ok: true; items: NewsGroup[]; stale: boolean }> {
    const [{ items: cols, stale }, custom, pinned, overrides] = await Promise.all([
      this.getCollections(refresh),
      nativeStorage.listCustomGroups(),
      nativeStorage.listPinnedGroups(),
      nativeStorage.listOfficialGroupOverrides(),
    ]);
    const pinMap = new Map(pinned.map((p) => [p.groupId, p.pinOrder]));
    const overrideMap = new Map(overrides.map((o) => [o.groupId, o]));

    const official: NewsGroup[] = cols.map((c) => {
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

    const user: NewsGroup[] = custom.map((g) => ({
      ...g,
      mediaIds: g.mediaIds.filter((mid) => !BLOCKED_SOURCE_IDS.has(mid)),
      kind: 'custom',
      pinned: pinMap.has(g.id),
      pinOrder: pinMap.get(g.id) ?? 999999,
    }));

    return { ok: true, items: [...official, ...user], stale };
  },

  async createCustomGroup(payload: { name: string; mediaIds: string[]; keywords: string[] }) {
    const created = await nativeStorage.createCustomGroup(payload.name, payload.mediaIds, payload.keywords);
    return {
      ok: true as const,
      item: { ...created, kind: 'custom' as const, pinned: false, pinOrder: 999999 },
    };
  },

  async updateCustomGroup(id: string, payload: { name: string; mediaIds: string[]; keywords: string[] }) {
    const updated = await nativeStorage.updateCustomGroup(id, payload.name, payload.mediaIds, payload.keywords);
    if (!updated) throw new Error('自定义分组不存在');
    return {
      ok: true as const,
      item: { ...updated, kind: 'custom' as const, pinned: false, pinOrder: 999999 },
    };
  },

  async deleteCustomGroup(id: string) {
    return { ok: await nativeStorage.deleteCustomGroup(id) };
  },

  async updateOfficialGroup(id: string, payload: { name: string; mediaIds: string[]; keywords: string[] }) {
    const saved = await nativeStorage.saveOfficialGroupOverride(
      id,
      payload.name,
      payload.mediaIds,
      payload.keywords
    );
    return {
      ok: true as const,
      item: {
        id: saved.groupId,
        kind: 'official' as const,
        name: saved.name,
        mediaIds: saved.mediaIds,
        keywords: saved.keywords,
        pinned: false,
        pinOrder: 999999,
        isOverridden: true,
        updatedAt: saved.updatedAt,
      },
    };
  },

  async resetOfficialGroupOverride(id: string) {
    await nativeStorage.deleteOfficialGroupOverride(id);
    const { items } = await this.getGroups(false);
    return { ok: true as const, item: items.find((g) => g.id === id) || null };
  },

  async setGroupPinned(groupId: string, pinned: boolean) {
    await nativeStorage.setGroupPinned(groupId, pinned);
    return { ok: true as const, groupId, pinned };
  },

  async getFeed(params: {
    groupId?: string;
    limit?: number;
    cursor?: string;
    media?: string;
    keyword?: string;
    search?: string;
  }) {
    let media = params.media;
    let keyword = params.keyword;
    let groupName = '全部';

    if (params.groupId) {
      const { items: groups } = await this.getGroups(false);
      const group = groups.find((g) => g.id === params.groupId);
      if (!group) throw new Error('分组不存在');
      groupName = group.name;
      media = group.mediaIds.length > 0 ? group.mediaIds.join(',') : undefined;
      keyword = group.keywords.length > 0 ? group.keywords.join(',') : undefined;
    }

    const searchRaw = (params.search || '').trim();
    const searchTerms = searchRaw
      ? searchRaw
          .toLowerCase()
          .split(/[\s,，]+/)
          .filter(Boolean)
      : [];
    const matchesSearch = (title: string, source: string) => {
      if (searchTerms.length === 0) return true;
      const hay = `${title} ${source}`.toLowerCase();
      return searchTerms.every((t) => hay.includes(t));
    };

    const limit = params.limit || 25;
    const rawMediaList = (media ? media.split(',').filter(Boolean) : []).filter(
      (id) => !BLOCKED_SOURCE_IDS.has(id)
    );
    const customMediaIds = rawMediaList.filter((id) => id.startsWith('rss:'));
    const upstreamMediaIds = rawMediaList.filter((id) => !id.startsWith('rss:'));
    const kwList = (keyword ? keyword.split(',') : []).map((k) => k.trim().toLowerCase()).filter(Boolean);

    let customFeedItems: FeedItem[] = [];
    if (customMediaIds.length > 0 && (!params.cursor || upstreamMediaIds.length === 0)) {
      const allCustom = await nativeStorage.listCustomRssSources();
      const targetCustom = allCustom.filter((s) => customMediaIds.includes(s.id));
      for (const src of targetCustom) {
        const last = customRssFetchedAt.get(src.id) || 0;
        const force = !params.cursor && upstreamMediaIds.length === 0;
        if (force || Date.now() - last >= 5 * 60 * 1000) {
          try {
            const parsed = await fetchAndParseNativeRss(src.url);
            const rows = await buildNativeRssRows(src.id, src.name, parsed);
            if (rows.length > 0) await nativeStorage.saveCustomRssItems(src.id, rows);
            customRssFetchedAt.set(src.id, Date.now());
          } catch {
            // keep cached items
          }
        }
      }
      let rows = await nativeStorage.listCustomRssItems(customMediaIds);
      if (searchTerms.length > 0) {
        rows = rows.filter((r) => matchesSearch(r.title, r.sourceName));
      } else if (kwList.length > 0) {
        rows = rows.filter((r) => kwList.some((k) => `${r.title} ${r.sourceName}`.toLowerCase().includes(k)));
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

    if (rawMediaList.length > 0 && upstreamMediaIds.length === 0 && customMediaIds.length > 0) {
      let startIdx = 0;
      if (params.cursor) {
        const idx = customFeedItems.findIndex((x) => x.id === params.cursor);
        startIdx = idx >= 0 ? idx + 1 : customFeedItems.length;
      }
      const page = customFeedItems.slice(startIdx, startIdx + limit);
      return {
        ok: true as const,
        items: page,
        nextCursor: startIdx + limit < customFeedItems.length && page.length > 0 ? page[page.length - 1].id : null,
        groupName,
        offlineFallback: false,
      };
    }

    // Scoped fast media-stream search: never pass keyword+media (upstream does SQL OR & ~15s full scan)
    if (searchTerms.length > 0 && upstreamMediaIds.length > 0) {
      const targetMatches = Math.min(Math.max(limit, 15), 25);
      const maxScanPages = 8;
      const mediaParam = upstreamMediaIds.join(',');
      let scanCursor = params.cursor && !params.cursor.startsWith('rss:') ? params.cursor : undefined;
      let exhausted = false;
      const matched: FeedItem[] = [];
      const seen = new Set<string>();

      for (let page = 0; page < maxScanPages; page++) {
        const raw = await httpGetJson<Array<Record<string, unknown>>>('/feed', {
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
          if (matchesSearch(item.title, item.source)) {
            seen.add(item.id);
            matched.push(item);
          }
        }

        if (matched.length >= targetMatches) {
          break;
        }
      }

      const merged =
        customFeedItems.length > 0 && !params.cursor
          ? [...customFeedItems.filter((c) => !seen.has(c.id)), ...matched].sort(
              (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime()
            )
          : matched;

      return {
        ok: true as const,
        items: merged,
        nextCursor: exhausted ? null : scanCursor || null,
        groupName,
        offlineFallback: false,
      };
    }

    try {
      const effectiveKeyword = searchRaw && upstreamMediaIds.length === 0 ? searchRaw : keyword;
      const raw = await httpGetJson<Array<Record<string, unknown>>>('/feed', {
        limit,
        id: params.cursor && !params.cursor.startsWith('rss:') ? params.cursor : undefined,
        media: upstreamMediaIds.length > 0 ? upstreamMediaIds.join(',') : undefined,
        keyword: effectiveKeyword,
      });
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
      const merged =
        customFeedItems.length > 0 && !params.cursor
          ? [...customFeedItems.slice(0, limit), ...upstreamItems].sort(
              (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime()
            )
          : upstreamItems;
      return {
        ok: true as const,
        items: merged,
        nextCursor: upstreamItems.length > 0 ? upstreamItems[upstreamItems.length - 1].id : null,
        groupName,
        offlineFallback: false,
      };
    } catch (err) {
      if (params.groupId && !params.cursor) {
        const offline = await nativeStorage.listOfflineArticles(params.groupId);
        if (offline.length > 0) {
          const items: FeedItem[] = [];
          for (const o of offline) {
            const cover = o.localCover ? await resolveMediaBlobUrl(o.localCover.split('/').pop() || '') : null;
            items.push({
              id: o.articleId,
              title: o.title,
              sourceId: o.sourceId,
              source: o.source,
              img: cover || o.img,
              date: o.date,
              url: o.url,
            });
          }
          return { ok: true as const, items, nextCursor: null, groupName, offlineFallback: true };
        }
      }
      throw err;
    }
  },

  async getArticleRaw(articleId: string): Promise<ArticleDetail> {
    if (articleId.startsWith('rss:')) {
      const hit = await nativeStorage.getCustomRssItem(articleId);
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
    const cached = memDetails.get(articleId);
    if (cached && cached.exp > Date.now()) return cached.data;
    const raw = await httpGetJson<Record<string, unknown>>('/detail', { id: articleId });
    const det: ArticleDetail = {
      id: String(raw?.id ?? articleId),
      title: String(raw?.title ?? ''),
      sourceId: String(raw?.sourceId ?? ''),
      source: String(raw?.source ?? ''),
      date: String(raw?.date ?? ''),
      url: String(raw?.url ?? ''),
      content: String(raw?.content ?? ''),
    };
    memDetails.set(articleId, { data: det, exp: Date.now() + 10 * 60 * 1000 });
    return det;
  },

  async getArticle(articleId: string, opts?: { offline?: boolean; groupId?: string }) {
    const [favHit, savedDl, offline] = await Promise.all([
      nativeStorage.getFavoriteArticleFull(articleId, opts?.groupId),
      nativeStorage.getSavedDownloadArticle(articleId, opts?.groupId),
      nativeStorage.getOfflineArticle(articleId, opts?.groupId),
    ]);

    const localHit =
      (favHit && favHit.contentHtml
        ? {
            articleId: favHit.articleId,
            title: favHit.title,
            sourceId: favHit.sourceId,
            source: favHit.source,
            date: favHit.date,
            url: favHit.url,
            img: favHit.img,
            offlineHtml: favHit.contentHtml,
            rawHtml: favHit.contentHtml,
            assets: favHit.assets || [],
          }
        : null) ||
      savedDl ||
      offline;

    if (opts?.offline && localHit) {
      const hydrated = await hydrateOfflineHtml(localHit.offlineHtml || localHit.rawHtml, localHit.assets);
      return {
        ok: true as const,
        item: {
          id: localHit.articleId,
          title: localHit.title,
          sourceId: localHit.sourceId,
          source: localHit.source,
          date: localHit.date,
          url: localHit.url,
          img: localHit.img,
          content: hydrated,
          isOffline: true,
        },
      };
    }

    try {
      const det = await this.getArticleRaw(articleId);
      if (localHit?.offlineHtml) {
        const hydrated = await hydrateOfflineHtml(localHit.offlineHtml, localHit.assets);
        return { ok: true as const, item: { ...det, content: hydrated, isOffline: true } };
      }
      return { ok: true as const, item: { ...det, isOffline: false } };
    } catch (err) {
      if (localHit) {
        const hydrated = await hydrateOfflineHtml(localHit.offlineHtml || localHit.rawHtml, localHit.assets);
        return {
          ok: true as const,
          item: {
            id: localHit.articleId,
            title: localHit.title,
            sourceId: localHit.sourceId,
            source: localHit.source,
            date: localHit.date,
            url: localHit.url,
            img: localHit.img,
            content: hydrated,
            isOffline: true,
          },
        };
      }
      throw err;
    }
  },

  // Tiered Read History (Hot + Warm Scheme B + Cold Uncompressed Staging)
  async getReadHistory(opts?: {
    full?: boolean;
    q?: string;
    fulltext?: boolean;
    sourceId?: string;
    weekKey?: string;
    monthKey?: string;
  }): Promise<{ ok: true; ids: string[]; items?: ReadHistoryItem[] }> {
    const wantFull = Boolean(opts?.full || opts?.q || opts?.sourceId || opts?.weekKey || opts?.monthKey);
    const ids = await nativeStorage.listReadIds();
    if (wantFull) {
      const items = await nativeStorage.listReadHistory({
        q: opts?.q,
        fulltext: opts?.fulltext,
        sourceId: opts?.sourceId,
        weekKey: opts?.weekKey,
        monthKey: opts?.monthKey,
      });
      return { ok: true as const, ids, items };
    }
    return { ok: true as const, ids };
  },
  async markRead(payload: {
    articleId: string;
    title: string;
    source: string;
    sourceId?: string;
    url?: string;
    publishedAt?: string;
  }) {
    await nativeStorage.markRead(payload.articleId, payload.title, payload.source, {
      sourceId: payload.sourceId,
      url: payload.url,
      publishedAt: payload.publishedAt,
      device: Capacitor.getPlatform(),
    });
    return { ok: true as const };
  },
  async saveHistorySnapshot(payload: {
    articleId: string;
    title: string;
    sourceId?: string;
    source: string;
    url?: string;
    publishedAt?: string;
    contentText?: string;
    imageUrls?: string[];
    charCount?: number;
    rawHtml?: string;
    saveColdImages?: boolean;
  }) {
    const extracted =
      payload.rawHtml && (!payload.contentText || !payload.imageUrls)
        ? extractPlainTextAndImages(payload.rawHtml, payload.url)
        : null;
    const contentText = payload.contentText || extracted?.contentText || '';
    const imageUrls =
      payload.imageUrls && payload.imageUrls.length > 0 ? payload.imageUrls : extracted?.imageUrls || [];
    const charCount = payload.charCount || extracted?.charCount || contentText.replace(/\s+/g, '').length;
    const wantImages = payload.saveColdImages !== false && imageUrls.length > 0;
    const device = Capacitor.getPlatform();

    // Persist Scheme B + raw HTML immediately
    await nativeStorage.saveHistorySnapshot({
      articleId: payload.articleId,
      title: payload.title,
      sourceId: payload.sourceId,
      source: payload.source,
      url: payload.url,
      publishedAt: payload.publishedAt,
      contentText,
      imageUrls,
      charCount,
      coldHtml: payload.rawHtml || null,
      coldPendingImages: imageUrls.length > 0 && !wantImages ? true : undefined,
      device,
    });

    // Background uncompressed raw image download when Wi-Fi / user policy allows
    if (wantImages) {
      const normalized = Array.from(
        new Set(imageUrls.map((u) => normalizeUrl(u, payload.url)).filter((u): u is string => Boolean(u)))
      ).slice(0, 24);
      if (normalized.length > 0) {
        void (async () => {
          try {
            const downloaded: ColdImageMeta[] = [];
            await runWithConcurrency(normalized, 3, async (imgUrl) => {
              const meta = await downloadColdImageNative(imgUrl);
              if (meta) downloaded.push(meta);
            });
            if (downloaded.length > 0) {
              await nativeStorage.saveHistorySnapshot({
                articleId: payload.articleId,
                title: payload.title,
                sourceId: payload.sourceId,
                source: payload.source,
                url: payload.url,
                publishedAt: payload.publishedAt,
                contentText,
                imageUrls,
                charCount,
                coldImages: downloaded,
                coldPendingImages: false,
                device,
              });
            }
          } catch {
            // Non-fatal
          }
        })();
      }
    }
    return { ok: true as const };
  },
  async getHistoryContent(articleId: string): Promise<{
    ok: true;
    item: ReadHistoryItem | null;
    content: ReadHistoryContent | null;
    coldHtml: string | null;
  }> {
    const res = await nativeStorage.getHistoryContent(articleId);
    return { ok: true as const, ...res };
  },
  async deleteReadHistoryItem(articleId: string) {
    await nativeStorage.deleteReadHistoryItem(articleId);
    return { ok: true as const };
  },
  async clearReadHistory() {
    await nativeStorage.clearReadHistory();
    return { ok: true as const };
  },
  async getColdStagingStats(): Promise<{ ok: true; stats: ColdStagingStats }> {
    return { ok: true as const, stats: await nativeStorage.getColdStagingStats() };
  },
  async clearColdStaging(articleIds?: string[]) {
    const res = await nativeStorage.clearColdStaging(articleIds);
    return { ok: true as const, ...res };
  },
  async listColdWeeks(): Promise<{ ok: true; items: ColdWeekSummary[] }> {
    return { ok: true as const, items: await nativeStorage.listColdWeeks() };
  },
  async exportHistoryJsonlFile(opts?: { weekKey?: string; monthKey?: string; year?: string }): Promise<string> {
    const records = await nativeStorage.exportHistorySyncRecords({
      ...opts,
      includeContent: true,
      includeColdHtml: false,
    });
    const text = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
    const stamp = opts?.weekKey || opts?.monthKey || opts?.year || new Date().toISOString().slice(0, 10);
    const filename = `rss-history-${stamp}.jsonl`;
    const written = await Filesystem.writeFile({
      path: filename,
      data: text,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    await shareLocalFile({
      uri: written.uri,
      title: filename,
      text: `浏览历史归档 (${records.length} 篇纯文本)`,
      dialogTitle: '保存或分享浏览历史 JSONL',
    });
    return filename;
  },
  async importHistoryJsonl(text: string, mode: 'merge' | 'replace' = 'merge') {
    const trimmed = (text || '').trim();
    const records: HistorySyncRecord[] = [];
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (item?.articleId) records.push(item as HistorySyncRecord);
      }
    } else {
      for (const line of trimmed.split(/\r?\n/)) {
        const l = line.trim();
        if (!l) continue;
        try {
          const item = JSON.parse(l) as HistorySyncRecord;
          if (item?.articleId) records.push(item);
        } catch {
          // ignore
        }
      }
    }
    const res = await nativeStorage.mergeHistorySyncRecords(records, mode);
    return { ok: true as const, ...res, mode };
  },
  async exportColdBundleFile(weekKey?: string): Promise<string> {
    const records = await nativeStorage.exportHistorySyncRecords({
      weekKey,
      includeContent: true,
      includeColdHtml: true,
    });
    const entries: Zippable = {};
    const addedImages = new Set<string>();
    const lines: string[] = [];

    for (const rec of records) {
      const { coldHtml, ...meta } = rec;
      lines.push(JSON.stringify(meta));
      if (coldHtml) {
        const hash = await sha1Hex(rec.articleId);
        entries[`articles/${hash}.html`] = [strToU8(coldHtml), { level: 0 }];
      }
      for (const img of rec.coldImages || []) {
        const key = `images/${img.sha1}.${img.ext}`;
        if (!addedImages.has(key)) {
          const b64 = await nativeStorage.readColdImageBase64(img.sha1, img.ext);
          if (b64) {
            entries[key] = [base64ToUint8(b64), { level: 0 }];
            addedImages.add(key);
          }
        }
      }
    }
    entries['records.jsonl'] = [strToU8(lines.join('\n') + (lines.length ? '\n' : '')), { level: 0 }];
    // STORE (level: 0) avoids CPU spike & memory overhead on iOS/Android
    const packed = zipSync(entries, { level: 0 });
    const stamp = weekKey || new Date().toISOString().slice(0, 10);
    const filename = `rss-cold-bundle-${stamp}.rsbak`;
    const written = await Filesystem.writeFile({
      path: filename,
      data: uint8ToBase64(packed),
      directory: Directory.Cache,
    });
    await shareLocalFile({
      uri: written.uri,
      title: filename,
      text: `未压缩图文归档包 (${records.length} 篇, ${addedImages.size} 图)`,
      dialogTitle: '发送未压缩冷归档包 (.rsbak) 至电脑',
    });
    return filename;
  },
  async importColdBundleFile(file: File, mode: 'merge' | 'replace' = 'merge') {
    const buf = new Uint8Array(await file.arrayBuffer());
    const files = unzipSync(buf);
    let importedImages = 0;
    const htmlByHash = new Map<string, string>();
    for (const [name, data] of Object.entries(files)) {
      if (name.startsWith('images/') && data.byteLength > 0) {
        const base = name.split('/').pop() || '';
        const dot = base.lastIndexOf('.');
        if (dot > 0) {
          const sha1 = base.slice(0, dot);
          const ext = base.slice(dot + 1);
          await nativeStorage.writeColdImageBase64(sha1, ext, uint8ToBase64(data));
          importedImages++;
        }
      } else if (name.startsWith('articles/') && name.endsWith('.html')) {
        const base = name.split('/').pop() || '';
        htmlByHash.set(base.replace(/\.html$/i, ''), strFromU8(data));
      }
    }
    const raw = files['records.jsonl'] ? strFromU8(files['records.jsonl']) : '';
    const records: HistorySyncRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const rec = JSON.parse(t) as HistorySyncRecord;
        if (rec.articleId) {
          const h = htmlByHash.get(await sha1Hex(String(rec.articleId)));
          if (h) rec.coldHtml = h;
          records.push(rec);
        }
      } catch {
        // skip
      }
    }
    const res = await nativeStorage.mergeHistorySyncRecords(records, mode);
    return { ok: true as const, ...res, importedImages, mode };
  },
  async syncToLanPc(opts: {
    baseUrl: string;
    pin: string;
    onProgress?: (msg: string, pct: number) => void;
  }): Promise<{
    uploadedArticles: number;
    uploadedImages: number;
    downloadedFromPc: number;
    syncedArticleIds: string[];
  }> {
    const cleanBase = opts.baseUrl.trim().replace(/\/+$/, '');
    const pin = opts.pin.trim();
    const platform = Capacitor.getPlatform();
    const headers = { 'Content-Type': 'application/json', 'X-Sync-Pin': pin };

    const postJson = async <T>(pathSuffix: string, payload: unknown, timeoutMs = 20000): Promise<T> => {
      const res = await CapacitorHttp.post({
        url: `${cleanBase}${pathSuffix}`,
        headers,
        data: payload,
        connectTimeout: 8000,
        readTimeout: timeoutMs,
      });
      const parsed = typeof res.data === 'string' ? JSON.parse(res.data || '{}') : res.data || {};
      if (res.status < 200 || res.status >= 300 || parsed?.ok === false) {
        throw new Error(parsed?.error || `同步请求失败 (HTTP ${res.status})`);
      }
      return parsed as T;
    };

    opts.onProgress?.('正在连接电脑并比对差异…', 5);
    const allRaw = await nativeStorage.listAllRawReadHistory();
    const imgMetaMap = new Map<string, ColdImageMeta>();
    for (const r of allRaw) {
      for (const img of r.coldImages || []) {
        if (img.sha1 && !imgMetaMap.has(img.sha1)) imgMetaMap.set(img.sha1, img);
      }
    }

    const diff = await postJson<{
      ok: true;
      needArticleIds: string[];
      needImageHashes: string[];
      pcRecords: HistorySyncRecord[];
    }>('/sync/diff', {
      platform,
      articles: allRaw.map((r) => ({
        articleId: r.articleId,
        lastReadAt: r.lastReadAt,
        hasContent: r.hasContent,
        hasColdHtml: r.hasColdHtml,
      })),
      imageHashes: Array.from(imgMetaMap.keys()),
    });

    const needArticleSet = new Set(diff.needArticleIds || []);
    let uploadedArticles = 0;
    let uploadedImages = 0;

    if (needArticleSet.size > 0) {
      opts.onProgress?.(`正在上传 ${needArticleSet.size} 篇新增历史与全文…`, 18);
      const allExport = await nativeStorage.exportHistorySyncRecords({
        includeContent: true,
        includeColdHtml: true,
      });
      const toSend = allExport.filter((r) => needArticleSet.has(r.articleId));
      const chunkSize = 20;
      for (let i = 0; i < toSend.length; i += chunkSize) {
        const chunk = toSend.slice(i, i + chunkSize);
        await postJson('/sync/push-records', { platform, records: chunk }, 30000);
        uploadedArticles += chunk.length;
        const pct = 18 + Math.round((uploadedArticles / Math.max(1, toSend.length)) * 32);
        opts.onProgress?.(`已上传文字记录 ${uploadedArticles}/${toSend.length}`, pct);
      }
    }

    const needImgs = (diff.needImageHashes || []).filter((h) => imgMetaMap.has(h));
    if (needImgs.length > 0) {
      for (let i = 0; i < needImgs.length; i++) {
        const sha1 = needImgs[i];
        const meta = imgMetaMap.get(sha1)!;
        const b64 = await nativeStorage.readColdImageBase64(meta.sha1, meta.ext);
        if (b64) {
          await postJson(`/sync/push-image/${encodeURIComponent(sha1)}?ext=${encodeURIComponent(meta.ext)}`, {
            base64: b64,
            ext: meta.ext,
          });
          uploadedImages++;
        }
        const pct = 50 + Math.round(((i + 1) / needImgs.length) * 35);
        opts.onProgress?.(`正在直传图片 ${i + 1}/${needImgs.length}`, pct);
      }
    }

    let downloadedFromPc = 0;
    if (Array.isArray(diff.pcRecords) && diff.pcRecords.length > 0) {
      opts.onProgress?.(`正在双向合并电脑端 ${diff.pcRecords.length} 条记录…`, 90);
      const merged = await nativeStorage.mergeHistorySyncRecords(diff.pcRecords, 'merge');
      downloadedFromPc = merged.mergedCount;
    }

    await postJson('/sync/complete', { platform });
    opts.onProgress?.('同步完成', 100);
    return {
      uploadedArticles,
      uploadedImages,
      downloadedFromPc,
      syncedArticleIds: allRaw.filter((r) => r.hasColdHtml || (r.coldImages && r.coldImages.length > 0)).map((r) => r.articleId),
    };
  },

  // Favorites
  async getFavoriteFolders() {
    return { ok: true as const, items: await nativeStorage.listFavoriteFolders() };
  },
  async createFavoriteFolder(name: string, color?: string) {
    return { ok: true as const, item: await nativeStorage.createFavoriteFolder(name, color) };
  },
  async updateFavoriteFolder(id: string, name: string, color?: string) {
    const item = await nativeStorage.updateFavoriteFolder(id, name, color);
    if (!item) throw new Error('收藏分组不存在');
    return { ok: true as const, item };
  },
  async deleteFavoriteFolder(id: string) {
    return { ok: await nativeStorage.deleteFavoriteFolder(id) };
  },
  async getFavoriteMembership() {
    return { ok: true as const, map: await nativeStorage.getFavoriteMembershipMap() };
  },
  async getFavoriteArticles(folderId?: string, q?: string) {
    const items = await nativeStorage.listFavoriteArticles(folderId, q);
    for (const art of items) {
      if (art.localCover && art.localCover.startsWith('/offline-media/')) {
        const blobUrl = await resolveMediaBlobUrl(art.localCover.split('/').pop() || '');
        if (blobUrl) art.localCover = blobUrl;
      }
    }
    return { ok: true as const, items };
  },
  async saveFavoriteArticle(payload: {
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
  }) {
    const articleId = String(payload.articleId);
    const includeImages = payload.includeImages !== false;

    const existingFav = await nativeStorage.getFavoriteArticleFull(articleId);
    const existingOffline = await nativeStorage.getOfflineArticle(articleId);

    if (
      existingFav &&
      existingFav.contentHtml &&
      ((existingFav.assets && existingFav.assets.length > 0) || Number(existingFav.totalBytes || 0) > 0)
    ) {
      const saved = await nativeStorage.saveFavoriteArticle({
        folderId: payload.folderId,
        folderName: payload.folderName,
        articleId,
        title: payload.title || existingFav.title,
        sourceId: payload.sourceId || existingFav.sourceId,
        source: payload.source || existingFav.source,
        img: payload.img || existingFav.img,
        localCover: existingFav.localCover ?? null,
        date: payload.date || existingFav.date,
        url: payload.url || existingFav.url,
        contentHtml: existingFav.contentHtml,
        assets: existingFav.assets || [],
        totalBytes: existingFav.totalBytes || 0,
        note: payload.note ?? '',
      });
      return { ok: true as const, item: saved };
    }

    if (existingOffline && existingOffline.offlineHtml) {
      const saved = await nativeStorage.saveFavoriteArticle({
        folderId: payload.folderId,
        folderName: payload.folderName,
        articleId,
        title: payload.title || existingOffline.title,
        sourceId: payload.sourceId || existingOffline.sourceId,
        source: payload.source || existingOffline.source,
        img: payload.img || existingOffline.img,
        localCover: existingOffline.localCover,
        date: payload.date || existingOffline.date,
        url: payload.url || existingOffline.url,
        contentHtml: existingOffline.offlineHtml,
        assets: existingOffline.assets,
        totalBytes: existingOffline.totalBytes,
        note: payload.note ?? '',
      });
      return { ok: true as const, item: saved };
    }

    let rawHtml = typeof payload.contentHtml === 'string' ? payload.contentHtml : '';
    let title = payload.title || '';
    let sourceId = payload.sourceId || '';
    let source = payload.source || '';
    let date = payload.date || '';
    let url = payload.url || '';

    // Never persist raw unmapped ephemeral blob: URLs; re-fetch original HTML if needed
    const hasUnmappedBlob =
      rawHtml.includes('blob:') &&
      Array.from(rawHtml.matchAll(/blob:[^\s"'<>]+/g)).some((m) => !blobUrlToFilename.has(m[0]));

    if (!rawHtml || hasUnmappedBlob) {
      try {
        const det = await this.getArticleRaw(articleId);
        rawHtml = det.content || '';
        title = title || det.title || `文章 ${articleId}`;
        sourceId = sourceId || det.sourceId || '';
        source = source || det.source || '';
        date = date || det.date || '';
        url = url || det.url || '';
      } catch {
        // Offline graceful fallback
      }
    }

    // Instant-save path: persist already-loaded HTML immediately (<50ms) and hydrate images in background
    if (payload.backgroundImages && rawHtml && !hasUnmappedBlob) {
      const htmlBytes = new TextEncoder().encode(rawHtml).byteLength;
      const saved = await nativeStorage.saveFavoriteArticle({
        folderId: payload.folderId,
        folderName: payload.folderName,
        articleId,
        title: title || `文章 ${articleId}`,
        sourceId,
        source,
        img: payload.img || '',
        localCover: null,
        date,
        url,
        contentHtml: rawHtml,
        assets: [],
        totalBytes: htmlBytes,
        note: payload.note ?? '',
      });

      const needsImgWork = includeImages && (Boolean(payload.img) || /<img\b/i.test(rawHtml));
      if (needsImgWork) {
        void (async () => {
          try {
            const localized = await localizeHtmlAssetsNative(
              {
                id: articleId,
                title: title || `文章 ${articleId}`,
                sourceId,
                source,
                img: payload.img || '',
                date,
                url,
              },
              rawHtml,
              true
            );
            await nativeStorage.updateFavoriteArticleMedia(articleId, {
              localCover: localized.localCover,
              contentHtml: localized.offlineHtml,
              assets: localized.assets,
              totalBytes: localized.totalBytes,
            });
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('rss-fav-assets-updated', { detail: { articleId } }));
            }
          } catch {
            // Non-fatal: full text HTML is already persisted safely
          }
        })();
      }
      return { ok: true as const, item: saved };
    }

    const localized = await localizeHtmlAssetsNative(
      {
        id: articleId,
        title: title || `文章 ${articleId}`,
        sourceId,
        source,
        img: payload.img || '',
        date,
        url,
      },
      rawHtml,
      includeImages
    );

    const saved = await nativeStorage.saveFavoriteArticle({
      folderId: payload.folderId,
      folderName: payload.folderName,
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
      note: payload.note ?? '',
    });
    return { ok: true as const, item: saved };
  },
  async moveFavoriteArticle(articleId: string, fromFolderId: string, toFolderId: string) {
    return { ok: await nativeStorage.moveFavoriteArticle(articleId, fromFolderId, toFolderId) };
  },
  async removeFavoriteArticle(articleId: string, folderId?: string) {
    return { ok: await nativeStorage.removeFavoriteArticle(articleId, folderId) };
  },

  // Downloads
  async getOfflineGroups(): Promise<{ ok: true; items: OfflineGroupSummary[]; offlineArticleIds: string[] }> {
    const res = await nativeStorage.listOfflineGroups();
    return { ok: true, ...res };
  },
  async getOfflineGroupArticles(groupId: string, q?: string): Promise<{ ok: true; items: OfflineArticleSummary[] }> {
    const items = await nativeStorage.listOfflineArticles(groupId, q);
    for (const art of items) {
      if (art.localCover && art.localCover.startsWith('/offline-media/')) {
        const blobUrl = await resolveMediaBlobUrl(art.localCover.split('/').pop() || '');
        if (blobUrl) art.localCover = blobUrl;
      }
    }
    return { ok: true, items };
  },
  async deleteOfflineGroup(groupId: string) {
    return { ok: true as const, deleted: await nativeStorage.deleteOfflineGroup(groupId) };
  },
  async clearAllOfflineCache() {
    return { ok: true as const, deleted: await nativeStorage.clearAllOfflineCache() };
  },
  async deleteOfflineArticle(groupId: string, articleId: string) {
    return { ok: await nativeStorage.deleteOfflineArticle(groupId, articleId) };
  },

  // Saved Download Folders & Articles (Separate from Offline Cache)
  async getDownloadFolders() {
    return { ok: true as const, items: await nativeStorage.listDownloadFolders() };
  },
  async createDownloadFolder(name: string, color?: string) {
    return { ok: true as const, item: await nativeStorage.createDownloadFolder(name, color) };
  },
  async updateDownloadFolder(id: string, name: string, color?: string) {
    const item = await nativeStorage.updateDownloadFolder(id, name, color);
    if (!item) throw new Error('下载分组不存在');
    return { ok: true as const, item };
  },
  async deleteDownloadFolder(id: string) {
    return { ok: await nativeStorage.deleteDownloadFolder(id) };
  },
  async getSavedDownloadMembership() {
    return { ok: true as const, map: await nativeStorage.getSavedDownloadMembershipMap() };
  },
  async getSavedDownloadArticles(folderId?: string, q?: string) {
    const items = await nativeStorage.listSavedDownloads(folderId, q);
    for (const art of items) {
      if (art.localCover && art.localCover.startsWith('/offline-media/')) {
        const blobUrl = await resolveMediaBlobUrl(art.localCover.split('/').pop() || '');
        if (blobUrl) art.localCover = blobUrl;
      }
    }
    return { ok: true as const, items };
  },
  async saveArticleToDownloadFolder(payload: {
    folderId?: string;
    folderName?: string;
    articleId: string;
    item?: Partial<FeedItem>;
    includeImages?: boolean;
  }) {
    const articleId = String(payload.articleId);
    const existing =
      (await nativeStorage.getSavedDownloadArticle(articleId)) ||
      (await nativeStorage.getOfflineArticle(articleId));

    if (existing && existing.offlineHtml) {
      const saved = await nativeStorage.saveDownloadedArticle({
        folderId: payload.folderId,
        folderName: payload.folderName,
        articleId,
        title: existing.title || payload.item?.title || `文章 ${articleId}`,
        sourceId: existing.sourceId || payload.item?.sourceId || '',
        source: existing.source || payload.item?.source || '',
        img: existing.img || payload.item?.img || '',
        localCover: existing.localCover,
        date: existing.date || payload.item?.date || '',
        url: existing.url || payload.item?.url || '',
        rawHtml: existing.rawHtml,
        offlineHtml: existing.offlineHtml,
        assets: existing.assets,
        totalBytes: existing.totalBytes,
      });
      return { ok: true as const, item: saved };
    }

    const localized = await localizeArticleNative(
      {
        id: articleId,
        title: payload.item?.title || '',
        sourceId: payload.item?.sourceId || '',
        source: payload.item?.source || '',
        img: payload.item?.img || '',
        date: payload.item?.date || '',
        url: payload.item?.url || '',
      },
      payload.includeImages !== false
    );
    const saved = await nativeStorage.saveDownloadedArticle({
      folderId: payload.folderId,
      folderName: payload.folderName,
      ...localized,
    });
    return { ok: true as const, item: saved };
  },
  async moveSavedDownloadArticle(articleId: string, fromFolderId: string, toFolderId: string) {
    return { ok: await nativeStorage.moveSavedDownloadArticle(articleId, fromFolderId, toFolderId) };
  },
  async removeSavedDownloadArticle(articleId: string, folderId?: string) {
    return { ok: await nativeStorage.removeSavedDownloadArticle(articleId, folderId) };
  },
  async exportSavedDownloadFolderZip(folderId: string, format: 'markdown' | 'html'): Promise<string> {
    const folders = await nativeStorage.listDownloadFolders();
    const folder = folders.find((f) => f.id === folderId);
    if (!folder) throw new Error('下载分组不存在');
    const records = await nativeStorage.listSavedDownloadsFull(folderId);
    if (records.length === 0) throw new Error('该下载分组下暂无文章');
    return buildAndShareZip(
      `下载-${folder.name}`,
      records.map((r) => ({
        title: r.title,
        source: r.source,
        date: r.date,
        url: r.url,
        html: r.offlineHtml || r.rawHtml,
        assets: r.assets,
      })),
      format
    );
  },
  async shareArticleNative(article: { title: string; url: string }) {
    await Share.share({
      title: article.title,
      text: article.url ? `${article.title}\n${article.url}` : article.title,
      url: article.url || undefined,
      dialogTitle: '分享文章',
    });
  },

  async startGroupDownload(payload: {
    groupId: string;
    count: number;
    includeImages: boolean;
    forceRefresh?: boolean;
  }) {
    const { items: groups } = await this.getGroups(false);
    const group = groups.find((g) => g.id === payload.groupId);
    if (!group) throw new Error('目标分组不存在');

    for (const existing of jobs.values()) {
      if (existing.groupId === group.id && existing.status === 'running') {
        return { ok: true as const, job: existing };
      }
    }

    const requestedCount = Math.max(1, Math.min(200, payload.count || 20));
    const jobId = `njob_${Date.now().toString(36)}`;
    const job: DownloadJob = {
      jobId,
      groupId: group.id,
      groupName: group.name,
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
    const flag = { cancelled: false };
    jobs.set(jobId, job);
    jobAbortFlags.set(jobId, flag);

    void (async () => {
      try {
        const seen = new Set<string>();
        const batchList: FeedItem[] = [];
        let cursor: string | undefined;
        let guard = 0;
        while (batchList.length < requestedCount && guard < 10 && !flag.cancelled) {
          guard++;
          const res = await this.getFeed({
            groupId: group.id,
            limit: Math.min(50, requestedCount - batchList.length + 5),
            cursor,
          });
          if (res.items.length === 0) break;
          let added = 0;
          for (const it of res.items) {
            if (!seen.has(it.id)) {
              seen.add(it.id);
              batchList.push(it);
              added++;
              if (batchList.length >= requestedCount) break;
            }
          }
          if (!res.nextCursor || res.nextCursor === cursor || added === 0) break;
          cursor = res.nextCursor;
        }

        job.totalArticles = batchList.length;
        for (const item of batchList) {
          if (flag.cancelled) break;
          job.currentTitle = item.title;
          try {
            if (!payload.forceRefresh && (await nativeStorage.hasOfflineArticle(group.id, item.id))) {
              job.skippedArticles++;
            } else {
              const r = await storeOfflineArticle(group.id, group.name, item, payload.includeImages, flag);
              job.downloadedArticles++;
              job.downloadedImages += r.assetCount;
              job.totalBytes += r.totalBytes;
            }
          } catch {
            job.failedArticles++;
          }
          job.processedArticles++;
        }

        job.status = flag.cancelled ? 'cancelled' : 'completed';
        job.currentTitle = flag.cancelled
          ? '已取消'
          : `完成：新增 ${job.downloadedArticles} 篇，跳过 ${job.skippedArticles} 篇`;
        job.finishedAt = new Date().toISOString();
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.finishedAt = new Date().toISOString();
      } finally {
        jobAbortFlags.delete(jobId);
      }
    })();

    return { ok: true as const, job };
  },

  async downloadSingleArticle(payload: {
    groupId: string;
    groupName: string;
    articleId: string;
    item?: Partial<FeedItem>;
    includeImages?: boolean;
  }) {
    const result = await storeOfflineArticle(
      payload.groupId,
      payload.groupName,
      {
        id: payload.articleId,
        title: payload.item?.title || '',
        sourceId: payload.item?.sourceId || '',
        source: payload.item?.source || '',
        img: payload.item?.img || '',
        date: payload.item?.date || '',
        url: payload.item?.url || '',
      },
      payload.includeImages !== false
    );
    return { ok: true as const, result: { articleId: payload.articleId, ...result } };
  },

  async getDownloadJobs() {
    return {
      ok: true as const,
      items: Array.from(jobs.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    };
  },

  async cancelDownloadJob(jobId: string) {
    const flag = jobAbortFlags.get(jobId);
    const job = jobs.get(jobId);
    if (flag && job) {
      flag.cancelled = true;
      job.status = 'cancelled';
      job.finishedAt = new Date().toISOString();
      return { ok: true };
    }
    return { ok: false };
  },

  // Native File Export & Share
  async exportOfflineZip(groupId: string, format: 'markdown' | 'html'): Promise<string> {
    const records = await nativeStorage.listOfflineArticlesFull(groupId);
    if (records.length === 0) throw new Error('该分组下暂无已下载文章');
    return buildAndShareZip(
      records[0].groupName,
      records.map((r) => ({
        title: r.title,
        source: r.source,
        date: r.date,
        url: r.url,
        html: r.offlineHtml || r.rawHtml,
        assets: r.assets,
      })),
      format
    );
  },

  async exportFavoriteZip(folderId: string, format: 'markdown' | 'html'): Promise<string> {
    const folders = await nativeStorage.listFavoriteFolders();
    const folder = folders.find((f) => f.id === folderId);
    if (!folder) throw new Error('收藏分组不存在');
    const favs = await nativeStorage.listFavoriteArticlesFull(folderId);
    if (favs.length === 0) throw new Error('该收藏分组下暂无文章');

    const articles = [];
    for (const f of favs) {
      const off = await nativeStorage.getOfflineArticle(f.articleId);
      let html = f.contentHtml || off?.offlineHtml || '';
      const assets = Array.isArray(f.assets) && f.assets.length > 0 ? f.assets : off?.assets || [];
      if (!html) {
        try {
          html = (await this.getArticleRaw(f.articleId)).content;
        } catch {
          html = `<p><a href="${escapeHtml(f.url)}">${escapeHtml(f.url)}</a></p>`;
        }
      }
      articles.push({
        title: f.title,
        source: f.source,
        date: f.date,
        url: f.url,
        html,
        assets,
        note: f.note,
      });
    }
    return buildAndShareZip(`收藏-${folder.name}`, articles, format);
  },

  async exportBackupFile(): Promise<string> {
    const backup = await nativeStorage.exportBackup();
    const filename = `rss-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const written = await Filesystem.writeFile({
      path: filename,
      data: JSON.stringify(backup, null, 2),
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    await shareLocalFile({
      uri: written.uri,
      title: filename,
      dialogTitle: '保存或分享 JSON 备份文件',
    });
    return filename;
  },

  async importBackup(data: unknown, mode: 'merge' | 'replace') {
    const summary = await nativeStorage.importBackup((data || {}) as Record<string, unknown>, mode);
    return { ok: true as const, summary, mode };
  },
};
