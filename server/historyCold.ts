import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import express, { type Express } from 'express';
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import type { AppDatabase } from './db.js';
import type { YinRssClient } from './yinrssClient.js';
import { isSafePublicHttpUrl } from './downloadManager.js';
import type { ColdImageMeta, HistorySyncRecord, LanSyncStatus } from './types.js';

const IMAGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_ARTICLE = 30;

function sha1Hex(buf: Buffer | string): string {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function normalizeHttpUrl(raw: string, base?: string): string | null {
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

function guessImageExt(contentType: string, imgUrl: string): string {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('png')) return 'png';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('svg')) return 'svg';
  const m = /\.(jpg|jpeg|png|webp|gif|svg)(?:[?#]|$)/i.exec(imgUrl);
  if (m) return m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  return 'jpg';
}

function sanitizeFilename(name: string): string {
  return (name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function escapeHtml(s: string): string {
  return (s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function extractPlainTextAndImagesServer(
  rawHtml: string,
  baseUrl?: string
): { contentText: string; imageUrls: string[]; charCount: number } {
  if (!rawHtml || !rawHtml.trim()) {
    return { contentText: '', imageUrls: [], charCount: 0 };
  }
  const $ = cheerio.load(rawHtml);
  const imageUrls: string[] = [];
  const seen = new Set<string>();
  $('img').each((_i, el) => {
    const raw =
      $(el).attr('src') ||
      $(el).attr('data-src') ||
      $(el).attr('data-original') ||
      $(el).attr('data-actualsrc') ||
      '';
    const norm = normalizeHttpUrl(raw, baseUrl);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      imageUrls.push(norm);
    }
  });
  $('script, style, noscript, iframe, svg').remove();
  const blocks: string[] = [];
  $('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre').each((_i, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t) blocks.push(t);
  });
  const contentText = (blocks.length > 0 ? blocks.join('\n\n') : $.root().text().replace(/\s+/g, ' ').trim())
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const charCount = contentText.replace(/\s+/g, '').length;
  return { contentText, imageUrls, charCount };
}

function getLanIpv4Addresses(): string[] {
  const interfaces = os.networkInterfaces();
  const ips: string[] = [];
  for (const infos of Object.values(interfaces)) {
    for (const info of infos || []) {
      if (info.family === 'IPv4' && !info.internal) {
        if (!ips.includes(info.address)) ips.push(info.address);
      }
    }
  }
  return ips;
}

export class HistoryColdService {
  private db: AppDatabase;
  private client: YinRssClient;
  private lanServer: http.Server | null = null;
  private lanState: LanSyncStatus = {
    running: false,
    port: 0,
    pin: '',
    addresses: [],
    receivedArticles: 0,
    receivedImages: 0,
    lastClientPlatform: null,
    lastSyncAt: null,
  };

  constructor(db: AppDatabase, client: YinRssClient) {
    this.db = db;
    this.client = client;
  }

  async downloadColdImage(imgUrl: string): Promise<ColdImageMeta | null> {
    if (!isSafePublicHttpUrl(imgUrl)) return null;
    try {
      const res = await fetch(imgUrl, {
        headers: { 'User-Agent': IMAGE_UA, Accept: 'image/*,*/*;q=0.8' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) return null;
      const ct = res.headers.get('content-type') || '';
      const ext = guessImageExt(ct, imgUrl);
      const sha1 = sha1Hex(buf);
      this.db.saveColdImageBuffer(sha1, ext, buf);
      return { sha1, ext, originalUrl: imgUrl, bytes: buf.byteLength };
    } catch {
      return null;
    }
  }

  async downloadArticleColdImages(
    urls: string[],
    baseUrl?: string,
    existing: ColdImageMeta[] = []
  ): Promise<ColdImageMeta[]> {
    const byUrl = new Map<string, ColdImageMeta>();
    for (const img of existing) {
      if (img.originalUrl && fs.existsSync(this.db.coldImagePath(img.sha1, img.ext))) {
        byUrl.set(img.originalUrl, img);
      }
    }
    const normalized = Array.from(
      new Set(
        urls
          .map((u) => normalizeHttpUrl(u, baseUrl))
          .filter((u): u is string => Boolean(u && isSafePublicHttpUrl(u)))
      )
    ).slice(0, MAX_IMAGES_PER_ARTICLE);

    const pending = normalized.filter((u) => !byUrl.has(u));
    let cursor = 0;
    const workers = Math.min(4, pending.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < pending.length) {
          const idx = cursor++;
          const meta = await this.downloadColdImage(pending[idx]);
          if (meta) byUrl.set(pending[idx], meta);
        }
      })
    );

    const dedup = new Map<string, ColdImageMeta>();
    for (const img of existing) {
      if (img.sha1 && fs.existsSync(this.db.coldImagePath(img.sha1, img.ext))) {
        dedup.set(`${img.sha1}:${img.originalUrl}`, img);
      }
    }
    for (const img of byUrl.values()) {
      dedup.set(`${img.sha1}:${img.originalUrl}`, img);
    }
    return Array.from(dedup.values());
  }

  async saveSnapshotWithCold(input: {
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
    device?: string;
  }): Promise<void> {
    const extracted =
      input.rawHtml && (!input.contentText || !input.imageUrls)
        ? extractPlainTextAndImagesServer(input.rawHtml, input.url)
        : null;
    const contentText = input.contentText || extracted?.contentText || '';
    const imageUrls =
      input.imageUrls && input.imageUrls.length > 0 ? input.imageUrls : extracted?.imageUrls || [];
    const charCount = input.charCount || extracted?.charCount || contentText.replace(/\s+/g, '').length;
    const wantImages = input.saveColdImages !== false && imageUrls.length > 0;

    // Immediately persist Scheme B + raw HTML
    this.db.saveHistorySnapshot({
      articleId: input.articleId,
      title: input.title,
      sourceId: input.sourceId,
      source: input.source,
      url: input.url,
      publishedAt: input.publishedAt,
      contentText,
      imageUrls,
      charCount,
      coldHtml: input.rawHtml || null,
      coldPendingImages: imageUrls.length > 0 && !wantImages ? true : undefined,
      device: input.device || 'desktop',
    });

    if (wantImages) {
      // Background download without blocking HTTP response
      void (async () => {
        try {
          const cur = this.db.getHistoryContent(input.articleId);
          const imgs = await this.downloadArticleColdImages(imageUrls, input.url, cur.coldImages);
          this.db.saveHistorySnapshot({
            articleId: input.articleId,
            title: input.title,
            sourceId: input.sourceId,
            source: input.source,
            url: input.url,
            publishedAt: input.publishedAt,
            contentText,
            imageUrls,
            charCount,
            coldImages: imgs,
            coldPendingImages: imgs.length === 0 && imageUrls.length > 0,
            device: input.device || 'desktop',
          });
        } catch {
          // Non-fatal
        }
      })();
    }
  }

  async backfillWeekImages(weekKey: string): Promise<{
    processedArticles: number;
    downloadedImages: number;
    failedImages: number;
  }> {
    const records = this.db.exportHistorySyncRecords({
      weekKey,
      includeContent: true,
      includeColdHtml: true,
    });
    let processedArticles = 0;
    let downloadedImages = 0;
    let failedImages = 0;

    for (const rec of records) {
      let html = rec.coldHtml || '';
      let imageUrls = [...(rec.imageUrls || [])];
      if (!html) {
        try {
          const detail = await this.client.getDetail(rec.articleId);
          html = detail.content || '';
          const ext = extractPlainTextAndImagesServer(html, detail.url || rec.url);
          if (ext.imageUrls.length > 0) {
            imageUrls = Array.from(new Set([...imageUrls, ...ext.imageUrls]));
          }
          if (html) {
            this.db.saveHistorySnapshot({
              articleId: rec.articleId,
              title: rec.title || detail.title,
              sourceId: rec.sourceId || detail.sourceId,
              source: rec.source || detail.source,
              url: rec.url || detail.url,
              publishedAt: rec.publishedAt || detail.date,
              contentText: rec.contentText || ext.contentText,
              imageUrls,
              charCount: Math.max(rec.charCount, ext.charCount),
              coldHtml: html,
              device: 'desktop',
            });
          }
        } catch {
          // ignore offline/deleted
        }
      }
      if (html && imageUrls.length === 0) {
        const ext = extractPlainTextAndImagesServer(html, rec.url);
        imageUrls = ext.imageUrls;
      }

      const existing = (rec.coldImages || []).filter((img) =>
        fs.existsSync(this.db.coldImagePath(img.sha1, img.ext))
      );
      const existingUrls = new Set(existing.map((e) => e.originalUrl));
      const missingUrls = imageUrls.filter((u) => !existingUrls.has(u) && isSafePublicHttpUrl(u));
      if (!rec.coldPendingImages && missingUrls.length === 0) continue;

      processedArticles++;
      const merged = await this.downloadArticleColdImages(imageUrls, rec.url, existing);
      const newlyAdded = Math.max(0, merged.length - existing.length);
      downloadedImages += newlyAdded;
      if (missingUrls.length > newlyAdded) {
        failedImages += missingUrls.length - newlyAdded;
      }
      this.db.saveHistorySnapshot({
        articleId: rec.articleId,
        title: rec.title,
        sourceId: rec.sourceId,
        source: rec.source,
        url: rec.url,
        publishedAt: rec.publishedAt,
        contentText: rec.contentText,
        imageUrls,
        charCount: rec.charCount,
        coldImages: merged,
        coldPendingImages: false,
        device: 'desktop',
      });
    }

    return { processedArticles, downloadedImages, failedImages };
  }

  archiveColdWeek(
    weekKey: string,
    opts?: { excludeArticleIds?: string[]; cleanStagingAfter?: boolean }
  ): {
    filename: string;
    archivePath: string;
    articleCount: number;
    imageCount: number;
    archiveBytes: number;
    cleaned?: { freedBytes: number; clearedArticles: number };
  } {
    const excludeSet = new Set(opts?.excludeArticleIds || []);
    const allRecords = this.db
      .exportHistorySyncRecords({ weekKey, includeContent: true, includeColdHtml: true })
      .filter((r) => !excludeSet.has(r.articleId));

    if (allRecords.length === 0) {
      throw new Error(`周次 ${weekKey} 暂无可归档的浏览记录`);
    }

    const zipEntries: Zippable = {};
    const addedImages = new Set<string>();
    const manifestLines: string[] = [];
    const indexItems: Array<{
      articleId: string;
      title: string;
      source: string;
      date: string;
      url: string;
      charCount: number;
      devices: string[];
      file: string;
      imageCount: number;
    }> = [];
    const sourceCounts = new Map<string, number>();

    for (let i = 0; i < allRecords.length; i++) {
      const rec = allRecords[i];
      const seq = String(i + 1).padStart(3, '0');
      const slug = sanitizeFilename(rec.title).slice(0, 50) || rec.articleId;
      const relFile = `articles/${seq}_${slug}.html`;

      const urlToRelImg = new Map<string, string>();
      const localImages: string[] = [];
      for (const img of rec.coldImages || []) {
        const diskPath = this.db.coldImagePath(img.sha1, img.ext);
        if (!fs.existsSync(diskPath)) continue;
        const zipImgPath = `images/${img.sha1}.${img.ext}`;
        if (!addedImages.has(zipImgPath)) {
          // STORE (level 0): images are already compressed
          zipEntries[zipImgPath] = [new Uint8Array(fs.readFileSync(diskPath)), { level: 0 }];
          addedImages.add(zipImgPath);
        }
        if (img.originalUrl) urlToRelImg.set(img.originalUrl, `../${zipImgPath}`);
        localImages.push(zipImgPath);
      }

      let bodyHtml = rec.coldHtml || '';
      if (bodyHtml) {
        const $ = cheerio.load(bodyHtml);
        $('script').remove();
        $('img').each((_idx, el) => {
          const raw =
            $(el).attr('src') ||
            $(el).attr('data-src') ||
            $(el).attr('data-original') ||
            '';
          const norm = normalizeHttpUrl(raw, rec.url);
          const localRel = (norm && urlToRelImg.get(norm)) || urlToRelImg.get(raw);
          if (localRel) {
            $(el).attr('src', localRel);
            $(el).removeAttr('srcset');
            $(el).removeAttr('data-src');
          } else if (norm) {
            $(el).attr('src', norm);
          }
          $(el).attr('referrerpolicy', 'no-referrer');
        });
        bodyHtml = $('body').length > 0 ? $('body').html() || '' : $.html();
      } else if (rec.contentText) {
        bodyHtml = rec.contentText
          .split(/\n{2,}/)
          .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`)
          .join('\n');
      } else {
        bodyHtml = `<p>（无本地全文快照）<a href="${escapeHtml(rec.url)}" target="_blank" rel="noreferrer">查看原文</a></p>`;
      }

      const articlePage = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(rec.title)} - ${escapeHtml(weekKey)}</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;max-width:760px;margin:0 auto;padding:28px 20px 64px;line-height:1.85;color:#18181b;background:#fff}
    .back{display:inline-block;margin-bottom:18px;color:#2563eb;text-decoration:none;font-size:14px}
    h1{font-size:24px;line-height:1.35;margin:0 0 12px}
    .meta{font-size:13px;color:#71717a;padding-bottom:16px;border-bottom:1px solid #e4e4e7;margin-bottom:22px}
    .meta a{color:#2563eb;text-decoration:none}
    article img{max-width:100%;height:auto;border-radius:8px;display:block;margin:16px auto}
    article pre{background:#f4f4f5;padding:12px;border-radius:8px;overflow:auto}
    article blockquote{border-left:3px solid #d4d4d8;margin:14px 0;padding:4px 14px;color:#52525b}
  </style>
</head>
<body>
  <a class="back" href="../index.html">← 返回 ${escapeHtml(weekKey)} 归档目录</a>
  <h1>${escapeHtml(rec.title)}</h1>
  <div class="meta">
    ${escapeHtml(rec.source || '未知来源')} · 阅读于 ${escapeHtml(rec.lastReadAt.slice(0, 16).replace('T', ' '))}
    ${rec.url ? ` · <a href="${escapeHtml(rec.url)}" target="_blank" rel="noreferrer">查看原文</a>` : ''}
  </div>
  <article>${bodyHtml}</article>
</body>
</html>`;

      zipEntries[relFile] = [strToU8(articlePage), { level: 6 }];
      manifestLines.push(
        JSON.stringify({
          articleId: rec.articleId,
          title: rec.title,
          sourceId: rec.sourceId,
          source: rec.source,
          url: rec.url,
          publishedAt: rec.publishedAt,
          firstReadAt: rec.firstReadAt,
          lastReadAt: rec.lastReadAt,
          readCount: rec.readCount,
          charCount: rec.charCount,
          devices: rec.devices,
          localHtml: relFile,
          localImages,
          contentText: rec.contentText,
        })
      );

      const srcName = rec.source || '未知来源';
      sourceCounts.set(srcName, (sourceCounts.get(srcName) || 0) + 1);
      indexItems.push({
        articleId: rec.articleId,
        title: rec.title,
        source: srcName,
        date: rec.lastReadAt.slice(0, 16).replace('T', ' '),
        url: rec.url,
        charCount: rec.charCount,
        devices: rec.devices,
        file: relFile,
        imageCount: localImages.length,
      });
    }

    const totalChars = indexItems.reduce((s, x) => s + (x.charCount || 0), 0);
    const topSources = Array.from(sourceCounts.entries()).sort((a, b) => b[1] - a[1]);

    const summaryMd = [
      `# RSS 浏览历史周度冷归档 — ${weekKey}`,
      '',
      `- 归档时间：${new Date().toISOString()}`,
      `- 文章总数：${indexItems.length} 篇`,
      `- 总字数：${totalChars.toLocaleString()} 字`,
      `- 离线图片：${addedImages.size} 张`,
      '',
      '## 来源分布',
      '',
      ...topSources.slice(0, 20).map(([name, cnt]) => `- **${name}**：${cnt} 篇`),
      '',
      '## 文章清单',
      '',
      ...indexItems.map(
        (it, idx) =>
          `${idx + 1}. [${it.title}](./${encodeURI(it.file)}) — ${it.source} (${it.date})${it.url ? ` · [原文](${it.url})` : ''}`
      ),
      '',
    ].join('\n');

    const indexHtml = buildArchiveIndexHtml(weekKey, indexItems, topSources, addedImages.size, totalChars);

    zipEntries['SUMMARY.md'] = [strToU8(summaryMd), { level: 6 }];
    zipEntries['manifest.jsonl'] = [strToU8(manifestLines.join('\n') + '\n'), { level: 6 }];
    zipEntries['index.html'] = [strToU8(indexHtml), { level: 6 }];

    const zipped = zipSync(zipEntries);
    const filename = `rss-cold-${weekKey}.zip`;
    const archivePath = path.join(this.db.coldArchivesDir, filename);
    fs.writeFileSync(archivePath, Buffer.from(zipped));
    const archiveBytes = zipped.byteLength;

    this.db.saveColdArchiveRecord({
      weekKey,
      articleCount: indexItems.length,
      imageCount: addedImages.size,
      archiveBytes,
      filename,
      archivePath,
    });

    const cleaned = opts?.cleanStagingAfter ? this.db.cleanWeekColdStaging(weekKey) : undefined;
    return {
      filename,
      archivePath,
      articleCount: indexItems.length,
      imageCount: addedImages.size,
      archiveBytes,
      cleaned,
    };
  }

  exportColdBundle(weekKey?: string): { filename: string; buffer: Buffer } {
    const records = this.db.exportHistorySyncRecords({
      weekKey,
      includeContent: true,
      includeColdHtml: true,
    });
    const zipEntries: Zippable = {};
    const addedImages = new Set<string>();
    const manifestLines: string[] = [];

    for (const rec of records) {
      const { coldHtml, ...metaRec } = rec;
      manifestLines.push(JSON.stringify(metaRec));
      if (coldHtml) {
        zipEntries[`articles/${sha1Hex(rec.articleId)}.html`] = [strToU8(coldHtml), { level: 0 }];
      }
      for (const img of rec.coldImages || []) {
        const diskPath = this.db.coldImagePath(img.sha1, img.ext);
        const key = `images/${img.sha1}.${img.ext}`;
        if (!addedImages.has(key) && fs.existsSync(diskPath)) {
          zipEntries[key] = [new Uint8Array(fs.readFileSync(diskPath)), { level: 0 }];
          addedImages.add(key);
        }
      }
    }
    zipEntries['records.jsonl'] = [strToU8(manifestLines.join('\n') + (manifestLines.length ? '\n' : '')), { level: 0 }];
    const zipped = zipSync(zipEntries, { level: 0 });
    const stamp = weekKey || new Date().toISOString().slice(0, 10);
    return { filename: `rss-cold-bundle-${stamp}.rsbak`, buffer: Buffer.from(zipped) };
  }

  importColdBundle(
    buf: Buffer,
    mode: 'merge' | 'replace' = 'merge'
  ): { mergedCount: number; contentCount: number; importedImages: number } {
    const files = unzipSync(new Uint8Array(buf));
    let importedImages = 0;

    for (const [name, data] of Object.entries(files)) {
      if (name.startsWith('images/') && data.byteLength > 0) {
        const base = path.basename(name);
        const dot = base.lastIndexOf('.');
        if (dot > 0) {
          const sha1 = base.slice(0, dot);
          const ext = base.slice(dot + 1);
          this.db.saveColdImageBuffer(sha1, ext, Buffer.from(data));
          importedImages++;
        }
      }
    }

    const htmlByHash = new Map<string, string>();
    for (const [name, data] of Object.entries(files)) {
      if (name.startsWith('articles/') && name.endsWith('.html')) {
        const hash = path.basename(name, '.html');
        htmlByHash.set(hash, strFromU8(data));
      }
    }

    const recordsRaw = files['records.jsonl'] ? strFromU8(files['records.jsonl']) : '';
    const records: HistorySyncRecord[] = [];
    for (const line of recordsRaw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const rec = JSON.parse(t) as HistorySyncRecord;
        if (rec.articleId) {
          const h = htmlByHash.get(sha1Hex(String(rec.articleId)));
          if (h) rec.coldHtml = h;
          records.push(rec);
        }
      } catch {
        // skip malformed line
      }
    }
    const merged = this.db.mergeHistorySyncRecords(records, mode);
    return { ...merged, importedImages };
  }

  // ---------- Temporary LAN Incremental Direct Sync Receiver ----------
  getLanSyncStatus(): LanSyncStatus {
    return { ...this.lanState, addresses: [...this.lanState.addresses] };
  }

  async startLanSyncServer(preferredPort = 13457): Promise<LanSyncStatus> {
    if (this.lanServer && this.lanState.running) {
      return this.getLanSyncStatus();
    }
    const pin = String(crypto.randomInt(100000, 1000000));
    const app: Express = express();

    app.use((req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sync-Pin');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      const sentPin = String(req.headers['x-sync-pin'] || '');
      if (sentPin !== pin) {
        res.status(401).json({ ok: false, error: '配对码错误或同步已关闭' });
        return;
      }
      next();
    });

    app.use(express.json({ limit: '60mb' }));
    app.use(express.raw({ type: 'application/octet-stream', limit: '25mb' }));

    app.get('/sync/ping', (_req, res) => {
      res.json({ ok: true, app: 'rss-reader', role: 'pc-receiver' });
    });

    app.post('/sync/diff', (req, res) => {
      const body = req.body ?? {};
      const clientArticles: Array<{
        articleId: string;
        lastReadAt: string;
        hasContent?: boolean;
        hasColdHtml?: boolean;
      }> = Array.isArray(body.articles) ? body.articles : [];
      const clientImageHashes: string[] = Array.isArray(body.imageHashes)
        ? body.imageHashes.map(String)
        : [];

      const { articles: pcMap, images: pcImgs } = this.db.getExistingHistoryDiffIndex();
      const needArticleIds: string[] = [];
      const clientMap = new Map<string, { lastReadAt: string; hasContent: boolean }>();

      for (const a of clientArticles) {
        if (!a?.articleId) continue;
        const id = String(a.articleId);
        clientMap.set(id, { lastReadAt: String(a.lastReadAt || ''), hasContent: Boolean(a.hasContent) });
        const pc = pcMap.get(id);
        if (
          !pc ||
          (a.hasColdHtml && !pc.hasColdHtml) ||
          (a.hasContent && !pc.hasContent) ||
          (a.lastReadAt && a.lastReadAt > pc.lastReadAt)
        ) {
          needArticleIds.push(id);
        }
      }

      const needImageHashes = clientImageHashes.filter((h) => h && !pcImgs.has(h));

      // Compute Scheme B records PC has that mobile lacks (for bidirectional merge)
      const allPc = this.db.exportHistorySyncRecords({ includeContent: true, includeColdHtml: false });
      const pcRecords = allPc.filter((r) => {
        const c = clientMap.get(r.articleId);
        if (!c) return true;
        if (r.contentText && !c.hasContent) return true;
        if (r.lastReadAt && r.lastReadAt > c.lastReadAt) return true;
        return false;
      });

      res.json({ ok: true, needArticleIds, needImageHashes, pcRecords });
    });

    app.post('/sync/push-records', (req, res) => {
      const records: HistorySyncRecord[] = Array.isArray(req.body?.records) ? req.body.records : [];
      const result = this.db.mergeHistorySyncRecords(records, 'merge');
      this.lanState.receivedArticles += result.mergedCount;
      if (typeof req.body?.platform === 'string') {
        this.lanState.lastClientPlatform = req.body.platform;
      }
      this.lanState.lastSyncAt = new Date().toISOString();
      res.json({ ok: true, ...result });
    });

    const handleImagePush = (req: express.Request, res: express.Response) => {
      const sha1 = String(req.params.sha1 || '').replace(/[^a-f0-9]/gi, '');
      if (!sha1) {
        res.status(400).json({ ok: false, error: '无效的 sha1' });
        return;
      }
      let buf: Buffer | null = null;
      let ext = typeof req.query.ext === 'string' ? req.query.ext : 'jpg';
      if (Buffer.isBuffer(req.body)) {
        buf = req.body;
      } else if (req.body && typeof req.body.base64 === 'string') {
        const raw = req.body.base64.includes(',') ? req.body.base64.split(',').pop() : req.body.base64;
        buf = Buffer.from(raw, 'base64');
        if (typeof req.body.ext === 'string' && req.body.ext) ext = req.body.ext;
      }
      if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) {
        res.status(400).json({ ok: false, error: '图片数据为空或超限' });
        return;
      }
      this.db.saveColdImageBuffer(sha1, ext, buf);
      this.lanState.receivedImages++;
      res.json({ ok: true, bytes: buf.byteLength });
    };
    app.put('/sync/push-image/:sha1', handleImagePush);
    app.post('/sync/push-image/:sha1', handleImagePush);

    app.post('/sync/complete', (req, res) => {
      if (typeof req.body?.platform === 'string') {
        this.lanState.lastClientPlatform = req.body.platform;
      }
      this.lanState.lastSyncAt = new Date().toISOString();
      res.json({ ok: true, status: this.getLanSyncStatus() });
    });

    const bindPort = (p: number) =>
      new Promise<http.Server>((resolve, reject) => {
        const srv = app.listen(p, '0.0.0.0', () => resolve(srv));
        srv.once('error', reject);
      });

    let srv: http.Server;
    try {
      srv = await bindPort(preferredPort);
    } catch {
      srv = await bindPort(0);
    }

    const addr = srv.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : preferredPort;
    const lanIps = getLanIpv4Addresses();
    const addresses = lanIps.map((ip) => `http://${ip}:${actualPort}`);
    if (addresses.length === 0) addresses.push(`http://127.0.0.1:${actualPort}`);

    this.lanServer = srv;
    this.lanState = {
      running: true,
      port: actualPort,
      pin,
      addresses,
      receivedArticles: 0,
      receivedImages: 0,
      lastClientPlatform: null,
      lastSyncAt: null,
    };
    return this.getLanSyncStatus();
  }

  async stopLanSyncServer(): Promise<LanSyncStatus> {
    if (this.lanServer) {
      const srv = this.lanServer;
      this.lanServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    this.lanState = {
      running: false,
      port: 0,
      pin: '',
      addresses: [],
      receivedArticles: this.lanState.receivedArticles,
      receivedImages: this.lanState.receivedImages,
      lastClientPlatform: this.lanState.lastClientPlatform,
      lastSyncAt: this.lanState.lastSyncAt,
    };
    return this.getLanSyncStatus();
  }
}

function buildArchiveIndexHtml(
  weekKey: string,
  items: Array<{
    title: string;
    source: string;
    date: string;
    url: string;
    charCount: number;
    devices: string[];
    file: string;
    imageCount: number;
  }>,
  topSources: Array<[string, number]>,
  imageCount: number,
  totalChars: number
): string {
  const safeJson = JSON.stringify(items).replace(/</g, '\\u003c');
  const sourceChips = topSources
    .slice(0, 15)
    .map(
      ([src, cnt]) =>
        `<button class="chip" data-src="${escapeHtml(src)}">${escapeHtml(src)} (${cnt})</button>`
    )
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>RSS 浏览历史冷归档 · ${escapeHtml(weekKey)}</title>
  <style>
    *{box-sizing:border-box}
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;max-width:920px;margin:0 auto;padding:24px 18px 60px;color:#18181b;background:#fafafa}
    h1{font-size:22px;margin:0 0 6px}
    .sub{font-size:13px;color:#71717a;margin-bottom:18px}
    .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:18px}
    .stat{background:#fff;border:1px solid #e4e4e7;border-radius:10px;padding:12px 14px}
    .stat b{display:block;font-size:20px;margin-top:2px}
    .stat span{font-size:12px;color:#71717a}
    .search{width:100%;padding:10px 14px;border:1px solid #d4d4d8;border-radius:10px;font-size:15px;margin-bottom:12px;background:#fff}
    .chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:16px}
    .chip{border:1px solid #e4e4e7;background:#fff;color:#3f3f46;border-radius:999px;padding:4px 10px;font-size:12px;cursor:pointer}
    .chip.active{background:#18181b;color:#fff;border-color:#18181b}
    .list{background:#fff;border:1px solid #e4e4e7;border-radius:12px;overflow:hidden}
    .row{display:block;padding:14px 16px;border-bottom:1px solid #f4f4f5;text-decoration:none;color:inherit}
    .row:last-child{border-bottom:none}
    .row:hover{background:#f4f4f5}
    .title{font-size:16px;color:#18181b;line-height:1.45;margin-bottom:4px}
    .meta{font-size:12px;color:#71717a}
  </style>
</head>
<body>
  <h1>RSS 浏览历史冷归档 · ${escapeHtml(weekKey)}</h1>
  <div class="sub">完全离线可读 · 所有图文均保存在本归档包内</div>
  <div class="stats">
    <div class="stat"><span>归档文章</span><b>${items.length} 篇</b></div>
    <div class="stat"><span>累计阅读字数</span><b>${totalChars.toLocaleString()}</b></div>
    <div class="stat"><span>离线去重图片</span><b>${imageCount} 张</b></div>
    <div class="stat"><span>涉及媒体</span><b>${topSources.length} 个</b></div>
  </div>
  <input id="q" class="search" type="search" placeholder="搜索本归档标题或媒体…" />
  <div class="chips" id="chips">
    <button class="chip active" data-src="">全部 (${items.length})</button>
    ${sourceChips}
  </div>
  <div class="list" id="list"></div>
  <script>
    const ITEMS = ${safeJson};
    let activeSrc = '';
    const qEl = document.getElementById('q');
    const listEl = document.getElementById('list');
    function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
    function render(){
      const q = (qEl.value||'').trim().toLowerCase();
      const filtered = ITEMS.filter(it => {
        if (activeSrc && it.source !== activeSrc) return false;
        if (!q) return true;
        return (it.title+' '+it.source).toLowerCase().includes(q);
      });
      listEl.innerHTML = filtered.map(it =>
        '<a class="row" href="./'+encodeURI(it.file)+'">' +
        '<div class="title">'+esc(it.title)+'</div>' +
        '<div class="meta">'+esc(it.source)+' · '+esc(it.date)+' · '+(it.charCount||0)+' 字'+(it.imageCount?' · '+it.imageCount+' 图':'')+'</div>' +
        '</a>'
      ).join('') || '<div class="row"><div class="meta">无匹配文章</div></div>';
    }
    qEl.addEventListener('input', render);
    document.getElementById('chips').addEventListener('click', e => {
      const btn = e.target.closest('button[data-src]');
      if (!btn) return;
      activeSrc = btn.getAttribute('data-src') || '';
      document.querySelectorAll('.chip').forEach(c => c.classList.toggle('active', c === btn));
      render();
    });
    render();
  </script>
</body>
</html>`;
}
